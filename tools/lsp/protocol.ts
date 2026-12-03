/**
 * JSON-RPC over stdio — minimal LSP transport layer.
 *
 * Handles message framing (Content-Length headers), request/response
 * correlation with timeouts, and server-to-client notifications.
 */
import { spawn, ChildProcess } from "node:child_process";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

/** JSON-RPC codes a server uses to say "ask again": the client's view of the
 *  document changed while it was working. `ty` answers a cold-start definition
 *  request with ContentModified before its analysis settles. */
const RETRYABLE_CODES = new Set([-32801 /* ContentModified */, -32802 /* ServerCancelled */]);
const MAX_REQUEST_RETRIES = 2;

export class LspProtocolError extends Error {
  // Declared and assigned explicitly: parameter properties are rejected by
  // Node's strip-only TypeScript mode, which is what pi may load extensions
  // with.
  readonly code: number;

  constructor(code: number, message: string) {
    super(`LSP error ${code}: ${message}`);
    this.name = "LspProtocolError";
    this.code = code;
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class LspProtocol {
  #proc: ChildProcess | null = null;
  #buffer = Buffer.alloc(0);
  #nextId = 1;
  #pending = new Map<number, PendingRequest>();
  #stopped = false;
  /** Last 2 KB the server wrote to stderr, for the exit error. */
  #stderr = "";

  get process(): ChildProcess | null {
    return this.#proc;
  }

  /** Spawn the LSP server process. */
  spawn(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#stopped = false;
      this.#proc = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
      const proc = this.#proc;
      let settled = false;

      proc.once("spawn", () => {
        if (settled) return;
        settled = true;
        resolve();
      });

      proc.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(Object.assign(new Error(`Failed to spawn ${command}: ${err.message}`), { code: (err as NodeJS.ErrnoException).code }));
        }
      });

      proc.on("close", (code) => {
        if (!this.#stopped) {
          const detail = this.#stderrDetail();
          for (const p of this.#pending.values()) {
            clearTimeout(p.timer);
            p.reject(new Error(`LSP server exited (code ${code})${detail}`));
          }
          this.#pending.clear();
        }
      });

      // A server that dies on startup says why on stderr (rustup's "Unknown
      // binary 'rust-analyzer' in official toolchain"). Keep the tail so the
      // exit error carries it instead of only the exit code.
      proc.stderr?.on("data", (chunk: Buffer) => {
        this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-2048);
      });

      proc.stdout?.on("data", (chunk: Buffer) => {
        this.#buffer = Buffer.concat([this.#buffer, chunk]);
        this.#drain();
      });
    });
  }

  /** Send a request, retrying the two codes a server uses to mean "ask again".
   *
   *  A server that has not finished indexing answers ContentModified; treating
   *  that as a failure turns a cold start into a spurious tool error, so the
   *  same request goes out again after a short pause. Anything else — a real
   *  error, an abort — is surfaced immediately. */
  async request(method: string, params: unknown, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
    // One budget for every attempt: `timeout_ms` is documented as the overall
    // wait, so a retrying server must not multiply it.
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt++) {
      const remaining = deadline - Date.now();
      try {
        if (remaining <= 0) throw new Error(`LSP request "${method}" timed out after ${timeoutMs}ms`);
        return await this.#requestOnce(method, params, remaining, signal);
      } catch (error) {
        const retryable = error instanceof LspProtocolError && RETRYABLE_CODES.has(error.code);
        if (!retryable || attempt >= MAX_REQUEST_RETRIES || signal?.aborted) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
  }

  /** Send a request and wait for response. Aborting rejects and notifies $/cancelRequest. */
  #requestOnce(method: string, params: unknown, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException("This operation was aborted", "AbortError"));
    }
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.#pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`LSP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#pending.delete(id);
        try {
          this.#send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
        } catch { /* server gone; nothing to cancel */ }
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException("This operation was aborted", "AbortError"));
      };

      const wrapResolve = (value: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const wrapReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      };

      this.#pending.set(id, { resolve: wrapResolve, reject: wrapReject, timer });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.#send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  /** Send a fire-and-forget notification. */
  notify(method: string, params: unknown): void {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  /** Gracefully shut down the server. */
  async shutdown(timeoutMs = 1000): Promise<void> {
    this.#stopped = true;
    try {
      await this.request("shutdown", undefined, timeoutMs);
    } catch {
      // server already dead
    }
    this.notify("exit", undefined);
    this.#proc?.kill();
    this.#proc = null;
  }

  /** Force kill. */
  kill(): void {
    this.#stopped = true;
    this.#proc?.kill();
    this.#proc = null;
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("LSP protocol stopped"));
    }
    this.#pending.clear();
  }

  #send(message: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): void {
    if (!this.#proc?.stdin?.writable) {
      throw new Error("LSP server not connected");
    }
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    this.#proc.stdin.write(Buffer.concat([header, body]));
  }

  /** The last non-empty stderr line, as a `: detail` suffix. */
  #stderrDetail(): string {
    const line = this.#stderr
      .split("\n")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .pop();
    if (!line) return "";
    return `: ${line.length > 240 ? `${line.slice(0, 240)}…` : line}`;
  }

  #drain(): void {
    while (true) {
      const headerEnd = this.#buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;

      const header = this.#buffer.subarray(0, headerEnd).toString("ascii");
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        this.#buffer = this.#buffer.subarray(headerEnd + 4);
        continue;
      }

      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (this.#buffer.length < bodyStart + length) return;

      const body = this.#buffer.subarray(bodyStart, bodyStart + length);
      this.#buffer = this.#buffer.subarray(bodyStart + length);

      try {
        this.#handle(JSON.parse(body.toString("utf8")));
      } catch (err) {
        // ignore malformed messages
      }
    }
  }

  /** Route a server message: settle a pending request, answer a server-to-client
   *  request with null, and ignore notifications (nothing consumes one). */
  #handle(msg: Record<string, unknown>): void {
    // Response to our request
    if (msg.id != null) {
      const numId = typeof msg.id === "number"
        ? msg.id
        : typeof msg.id === "string" && /^-?\d+$/.test(msg.id)
          ? Number(msg.id)
          : null;

      if (numId != null && this.#pending.has(numId)) {
        const p = this.#pending.get(numId)!;
        this.#pending.delete(numId);
        clearTimeout(p.timer);

        if (msg.error) {
          const e = msg.error as { code: number; message: string };
          p.reject(new LspProtocolError(e.code, e.message));
        } else {
          p.resolve(msg.result);
        }
        return;
      }

      // Server-to-client request — respond with null
      if (msg.method != null && msg.id != null) {
        const resp: JsonRpcResponse = { jsonrpc: "2.0", id: msg.id as number | string, result: null };
        this.#send(resp);
      }
    }
  }
}
