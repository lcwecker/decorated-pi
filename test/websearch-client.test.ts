import { describe, it, expect } from "vitest";
import { searchCooldownMs } from "../tools/websearch/client.js";
import { HttpStatusError, ToolCallError } from "../utils/jsonrpc.js";

describe("search cooldown classification", () => {
  it.each([
    "You have exceeded your monthly quota",
    "insufficient_quota",
    "Out of credits",
    "Usage limit exceeded",
    "Your credit balance is too low",
    "额度不够了",
    "配额已耗尽",
    "账户余额不足",
  ])("recognizes exhausted credits: %s", (message) => {
    expect(searchCooldownMs(new ToolCallError(message, undefined))).toBe(300_000);
  });

  it.each([
    "You've hit Exa's free MCP rate limit. To continue, set an API key.",
    "Too many requests",
    "rate_limit_reached",
    "请求过于频繁",
  ])("recognizes temporary rate limits: %s", (message) => {
    expect(searchCooldownMs(new ToolCallError(message, undefined))).toBe(60_000);
  });

  it("uses HTTP status and bounds the provider's requested delay", () => {
    expect(searchCooldownMs(new HttpStatusError(402, ""))).toBe(300_000);
    expect(searchCooldownMs(new HttpStatusError(429, "", "invalid"))).toBe(60_000);
    expect(searchCooldownMs(new HttpStatusError(429, "", "86400"))).toBe(3_600_000);
    expect(searchCooldownMs(new HttpStatusError(503, "unavailable", "30"))).toBe(0);
    expect(searchCooldownMs(new Error("network offline"))).toBe(0);
  });
});
