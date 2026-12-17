/**
 * Local PDF extraction — what `read_pdf` produces when no model carries the
 * document: the text layer in reading order, embedded images written to disk,
 * and a placeholder where each image sits.
 */

import { afterEach, describe, it, expect, vi } from "vitest";
import { getEventListeners } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildPdf, buildScannedPdf, buildTextPdf, makeImage } from "./pdf-fixture.js";
import { __pdfExtractTest, extractPdfLocally, pageCountOf } from "../tools/pdf/extract.js";
import { agentDir } from "./agent-dir.js";

function writePdf(name: string, body: Buffer): string {
  const file = path.join(agentDir(), name);
  fs.writeFileSync(file, body);
  return file;
}

describe("page count", () => {
  it("counts the pages of a real file", async () => {
    expect(await pageCountOf(writePdf("three.pdf", buildTextPdf(3)))).toBe(3);
    expect(await pageCountOf(writePdf("one.pdf", buildTextPdf(1)))).toBe(1);
  });
});

describe("text extraction", () => {
  it("reads the text layer in reading order with one page marker", async () => {
    const file = writePdf("text.pdf", buildTextPdf(2, 2));
    const result = await extractPdfLocally(file, { start: 1, end: 2 });

    expect(result.pageCount).toBe(2);
    expect(result.textPages).toBe(2);
    expect(result.images).toHaveLength(0);
    expect(result.text).toContain("[page 1]\n\nPage 1 line 1: hello world.\nPage 1 line 2: hello world.");
    expect(result.text.indexOf("[page 1]")).toBeLessThan(result.text.indexOf("[page 2]"));
    expect(result.text).not.toContain("[no text layer");
  });

  it("marks a single-page document without a page marker", async () => {
    const file = writePdf("single.pdf", buildTextPdf(1, 1));
    const result = await extractPdfLocally(file, { start: 1, end: 1 });

    expect(result.text).toBe("Page 1 line 1: hello world.");
  });

  it("keeps a paragraph break where the page has one", async () => {
    const file = writePdf("gap.pdf", buildPdf([{ lines: ["first paragraph", "second line", "", "after a gap"] }]));
    const result = await extractPdfLocally(file, { start: 1, end: 1 });

    expect(result.text).toContain("first paragraph");
    expect(result.text).toContain("after a gap");
  });
});

describe("image extraction", () => {
  it("writes each embedded image and puts a placeholder at its position", async () => {
    const image = makeImage(400, 300);
    const file = writePdf("figure.pdf", buildPdf([{
      lines: ["Figure 1: the caption above the picture."],
      image: { data: image, width: 400, height: 300, x: 60, y: 300, displayWidth: 300, displayHeight: 225 },
    }]));

    const result = await extractPdfLocally(file, { start: 1, end: 1 });

    expect(result.images).toHaveLength(1);
    const extracted = result.images[0]!;
    expect(extracted.width).toBe(400);
    expect(extracted.height).toBe(300);
    expect(extracted.displayWidth).toBe(300);
    expect(extracted.displayHeight).toBe(225);
    expect(fs.existsSync(extracted.path)).toBe(true);
    // A JPEG, written where the header says it is.
    expect(fs.readFileSync(extracted.path).subarray(0, 2).toString("hex")).toBe("ffd8");
    expect(extracted.path.startsWith(result.imagesDir)).toBe(true);

    // The caption comes first: it sits above the image on the page.
    const caption = result.text.indexOf("Figure 1");
    const placeholder = result.text.indexOf("[image:");
    expect(caption).toBeGreaterThanOrEqual(0);
    expect(placeholder).toBeGreaterThan(caption);
    expect(result.text).toContain(`[image: ${extracted.path} (400×300)]`);
  });

  it("keeps a shared image at each placement when pdfjs moves it to commonObjs", async () => {
    const image = { data: makeImage(40, 30), width: 40, height: 30, x: 60, y: 300, displayWidth: 40, displayHeight: 30 };
    const file = writePdf("shared.pdf", buildPdf([{ image }, { image }, { image }]));

    const result = await extractPdfLocally(file, { start: 1, end: 3 });

    expect(result.images.map((item) => item.page)).toEqual([1, 2, 3]);
    for (const item of result.images) {
      expect(fs.existsSync(item.path)).toBe(true);
      expect(result.text).toContain(`[image: ${item.path} (40×30)]`);
    }
  });

  it("skips tiny line tiles while keeping small figures and the text layer", async () => {
    const pages = [[1, 5], [5, 1], [1, 1], [5, 5], [100, 1]].map(([width, height]) => ({
      lines: ["body text"],
      image: { data: makeImage(width, height), width, height, x: 60, y: 300, displayWidth: 40, displayHeight: 30 },
    }));
    const file = writePdf("tiles.pdf", buildPdf(pages));

    const result = await extractPdfLocally(file, { start: 1, end: 5 });

    expect(result.images.map((item) => item.page)).toEqual([4, 5]);
    expect(result.text.match(/\[image:/g)).toHaveLength(2);
    expect(result.text.match(/body text/g)).toHaveLength(5);
    expect(fs.readdirSync(result.imagesDir)).toHaveLength(2);
  });

  it("downscales an image larger than the 2000 px edge", async () => {
    const image = makeImage(2400, 1200);
    const file = writePdf("big.pdf", buildPdf([{
      image: { data: image, width: 2400, height: 1200, x: 40, y: 300, displayWidth: 400, displayHeight: 200 },
    }]));

    const result = await extractPdfLocally(file, { start: 1, end: 1 });
    const extracted = result.images[0]!;
    expect(extracted.width).toBe(2000);
    expect(extracted.height).toBe(1000);
  });

  it("says a scan has no text layer instead of leaving placeholders unexplained", async () => {
    const file = writePdf("scan.pdf", buildScannedPdf(2));
    const result = await extractPdfLocally(file, { start: 1, end: 2 });

    expect(result.images).toHaveLength(2);
    expect(result.text.startsWith("[no text layer in this PDF: 2 pages, the content is images]")).toBe(true);
    expect(result.text).toContain("[image:");
  });

  it("extracts only the window it was given", async () => {
    const file = writePdf("window.pdf", buildScannedPdf(5));
    const result = await extractPdfLocally(file, { start: 2, end: 3 });

    expect(result.images.map((image) => image.page)).toEqual([2, 3]);
    expect(result.imageWindow).toEqual({ start: 2, end: 3 });
    expect(result.pageCount).toBe(5);
    expect(result.textPages).toBe(2);
    expect(result.text).toContain("no text layer in pages 2-3");
    expect(result.text.match(/\[page \d+\]/g)).toEqual(["[page 2]", "[page 3]"]);
  });

  it("reuses the scratch directory for the same file version", async () => {
    const file = writePdf("reuse.pdf", buildScannedPdf(1));
    const first = await extractPdfLocally(file, { start: 1, end: 1 });
    const second = await extractPdfLocally(file, { start: 1, end: 1 });
    expect(second.imagesDir).toBe(first.imagesDir);
    expect(second.images[0]!.path).toBe(first.images[0]!.path);
  });
});

describe("image object lookup", () => {
  const { resolvePageImages } = __pdfExtractTest;

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares one deadline across missing objects and keeps only the pixels delivered in time", async () => {
    vi.useFakeTimers();
    const page = { objs: { get: vi.fn() }, commonObjs: { get: vi.fn() } };
    const signal = new AbortController().signal;
    const pending = resolvePageImages(page, ["img_1", "g_a", "g_a", "g_b"], signal);
    const raw = { width: 40, height: 30, kind: 2, data: makeImage(40, 30) };
    page.objs.get.mock.calls[0]![1](raw);

    expect(page.commonObjs.get).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    const images = await pending;
    page.commonObjs.get.mock.calls[0]![1](raw); // A late callback cannot change the result.
    expect([...images.keys()]).toEqual(["img_1"]);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("cancels an in-flight image wait immediately and clears the page timer", async () => {
    vi.useFakeTimers();
    const page = { objs: { get: vi.fn() }, commonObjs: { get: vi.fn() } };
    const controller = new AbortController();
    const pending = resolvePageImages(page, ["g_pending"], controller.signal);
    expect(page.commonObjs.get).toHaveBeenCalledOnce();

    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

describe("normalization", () => {
  const { normalizeLines, assembleText } = __pdfExtractTest;

  it("collapses runs of spaces and drops trailing blanks", () => {
    const lines = normalizeLines([
      { x: 60, y: 700, text: "wide    gap   between words   " },
      { x: 60, y: 687, text: "second line" },
    ]);
    expect(lines).toEqual(["wide gap between words", "second line"]);
  });

  it("joins a word hyphenated across a line break", () => {
    const lines = normalizeLines([
      { x: 60, y: 700, text: "a remark-" },
      { x: 60, y: 687, text: "able conclusion" },
    ]);
    expect(lines).toEqual(["a remarkable conclusion"]);
  });

  it("keeps a real hyphen", () => {
    const lines = normalizeLines([
      { x: 60, y: 700, text: "a well-known" },
      { x: 60, y: 687, text: "Nested thing" },
    ]);
    expect(lines).toEqual(["a well-known", "Nested thing"]);
  });

  it("drops a bare page number", () => {
    const lines = normalizeLines([
      { x: 60, y: 700, text: "body text" },
      { x: 300, y: 40, text: "12" },
    ]);
    expect(lines).toEqual(["body text"]);
  });

  it("keeps a placeholder on its own line", () => {
    const lines = normalizeLines([
      { x: 60, y: 700, text: "caption" },
      { x: 60, y: 400, text: "[image: /tmp/x.jpg (10×10)]", isPlaceholder: true },
    ]);
    expect(lines).toEqual(["caption", "[image: /tmp/x.jpg (10×10)]"]);
  });

  it("says so when the text ceiling cut the document short", () => {
    const text = assembleText([["page one"]], true, 5);
    expect(text).toContain("page one");
    expect(text).toContain("[truncated: the text of page 2 onward was not read (document has 5 pages)]");
    const window = assembleText([["page three"]], true, 5, 3);
    expect(window).toContain("[page 3]");
    expect(window).toContain("[truncated: the text of page 4 onward");
  });
});
