/**
 * pdf tools — `read_pdf`, the model-callable entry point for PDF documents.
 *
 * The tool decides between two reads (see core.ts): a model whose API carries a
 * PDF document reads the whole file, and everything else is extracted locally
 * with pdfjs — text layer plus page images written to disk, which the model then
 * `read`s if it needs them. `pages` always asks for the local window, because a
 * document request has no page range.
 *
 * pi's `read` stays pi's: its description and schema cannot be extended from an
 * extension, and it keeps returning raw bytes for a `.pdf` path.
 */

import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { getPdfModelKey, parseModelKey, setPdfModelKey } from "../../settings.js";
import { renderToolTextResult } from "../../utils/tool-output.js";
import { MAX_IMAGE_PAGES_PER_CALL } from "./extract.js";
import { expandHome, extractPdf, isPdfFile, supportsPdfDocument } from "./core.js";

const readPdfParams = Type.Object({
  path: Type.String({ description: "Path to the PDF file (relative or absolute)" }),
  pages: Type.Optional(
    Type.String({
      description:
        `Page range to read, 1-indexed: "1-5", "3", or "10-20". At most ${MAX_IMAGE_PAGES_PER_CALL} pages of images per call. `
        + `Omit it for the whole document; pass it to read a window, or to get another window's images.`,
    }),
  ),
});

/** Machine-readable result for codemode / MCP callers. The model still
 *  receives the text layer on the `content` channel; the structured value
 *  carries the document's page count and, for a local read, the image files
 *  written to disk, so a script can `read` one without parsing the header. */
const ReadPdfOutputSchema = Type.Object({
  ok: Type.Boolean(),
  pageCount: Type.Optional(Type.Number()),
  local: Type.Optional(Type.Boolean()),
  pdfModel: Type.Optional(Type.String()),
  imagesDir: Type.Optional(Type.String()),
  images: Type.Array(
    Type.Object({
      page: Type.Number(),
      path: Type.String(),
      width: Type.Number(),
      height: Type.Number(),
    }, { additionalProperties: false }),
  ),
});

const readPdfDescription =
  `Read a PDF file's contents. Use this for .pdf paths — \`read\` returns their raw bytes. `
  + `The text layer is read directly; images embedded in the document are written to disk and referenced as `
  + `\`[image: /path (WxH)]\`, so \`read\` one when it matters. A model configured for PDFs reads the whole `
  + `document instead. Pass \`pages\` (for example pages: "1-5") to read a window of a long document.`;

/** The model a PDF read goes to: the one configured in /dp-model, else the
 *  session's model — and only when that model's API can carry a PDF document.
 *  A configured model that cannot is cleared, so the next read stops asking. */
function resolveTargetModel(ctx: ExtensionContext): Model<any> | undefined {
  const pdfKey = getPdfModelKey();
  if (!pdfKey) {
    return ctx.model && supportsPdfDocument(ctx.model) ? ctx.model : undefined;
  }

  const parsed = parseModelKey(pdfKey);
  if (!parsed) {
    ctx.ui?.notify(`PDF model '${pdfKey}' is not a provider/model key; reading PDFs locally.`, "warning");
    setPdfModelKey(null);
    return undefined;
  }

  const model = ctx.modelRegistry.find(parsed.provider, parsed.modelId);
  if (!model) {
    // Not loaded in this session (provider offline, or a typo): read locally and
    // keep the setting, so a provider that comes back later still works.
    return undefined;
  }
  if (!supportsPdfDocument(model as Model<any>)) {
    ctx.ui?.notify(
      `PDF model '${pdfKey}' cannot carry a PDF document (its API has no file input); cleared it — reading PDFs locally.`,
      "warning",
    );
    setPdfModelKey(null);
    return undefined;
  }
  return model as Model<any>;
}

export function registerPdfReaderTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "read_pdf",
    label: "read_pdf",
    description: readPdfDescription,
    promptSnippet: "Read a PDF's text and images, or one page window of it",
    parameters: readPdfParams,
    outputSchema: ReadPdfOutputSchema,
    renderResult: renderToolTextResult,
    execute: async (_toolCallId, params, signal, onUpdate, ctx) => {
      const filePath = params.path;
      const absPath = resolve(ctx.cwd, expandHome(filePath));

      try {
        // A non-PDF path is refused here rather than handed to the parser, whose
        // failure says nothing about what the caller actually asked for.
        if (!isPdfFile(absPath)) {
          throw new Error("it is not a PDF document (no %PDF- header).");
        }

        const model = resolveTargetModel(ctx);
        const result = await extractPdf(
          model,
          absPath,
          ctx.modelRegistry,
          params.pages,
          signal,
          // pi renders an update in the tool card as it arrives, so the page
          // count, the extraction and the model call are visible while they run.
          (message) => onUpdate?.({ content: [{ type: "text" as const, text: message }], details: {} }),
        );

        // A text-only read has a nominal window but no images to name.
        const pages = result.local && (result.local.requested || result.local.images.length > 0)
          ? `${result.local.imageWindow.start}-${result.local.imageWindow.end}`
          : undefined;
        return {
          content: [{ type: "text" as const, text: result.text }],
          structuredContent: {
            ok: true,
            pageCount: result.pageCount,
            local: result.local !== undefined,
            ...(result.pdfModel ? { pdfModel: result.pdfModel } : {}),
            ...(result.local
              ? {
                  imagesDir: result.local.imagesDir,
                  images: result.local.images.map((image) => ({
                    page: image.page,
                    path: image.path,
                    width: image.width,
                    height: image.height,
                  })),
                }
              : { images: [] }),
          } as never,
          details: {
            pageCount: result.pageCount,
            ...(result.pdfModel ? { pdfModel: result.pdfModel } : {}),
            ...(pages ? { pages } : {}),
            ...(result.local
              ? { images: result.local.images.length, imagesDir: result.local.imagesDir, local: true }
              : {}),
          },
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Cannot read PDF '${filePath}': ${message}` }],
          isError: true,
          details: {},
          structuredContent: { ok: false } as never,
        };
      }
    },
  });
}
