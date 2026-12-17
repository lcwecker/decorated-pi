/**
 * One-shot JSON-RPC over HTTP — the stateless subset of MCP needed to call a
 * hosted tool (`tools/call`).
 *
 * No `initialize` handshake, no session header, no `tools/list`: hosted
 * endpoints such as `mcp.exa.ai`, `search.parallel.ai` and `api.anysearch.com`
 * answer `tools/call` directly, which keeps a search to a single POST. Tools
 * that advertise themselves over streamable HTTP reply either as plain JSON or
 * as an SSE frame (`data: {...}`), so both shapes are parsed here.
 *
 * Shared by tools/websearch and tools/webfetch; knows nothing about either.
 */

import { readCappedBody } from "./http-body.js";
import { describeNetworkError } from "./net.js";

export const DEFAULT_TIMEOUT_MS = 25_000;
export const DEFAULT_MAX_BYTES = 256 * 1024;

export interface JsonRpcCallOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

/** Non-2xx response. Callers use `status` to decide whether to fail over. */
export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly retryAfter?: string | null,
  ) {
    super(`HTTP ${status}${body ? `: ${body.slice(0, 200)}` : ""}`);
    this.name = "HttpStatusError";
  }
}

interface JsonRpcMessage {
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
  error?: { code?: number; message?: string; data?: unknown };
}

function parseMessage(raw: string): JsonRpcMessage | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as JsonRpcMessage;
  } catch {
    return undefined;
  }
}

/** Parse a JSON-RPC reply from either a plain body or an SSE frame. */
export function parseJsonRpcMessage(body: string): JsonRpcMessage | undefined {
  const direct = parseMessage(body);
  if (direct) return direct;
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const parsed = parseMessage(line.slice(5));
    // A progress notification may precede the actual tools/call reply.
    if (parsed?.result || parsed?.error) return parsed;
  }
  return undefined;
}

/** Concatenate the text parts of a `tools/call` result. */
export function extractToolText(message: JsonRpcMessage): string {
  return (message.result?.content ?? [])
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n");
}

function describeFetchError(err: unknown, timeoutMs: number): string {
  if (err instanceof Error && err.name === "TimeoutError") return `request timed out after ${timeoutMs}ms`;
  return describeNetworkError(err, timeoutMs);
}

/** Keep machine-readable error codes available even when the accompanying
 *  human-readable message just says that the operation failed. */
export class ToolCallError extends Error {
  constructor(message: string, readonly detail: unknown, readonly retryAfter?: string | null) {
    super(message);
    this.name = "ToolCallError";
  }
}

/** Text-only convenience for callers such as webfetch. */
export async function callJsonRpcTool(
  url: string,
  tool: string,
  args: unknown,
  options: JsonRpcCallOptions = {},
): Promise<string> {
  return (await callJsonRpcResult(url, tool, args, options)).text;
}

/** POST tools/call. Both JSON-RPC errors and MCP tool errors can arrive on
 *  successful HTTP responses. Keep provider-specific checks in the caller. */
export async function callJsonRpcResult(
  url: string,
  tool: string,
  args: unknown,
  options: JsonRpcCallOptions = {},
): Promise<{ text: string; payload: unknown; retryAfter: string | null }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...options.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
      signal,
    });
  } catch (err) {
    if (options.signal?.aborted) throw err;
    throw new Error(describeFetchError(err, timeoutMs));
  }

  let body: string;
  try {
    body = await readCappedBody(response, options.maxBytes ?? DEFAULT_MAX_BYTES);
  } catch (err) {
    if (options.signal?.aborted) throw err;
    throw new Error(describeFetchError(err, timeoutMs));
  }

  const retryAfter = response.headers.get("retry-after");
  if (!response.ok) throw new HttpStatusError(response.status, body, retryAfter);

  const message = parseJsonRpcMessage(body);
  if (!message) {
    const notice = body.trim().slice(0, 500);
    throw new ToolCallError(`${tool}: unparsable response (${notice.slice(0, 120)})`, notice, retryAfter);
  }
  if (message.error) {
    throw new ToolCallError(`${tool}: ${message.error.message ?? "JSON-RPC error"}`, message.error, retryAfter);
  }
  const text = extractToolText(message);
  // Some services put status fields directly on result, or send a bare
  // application error in place of the JSON-RPC envelope.
  const payload = message.result?.structuredContent ?? message.result ?? message;
  if (message.result?.isError) {
    const reason = text.trim().slice(0, 300) || "MCP tool error";
    throw new ToolCallError(`${tool}: ${reason}`, payload, retryAfter);
  }
  return { text, payload, retryAfter };
}
