/**
 * pdf core — read a PDF, either with a model that can carry the document or
 * locally.
 *
 * Two paths, decided by what the configuration can do:
 *
 *   - A model whose API carries a PDF document (Anthropic's native `document`
 *     block, Google's `inlineData`) reads the whole file: text layer plus vision
 *     in one request, which is the most faithful read available.
 *   - Everything else — no PDF model configured, an OpenAI-compatible gateway
 *     (whose API has no file field at all), a `pages` window — is read locally
 *     with pdfjs: text layer extracted, embedded images written to disk for the
 *     model to `read` on demand. No provider call, no external binary.
 *
 * The provider has the final word on what it accepts: a document request that
 * fails comes back with its own error, plus the page count and the `pages`
 * escape. Nothing here guesses which gateway forwards files.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import { resolve } from "node:path";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  MAX_IMAGE_PAGES_PER_CALL,
  extractPdfLocally,
  isPasswordError,
  pageCountOf,
  type ExtractedImage,
} from "./extract.js";

const PDF_MIME_TYPE = "application/pdf";
const ANTHROPIC_API = "anthropic-messages";
const ANTHROPIC_VERSION = "2023-06-01";
const GOOGLE_GENERATIVE_AI_API = "google-generative-ai";
const GOOGLE_VERTEX_API = "google-vertex";

/** Output cap for one extraction. A reasoning model spends this budget on its
 *  thinking first, and a long document is enough to exhaust a smaller cap
 *  without producing an answer, so a truncated answer is reported as an error
 *  rather than as an empty read. */
const OUTPUT_TOKEN_CAP = 16_384;

const DEFAULT_PDF_PROMPT =
  "Please extract and analyze this PDF document thoroughly, preserving text, table structures, headings, code, and key findings.";

/** Runtime surface this module needs — the same two calls image-vision uses. */
type ModelRuntime = Pick<ModelRegistry, "complete" | "getApiKeyAndHeaders">;

export function expandHome(filePath: string): string {
  if (filePath.startsWith("~/")) return resolve(os.homedir(), filePath.slice(2));
  if (filePath === "~") return os.homedir();
  return filePath;
}

export function isPdfFile(filePath: string): boolean {
  if (!filePath.toLowerCase().endsWith(".pdf")) return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(5);
    const bytesRead = fs.readSync(fd, buf, 0, 5, 0);
    return bytesRead >= 5 && buf.toString("ascii", 0, 5) === "%PDF-";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already closed or never opened.
      }
    }
  }
}

export interface PageRange {
  start: number;
  end: number;
}

/** Parse a `pages` value: `"1-5"`, `"3"` or `"10-20"`, 1-indexed. A bare
 *  number is accepted as well, for callers that bypass pi's argument coercion. */
export function parsePageRange(value: unknown): PageRange | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 ? { start: value, end: value } : undefined;
  }
  if (typeof value !== "string") return undefined;
  const text = value.trim();

  const single = /^(\d+)$/.exec(text);
  if (single) {
    const page = Number(single[1]);
    return page >= 1 ? { start: page, end: page } : undefined;
  }

  const span = /^(\d+)\s*-\s*(\d+)$/.exec(text);
  if (!span) return undefined;
  const start = Number(span[1]);
  const end = Number(span[2]);
  if (start < 1 || end < start) return undefined;
  return { start, end };
}

export function invalidPagesMessage(value: unknown): string {
  return `Invalid pages parameter: ${JSON.stringify(String(value))}. `
    + "Use formats like \"1-5\", \"3\", or \"10-20\". Pages are 1-indexed.";
}

/** The window actually used: clamped to the document and to the per-call image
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

function modelLabel(model: Model<any>): string {
  return `${model.provider}/${model.id}`;
}

function isAnthropicMessages(model: Model<any>): boolean {
  return (model.api ?? "").toLowerCase() === ANTHROPIC_API;
}

function acceptsImages(model: Model<any>): boolean {
  const input = (model as { input?: unknown }).input;
  return Array.isArray(input) && input.includes("image");
}

/** APIs whose converter carries a PDF document: Anthropic gets a native
 *  `document` block built here, and Google passes the mimeType through as
 *  `inlineData`. An OpenAI-compatible gateway reaches the provider as an
 *  `image_url` / `input_image` data URL, where `application/pdf` is rejected. */
const DOCUMENT_APIS = new Set([ANTHROPIC_API, GOOGLE_GENERATIVE_AI_API, GOOGLE_VERTEX_API]);

/** Whether this model can be handed the PDF file itself. This is the check
 *  behind `/dp-model`, the config validation and the read path, so one answer
 *  decides all three. */
export function supportsPdfDocument(model: Model<any>): boolean {
  if (!isAnthropicMessages(model) && !acceptsImages(model)) return false;
  return DOCUMENT_APIS.has((model.api ?? "").toLowerCase());
}

/** Merge runtime-resolved headers, applying `null` values as deletions and
 *  keeping any header the caller already set. */
function mergeHeaders(
  base: Record<string, string>,
  resolved: Record<string, string | null> | undefined,
): Record<string, string> {
  const headers = { ...base };
  for (const [name, value] of Object.entries(resolved ?? {})) {
    const existing = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    if (value === null) {
      if (existing) delete headers[existing];
      continue;
    }
    if (existing) delete headers[existing];
    headers[name] = value;
  }
  return headers;
}

/** Anthropic native `document` block — the one shape pi-ai cannot produce. */
async function analyzePdfWithAnthropic(
  model: Model<any>,
  pdfBuffer: Buffer,
  runtime: ModelRuntime,
  prompt: string,
  signal?: AbortSignal,
): Promise<string> {
  const auth = await runtime.getApiKeyAndHeaders(model);
  if (!auth.ok) {
    throw new Error(`No credentials for PDF model '${modelLabel(model)}': ${auth.error}`);
  }

  const headers = mergeHeaders({ "content-type": "application/json", "anthropic-version": ANTHROPIC_VERSION }, auth.headers);
  const hasAuthorization = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
  if (auth.apiKey && !hasAuthorization) headers["x-api-key"] ??= auth.apiKey;

  const baseUrl = (auth.baseUrl ?? model.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: model.id,
      max_tokens: OUTPUT_TOKEN_CAP,
      messages: [{
        role: "user",
        content: [
          { type: "document", source: { type: "base64", media_type: PDF_MIME_TYPE, data: pdfBuffer.toString("base64") } },
          { type: "text", text: prompt },
        ],
      }],
    }),
    signal: signal ?? AbortSignal.timeout(120_000),
  });

  if (!res.ok) {
    throw new Error(`PDF request to '${modelLabel(model)}' failed (${res.status}): ${await res.text()}`);
  }

  const data = await res.json() as {
    content?: Array<{ type?: string; text?: string }>;
    stop_reason?: string;
  };
  if (data.stop_reason === "max_tokens") {
    throw new Error(
      `PDF analysis with '${modelLabel(model)}' hit the ${OUTPUT_TOKEN_CAP}-token output cap before it finished; `
      + "read a smaller page range.",
    );
  }

  const text = (data.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
  return text || "No text extracted from PDF.";
}

/** Extract a PDF with the given model. Auth, baseUrl and headers are resolved
 *  by the runtime on every call. */
export async function analyzePdfWithModel(
  model: Model<any>,
  pdfBuffer: Buffer,
  runtime: ModelRuntime,
  prompt = DEFAULT_PDF_PROMPT,
  signal?: AbortSignal,
): Promise<string> {
  if (!supportsPdfDocument(model)) {
    throw new Error(
      `Model '${modelLabel(model)}' cannot carry a PDF document; read the file locally instead.`,
    );
  }

  if (isAnthropicMessages(model)) {
    return analyzePdfWithAnthropic(model, pdfBuffer, runtime, prompt, signal);
  }

  const response = await runtime.complete(model, {
    messages: [{
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image", data: pdfBuffer.toString("base64"), mimeType: PDF_MIME_TYPE },
      ],
      timestamp: Date.now(),
    }],
  }, {
    maxTokens: OUTPUT_TOKEN_CAP,
    signal: signal ?? AbortSignal.timeout(120_000),
  });

  return responseText(response, model);
}

/** Shared tail of both document paths. `complete()` resolves instead of rejecting
 *  when the provider fails: a rejected payload (a gateway that will not take a
 *  PDF), a credential error and a timeout all arrive as an assistant message with
 *  `stopReason: "error"` or `"aborted"` plus an `errorMessage`. Reading only
 *  `content` would report every one of them as a successful "No text extracted
 *  from PDF." A reasoning model that ran out of budget arrives the same way:
 *  `stopReason: "length"` with an empty or half-written answer. */
function responseText(response: AssistantMessage, model: Model<any>): string {
  if (response.stopReason === "error" || response.stopReason === "aborted") {
    throw new Error(
      `PDF analysis with '${modelLabel(model)}' failed (${response.stopReason}): `
      + (response.errorMessage ?? "the provider returned no error message"),
    );
  }
  if (response.stopReason === "length") {
    throw new Error(
      `PDF analysis with '${modelLabel(model)}' hit the ${OUTPUT_TOKEN_CAP}-token output cap before it finished; `
      + "read a smaller page range.",
    );
  }

  const text = response.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  return text || "No text extracted from PDF.";
}

/** Everything one read produced, in the shape the tool reports. */
export interface PdfReadResult {
  text: string;
  pageCount: number;
  /** The model that read the document whole, when one did. */
  pdfModel?: string;
  /** Local extraction details, when the file was read without a model. */
  local?: {
    imagesDir: string;
    images: ExtractedImage[];
    imageWindow: PageRange;
    requested?: PageRange;
    truncated: boolean;
    textPages: number;
  };
}

/** Read a PDF.
 *
 *  `pages` asks for a window, which only local extraction can honour, so it
 *  always takes the local path. Without `pages`, a configured document model
 *  reads the whole file and anything else is extracted locally.
 *
 *  A provider that refuses the document gets its own error back, with the page
 *  count and the `pages` escape appended — that is the moment to ask for a
 *  window. */
export async function extractPdf(
  model: Model<any> | undefined,
  filePath: string,
  runtime: ModelRuntime,
  pages?: unknown,
  signal?: AbortSignal,
  onStage?: (message: string) => void,
): Promise<PdfReadResult> {
  const stage = onStage ?? (() => {});

  let pageCount: number;
  try {
    pageCount = await pageCountOf(filePath);
  } catch (error) {
    if (isPasswordError(error)) {
      throw new Error("it is password protected. Try using a CLI tool to extract or convert the PDF.");
    }
    throw error;
  }
  stage(`[PDF: ${pageCount === 1 ? "1 page" : `${pageCount} pages`}]`);
  if (pageCount < 1) {
    throw new Error("it has no pages.");
  }

  const raw = pages === "" ? undefined : pages;
  let requested: PageRange | undefined;
  if (raw !== undefined) {
    requested = parsePageRange(raw);
    if (!requested) throw new Error(invalidPagesMessage(raw));
  }

  const documentModel = model && supportsPdfDocument(model) ? model : undefined;

  if (documentModel && !requested) {
    stage(`Reading the document with ${modelLabel(documentModel)}…`);
    try {
      return {
        text: await analyzePdfWithModel(
          documentModel,
          await fs.promises.readFile(filePath),
          runtime,
          DEFAULT_PDF_PROMPT,
          signal,
        ),
        pageCount,
        pdfModel: modelLabel(documentModel),
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${reason} ${pageRangeHint(filePath, pageCount)}`);
    }
  }

  // Local path: `pages` picks the image window, the text covers the document
  // from the start until the character ceiling is reached.
  const imageWindow = requested
    ? windowFor(requested, pageCount)
    : { start: 1, end: Math.min(pageCount, MAX_IMAGE_PAGES_PER_CALL) };
  stage(
    imageWindow.end >= imageWindow.start
      ? `Extracting text and image window ${imageWindow.start}-${imageWindow.end}…`
      : "Extracting text…",
  );

  let extraction;
  try {
    extraction = await extractPdfLocally(filePath, imageWindow, signal);
  } catch (error) {
    if (isPasswordError(error)) {
      throw new Error("it is password protected. Try using a CLI tool to extract or convert the PDF.");
    }
    throw error;
  }

  const header = localHeader(extraction, requested, pageCount);
  return {
    text: `${header}\n\n${extraction.text}`,
    pageCount,
    local: {
      imagesDir: extraction.imagesDir,
      images: extraction.images,
      imageWindow: extraction.imageWindow,
      requested,
      truncated: extraction.truncated,
      textPages: extraction.textPages,
    },
  };
}

/** The line above a locally extracted read: what was read, where the images
 *  went, and — when a `pages` window was clamped — what was actually covered. */
function localHeader(
  extraction: { images: ExtractedImage[]; imagesDir: string; imageWindow: PageRange; truncated: boolean; textPages: number },
  requested: PageRange | undefined,
  pageCount: number,
): string {
  const pages = pageCount === 1 ? "1 page" : `${pageCount} pages`;
  const { imageWindow } = extraction;
  const parts = [`[PDF: ${pages}, read locally`];
  if (extraction.textPages < pageCount) {
    parts.push(`text from pages 1-${extraction.textPages}${extraction.truncated ? ", truncated" : ""}`);
  }
  const clamped = requested && (requested.start !== imageWindow.start || requested.end !== imageWindow.end);
  if (extraction.images.length > 0) {
    const shown = `${extraction.images.length} image${extraction.images.length === 1 ? "" : "s"} `
      + `from pages ${imageWindow.start}-${imageWindow.end} in ${extraction.imagesDir}`;
    parts.push(clamped ? `${shown} (requested ${requested.start}-${requested.end}; ${MAX_IMAGE_PAGES_PER_CALL} pages per call)` : shown);
  } else {
    parts.push("no images");
  }
  return `${parts.join(" · ")}]`;
}

/** Appended to a provider's refusal: the two facts that make a window request
 *  possible, the size and the page count. */
function pageRangeHint(filePath: string, pageCount: number): string {
  const size = formatFileSize(fs.statSync(filePath).size);
  const example = `pages: "1-${Math.min(pageCount, MAX_IMAGE_PAGES_PER_CALL)}"`;
  return `(the document has ${pageCount} ${pageCount === 1 ? "page" : "pages"}, ${size}; `
    + `pass \`pages\` to read a window instead, e.g. ${example}).`;
}

export function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const __pdfCoreTest = {
  expandHome,
  isPdfFile,
  supportsPdfDocument,
  mergeHeaders,
  parsePageRange,
  invalidPagesMessage,
  formatFileSize,
  windowFor,
  localHeader,
  pageRangeHint,
};
