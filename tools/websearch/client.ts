/** Search backends can report exhausted credits in an otherwise successful
 *  MCP reply. Check the original payload before a renderer drops error fields. */

import { callJsonRpcResult, HttpStatusError, ToolCallError } from "../../utils/jsonrpc.js";
import type { WebSearchContext } from "./types.js";

const QUOTA_COOLDOWN_MS = 5 * 60_000;
const RATE_COOLDOWN_MS = 60_000;

/** Only inspect error fields and standalone notices. A search for an error
 *  message will often have that exact message in every title and excerpt. */
function limitDelay(message: string): number {
  const text = message.toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (
    /(?:^|\b(?:http|code|status)\W{1,6})402\b|\b(?:payment required|resource exhausted|over quota)\b/.test(text) ||
    /\b(?:insufficient (?:quota|credits?|balance|funds)|(?:out of|not enough|no more) credits?|no credits? (?:left|remaining))\b/.test(text) ||
    /\b(?:quota|credits?|credit balance|(?:usage|free tier|search) limit)\b.{0,32}\b(?:exceeded|exhausted|depleted|reached|used up|too low)\b/.test(text) ||
    /\b(?:exceeded|exhausted|reached|hit|used up)\b.{0,48}\b(?:quota|credits?|(?:usage|free tier|search) limit)\b/.test(text) ||
    /(?:额度|配额|余额|积分|次数|限额).{0,12}(?:不足|不够|耗尽|用尽|用完|用光|超限|达上限)|(?:超出|超过|达到|已达).{0,12}(?:额度|配额|限额)/.test(text)
  ) return QUOTA_COOLDOWN_MS;
  if (
    /(?:^|\b(?:http|code|status)\W{1,6})429\b|\b(?:too many requests|rate limited|rate limit error)\b/.test(text) ||
    /\b(?:rate limits?.{0,24}(?:exceeded|reached|hit)|(?:hit|exceeded|reached).{0,48}rate limit)\b/.test(text) ||
    /(?:请求|访问|调用)(?:过于|太)?频繁|被限流/.test(text)
  ) return RATE_COOLDOWN_MS;
  return 0;
}

/** Walk only the fields used by error envelopes, including nested error.code
 *  and JSON-RPC error.data. Leave result lists and page bodies untouched. */
function errorFields(value: unknown, depth = 0): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (!value || typeof value !== "object" || depth > 2) return "";
  const obj = value as Record<string, unknown>;
  return [obj.code, obj.status, obj.type, obj.error, obj.message, obj.detail, obj.error_code, obj.error_message, obj.data]
    .map((field) => errorFields(field, depth + 1)).filter(Boolean).join(" ");
}

/** Only an actual limit blocks later calls. A transient network or tool
 *  failure still falls through for this call but is retried on the next. */
export function searchCooldownMs(error: unknown): number {
  if (!(error instanceof ToolCallError || error instanceof HttpStatusError)) return 0;
  const delay = error instanceof ToolCallError
    ? limitDelay(`${errorFields(error.detail)} ${error.message}`)
    : limitDelay(`HTTP ${error.status} ${error.body.slice(0, 500)}`);
  if (!delay || !error.retryAfter) return delay;
  const wait = /^\d+$/.test(error.retryAfter) ? Number(error.retryAfter) * 1000 : Date.parse(error.retryAfter) - Date.now();
  return wait > 0 ? Math.min(wait, 60 * 60_000) : delay;
}

function checkPayload(payload: unknown, retryAfter: string | null): number | undefined {
  if (!payload || typeof payload !== "object") return;
  const obj = payload as Record<string, unknown>;
  const count = Array.isArray(obj.results) ? obj.results.length : undefined;
  if (count) return count;
  const reason = errorFields(obj);
  if (
    obj.error || obj.ok === false || obj.success === false || /^(error|failed|failure)$/i.test(String(obj.status)) ||
    Number(obj.status) >= 400 || Number(obj.code) >= 400 || limitDelay(reason)
  ) {
    throw new ToolCallError(reason.slice(0, 300) || "search failed", obj, retryAfter);
  }
  return count;
}

export async function callSearchTool(url: string, tool: string, args: unknown, ctx: WebSearchContext): Promise<string> {
  const { text, payload: structuredContent, retryAfter } = await callJsonRpcResult(url, tool, args, {
    signal: ctx.signal, timeoutMs: ctx.timeoutMs,
  });
  const count = checkPayload(structuredContent, retryAfter);
  const raw = text.trim();
  if (count) return raw || JSON.stringify(structuredContent);
  if (raw.startsWith("{")) {
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      // Some tools return plain text, even for errors.
    }
    if (payload) return checkPayload(payload, retryAfter) === 0 ? "" : raw;
  }

  // AnySearch returns Markdown. One successful section makes a batch useful;
  // query headings echo the user's own words and cannot signal a limit.
  if (/^#{2,3} Search Results \([1-9]\d* results?\b|^### \d+\. |^(?:[-*] )?(?:\*\*)?URL(?:\*\*)?:/im.test(raw)) return raw;
  if (/^(?:\d+[.)] |[-*] |#{1,4} )?\[[^\]\n]+\]\(https?:\/\//i.test(raw)) return raw;
  const notice = raw.replace(/^## Query \d+:.*$/gim, "").trim().slice(0, 500);
  if (limitDelay(notice)) throw new ToolCallError(notice.slice(0, 300), notice, retryAfter);
  if (count === 0 || /^## Search Results \(0 results?\b/im.test(raw)) return "";
  return raw;
}
