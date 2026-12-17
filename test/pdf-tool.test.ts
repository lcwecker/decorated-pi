/**
 * `read_pdf` — the tool the model calls: its declared surface, and what one call
 * does end to end with a document model, without one, and with a configured
 * model that cannot carry the file.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { registerPdfReaderTools } from "../tools/pdf/index.js";
import { extractPdfLocally, MAX_IMAGE_PAGES_PER_CALL } from "../tools/pdf/extract.js";
import { getPdfModelKey, setPdfModelKey } from "../settings.js";
import { buildPdf, buildScannedPdf, buildTextPdf } from "./pdf-fixture.js";
import { agentDir } from "./agent-dir.js";

function writePdf(name: string, body = buildTextPdf(2, 1)): string {
  const file = path.join(agentDir(), name);
  fs.writeFileSync(file, body);
  return file;
}

const documentModel = {
  id: "gemini-2.5-flash",
  provider: "google",
  api: "google-generative-ai",
  input: ["text", "image"],
} as any;

/** The shape people configure against an OpenAI-compatible gateway: images yes,
 *  PDF document no. */
const gatewayModel = {
  id: "gemini-3.8-flash-high",
  provider: "gemini-ops",
  api: "openai-completions",
  input: ["text", "image"],
} as any;

function runtimeStub(overrides: Record<string, unknown> = {}): any {
  return {
    complete: vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "Extracted PDF contents: Chapter 1" }],
    }),
    getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: "mock-key" }),
    find: vi.fn().mockReturnValue(undefined),
    ...overrides,
  };
}

/** Register the tool on a stub pi and hand back the definition it declared. */
function declaredTool(): any {
  let tool: any;
  registerPdfReaderTools({ registerTool: (definition: any) => { tool = definition; } } as any);
  return tool;
}

interface CtxOptions {
  model?: any;
  runtime?: any;
  notify?: (message: string, level?: string) => void;
}

function ctxFor(options: CtxOptions = {}) {
  // "model" in options, not a default parameter: a case that passes an explicit
  // undefined is testing the no-model path.
  const model = "model" in options ? options.model : documentModel;
  return {
    cwd: agentDir(),
    hasUI: false,
    model,
    modelRegistry: options.runtime ?? runtimeStub(),
    ui: { notify: options.notify ?? vi.fn() },
  };
}

async function readPdf(
  params: Record<string, unknown>,
  options: CtxOptions = {},
  onUpdate: ((partial: any) => void) | undefined = undefined,
) {
  const tool = declaredTool();
  return tool.execute("call-1", params, undefined, onUpdate, ctxFor(options));
}

describe("read_pdf tool declaration", () => {
  it("declares the name, the page parameter and the rules the model needs", () => {
    const tool = declaredTool();

    expect(tool.name).toBe("read_pdf");
    expect(tool.description).toContain("`read` returns their raw bytes");
    expect(tool.description).toContain("images embedded in the document are written to disk");
    expect(tool.description).toContain("The text layer is read directly");
    expect(tool.description).toContain("Pass `pages`");
    expect(tool.promptSnippet).toContain("PDF");
    // The snippet and the description carry the whole contract; a tool whose
    // rules are already in its description does not also need rules in `rules`.
    expect(tool.promptGuidelines).toBeUndefined();

    const pages = tool.parameters.properties.pages;
    expect(pages).toBeDefined();
    expect(pages.description).toContain('"1-5"');
    expect(pages.description).toContain(`At most ${MAX_IMAGE_PAGES_PER_CALL} pages`);
    expect(tool.parameters.required).toEqual(["path"]);
  });
});

describe("read_pdf without a document model", () => {
  beforeEach(() => {
    setPdfModelKey(null);
  });

  it("extracts the text locally", async () => {
    const runtime = runtimeStub();
    const result = await readPdf({ path: writePdf("text.pdf", buildTextPdf(2, 1)) }, { model: gatewayModel, runtime });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("[page 1]");
    expect(result.content[0].text).toContain("Page 1 line 1: hello world.");
    expect(result.details).toMatchObject({ pageCount: 2, local: true, images: 0 });
    expect(runtime.complete).not.toHaveBeenCalled();
  });

  it("writes the images out and lists them in the header", async () => {
    const result = await readPdf({ path: writePdf("scan.pdf", buildScannedPdf(2)) }, { model: gatewayModel });

    expect(result.isError).toBeUndefined();
    expect(result.details).toMatchObject({ pageCount: 2, local: true, images: 2 });
    expect(result.structuredContent).toMatchObject({
      ok: true,
      pageCount: 2,
      local: true,
      imagesDir: result.details.imagesDir,
    });
    expect(result.structuredContent.images).toHaveLength(2);
    expect(result.structuredContent.images[0]).toMatchObject({ page: 1, width: 400, height: 300 });
    expect(fs.existsSync(result.structuredContent.images[0].path)).toBe(true);
    expect(result.content[0].text).toContain("[no text layer in this PDF: 2 pages, the content is images]");
    expect(result.content[0].text).toContain("2 images from pages 1-2 in");
    expect(result.content[0].text).toMatch(/\[image: \/.*p001-1\.jpg \(400×300\)\]/);
    expect(fs.existsSync(result.details.imagesDir)).toBe(true);
  });

  it("reads the requested window of images", async () => {
    const result = await readPdf({ path: writePdf("window.pdf", buildScannedPdf(5)), pages: "2-3" }, { model: gatewayModel });

    expect(result.details).toMatchObject({ pageCount: 5, local: true, images: 2, pages: "2-3" });
    expect(result.structuredContent.pages).toBe("2-3");
    expect(result.content[0].text).toContain("2 images from pages 2-3");
  });

  it("ends the reported range at the last page actually read when the text cap cuts a window short", async () => {
    // Narrow glyphs keep 200 characters inside the fixture's page width.
    const dense = { lines: Array.from({ length: 60 }, () => "i".repeat(200)) };
    const file = writePdf("dense.pdf", buildPdf([{ lines: ["skip"] }, ...Array(12).fill(dense)]));
    const result = await readPdf({ path: file, pages: "2-13" }, { model: gatewayModel });

    expect(result.content[0].text).toContain("text from pages 2-11, truncated");
    expect(result.content[0].text).toContain("[truncated: the text of page 12 onward");
    expect(result.structuredContent).toMatchObject({ pageCount: 13, pages: "2-11" });
    expect(result.details.pages).toBe("2-11");
  });

  it("works when no model is available at all", async () => {
    const result = await readPdf({ path: writePdf("no-model.pdf", buildTextPdf(1, 1)) }, { model: undefined });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Page 1 line 1: hello world.");
    expect(result.details.local).toBe(true);
  });
});

describe("read_pdf with a document model", () => {
  beforeEach(() => {
    setPdfModelKey(null);
  });

  it("uses the session model when its API carries a document", async () => {
    const runtime = runtimeStub();
    const result = await readPdf({ path: writePdf("doc.pdf", buildTextPdf(2)) }, { model: documentModel, runtime });

    expect(result.isError).toBeUndefined();
    expect(result.details).toMatchObject({ pageCount: 2, pdfModel: "google/gemini-2.5-flash" });
    expect(result.details.local).toBeUndefined();
    expect(runtime.complete).toHaveBeenCalledTimes(1);
    expect(runtime.complete.mock.calls[0][1].messages[0].content[1].mimeType).toBe("application/pdf");
  });

  it("prefers the model configured through /dp-model", async () => {
    setPdfModelKey("google/gemini-2.5-flash");
    const configured = { ...documentModel, id: "gemini-9" };
    const runtime = runtimeStub({ find: vi.fn().mockReturnValue(configured) });

    const result = await readPdf({ path: writePdf("configured.pdf", buildTextPdf(1)) }, { model: gatewayModel, runtime });

    expect(result.details.pdfModel).toBe("google/gemini-9");
    expect(runtime.complete.mock.calls[0][0]).toBe(configured);
  });

  it("reports the provider's refusal with a smaller window", async () => {
    const runtime = runtimeStub({
      complete: vi.fn().mockResolvedValue({
        content: [],
        stopReason: "error",
        errorMessage: "unsupported image: application/pdf",
      }),
    });
    const result = await readPdf({ path: writePdf("refused.pdf", buildTextPdf(3)) }, { model: documentModel, runtime });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("unsupported image: application/pdf");
    expect(result.content[0].text).toContain("the document has 3 pages");
    expect(result.content[0].text).toContain('pages: "1-2"');
  });

  it("uses the configured model for a single page and keeps the scan in the sent PDF", async () => {
    setPdfModelKey("google/gemini-2.5-flash");
    const runtime = runtimeStub({ find: vi.fn().mockReturnValue(documentModel) });
    const result = await readPdf(
      { path: writePdf("windowed.pdf", buildScannedPdf(3)), pages: "2" },
      { model: gatewayModel, runtime },
    );

    expect(result.details).toMatchObject({ pageCount: 3, pdfModel: "google/gemini-2.5-flash", pages: "2-2" });
    expect(result.structuredContent).toMatchObject({ local: false, pageCount: 3, pages: "2-2", images: [] });
    expect(runtime.complete).toHaveBeenCalledOnce();
    const attachment = runtime.complete.mock.calls[0][1].messages[0].content[1];
    const slice = await extractPdfLocally(writePdf("sent-scan.pdf", Buffer.from(attachment.data, "base64")));
    expect(slice.pageCount).toBe(1);
    expect(slice.images).toHaveLength(1);
    expect(slice.images[0]).toMatchObject({ width: 400, height: 300 });
  });
});

describe("read_pdf config validation", () => {
  beforeEach(() => {
    setPdfModelKey(null);
  });

  it("clears a configured model that cannot carry a document and reads locally", async () => {
    setPdfModelKey("gemini-ops/gemini-3.8-flash-high");
    const runtime = runtimeStub({ find: vi.fn().mockReturnValue(gatewayModel) });
    const notify = vi.fn();

    const result = await readPdf({ path: writePdf("invalid-model.pdf", buildTextPdf(1, 1)) }, { runtime, notify });

    expect(result.details.local).toBe(true);
    expect(getPdfModelKey()).toBeNull();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("cannot carry a PDF document"),
      "warning",
    );
  });

  it("clears a malformed key", async () => {
    setPdfModelKey("not-a-key");
    const notify = vi.fn();

    const result = await readPdf({ path: writePdf("bad-key.pdf", buildTextPdf(1, 1)) }, { runtime: runtimeStub(), notify });

    expect(result.details.local).toBe(true);
    expect(getPdfModelKey()).toBeNull();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("not a provider/model key"), "warning");
  });

  it("keeps the setting when the model is not loaded in this session", async () => {
    setPdfModelKey("google/gemini-2.5-flash");
    const runtime = runtimeStub({ find: vi.fn().mockReturnValue(undefined) });

    const result = await readPdf({ path: writePdf("missing-model.pdf", buildTextPdf(1, 1)) }, { runtime });

    expect(result.details.local).toBe(true);
    expect(getPdfModelKey()).toBe("google/gemini-2.5-flash");
  });
});

describe("read_pdf failures", () => {
  it("refuses a path that is not a pdf", async () => {
    const txt = path.join(agentDir(), "notes.txt");
    fs.writeFileSync(txt, "just text");
    const result = await readPdf({ path: txt });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not a PDF document");
  });

  it("reports an unreadable file", async () => {
    const result = await readPdf({ path: path.join(agentDir(), "missing.pdf") });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Cannot read PDF");
  });

  it("teaches the accepted formats when the pages value is invalid", async () => {
    const result = await readPdf({ path: writePdf("invalid.pdf", buildTextPdf(1)), pages: "abc" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Invalid pages parameter");
    expect(result.content[0].text).toContain('"1-5"');
  });
});
