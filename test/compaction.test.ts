import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  compactionModule,
  resetAwaitingResume,
  MAX_CONSECUTIVE_RESUMES,
  RESUME_CUSTOM_TYPE,
} from "../hooks/compaction.js";

vi.mock("../settings.js", () => ({
  getCompactModelKey: vi.fn(() => "review/compact-model"),
  parseModelKey: (key: string) => {
    const [provider, modelId] = key.split("/");
    return provider && modelId ? { provider, modelId } : null;
  },
}));

function makePreparation(overrides: Record<string, any> = {}) {
  return {
    firstKeptEntryId: "entry-1",
    messagesToSummarize: [{ role: "assistant" as const, content: [{ type: "text", text: "old work" }], timestamp: 1 }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 1200,
    previousSummary: "Earlier context.",
    fileOps: {
      read: new Set(["src/a.ts", "src/b.ts"]),
      written: new Set(["src/b.ts"]),
      edited: new Set([]),
    },
    settings: { reserveTokens: 20000 },
    ...overrides,
  };
}

function makeEvent(prepOverrides: Record<string, any> = {}, overrides: Record<string, any> = {}) {
  return {
    preparation: makePreparation(prepOverrides),
    branchEntries: [],
    customInstructions: "focus on security",
    signal: undefined,
    ...overrides,
  };
}

function makeCtx(modelOverrides: Record<string, unknown> = {}, completeImpl?: any) {
  return {
    cwd: "/project",
    hasUI: false,
    modelRegistry: {
      find: () => ({ id: "compact-model", maxTokens: 8192, ...modelOverrides }),
      complete: completeImpl ?? (async (_model: any, _context: any, _options: any) => ({
        content: [{ type: "text", text: "the summary" }],
        usage: { input: 10, output: 5 },
      })),
    },
  };
}

describe("compaction session_before_compact", () => {
  it("summarizes through the model runtime and returns a CompactionResult", async () => {
    const handler = compactionModule.hooks.session_before_compact![0] as any;
    let captured: any;
    const ctx = makeCtx({}, async (model: any, context: any, options: any) => {
      captured = { model, context, options };
      return { content: [{ type: "text", text: "the summary" }], usage: { input: 10, output: 5 } };
    });
    const event = makeEvent();

    const result = await handler(event, ctx);

    expect(captured.model.id).toBe("compact-model");
    expect(captured.context.messages[0].role).toBe("user");
    expect(captured.context.messages[0].content[0].text).toContain("Earlier context.");
    expect(captured.context.messages[0].content[0].text).toContain("focus on security");
    expect(captured.context.messages[0].content[0].text).toContain("old work");
    // The model's own output limit applies; pi-ai reduces it when input and
    // output have to fit the context window. `reserveTokens` only decides when
    // compaction starts (pi 1.4).
    expect(captured.options.maxTokens).toBeUndefined();
    expect(captured.options.cacheRetention).toBe("none");
    expect(typeof captured.options.sessionId).toBe("string");
    expect(captured.options.sessionId).not.toHaveLength(0);
    expect(result).toEqual({
      compaction: {
        summary: "the summary\n\n<read-files>\nsrc/a.ts\n</read-files>\n\n<modified-files>\nsrc/b.ts\n</modified-files>",
        firstKeptEntryId: "entry-1",
        tokensBefore: 1200,
        usage: { input: 10, output: 5 },
        details: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
      },
    });
  });

  it("does not derive an output cap from reserveTokens", async () => {
    const handler = compactionModule.hooks.session_before_compact![0] as any;
    let captured: any;
    const ctx = makeCtx({ maxTokens: 0 }, async (_model: any, _context: any, options: any) => {
      captured = options;
      return { content: [{ type: "text", text: "s" }] };
    });
    await handler(makeEvent(), ctx);
    // 0.8 * reserveTokens(20000) used to become the cap here.
    expect(captured.maxTokens).toBeUndefined();
  });

  it("skips the file-operation section when no files were touched", async () => {
    const handler = compactionModule.hooks.session_before_compact![0] as any;
    let captured: any;
    const ctx = makeCtx({}, async (_model: any, context: any, options: any) => {
      captured = { context, options };
      return { content: [{ type: "text", text: "the summary" }] };
    });
    const event = makeEvent({ fileOps: { read: new Set(), written: new Set(), edited: new Set() } });
    const result = await handler(event, ctx);
    expect(result.compaction.summary).toBe("the summary");
    expect(result.compaction.details).toEqual({ readFiles: [], modifiedFiles: [] });
  });

  it("falls through to default compaction when complete throws", async () => {
    const handler = compactionModule.hooks.session_before_compact![0] as any;
    const ctx = makeCtx({}, async () => { throw new Error("boom"); });
    const result = await handler(makeEvent(), ctx);
    expect(result).toBeUndefined();
  });

  it("returns undefined for an empty summary", async () => {
    const handler = compactionModule.hooks.session_before_compact![0] as any;
    const ctx = makeCtx({}, async () => ({ content: [] }));
    expect(await handler(makeEvent(), ctx)).toBeUndefined();
  });

  it("falls through when no compact model is configured", async () => {
    const { getCompactModelKey } = await import("../settings.js");
    vi.mocked(getCompactModelKey).mockReturnValueOnce("");
    const handler = compactionModule.hooks.session_before_compact![0] as any;
    const ctx = {
      hasUI: false,
      modelRegistry: { find: () => undefined, complete: async () => { throw new Error("must not be called"); } },
    };
    expect(await handler(makeEvent(), ctx)).toBeUndefined();
  });
});

describe("compaction file lists", () => {
  const compact = compactionModule.hooks.session_before_compact![0] as any;
  const patch = (id: string, path: string) => ({ type: "toolCall", name: "patch", id, arguments: { path } });
  const result = (toolName: string, toolCallId: string, extra = {}) => ({
    role: "toolResult", toolName, toolCallId, content: [], isError: false, ...extra,
  });

  it("counts applied patches and the files actually written by a multi-file rename", async () => {
    const event = makeEvent({
      messagesToSummarize: [
        { role: "assistant", content: [patch("p1", "src/a.ts"), patch("p2", "failed.ts"), patch("p3", "pending.ts")] },
        result("patch", "p2", { isError: true }),
        result("patch", "p1"),
      ],
      isSplitTurn: true,
      turnPrefixMessages: [
        result("lsp_rename", "r1", {
          details: { ok: true, changes: [{ file: "/project/src/a.ts" }, { file: "c.ts" }, { file: "c.ts" }] },
        }),
        result("lsp_rename", "r2", { details: { preview: true, changes: [{ file: "preview.ts" }] } }),
        result("lsp_rename", "r3", { details: { ok: false, changes: [{ file: "partial.ts" }] } }),
        result("lsp_rename", "r4", { details: { ok: true, changes: [] } }),
      ],
    });
    const { compaction } = await compact(event, makeCtx());
    expect(compaction.details).toEqual({
      readFiles: [],
      modifiedFiles: ["c.ts", "partial.ts", "src/a.ts", "src/b.ts"],
    });
    expect(compaction.summary).toBe("the summary\n\n<modified-files>\nc.ts\npartial.ts\nsrc/a.ts\nsrc/b.ts\n</modified-files>");
  });

  it("keeps nested writes with the summarized parent, even when pi omits arguments", async () => {
    const branchEntries: unknown[] = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => branchEntries.push({ type: "custom", customType, data }),
    };
    const record = (parentToolCallId: string, toolName: string, input: unknown, details?: unknown) =>
      compactionModule.hooks.tool_result![0]({ parentToolCallId, toolName, input, details }, makeCtx() as any, pi as any);
    record("script", "patch", { path: "big.ts" });
    record("script", "lsp_rename", { path: "target.ts" }, { changes: [{ file: "one.ts" }, { file: "two.ts" }] });
    record("script", "lsp_rename", { preview: true }, { preview: true, changes: [{ file: "preview.ts" }] });
    record("kept", "patch", { path: "recent.ts" });
    const event = makeEvent({
      messagesToSummarize: [result("codemode", "script", {
        isError: true, // the script failed after writing some files
        nestedCalls: { complete: false, calls: [
          { name: "patch", status: "ok", argumentsBytes: 10000 },
          { name: "patch", status: "ok", arguments: { path: "older.ts" } },
          { name: "patch", status: "error", arguments: { path: "failed.ts" } },
          { name: "patch", status: "unfinished", arguments: { path: "pending.ts" } },
        ] },
      })],
    }, { branchEntries });
    const { compaction } = await compact(event, makeCtx());
    expect(compaction.details.modifiedFiles).toEqual(["big.ts", "older.ts", "one.ts", "src/b.ts", "two.ts"]);
  });

  it("records nested reads, writes, and edits, and matches deeper nested ids to the root call", async () => {
    const branchEntries: unknown[] = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => branchEntries.push({ type: "custom", customType, data }),
    };
    const record = (parentToolCallId: string, toolName: string, input: unknown, details?: unknown, isError = false) =>
      compactionModule.hooks.tool_result![0](
        { parentToolCallId, toolName, input, details, isError },
        makeCtx() as any,
        pi as any,
      );
    record("script", "read", { path: "seen.ts" });
    record("script/1", "read", { path: "deep-read.ts" });
    record("script", "write", { path: "written.ts", content: "x".repeat(10000) });
    record("script/1/2", "edit", { path: "edited.ts", oldText: "a", newText: "b" });
    record("script", "write", { path: "failed-write.ts" }, undefined, true);
    const event = makeEvent({
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      messagesToSummarize: [result("codemode", "script", {
        nestedCalls: { complete: false, calls: [
          { name: "read", status: "ok", argumentsBytes: 9000 },
          { name: "write", status: "ok", argumentsBytes: 12000 },
          { name: "read", status: "ok", arguments: { path: "small-read.ts" } },
          { name: "write", status: "ok", arguments: { path: "small-write.ts" } },
          { name: "edit", status: "ok", arguments: { path: "small-edit.ts" } },
        ] },
      })],
    }, { branchEntries });
    const { compaction } = await compact(event, makeCtx());
    expect(compaction.details).toEqual({
      readFiles: ["deep-read.ts", "seen.ts", "small-read.ts"],
      modifiedFiles: ["edited.ts", "small-edit.ts", "small-write.ts", "written.ts"],
    });
  });

  it("carries the last custom lists into a subsequent custom or native compaction", async () => {
    const { getCompactModelKey } = await import("../settings.js");
    const next = () => makeEvent({
      isSplitTurn: true,
      turnPrefixMessages: [{ role: "assistant", content: [patch("p", "prior.ts")] }, result("patch", "p")],
    }, { branchEntries: [
      { type: "compaction", fromHook: true, details: { readFiles: [], modifiedFiles: ["obsolete.ts"] } },
      { type: "compaction", fromHook: true, details: { readFiles: ["prior.ts", "read.ts"], modifiedFiles: ["src/a.ts"] } },
    ] });
    const { compaction } = await compact(next(), makeCtx());
    expect(compaction.details).toEqual({
      readFiles: ["read.ts"],
      modifiedFiles: ["prior.ts", "src/a.ts", "src/b.ts"],
    });

    vi.mocked(getCompactModelKey).mockReturnValueOnce("");
    const event = next();
    expect(await compact(event, makeCtx())).toBeUndefined();
    expect(event.preparation.fileOps.edited).toEqual(new Set(["src/a.ts", "prior.ts"]));
    expect(event.preparation.fileOps.read.has("read.ts")).toBe(true);
  });
});

// ─── Auto-resume ──────────────────────────────────────────────────────────
//
// Pi continues on its own after overflow recovery and after a threshold
// compaction that lands mid-run. The settle boundary covers the remaining
// case: an auto-compaction that finished the run.

function makeResumeCtx(sessionId = "session-a") {
  return { sessionManager: { getSessionId: () => sessionId } };
}

const autoResume = {
  input: (ctx: any = makeResumeCtx()) => (compactionModule.hooks.input![0] as any)({}, ctx, {}),
  agentStart: (ctx: any = makeResumeCtx()) => (compactionModule.hooks.agent_start![0] as any)({}, ctx, {}),
  assistantMessageEnd: (ctx: any = makeResumeCtx()) =>
    (compactionModule.hooks.message_end![0] as any)({ message: { role: "assistant" } }, ctx, {}),
  compacted: (reason: string, willRetry = false, ctx: any = makeResumeCtx()) =>
    (compactionModule.hooks.session_compact![0] as any)({ reason, willRetry }, ctx, {}),
  settle: (overrides: Record<string, any> = {}, ctx: any = makeResumeCtx()) =>
    (compactionModule.hooks.agent_before_settle![0] as any)(
      { outcome: "completed", entries: [], continue: false, ...overrides },
      ctx,
      {},
    ),
};

describe("compaction auto-resume", () => {
  beforeEach(() => {
    resetAwaitingResume();
  });

  it("resumes once after an auto-compaction that ended the run", async () => {
    await autoResume.compacted("threshold");

    const result = await autoResume.settle();

    expect(result.continue).toBe(true);
    expect(result.entries).toEqual([
      {
        type: "custom_message",
        customType: RESUME_CUSTOM_TYPE,
        content: expect.stringContaining("auto-compacted"),
        display: false,
      },
    ]);
    // Consumed: the next settle boundary must stay quiet.
    expect(await autoResume.settle()).toBeUndefined();
  });

  it("never resumes after a manual /compact", async () => {
    await autoResume.compacted("manual");
    expect(await autoResume.settle()).toBeUndefined();
  });

  it("stays quiet when pi retries the aborted turn itself", async () => {
    // Overflow recovery with willRetry: pi calls agent.continue(), so a resume
    // of ours would add a second turn.
    await autoResume.compacted("overflow", true);
    expect(await autoResume.settle()).toBeUndefined();
  });

  it("stays quiet once pi's own overflow retry starts a run", async () => {
    await autoResume.compacted("overflow");
    await autoResume.agentStart();
    expect(await autoResume.settle()).toBeUndefined();
  });

  it("stays quiet when a mid-run compaction is followed by an assistant message", async () => {
    await autoResume.compacted("threshold");
    await autoResume.assistantMessageEnd();
    expect(await autoResume.settle()).toBeUndefined();
  });

  it("leaves errored and aborted runs to pi", async () => {
    await autoResume.compacted("threshold");
    expect(await autoResume.settle({ outcome: "error" })).toBeUndefined();

    await autoResume.compacted("threshold");
    expect(await autoResume.settle({ outcome: "aborted" })).toBeUndefined();

    // Both settles consumed the request, so a following completed run is not
    // resumed out of a stale pending flag.
    expect(await autoResume.settle()).toBeUndefined();
  });

  it("caps back-to-back resumes until the user submits input again", async () => {
    for (let i = 0; i < MAX_CONSECUTIVE_RESUMES; i++) {
      await autoResume.compacted("threshold");
      expect((await autoResume.settle()).continue).toBe(true);
    }

    await autoResume.compacted("threshold");
    expect(await autoResume.settle()).toBeUndefined();

    // A user turn starts a fresh budget.
    await autoResume.input();
    await autoResume.compacted("threshold");
    expect((await autoResume.settle()).continue).toBe(true);
  });

  it("keeps resume state per session", async () => {
    const a = makeResumeCtx("session-a");
    const b = makeResumeCtx("session-b");

    await autoResume.compacted("threshold", false, a);
    // Session B finishing a run must not consume session A's resume.
    await autoResume.agentStart(b);
    await autoResume.settle({}, b);

    expect((await autoResume.settle({}, a)).continue).toBe(true);
  });

  it("appends its entry to entries proposed by other handlers", async () => {
    await autoResume.compacted("threshold");
    const proposed = [{ type: "custom", customType: "other", data: { a: 1 } }];

    const result = await autoResume.settle({ entries: proposed, continue: true });

    expect(result.entries[0]).toEqual(proposed[0]);
    expect(result.entries).toHaveLength(2);
    expect(result.continue).toBe(true);
  });

  it("proposes nothing when it has no resume to make", async () => {
    const proposed = [{ type: "custom", customType: "other", data: { a: 1 } }];
    expect(await autoResume.settle({ entries: proposed, continue: true })).toBeUndefined();
  });

  it("message_end leaves the message untouched for later handlers", async () => {
    const handler = compactionModule.hooks.message_end![0] as any;
    expect(await handler({ message: { role: "assistant" } }, makeResumeCtx(), {})).toBeUndefined();
  });
});
