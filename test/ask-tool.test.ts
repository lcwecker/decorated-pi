/**
 * ask tool — the wizard path.
 *
 * The tool answers through the terminal UI only, so this covers the contract
 * that matters: the wizard opens, answers come back shaped, a dismissed wizard
 * is reported, a session without a UI is refused, and a choice question with no
 * options never reaches the wizard.
 */

import { describe, it, expect, vi } from "vitest";
import { Value } from "typebox/value";
import { formatAnswers, inferredTypeNote, normalizeQuestions, prepareAskArguments, registerAskTool } from "../tools/ask/index.js";

const single = { id: "q1", type: "single" as const, question: "Which environment?", options: ["staging", "prod"] };
const multi = { id: "q2", type: "multi" as const, question: "Which checks?", options: ["lint", "tests", "types"] };
const text = { id: "q3", type: "text" as const, question: "What should the module be called?" };

function captureTool(): any {
  let tool: any;
  registerAskTool({ registerTool: (t: any) => { tool = t; } } as any);
  return tool;
}

// No default: an explicit `undefined` has to reach the tool, and a default
// parameter would swallow it.
function meCtx(answers: any) {
  return {
    hasUI: true,
    mode: "tui",
    cwd: "/tmp/project",
    ui: { custom: vi.fn(async () => answers) },
  } as any;
}

function headlessCtx() {
  return { hasUI: false, mode: "print", cwd: "/tmp/project", ui: { custom: vi.fn() } } as any;
}

describe("ask tool — wizard path", () => {
  it("opens the wizard and returns the answers without touching the network", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const ctx = meCtx([{ id: "q1", value: "staging" }]);
      const result = await captureTool().execute("1", { questions: [single] }, undefined, undefined, ctx);

      expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(result.content[0].text).toBe("Which environment?: staging");
      expect(result.details).toEqual({ ok: true, answers: [{ id: "q1", value: "staging" }] });
      expect(result.structuredContent).toEqual({ ok: true, answers: [{ id: "q1", value: "staging" }], cancelled: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports blocked program status while the wizard waits", async () => {
    const ctx = meCtx([{ id: "q1", value: "staging" }]);
    await captureTool().execute("1", { questions: [single] }, undefined, undefined, ctx);

    // The message stays generic: status reports never carry prompts.
    expect(ctx.ui.custom.mock.calls[0][1]).toEqual({
      blocked: { kind: "question", message: "Waiting for answers" },
    });
  });

  it("joins a multi-choice answer into one line", async () => {
    const ctx = meCtx([{ id: "q2", value: ["lint", "tests"] }]);
    const result = await captureTool().execute("1", { questions: [multi] }, undefined, undefined, ctx);

    expect(result.content[0].text).toBe("Which checks?: lint, tests");
  });

  it("reports a dismissed wizard instead of inventing an answer", async () => {
    const ctx = meCtx(undefined);
    const result = await captureTool().execute("1", { questions: [single] }, undefined, undefined, ctx);

    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain("cancelled");
    expect(result.details).toEqual({ ok: true, cancelled: true, answers: [] });
    expect(result.structuredContent).toEqual({ ok: true, answers: [], cancelled: true });
  });

  it("refuses to run without a UI", async () => {
    const ctx = headlessCtx();
    const result = await captureTool().execute("1", { questions: [single] }, undefined, undefined, ctx);

    expect(ctx.ui.custom).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("interactive UI");
  });

  it("accepts a question that omits type and treats its options as one choice", async () => {
    const tool = captureTool();
    const raw = { id: "q1", question: "Which environment?", options: ["staging", "prod"] };
    expect(Value.Check(tool.parameters, { questions: [raw] })).toBe(true);

    const ctx = meCtx([{ id: "q1", value: "prod" }]);
    const result = await tool.execute("1", { questions: [raw] }, undefined, undefined, ctx);

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Which environment?: prod");
    expect(result.content[0].text).toContain('Note: no `type` given; q1 read as one choice');
  });

  it("accepts a question that omits both type and options as free text", async () => {
    const tool = captureTool();
    const raw = { id: "q1", question: "What should the module be called?" };
    expect(Value.Check(tool.parameters, { questions: [raw] })).toBe(true);

    const ctx = meCtx([{ id: "q1", value: "nvr-stream" }]);
    const result = await tool.execute("1", { questions: [raw] }, undefined, undefined, ctx);

    expect(result.content[0].text).toContain("What should the module be called?: nvr-stream");
    // Free text accepts every answer an option list would have offered, so the
    // inference is not reported.
    expect(result.content[0].text).not.toContain("Note:");
  });

  it("accepts a null type, which a model sends for an optional field", async () => {
    const tool = captureTool();
    const raw = { id: "q1", question: "Which environment?", type: null, options: ["staging", "prod"] };
    expect(Value.Check(tool.parameters, { questions: [raw] })).toBe(true);

    const ctx = meCtx([{ id: "q1", value: "staging" }]);
    const result = await tool.execute("1", { questions: [raw] }, undefined, undefined, ctx);

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Which environment?: staging");
    // null reads like an omitted type, so it is inferred and reported the same way.
    expect(result.content[0].text).toContain('Note: no `type` given; q1 read as one choice');
  });

  it("names the received fields when a choice question lacks options", async () => {
    const ctx = meCtx([]);
    const raw = { id: "q1", type: "single", question: "Which one?", optionsChoice: "x" };
    const result = await captureTool().execute("1", { questions: [raw] }, undefined, undefined, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Received fields: id, type, question, optionsChoice");
    expect(result.details).toEqual({
      ok: false,
      answers: [],
      cancelled: false,
      error: { kind: "missing_options", questionId: "q1", receivedFields: "id, type, question, optionsChoice" },
    });
    expect(result.structuredContent).toEqual({ ok: false, answers: [], cancelled: false });
  });

  it("repairs an aliased options field through the full prepare→validate→execute path", async () => {
    // The missing_options case above calls execute directly, bypassing
    // prepareArguments. Through the real pipeline pi runs prepareArguments
    // before validation, so the aliased field is repaired first and the
    // wizard opens instead of erroring.
    const tool = captureTool();
    const raw = { id: "q1", type: "single", question: "Pick?", optionsChoice: ["a", "b"] };
    const prepared = tool.prepareArguments({ questions: [raw] });
    expect(Value.Check(tool.parameters, prepared)).toBe(true);

    const ctx = meCtx([{ id: "q1", value: "a" }]);
    const result = await tool.execute("1", prepared, undefined, undefined, ctx);
    expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ ok: true, answers: [{ id: "q1", value: "a" }], cancelled: false });
    expect(Value.Check(tool.outputSchema, result.structuredContent)).toBe(true);
  });

  it("rejects a choice question with no options before opening the wizard", async () => {
    const ctx = meCtx([]);
    const noOptions = { id: "q1", type: "single", question: "Which one?" };
    const result = await captureTool().execute("1", { questions: [noOptions] }, undefined, undefined, ctx);

    expect(ctx.ui.custom).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("requires at least one option");
  });
});

describe("prepareAskArguments", () => {
  it("maps aliased options fields onto options", () => {
    const out = prepareAskArguments({ questions: [{ id: "q1", type: "single", question: "Pick?", optionsChoice: ["a", "b"] }] });
    expect(out.questions[0].options).toEqual(["a", "b"]);
    expect(out.questions[0].optionsChoice).toBeUndefined();
  });

  it("wraps a lone string options value and flattens {id,text} objects", () => {
    const lone = prepareAskArguments({ questions: [{ id: "q1", question: "Pick?", options: "only" }] });
    expect(lone.questions[0].options).toEqual(["only"]);
    const objs = prepareAskArguments({ questions: [{ id: "q1", question: "Pick?", options: [{ id: "a", text: "Alpha" }, "beta"] }] });
    expect(objs.questions[0].options).toEqual(["Alpha", "beta"]);
  });

  it("leaves unknown fields for the closed schema to name", () => {
    const out = prepareAskArguments({ questions: [{ id: "q1", question: "Pick?", bogus: 1 }] });
    expect(out.questions[0].bogus).toBe(1);
  });
});

describe("ask schema", () => {
  it("closes both objects so a misnamed field fails validation", () => {
    const tool = captureTool();
    expect(Value.Check(tool.parameters, { questions: [{ id: "q1", type: "single", question: "Pick?", options: ["a"] }] })).toBe(true);
    expect(Value.Check(tool.parameters, { questions: [{ id: "q1", type: "single", question: "Pick?", optionsChoice: ["a"] }] })).toBe(false);
    expect(Value.Check(tool.parameters, { questions: [{ id: "q1", question: "Pick?" }], extra: 1 })).toBe(false);
    // After repair the aliased shape validates.
    const repaired = prepareAskArguments({ questions: [{ id: "q1", type: "single", question: "Pick?", optionsChoice: ["a"] }] });
    expect(Value.Check(tool.parameters, repaired)).toBe(true);
  });

  it("declares an outputSchema", () => {
    const tool = captureTool();
    expect(tool.outputSchema).toBeDefined();
    expect(tool.outputSchema.properties.ok.type).toBe("boolean");
    expect(tool.outputSchema.properties.cancelled.type).toBe("boolean");
  });
});

describe("normalizeQuestions", () => {
  it("keeps an explicit type and fills in what the model left out", () => {
    const [a, b, c, d] = normalizeQuestions([
      { id: "a", type: "multi", question: "Which checks?", options: ["lint"] },
      { id: "b", question: "Which environment?", options: ["staging", "prod"], default: "staging" },
      { id: "c", question: "Notes?" },
      { id: "d", question: "Anything else?", options: [] },
    ]);

    expect([a.type, b.type, c.type, d.type]).toEqual(["multi", "single", "text", "text"]);
    expect(b).toEqual({ id: "b", question: "Which environment?", options: ["staging", "prod"], default: "staging", type: "single" });
    expect(c).toEqual({ id: "c", question: "Notes?", type: "text" });
    expect(d.options).toEqual([]);
  });

  it("resolves a null type the same way as an omitted one", () => {
    const [a, b] = normalizeQuestions([
      { id: "a", type: null, question: "Which environment?", options: ["staging", "prod"] },
      { id: "b", type: null, question: "Notes?" },
    ]);

    expect([a.type, b.type]).toEqual(["single", "text"]);
  });
});

describe("inferredTypeNote", () => {
  it("stays silent when every question carried a type", () => {
    expect(inferredTypeNote([single], [])).toBe("");
  });

  it("names the questions whose options were read as one choice", () => {
    const inferred = { id: "q4", type: "single" as const, question: "Which scope?", options: ["local", "remote"] };
    const note = inferredTypeNote([single, inferred], ["q4"]);

    expect(note).toContain("q4 read as one choice");
    expect(note).not.toContain("q1");
    // The only action that matters: a multi selection needs its own type.
    expect(note).toContain('Send "multi"');
  });

  it("stays silent for a question read as free text", () => {
    expect(inferredTypeNote([text], ["q3"])).toBe("");
  });

  it("renders nothing when no id matches a question", () => {
    expect(inferredTypeNote([single], ["gone"])).toBe("");
  });
});

describe("formatAnswers", () => {
  it("keeps the question order and skips anything unanswered", () => {
    const out = formatAnswers([single, text, multi], [
      { id: "q1", value: "prod" },
      { id: "q3", value: "nvr-stream" },
    ]);

    expect(out).toBe("Which environment?: prod\nWhat should the module be called?: nvr-stream");
  });
});
