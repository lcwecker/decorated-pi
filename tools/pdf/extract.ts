/**
 * pdf extract — read a PDF locally, with no model and no external binary.
 *
 * pdftotext/pdfimages are poppler binaries; this module replaces all three of
 * them (pdfinfo, pdftotext, pdfimages) with pdfjs, which is pure JavaScript and
 * therefore works on every platform pi runs on. What it produces is a text
 * document the model reads directly:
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

/** Longest edge an extracted image is kept at. pi's own image pipeline shrinks
 *  to 2000 px before sending, so anything above it would be wasted disk and
 *  wasted upload. */
const MAX_IMAGE_EDGE = 2000;
const JPEG_QUALITY = 85;

/** Text ceiling for one call. Roughly 40k tokens: enough for a few hundred
 *  dense pages, small enough that one tool result cannot crowd out the rest of
 *  the conversation. */
const MAX_TEXT_CHARS = 120_000;

/** Pages whose images are extracted in one call. Text is cheap and covers the
 *  whole document; image files are not, so they follow the window. */
export const MAX_IMAGE_PAGES_PER_CALL = 20;

/** Cache dirs older than this are swept on the first extraction of a process. */
const CACHE_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

export interface PageRange {
  start: number;
  end: number;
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

/** pdfjs rejects with a `PasswordException` for an encrypted file; the caller
 *  turns that into the sentence the model can act on. */
export function isPasswordError(error: unknown): boolean {
  return error instanceof Error && error.name === "PasswordException";
}

type Pdfjs = Awaited<ReturnType<typeof getResolvedPDFJS>>;

/** Load pdfjs once per process. `unpdf` ships the same engine (it bundles
 *  pdfjs-dist) as a single 3.5 MB package instead of a 38 MB one; the document
 *  proxy it hands back carries `getTextContent`, `getOperatorList` and
 *  `page.objs`, which is all this module uses. */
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
function assembleText(pages: string[][], truncated: boolean, pageCount: number): string {
  const parts: string[] = [];
  pages.forEach((lines, index) => {
    if (pageCount > 1) parts.push(`[page ${index + 1}]`);
    if (lines.length > 0) parts.push(lines.join("\n"));
    else parts.push("[no text layer on this page]");
  });
  let text = parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  if (truncated) {
    text += `\n\n[truncated: the text of page ${pages.length + 1} onward was not read (document has ${pageCount} pages)]`;
  }
  return text;
}

/** Page count only — everything the caller needs before deciding which path to
 *  take. Throws pdfjs's PasswordException for an encrypted file. */
export async function pageCountOf(filePath: string): Promise<number> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({ data: new Uint8Array(await fs.promises.readFile(filePath)), verbosity: 0 });
  const doc = await task.promise;
  try {
    return doc.numPages;
  } finally {
    await task.destroy();
  }
}

/** Read a PDF with no model: text layer plus extracted images.
 *
 *  `range` is the window whose images are written out; text covers the document
 *  from the start up to the character ceiling. */
export async function extractPdfLocally(
  filePath: string,
  range: PageRange,
  signal?: AbortSignal,
): Promise<LocalExtraction> {
  sweepOldCaches();

  const pdfjs = await loadPdfjs();
  const stat = fs.statSync(filePath);
  const imagesDir = cacheDirFor(filePath, stat);
  const task = pdfjs.getDocument({ data: new Uint8Array(await fs.promises.readFile(filePath)), verbosity: 0 });
  const doc = await task.promise;

  try {
    const pageCount = doc.numPages;
    const images: ExtractedImage[] = [];
    const pages: string[][] = [];
    let usedChars = 0;
    let truncated = false;

    if (pageCount >= 1) fs.mkdirSync(imagesDir, { recursive: true });

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      if (signal?.aborted) throw new Error("the read was cancelled");

      const page = await doc.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const items = textContent.items
        .filter((item): item is Extract<typeof item, { str: string }> => "str" in item && typeof item.str === "string")
        .map((item) => ({ str: item.str, transform: item.transform as number[], width: item.width }));

      const inWindow = pageNumber >= range.start && pageNumber <= range.end;
      const placements = inWindow ? await imagePlacements(page, pdfjs.OPS) : [];
      const pageImages: Array<{ x: number; y: number; width: number; height: number; placeholder: string }> = [];

      for (let index = 0; index < placements.length; index++) {
        const placement = placements[index]!;
        const image = await writeImage(page, placement, imagesDir, pageNumber, index + 1);
        if (!image) continue;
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
      // Count only the text layer: a scan's placeholders are not text, and the
      // caller uses this number to decide whether the file has one at all.
      const chars = items.reduce((sum, item) => sum + item.str.trim().length, 0);
      if (usedChars + chars > MAX_TEXT_CHARS && pages.length > 0) {
        truncated = true;
        break;
      }
      usedChars += chars;
      pages.push(lines);
      await yieldToLoop();
    }

    const body = assembleText(pages, truncated, pageCount);
    // A scan has no text layer at all; say so once instead of leaving the
    // model to infer it from a page full of placeholders.
    const text = usedChars === 0 && images.length > 0
      ? `[no text layer in this PDF: ${pageCount} ${pageCount === 1 ? "page" : "pages"}, the content is images]\n\n${body}`
      : body;

    return {
      pageCount,
      text,
      imageWindow: range,
      images,
      imagesDir,
      truncated,
      textPages: pages.length,
    };
  } finally {
    await task.destroy();
  }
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
async function imagePlacements(page: any, ops: Pdfjs["OPS"]): Promise<Placement[]> {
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
      placements.push({
        objId: String(list.argsArray[i]?.[0] ?? ""),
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

/** Resolve one image object, re-encode it and write it. Returns undefined when
 *  pdfjs cannot hand back pixels (an inline mask, an unsupported kind). */
async function writeImage(
  page: any,
  placement: Placement,
  dir: string,
  pageNumber: number,
  index: number,
): Promise<ExtractedImage | undefined> {
  let raw: RawImage | undefined;
  try {
    raw = await new Promise<RawImage | undefined>((resolve) => {
      const timeout = setTimeout(() => resolve(undefined), 5_000);
      try {
        page.objs.get(placement.objId, (obj: RawImage | undefined) => {
          clearTimeout(timeout);
          resolve(obj);
        });
      } catch {
        clearTimeout(timeout);
        resolve(undefined);
      }
    });
  } catch {
    return undefined;
  }
  if (!raw?.data || !raw.width || !raw.height) return undefined;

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
  normalizeLines,
  assembleText,
  cacheDirFor,
  MAX_TEXT_CHARS,
};
