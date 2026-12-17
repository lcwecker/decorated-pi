/**
 * PDF core — the two reads and the pieces around them: which models may take a
 * document, how a page window is clamped, and what a provider refusal carries.
 *
 * The local extraction itself is covered by test/pdf-extract.test.ts; the tool
 * surface by test/pdf-tool.test.ts.
 */

import { describe, it, expect, vi } from "vitest";
import { getResolvedPDFJS } from "unpdf";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  __pdfCoreTest,
  analyzePdfWithModel,
  extractPdf,
} from "../tools/pdf/core.js";
import { extractPdfLocally } from "../tools/pdf/extract.js";
import { buildScannedPdf, buildTextPdf } from "./pdf-fixture.js";
import { agentDir } from "./agent-dir.js";

const {
  expandHome,
  isPdfFile,
  supportsPdfDocument,
  parsePageRange,
  invalidPagesMessage,
  formatFileSize,
  windowFor,
  localHeader,
} = __pdfCoreTest;

function writePdf(name: string, body: Buffer): string {
  const file = path.join(agentDir(), name);
  fs.writeFileSync(file, body);
  return file;
}

/** A runtime stub — the real auth resolution is pi's, so the tests only assert
 *  what the module asks it for. */
function runtimeStub(overrides: Record<string, unknown> = {}): any {
  return {
    complete: vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "Extracted PDF contents: Chapter 1" }],
    }),
    getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: "mock-key" }),
    ...overrides,
  };
}

const anthropicModel = {
  provider: "anthropic",
  id: "claude-3-7-sonnet",
  api: "anthropic-messages",
  input: ["text", "image"],
} as any;

const googleModel = {
  id: "gemini-3-pro",
  provider: "google",
  api: "google-generative-ai",
  input: ["text", "image"],
} as any;

const gatewayModel = {
  id: "gemini-3.8-flash-high",
  provider: "gemini-ops",
  api: "openai-completions",
  input: ["text", "image"],
} as any;

const textOnlyModel = {
  provider: "local",
  id: "text-embed",
  api: "openai-completions",
  input: ["text"],
} as any;

describe("pdf core helpers", () => {
  it("expands ~ to the home directory", () => {
    expect(expandHome("~")).toBe(require("node:os").homedir());
    expect(expandHome("~/a/b.pdf")).toBe(path.join(require("node:os").homedir(), "a/b.pdf"));
    expect(expandHome("/abs/a.pdf")).toBe("/abs/a.pdf");
  });

  it("identifies pdf files by their magic header", () => {
    expect(isPdfFile(writePdf("good.pdf", buildTextPdf(1)))).toBe(true);

    const txt = path.join(agentDir(), "test.txt");
    fs.writeFileSync(txt, "hello world");
    expect(isPdfFile(txt)).toBe(false);

    expect(isPdfFile(writePdf("fake.pdf", Buffer.from("not a pdf")))).toBe(false);
  });

  it("parses the documented page formats", () => {
    expect(parsePageRange("1-5")).toEqual({ start: 1, end: 5 });
    expect(parsePageRange("3")).toEqual({ start: 3, end: 3 });
    expect(parsePageRange("10-20")).toEqual({ start: 10, end: 20 });
    expect(parsePageRange(" 1 - 5 ")).toEqual({ start: 1, end: 5 });
    expect(parsePageRange(3)).toEqual({ start: 3, end: 3 });
  });

  it("rejects anything else", () => {
    for (const value of ["abc", "", "0", "5-3", "1-", "0-2", 1.5, 0, null, undefined, ["1"]]) {
      expect(parsePageRange(value)).toBeUndefined();
    }
  });

  it("prints the hint Claude Code's validator prints", () => {
    expect(invalidPagesMessage("")).toBe('Invalid pages parameter: "". Use formats like "1-5", "3", or "10-20". Pages are 1-indexed.');
  });

  it("clamps a window to the document and to the per-call cap", () => {
    expect(windowFor({ start: 1, end: 30 }, 42)).toEqual({ start: 1, end: 20 });
    expect(windowFor({ start: 11, end: 15 }, 42)).toEqual({ start: 11, end: 15 });
    expect(windowFor({ start: 40, end: 60 }, 42)).toEqual({ start: 40, end: 42 });
    expect(windowFor({ start: 1, end: 30 }, 42, 5)).toEqual({ start: 1, end: 5 });
    expect(() => windowFor({ start: 50, end: 60 }, 42)).toThrow(/starts past the last page/);
  });

  it("formats a file size", () => {
    expect(formatFileSize(900)).toBe("1 KB");
    expect(formatFileSize(130 * 1024)).toBe("130 KB");
    expect(formatFileSize(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });
});

describe("pdf document capability", () => {
  it("accepts only the APIs whose converter carries a file", () => {
    expect(supportsPdfDocument(anthropicModel)).toBe(true);
    expect(supportsPdfDocument(googleModel)).toBe(true);
    // An OpenAI-compatible gateway reaches the provider as an image_url data
    // URL, where application/pdf is rejected — and Chat Completions has no file
    // field at all.
    expect(supportsPdfDocument(gatewayModel)).toBe(false);
    expect(supportsPdfDocument(textOnlyModel)).toBe(false);
    // A model that declares no image input cannot take a document either.
    expect(supportsPdfDocument({ ...anthropicModel, input: ["text"] })).toBe(true);
    expect(supportsPdfDocument({ ...googleModel, input: ["text"] })).toBe(false);
  });
});

describe("analyzePdfWithModel", () => {
  it("refuses a model whose API cannot carry the document", async () => {
    const runtime = runtimeStub();
    await expect(analyzePdfWithModel(gatewayModel, Buffer.from("%PDF-1.4"), runtime))
      .rejects.toThrow(/cannot carry a PDF document; read the file locally instead/);
    expect(runtime.complete).not.toHaveBeenCalled();
  });

  it("sends the pdf through the runtime as an application/pdf content block", async () => {
    const runtime = runtimeStub();
    const analysis = await analyzePdfWithModel(googleModel, Buffer.from("%PDF-1.4 pdf bytes"), runtime);

    expect(analysis).toBe("Extracted PDF contents: Chapter 1");
    const [calledModel, context, options] = runtime.complete.mock.calls[0];
    expect(calledModel).toBe(googleModel);
    expect(options.maxTokens).toBe(16_384);
    expect(context.messages[0].content[1]).toEqual({
      type: "image",
      data: Buffer.from("%PDF-1.4 pdf bytes").toString("base64"),
      mimeType: "application/pdf",
    });
    // The runtime owns credentials — the module never resolves a key itself.
    expect(runtime.getApiKeyAndHeaders).not.toHaveBeenCalled();
  });

  it("places the prompt before the document block", async () => {
    const runtime = runtimeStub();
    await analyzePdfWithModel(googleModel, Buffer.from("%PDF-1.4"), runtime, "Summarize this.");

    const content = runtime.complete.mock.calls[0][1].messages[0].content;
    expect(content[0]).toEqual({ type: "text", text: "Summarize this." });
    expect(content[1].type).toBe("image");
  });

  it("returns a placeholder when the model answers with no text", async () => {
    const runtime = runtimeStub({
      complete: vi.fn().mockResolvedValue({ content: [{ type: "thinking", text: "hmm" }] }),
    });
    await expect(analyzePdfWithModel(googleModel, Buffer.from("%PDF-1.4"), runtime))
      .resolves.toBe("No text extracted from PDF.");
  });

  it("reports a truncated answer instead of an empty extraction", async () => {
    const runtime = runtimeStub({
      complete: vi.fn().mockResolvedValue({ content: [], stopReason: "length" }),
    });
    await expect(analyzePdfWithModel(googleModel, Buffer.from("%PDF-1.4"), runtime))
      .rejects.toThrow(/hit the 16384-token output cap before it finished; read a smaller page range/);
  });

  it("surfaces a provider failure instead of reporting an empty extraction", async () => {
    const runtime = runtimeStub({
      complete: vi.fn().mockResolvedValue({
        content: [],
        stopReason: "error",
        errorMessage: "unsupported image: application/pdf",
      }),
    });
    await expect(analyzePdfWithModel(googleModel, Buffer.from("%PDF-1.4"), runtime)).rejects.toThrow(
      /PDF analysis with 'google\/gemini-3-pro' failed \(error\): unsupported image: application\/pdf/,
    );
  });

  it("surfaces an aborted completion", async () => {
    const runtime = runtimeStub({
      complete: vi.fn().mockResolvedValue({ content: [], stopReason: "aborted" }),
    });
    await expect(analyzePdfWithModel(googleModel, Buffer.from("%PDF-1.4"), runtime))
      .rejects.toThrow(/failed \(aborted\): the provider returned no error message/);
  });

  it("sends anthropic a native document block with runtime-resolved credentials", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: "Claude read the PDF" }] }),
    });
    globalThis.fetch = fetchMock as any;

    try {
      const runtime = runtimeStub({
        getApiKeyAndHeaders: vi.fn().mockResolvedValue({
          ok: true,
          apiKey: "sk-ant-key",
          baseUrl: "https://gateway.example/anthropic/",
          headers: { "x-gateway-token": "gw", "x-drop-me": null },
        }),
      });

      const analysis = await analyzePdfWithModel(anthropicModel, Buffer.from("%PDF-1.7 doc"), runtime, "Read it.");

      expect(analysis).toBe("Claude read the PDF");
      expect(runtime.getApiKeyAndHeaders).toHaveBeenCalledWith(anthropicModel);
      expect(runtime.complete).not.toHaveBeenCalled();

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://gateway.example/anthropic/v1/messages");
      expect(init.headers["x-api-key"]).toBe("sk-ant-key");
      expect(init.headers["x-gateway-token"]).toBe("gw");
      expect(init.headers["anthropic-version"]).toBe("2023-06-01");
      expect(Object.keys(init.headers)).not.toContain("x-drop-me");

      const body = JSON.parse(init.body);
      expect(body.model).toBe("claude-3-7-sonnet");
      expect(body.messages[0].content[0]).toEqual({
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: Buffer.from("%PDF-1.7 doc").toString("base64") },
      });
      expect(body.messages[0].content[1]).toEqual({ type: "text", text: "Read it." });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reports a truncated anthropic answer", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: "half" }], stop_reason: "max_tokens" }),
    }) as any;

    try {
      const runtime = runtimeStub({
        getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: "k" }),
      });
      await expect(analyzePdfWithModel(anthropicModel, Buffer.from("%PDF-1.7"), runtime))
        .rejects.toThrow(/hit the 16384-token output cap/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("surfaces the runtime's credential error for anthropic", async () => {
    const runtime = runtimeStub({
      getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: false, error: "no api key for provider" }),
    });

    await expect(analyzePdfWithModel(anthropicModel, Buffer.from("%PDF-1.4"), runtime)).rejects.toThrow(
      /No credentials for PDF model 'anthropic\/claude-3-7-sonnet': no api key for provider/,
    );
  });
});

describe("extractPdf", () => {
  it("reads the whole document with a model that can carry it", async () => {
    const runtime = runtimeStub();
    const file = writePdf("whole.pdf", buildTextPdf(3));

    const result = await extractPdf(googleModel, file, runtime);

    expect(result.pageCount).toBe(3);
    expect(result.pdfModel).toBe("google/gemini-3-pro");
    expect(result.local).toBeUndefined();
    expect(result.text).toBe("Extracted PDF contents: Chapter 1");
    expect(runtime.complete).toHaveBeenCalledTimes(1);
    const attachment = runtime.complete.mock.calls[0][1].messages[0].content[1];
    expect(attachment.data).toBe(fs.readFileSync(file).toString("base64"));
  });

  it("reads locally when no model is configured", async () => {
    const runtime = runtimeStub();
    const file = writePdf("local.pdf", buildTextPdf(2, 1));

    const result = await extractPdf(undefined, file, runtime);

    expect(result.pdfModel).toBeUndefined();
    expect(result.local?.textPages).toBe(2);
    expect(result.text).toContain("read locally");
    expect(result.text).toContain("Page 1 line 1: hello world.");
    expect(runtime.complete).not.toHaveBeenCalled();
  });

  it("reads locally for a model whose API cannot carry a document", async () => {
    const runtime = runtimeStub();
    const file = writePdf("gateway.pdf", buildTextPdf(2, 1));

    const result = await extractPdf(gatewayModel, file, runtime);

    expect(result.pdfModel).toBeUndefined();
    expect(result.local).toBeDefined();
    expect(runtime.complete).not.toHaveBeenCalled();
  });

  it("sends only the selected pages to the model, with their original numbering", async () => {
    const runtime = runtimeStub();
    const file = writePdf("windowed.pdf", buildTextPdf(5, 1));

    const result = await extractPdf(googleModel, file, runtime, "2-3");

    expect(result).toMatchObject({ pageCount: 5, range: { start: 2, end: 3 }, pdfModel: "google/gemini-3-pro" });
    expect(result.local).toBeUndefined();
    expect(result.text).toContain("[PDF: pages 2-3 of 5]");
    expect(result.text).toContain("Extracted PDF contents: Chapter 1");
    expect(runtime.complete).toHaveBeenCalledOnce();
    const [prompt, attachment] = runtime.complete.mock.calls[0][1].messages[0].content;
    expect(prompt.text).toContain("pages 2-3 of the original 5-page document");
    expect(attachment.mimeType).toBe("application/pdf");
    // Reopen the actual outgoing bytes, so sending the whole file with a
    // page-specific prompt cannot satisfy this test.
    const sent = writePdf("sent.pdf", Buffer.from(attachment.data, "base64"));
    const slice = await extractPdfLocally(sent);
    expect(slice.pageCount).toBe(2);
    expect(slice.text).toBe("[page 1]\n\nPage 2 line 1: hello world.\n\n[page 2]\n\nPage 3 line 1: hello world.");
  });

  it("keeps the original file local when pdfjs fails to build a slice", async () => {
    const runtime = runtimeStub();
    const file = writePdf("unsliceable.pdf", buildTextPdf(3));
    // The bundled worker can resolve extractPages with null on failure.
    const pdfjs = await getResolvedPDFJS();
    const task = pdfjs.getDocument({ data: new Uint8Array(buildTextPdf(1)), verbosity: 0 });
    const prototype = Object.getPrototypeOf(await task.promise);
    await task.destroy();
    const extract = vi.spyOn(prototype, "extractPages").mockResolvedValue(null);
    try {
      await expect(extractPdf(googleModel, file, runtime, "2")).rejects.toThrow(/could not prepare/);
      expect(runtime.complete).not.toHaveBeenCalled();
    } finally {
      extract.mockRestore();
    }
  });

  it("clamps the PDF attachment before upload and reports the effective window", async () => {
    const runtime = runtimeStub();
    const file = writePdf("model-cap.pdf", buildTextPdf(26, 1));

    const result = await extractPdf(googleModel, file, runtime, "4-25");

    expect(result.range).toEqual({ start: 4, end: 23 });
    expect(result.text).toContain("pages 4-23 of 26 (requested 4-25; 20 pages per call)");
    const attachment = runtime.complete.mock.calls[0][1].messages[0].content[1];
    const slice = await extractPdfLocally(writePdf("capped.pdf", Buffer.from(attachment.data, "base64")));
    expect(slice.pageCount).toBe(20);
    expect(slice.text).toContain("Page 4 line 1");
    expect(slice.text).toContain("Page 23 line 1");
    expect(slice.text).not.toContain("Page 24 line 1");
  });

  it("limits local text to the same original pages, even beyond the first image window", async () => {
    const runtime = runtimeStub();
    const file = writePdf("local-window.pdf", buildTextPdf(25, 1));

    const result = await extractPdf(gatewayModel, file, runtime, "22-30");

    expect(result.pageCount).toBe(25);
    expect(result.range).toEqual({ start: 22, end: 25 });
    expect(result.local?.textPages).toBe(4);
    expect(result.text).toContain("text from pages 22-25 (requested 22-30");
    expect(result.text).not.toContain("Page 21 line 1");
    expect(result.text).toContain("[page 22]\n\nPage 22 line 1");
    expect(result.text).toContain("[page 25]\n\nPage 25 line 1");
    expect(runtime.complete).not.toHaveBeenCalled();

    const whole = await extractPdf(undefined, file, runtime);
    expect(whole.range).toBeUndefined();
    expect(whole.local?.imageWindow).toEqual({ start: 1, end: 20 });
    expect(whole.local?.textPages).toBe(25);
  });

  it("clamps a window to the per-call cap and says what was asked for", async () => {
    const runtime = runtimeStub();
    const file = writePdf("clamped.pdf", buildScannedPdf(25));

    const result = await extractPdf(undefined, file, runtime, "1-25");

    expect(result.local?.imageWindow).toEqual({ start: 1, end: 20 });
    expect(result.text).toContain("requested 1-25; 20 pages per call");
  });

  it("reports the provider's refusal with a smaller window inside the failed selection", async () => {
    const runtime = runtimeStub({
      complete: vi.fn().mockResolvedValue({
        content: [],
        stopReason: "error",
        errorMessage: "unsupported image: application/pdf",
      }),
    });
    const file = writePdf("refused.pdf", buildTextPdf(6));

    await expect(extractPdf(googleModel, file, runtime)).rejects.toThrow(
      /unsupported image: application\/pdf \(the document has 6 pages, .*; try a smaller window, e\.g\. pages: "1-3"\)\./,
    );
    await expect(extractPdf(googleModel, file, runtime, "3-6")).rejects.toThrow(
      /try a smaller window, e\.g\. pages: "3-4"/,
    );
  });

  it("refuses a range that starts past the end", async () => {
    const runtime = runtimeStub();
    const file = writePdf("short.pdf", buildTextPdf(2));

    await expect(extractPdf(undefined, file, runtime, "5-8")).rejects.toThrow(/starts past the last page/);
    await expect(extractPdf(googleModel, file, runtime, "5-8")).rejects.toThrow(/starts past the last page/);
    expect(runtime.complete).not.toHaveBeenCalled();
  });

  it("refuses an unparsable pages value", async () => {
    const runtime = runtimeStub();
    const file = writePdf("bad-range.pdf", buildTextPdf(1));

    await expect(extractPdf(undefined, file, runtime, "abc")).rejects.toThrow(/Invalid pages parameter/);
  });

  it("reports a cancelled read", async () => {
    const runtime = runtimeStub();
    const file = writePdf("cancelled.pdf", buildTextPdf(3));
    const controller = new AbortController();
    controller.abort();

    await expect(extractPdf(undefined, file, runtime, undefined, controller.signal))
      .rejects.toThrow(/cancelled/);
  });
});

describe("localHeader", () => {
  it("names the image window and the directory", () => {
    const header = localHeader(
      { images: [{ page: 1, index: 1, path: "/tmp/x/p001-1.jpg", width: 1, height: 1, displayWidth: 1, displayHeight: 1 }], imagesDir: "/tmp/x", imageWindow: { start: 1, end: 3 }, truncated: false, textPages: 3 },
      undefined,
      3,
    );
    expect(header).toBe("[PDF: 3 pages, read locally · 1 image from pages 1-3 in /tmp/x]");
  });

  it("reports a clamp and a truncated text read", () => {
    const header = localHeader(
      { images: [], imagesDir: "/tmp/x", imageWindow: { start: 1, end: 20 }, truncated: true, textPages: 2 },
      { start: 1, end: 30 },
      42,
    );
    expect(header).toContain("[PDF: 42 pages, read locally");
    expect(header).toContain("text from pages 1-2, truncated");
    expect(header).toContain("no images");
  });
});
