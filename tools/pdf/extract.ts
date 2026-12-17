/**
 * pdf extract — use the pdfjs engine bundled with unpdf to prepare a PDF
 * slice for a model or to read the selected pages locally. A local read yields:
 *
 *   - the text layer in reading order, normalized (the rules live in
 *     `normalizeLines` and `assembleText`),
 *   - an `[image: …]` placeholder at the position each embedded image occupies
 *     on the page, so the figure stays attached to its caption,
 *   - the embedded images themselves, downscaled and re-encoded to JPEG under
 *     `<tmp>/decorated-pi/pdf/<hash>/`, for the model to `read` on demand.
 *
 * A page with no text layer keeps its placeholders: that is a scan, and the
 * images are the only content there is.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getResolvedPDFJS } from "unpdf";
import type { PDFDocumentProxy, PDFPageProxy } from "unpdf/pdfjs";

/** Longest edge an extracted image is kept at. pi's own image pipeline shrinks
 *  to 2000 px before sending, so anything above it would be wasted disk and
 *  wasted upload. */
const MAX_IMAGE_EDGE = 2000;
const JPEG_QUALITY = 85;

/** Text ceiling for one call. Roughly 40k tokens: enough for a few hundred
 *  dense pages, small enough that one tool result cannot crowd out the rest of
 *  the conversation. */
const MAX_TEXT_CHARS = 120_000;

/** Limit for explicit page windows on both paths. A whole local read also
 *  limits image extraction to this many pages, while text has its own cap. */
export const MAX_IMAGE_PAGES_PER_CALL = 20;

/** Cache dirs older than this are swept on the first extraction of a process. */
const CACHE_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

export interface PageRange {
  start: number;
  end: number;
}

/** The window actually used: clamped to the document and to the per-call
 *  cap, and rejected when its first page lies past the end. The caller compares
 *  it with what was asked for, so the result can report both. */
export function windowFor(
  requested: PageRange,
  pageCount: number,
  cap = MAX_IMAGE_PAGES_PER_CALL,
): PageRange {
  if (requested.start > pageCount) {
    throw new Error(
      `page range ${requested.start}-${requested.end} starts past the last page (the document has ${pageCount}).`,
    );
  }
  return {
    start: requested.start,
    end: Math.min(requested.end, pageCount, requested.start + cap - 1),
  };
}

export interface ExtractedImage {
  page: number;
  /** 1-based index of the image on its page. */
  index: number;
  path: string;
  width: number;
  height: number;
  /** Size the image occupies on the page, in points. */
  displayWidth: number;
  displayHeight: number;
}

export interface LocalExtraction {
  pageCount: number;
  /** The reader-facing document: page markers, text, image placeholders. */
  text: string;
  /** Pages whose images were written out. */
  imageWindow: PageRange;
  images: ExtractedImage[];
  imagesDir: string;
  /** True when the text ceiling cut the document short. */
  truncated: boolean;
  /** Pages whose text made it into `text`. */
  textPages: number;
}

const imageKindRgb = 2;
const imageKindRgba = 3;

/** pdfjs rejects with a `PasswordException` for an encrypted file. */
export function isPasswordError(error: unknown): boolean {
  return error instanceof Error && error.name === "PasswordException";
}

type Pdfjs = Awaited<ReturnType<typeof getResolvedPDFJS>>;

/** Load pdfjs once per process. `unpdf` ships the same engine (it bundles
 *  pdfjs-dist) as a single 3.5 MB package instead of a 38 MB one; the document
 *  proxy it hands back carries `getTextContent`, `getOperatorList` and
 *  the page-local and document-wide image caches. */
let pdfjsPromise: Promise<Pdfjs> | undefined;
function loadPdfjs(): Promise<Pdfjs> {
  pdfjsPromise ??= getResolvedPDFJS();
  return pdfjsPromise;
}

/** One scratch directory per document version: same path, same size, same
 *  mtime reuses the files that are already there. */
export function cacheDirFor(filePath: string, stat: fs.Stats): string {
  const hash = createHash("sha1")
    .update(`${filePath}\0${stat.size}\0${stat.mtimeMs}`)
    .digest("hex")
    .slice(0, 12);
  return join(os.tmpdir(), "decorated-pi", "pdf", hash);
}

let swept = false;
/** Drop scratch dirs left behind by earlier sessions. Best effort: a failure
 *  here must never fail the read. */
function sweepOldCaches(): void {
  if (swept) return;
  swept = true;
  const root = join(os.tmpdir(), "decorated-pi", "pdf");
  try {
    const cutoff = Date.now() - CACHE_MAX_AGE_MS;
    for (const name of fs.readdirSync(root)) {
      const dir = join(root, name);
      try {
        if (fs.statSync(dir).mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // A directory another process is using: leave it alone.
      }
    }
  } catch {
    // No cache yet, or no permission: nothing to sweep.
  }
}

/** Yield to the event loop between pages. Encoding one page takes ~100 ms of
 *  CPU; handing control back between pages keeps the TUI painting. */
function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("the read was cancelled");
}

interface RawImage {
  width: number;
  height: number;
  kind: number;
  data: Uint8Array | Uint8ClampedArray;
}

/** Expand any pdfjs image kind into RGBA pixels. 1-bit data is one bit per
 *  pixel, packed MSB-first. */
function toRgba(raw: RawImage): { data: Buffer; width: number; height: number } {
  const { width, height, kind, data: src } = raw;
  const rgba = Buffer.alloc(width * height * 4);

  if (kind === imageKindRgb || kind === imageKindRgba) {
    const channels = kind === imageKindRgba ? 4 : 3;
    for (let i = 0, at = 0; i < width * height; i++, at += 4) {
      const offset = i * channels;
      rgba[at] = src[offset]!;
      rgba[at + 1] = src[offset + 1]!;
      rgba[at + 2] = src[offset + 2]!;
      rgba[at + 3] = channels === 4 ? src[offset + 3]! : 255;
    }
    return { data: rgba, width, height };
  }

  // ImageKind.GRAYSCALE_1BPP (1) and anything else that stores one intensity
  // per pixel: expand to gray RGBA.
  for (let i = 0, at = 0; i < width * height; i++, at += 4) {
    let value: number;
    if (kind === 1) {
      const byte = src[i >> 3] ?? 0;
      value = (byte >> (7 - (i & 7))) & 1 ? 255 : 0;
    } else {
      value = src[i] ?? 0;
    }
    rgba[at] = value;
    rgba[at + 1] = value;
    rgba[at + 2] = value;
    rgba[at + 3] = 255;
  }
  return { data: rgba, width, height };
}

interface TextPiece {
  /** Page-space x of the left edge. */
  x: number;
  /** Page-space y of the baseline; higher is further up the page. */
  y: number;
  text: string;
  /** Placeholders are their own line and are never merged with text. */
  isPlaceholder?: boolean;
}

/** Turn one page's text items and image placements into pieces ordered for
 *  reading. pdfjs hands text in content-stream order, which matches the page for
 *  ordinary documents and drifts for multi-column ones; sorting by position
 *  fixes the drift and is what lets an image slot in where it sits. */
function pagePieces(
  items: Array<{ str: string; transform: number[]; width: number }>,
  images: Array<{ x: number; y: number; width: number; height: number; placeholder: string }>,
): TextPiece[] {
  const pieces: TextPiece[] = [];

  for (const item of items) {
    const text = item.str;
    if (!text.trim()) continue;
    pieces.push({ x: item.transform[4] ?? 0, y: item.transform[5] ?? 0, text });
  }
  for (const image of images) {
    pieces.push({ x: image.x, y: image.y, text: image.placeholder, isPlaceholder: true });
  }

  // Reading order: top to bottom (page space has y growing upwards), left to
  // right. Strict on y so the comparator stays consistent; normalizeLines then
  // merges pieces that are within 2pt of the line it is building. A placeholder
  // takes the y of its bottom edge, which puts it after the caption above it.
  pieces.sort((a, b) => (b.y - a.y) || (a.x - b.x));
  return pieces;
}

/** Group pieces into lines by baseline, then normalize each line.
 *
 *  The rules, in order: strip control and private-use characters (the Symbol
 *  font bullets that extraction turns into U+F0B7), collapse runs of spaces,
 *  merge a hyphen split across a line break (only between lowercase letters, so
 *  a real compound stays hyphenated), and drop a line that is nothing but
 *  page furniture (a bare page number). */
function normalizeLines(pieces: TextPiece[]): string[] {
  const lines: Array<{ y: number; text: string; isPlaceholder: boolean }> = [];

  for (const piece of pieces) {
    const last = lines[lines.length - 1];
    const sameLine = last && !piece.isPlaceholder && !last.isPlaceholder && Math.abs(last.y - piece.y) <= 2;
    if (sameLine) {
      const needsSpace = /[A-Za-z0-9,.;:]$/.test(last.text) && /^[A-Za-z0-9(]/.test(piece.text);
      last.text += (needsSpace ? " " : "") + piece.text;
      continue;
    }
    lines.push({ y: piece.y, text: piece.text, isPlaceholder: Boolean(piece.isPlaceholder) });
  }

  const cleaned: string[] = [];
  for (const line of lines) {
    if (line.isPlaceholder) {
      cleaned.push(line.text);
      continue;
    }
    let text = line.text
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
      .replace(/[\ue000-\uf8ff]/g, (ch) => (ch === "\uf0b7" ? "•" : ""))
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\s+$/, "");
    if (!text) continue;
    if (/^\d{1,4}$/.test(text)) continue; // a bare page number
    if (cleaned.length > 0 && /^[a-z]/.test(text)) {
      const previous = cleaned[cleaned.length - 1]!;
      if (/[a-z]-$/.test(previous)) {
        cleaned[cleaned.length - 1] = previous.slice(0, -1) + text;
        continue;
      }
    }
    cleaned.push(text);
  }

  return cleaned;
}

/** Assemble the reader-facing text: one `[page N]` marker per page (only when
 *  there is more than one page), a blank line between pages, and the truncation
 *  note when the ceiling was hit. */
function assembleText(pages: string[][], truncated: boolean, pageCount: number, firstPage = 1): string {
  const parts: string[] = [];
  pages.forEach((lines, index) => {
    if (pageCount > 1) parts.push(`[page ${firstPage + index}]`);
    if (lines.length > 0) parts.push(lines.join("\n"));
    else parts.push("[no text layer on this page]");
  });
  let text = parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  if (truncated) {
    text += `\n\n[truncated: the text of page ${firstPage + pages.length} onward was not read (document has ${pageCount} pages)]`;
  }
  return text;
}

/** Use the same open document for the page count and the actual read. Release
 *  the worker before a model request starts, including on extraction errors. */
async function withPdfDocument<T>(
  filePath: string,
  read: (doc: PDFDocumentProxy, pdfjs: Pdfjs) => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  checkCancelled(signal);
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({ data: new Uint8Array(await fs.promises.readFile(filePath)), verbosity: 0 });
  try {
    const doc = await task.promise;
    checkCancelled(signal);
    if (doc.numPages < 1) throw new Error("it has no pages.");
    return await read(doc, pdfjs);
  } catch (error) {
    if (isPasswordError(error)) {
      throw new Error("it is password protected. Try using a CLI tool to extract or convert the PDF.");
    }
    throw error;
  } finally {
    await task.destroy();
  }
}

export function pageCountOf(filePath: string): Promise<number> {
  return withPdfDocument(filePath, (doc) => doc.numPages);
}

/** pdfjs uses document: null for the open PDF, and inclusive zero-based ranges.
 *  A failed extraction can return null. Never fall back to sending the full file. */
export function preparePdfForModel(filePath: string, requested?: PageRange, signal?: AbortSignal) {
  return withPdfDocument(filePath, async (doc) => {
    const pageCount = doc.numPages;
    const range = requested && windowFor(requested, pageCount);
    const data = range
      ? await doc.extractPages([{ document: null, includePages: [[range.start - 1, range.end - 1]] }])
      : await doc.getData();
    checkCancelled(signal);
    if (!data?.length) throw new Error("could not prepare the requested PDF pages for the model.");
    return { pageCount, range, buffer: Buffer.from(data) };
  }, signal);
}

/** An explicit window covers both text and images. A whole read keeps going
 *  for text after the first window of images. */
export async function extractPdfLocally(
  filePath: string,
  range?: PageRange,
  signal?: AbortSignal,
  onStart?: (pageCount: number, imageWindow: PageRange) => void,
): Promise<LocalExtraction> {
  sweepOldCaches();
  const imagesDir = cacheDirFor(filePath, fs.statSync(filePath));

  return withPdfDocument(filePath, async (doc, pdfjs) => {
    const pageCount = doc.numPages;
    const imageWindow = windowFor(range ?? { start: 1, end: pageCount }, pageCount);
    const firstPage = imageWindow.start;
    const lastPage = range ? imageWindow.end : pageCount;
    onStart?.(pageCount, imageWindow);
    const images: ExtractedImage[] = [];
    const pages: string[][] = [];
    let usedChars = 0;
    let truncated = false;

    fs.mkdirSync(imagesDir, { recursive: true });

    for (let pageNumber = firstPage; pageNumber <= lastPage; pageNumber++) {
      checkCancelled(signal);

      const page = await doc.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const items = textContent.items
        .filter((item): item is Extract<typeof item, { str: string }> => "str" in item && typeof item.str === "string")
        .map((item) => ({ str: item.str, transform: item.transform as number[], width: item.width }));

      // Count only the text layer: a scan's placeholders are not text, and the
      // caller uses this number to decide whether the file has one at all.
      const chars = items.reduce((sum, item) => sum + item.str.trim().length, 0);
      if (usedChars + chars > MAX_TEXT_CHARS && pages.length > 0) {
        truncated = true;
        break;
      }
      usedChars += chars;

      const placements = pageNumber <= imageWindow.end ? await imagePlacements(page, pdfjs.OPS) : [];
      const objects = await resolvePageImages(page, placements.map((item) => item.objId), signal);
      const pageImages: Array<{ x: number; y: number; width: number; height: number; placeholder: string }> = [];

      for (let index = 0; index < placements.length; index++) {
        const placement = placements[index]!;
        const raw = objects.get(placement.objId);
        if (!raw) continue;
        checkCancelled(signal);
        const image = await writeImage(raw, placement, imagesDir, pageNumber, index + 1);
        images.push(image);
        pageImages.push({
          x: placement.x,
          y: placement.y,
          width: placement.width,
          height: placement.height,
          placeholder: `[image: ${image.path} (${image.width}×${image.height})]`,
        });
      }

      const lines = normalizeLines(pagePieces(items, pageImages));
      pages.push(lines);
      await yieldToLoop();
    }

    checkCancelled(signal);
    const body = assembleText(pages, truncated, pageCount, firstPage);
    const lastRead = firstPage + pages.length - 1;
    const scope = firstPage === 1 && pages.length === pageCount
      ? `this PDF: ${pageCount} ${pageCount === 1 ? "page" : "pages"}`
      : `pages ${firstPage}-${lastRead}`;
    const text = usedChars === 0 && images.length > 0
      ? `[no text layer in ${scope}, the content is images]\n\n${body}`
      : body;

    return {
      pageCount,
      text,
      imageWindow: { start: firstPage, end: Math.min(lastRead, imageWindow.end) },
      images,
      imagesDir,
      truncated,
      textPages: pages.length,
    };
  }, signal);
}

interface Placement {
  objId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Walk a page's operator list, tracking the current transformation matrix, so
 *  each image's position and displayed size on the page is known. */
async function imagePlacements(page: PDFPageProxy, ops: Pdfjs["OPS"]): Promise<Placement[]> {
  const list = await page.getOperatorList();
  const placements: Placement[] = [];
  const stack: number[][] = [];
  let ctm = [1, 0, 0, 1, 0, 0];

  const multiply = (m: number[], n: number[]) => [
    m[0]! * n[0]! + m[2]! * n[1]!,
    m[1]! * n[0]! + m[3]! * n[1]!,
    m[0]! * n[2]! + m[2]! * n[3]!,
    m[1]! * n[2]! + m[3]! * n[3]!,
    m[0]! * n[4]! + m[2]! * n[5]! + m[4]!,
    m[1]! * n[4]! + m[3]! * n[5]! + m[5]!,
  ];

  for (let i = 0; i < list.fnArray.length; i++) {
    const fn = list.fnArray[i];
    if (fn === ops.save) {
      stack.push([...ctm]);
    } else if (fn === ops.restore) {
      ctm = stack.pop() ?? ctm;
    } else if (fn === ops.transform) {
      const m = list.argsArray[i] as number[];
      ctm = multiply(ctm, m);
    } else if (fn === ops.paintImageXObject || (ops as any).paintJpegXObject === fn) {
      const [objId, width, height] = list.argsArray[i] ?? [];
      if (typeof objId !== "string" || !objId) continue;
      // Some PDFs draw rules with thousands of 1×5 or 5×1 tiles. Check the
      // source pixels before looking them up; the page transform can stretch them.
      if (Math.min(width, height) === 1 && Math.max(width, height) <= 8) continue;
      placements.push({
        objId,
        x: ctm[4] ?? 0,
        y: ctm[5] ?? 0,
        width: Math.abs(ctm[0] ?? 0),
        height: Math.abs(ctm[3] ?? 0),
      });
    }
  }

  return placements;
}

/** Encode one image as JPEG, downscaling to MAX_IMAGE_EDGE first.
 *
 *  `sharp` (libvips/mozjpeg) does the resize and the encode in one pass: 22 ms
 *  and a 77 KB file for 2000×1414 pixels. It ships prebuilt binaries for every
 *  platform pi runs on, so there is one encoder path rather than a fast one and
 *  a fallback that rots. */
async function encodeJpeg(raw: RawImage): Promise<{ data: Buffer; width: number; height: number }> {
  const sharp = await loadSharp();
  const pixels = toRgba(raw);
  let pipeline = sharp(pixels.data, {
    raw: { width: pixels.width, height: pixels.height, channels: 4 },
  });
  if (Math.max(pixels.width, pixels.height) > MAX_IMAGE_EDGE) {
    pipeline = pipeline.resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: "inside" });
  }
  const encoded = await pipeline.jpeg({ quality: JPEG_QUALITY }).toBuffer({ resolveWithObject: true });
  return { data: encoded.data, width: encoded.info.width, height: encoded.info.height };
}

interface SharpPipeline {
  resize(options: { width: number; height: number; fit: string }): SharpPipeline;
  jpeg(options: { quality: number }): SharpPipeline;
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; height: number } }>;
}
interface SharpLike {
  (input: Buffer, options: { raw: { width: number; height: number; channels: number } }): SharpPipeline;
}

/** Load sharp once. A failure here is an install problem, not a document
 *  problem, so it is reported as such — the text layer is read before any image
 *  is touched, and this is the one place a broken install surfaces. */
let sharpModule: SharpLike | undefined;
async function loadSharp(): Promise<SharpLike> {
  if (sharpModule) return sharpModule;
  try {
    const imported = await import("sharp");
    sharpModule = ((imported as { default?: unknown }).default ?? imported) as SharpLike;
    return sharpModule;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `the image encoder could not be loaded (${reason}). sharp ships prebuilt binaries for macOS, Windows and Linux; `
      + `on a platform without one, reinstall it with a build toolchain, or read the text with \`pdftotext\`.`,
    );
  }
}

type ImageStore = Pick<PDFPageProxy["objs"], "get">;

/** The operator list can arrive before its pixels. Request each object once,
 *  with a single deadline for the page, so a missing image painted repeatedly
 *  cannot cost five seconds per placement. Keep the pixels that arrived. */
async function resolvePageImages(
  page: { objs: ImageStore; commonObjs: ImageStore },
  ids: string[],
  signal?: AbortSignal,
): Promise<Map<string, RawImage>> {
  checkCancelled(signal);
  const images = new Map<string, RawImage>();
  if (!ids.length) return images;

  const pending = new Set(ids);
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(finish, 5_000);
    signal?.addEventListener("abort", finish, { once: true });

    function finish() {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", finish);
      pending.clear();
      resolve();
    }

    for (const id of pending) {
      const ready = (image?: RawImage) => {
        if (!pending.delete(id)) return; // Late delivery after timeout or cancellation.
        if (image?.data && image.width && image.height) images.set(id, image);
        if (!pending.size) finish();
      };
      // pdfjs promotes cross-page XObjects to the document cache under g_ IDs.
      const store = id.startsWith("g_") ? page.commonObjs : page.objs;
      try {
        store.get(id, ready, () => ready());
      } catch {
        ready();
      }
    }
  });
  checkCancelled(signal);
  return images;
}

async function writeImage(
  raw: RawImage,
  placement: Placement,
  dir: string,
  pageNumber: number,
  index: number,
): Promise<ExtractedImage> {
  const encoded = await encodeJpeg(raw);

  const path = join(dir, `p${String(pageNumber).padStart(3, "0")}-${index}.jpg`);
  await fs.promises.writeFile(path, encoded.data);

  return {
    page: pageNumber,
    index,
    path,
    width: encoded.width,
    height: encoded.height,
    displayWidth: Math.round(placement.width),
    displayHeight: Math.round(placement.height),
  };
}

export const __pdfExtractTest = {
  resolvePageImages,
  normalizeLines,
  assembleText,
  cacheDirFor,
  MAX_TEXT_CHARS,
};
