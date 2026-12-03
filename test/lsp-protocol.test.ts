import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeStream extends EventEmitter {
  writable = true;
  write = vi.fn();
}

class FakeChildProcess extends EventEmitter {
  stdout = new FakeStream();
  stderr = new FakeStream();
  stdin = new FakeStream();
  kill = vi.fn();
}

const state = vi.hoisted(() => {
  let currentProc: any;
  return {
    spawnMock: vi.fn(() => currentProc),
    setCurrentProc(proc: any) { currentProc = proc; },
  };
});

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawn: state.spawnMock };
});

import { LspProtocol, LspProtocolError } from "../tools/lsp/protocol.js";

function emitMessage(proc: FakeChildProcess, message: unknown) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  proc.stdout.emit("data", Buffer.concat([header, body]));
}

describe("LspProtocol", () => {
  let proc: FakeChildProcess;

  beforeEach(() => {
    proc = new FakeChildProcess();
    state.setCurrentProc(proc as any);
    state.spawnMock.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves spawn when child emits spawn", async () => {
    const protocol = new LspProtocol();
    const promise = protocol.spawn("tsserver", ["--stdio"], { PATH: "/bin" });
    proc.emit("spawn");

    await expect(promise).resolves.toBeUndefined();
    expect(state.spawnMock).toHaveBeenCalledWith("tsserver", ["--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/bin" },
    });
  });

  it("resolves requests from JSON-RPC responses", async () => {
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("tsserver", ["--stdio"], {});
    proc.emit("spawn");
    await spawned;

    const req = protocol.request("initialize", { rootUri: "file:///ws" }, 1000);
    emitMessage(proc, { jsonrpc: "2.0", id: 1, result: { ok: true } });

    await expect(req).resolves.toEqual({ ok: true });
    expect(proc.stdin.write).toHaveBeenCalled();
  });

  it("omits params from shutdown and exit messages", async () => {
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("tsc", ["--lsp", "--stdio"], {});
    proc.emit("spawn");
    await spawned;

    const shutdown = protocol.shutdown(1000);
    const requestBody = JSON.parse((proc.stdin.write.mock.calls[0][0] as Buffer)
      .subarray((proc.stdin.write.mock.calls[0][0] as Buffer).indexOf("\r\n\r\n") + 4)
      .toString("utf8"));
    expect(requestBody).toMatchObject({ method: "shutdown" });
    expect(requestBody).not.toHaveProperty("params");

    emitMessage(proc, { jsonrpc: "2.0", id: 1, result: null });
    await shutdown;

    const exitBody = JSON.parse((proc.stdin.write.mock.calls[1][0] as Buffer)
      .subarray((proc.stdin.write.mock.calls[1][0] as Buffer).indexOf("\r\n\r\n") + 4)
      .toString("utf8"));
    expect(exitBody).toMatchObject({ method: "exit" });
    expect(exitBody).not.toHaveProperty("params");
  });

  it("times out pending requests", async () => {
    vi.useFakeTimers();
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("tsserver", ["--stdio"], {});
    proc.emit("spawn");
    await spawned;

    const req = protocol.request("textDocument/documentSymbol", { textDocument: { uri: "file:///a.ts" } }, 50);
    const assertion = expect(req).rejects.toThrow('LSP request "textDocument/documentSymbol" timed out after 50ms');
    await vi.advanceTimersByTimeAsync(50);

    await assertion;
  });

  it("rejects requests with protocol errors", async () => {
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("tsserver", ["--stdio"], {});
    proc.emit("spawn");
    await spawned;

    const req = protocol.request("initialize", {}, 1000);
    emitMessage(proc, { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "bad" } });

    await expect(req).rejects.toBeInstanceOf(LspProtocolError);
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("tsserver", ["--stdio"], {});
    proc.emit("spawn");
    await spawned;

    const controller = new AbortController();
    controller.abort();
    await expect(protocol.request("initialize", {}, 1000, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(proc.stdin.write).not.toHaveBeenCalled();
  });

  it("rejects the pending request and notifies $/cancelRequest on abort", async () => {
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("tsserver", ["--stdio"], {});
    proc.emit("spawn");
    await spawned;

    const controller = new AbortController();
    const req = protocol.request("textDocument/hover", { textDocument: { uri: "file:///a.ts" } }, 1000, controller.signal);
    const assertion = expect(req).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await assertion;

    // Second write is the $/cancelRequest notification for id 1.
    expect(proc.stdin.write).toHaveBeenCalledTimes(2);
    const cancelBody = JSON.parse((proc.stdin.write.mock.calls[1][0] as Buffer)
      .subarray((proc.stdin.write.mock.calls[1][0] as Buffer).indexOf("\r\n\r\n") + 4)
      .toString("utf8"));
    expect(cancelBody).toMatchObject({ method: "$/cancelRequest", params: { id: 1 } });

    // A late response for the cancelled id must not throw or resolve anything.
    emitMessage(proc, { jsonrpc: "2.0", id: 1, result: { ok: true } });
  });

  it("asks again when the server answers ContentModified", async () => {
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("ty", ["server"], {});
    proc.emit("spawn");
    await spawned;

    const req = protocol.request("textDocument/definition", { textDocument: { uri: "file:///a.py" } }, 5000);
    emitMessage(proc, { jsonrpc: "2.0", id: 1, error: { code: -32801, message: "content modified" } });

    // The retry carries a fresh id: the first attempt was settled by the server.
    await vi.waitFor(() => expect(proc.stdin.write).toHaveBeenCalledTimes(2));
    emitMessage(proc, { jsonrpc: "2.0", id: 2, result: [{ uri: "file:///lib.py" }] });

    await expect(req).resolves.toEqual([{ uri: "file:///lib.py" }]);
  }, 10_000);

  it("gives up after two retries", async () => {
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("ty", ["server"], {});
    proc.emit("spawn");
    await spawned;

    const req = protocol.request("textDocument/definition", {}, 5000);
    const assertion = expect(req).rejects.toThrow(/LSP error -32801: content modified/);

    for (let id = 1; id <= 3; id++) {
      await vi.waitFor(() => expect(proc.stdin.write).toHaveBeenCalledTimes(id));
      emitMessage(proc, { jsonrpc: "2.0", id, error: { code: -32801, message: "content modified" } });
    }

    await assertion;
  }, 10_000);

  it("surfaces a non-retryable error immediately", async () => {
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("gopls", ["serve"], {});
    proc.emit("spawn");
    await spawned;

    const req = protocol.request("textDocument/rename", {}, 5000);
    emitMessage(proc, { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } });

    await expect(req).rejects.toThrow(/LSP error -32601/);
    expect(proc.stdin.write).toHaveBeenCalledTimes(1);
  });

  it("carries the child's stderr into the exit error", async () => {
    const protocol = new LspProtocol();
    const spawned = protocol.spawn("rust-analyzer", [], {});
    proc.emit("spawn");
    await spawned;

    const req = protocol.request("textDocument/documentSymbol", {}, 5000);
    proc.stderr.emit("data", Buffer.from("error: Unknown binary 'rust-analyzer' in official toolchain\n"));
    proc.emit("close", 1);

    await expect(req).rejects.toThrow(
      /LSP server exited \(code 1\): error: Unknown binary 'rust-analyzer' in official toolchain/,
    );
  });
});
