/**
 * PDF fixtures for the pdf specs — built in memory, so the suite carries no
 * binary and every case states exactly what the document contains.
 *
 * Images are written as raw RGB samples (no `/Filter`), so the fixture needs no
 * JPEG encoder: pdfjs decodes them to the same RGB pixels a DCT image yields.
 */

export interface FixtureImage {
  /** Raw RGB samples, `width * height * 3` bytes. */
  data: Buffer;
  width: number;
  height: number;
  /** Placement on the page, in points. */
  x: number;
  y: number;
  displayWidth: number;
  displayHeight: number;
}

export interface FixturePage {
  lines?: string[];
  image?: FixtureImage;
}

/** A solid-colour image, the shape an embedded scan has once decoded. */
export function makeImage(width: number, height: number, rgb: [number, number, number] = [200, 60, 60]): Buffer {
  const data = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    data[i * 3] = rgb[0];
    data[i * 3 + 1] = rgb[1];
    data[i * 3 + 2] = rgb[2];
  }
  return data;
}

/** Build a PDF. Text lines use the standard Helvetica at 10pt, 13pt apart,
 *  which is what a real document looks like to the extractor. */
export function buildPdf(pages: FixturePage[]): Buffer {
  const objects: Array<string | { dict: string; stream: Buffer }> = [];
  let next = 0;
  const add = (body: string | { dict: string; stream: Buffer }): number => {
    objects[++next] = body;
    return next;
  };

  const catalog = add(""); // filled in below
  const pageTree = add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds: number[] = [];
  // Reusing a FixtureImage across pages references the same PDF XObject.
  const imageIds = new Map<FixtureImage, number>();

  for (const page of pages) {
    const parts: string[] = [];
    let imageId: number | undefined;
    if (page.image) {
      const image = page.image;
      imageId = imageIds.get(image) ?? add({
        dict: `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} `
          + `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${image.data.length} >>`,
        stream: image.data,
      });
      imageIds.set(image, imageId);
      parts.push(`q ${image.displayWidth} 0 0 ${image.displayHeight} ${image.x} ${image.y} cm /Im0 Do Q`);
    }
    if (page.lines?.length) {
      const lines = page.lines
        .map((line, index) => `BT /F1 10 Tf 60 ${780 - index * 13} Td (${escapePdfText(line)}) Tj ET`)
        .join("\n");
      parts.push(lines);
    }
    const content = Buffer.from(parts.join("\n"), "utf8");
    const contentId = add({ dict: `<< /Length ${content.length} >>`, stream: content });
    const resources = `<< /Font << /F1 ${font} 0 R >>`
      + (imageId ? ` /XObject << /Im0 ${imageId} 0 R >>` : "")
      + " >>";
    pageIds.push(add(
      `<< /Type /Page /Parent ${pageTree} 0 R /MediaBox [0 0 612 792] `
      + `/Resources ${resources} /Contents ${contentId} 0 R >>`,
    ));
  }

  objects[catalog] = `<< /Type /Catalog /Pages ${pageTree} 0 R >>`;
  objects[pageTree] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  const offsets: number[] = [];
  let cursor = chunks[0]!.length;
  for (let id = 1; id <= next; id++) {
    offsets[id] = cursor;
    const body = objects[id]!;
    const encoded = typeof body === "string"
      ? Buffer.from(`${id} 0 obj\n${body}\nendobj\n`)
      : Buffer.concat([
        Buffer.from(`${id} 0 obj\n${body.dict}\nstream\n`),
        body.stream,
        Buffer.from("\nendstream\nendobj\n"),
      ]);
    chunks.push(encoded);
    cursor += encoded.length;
  }

  const xref = cursor;
  let tail = `xref\n0 ${next + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= next; id++) {
    tail += `${String(offsets[id] ?? 0).padStart(10, "0")} 00000 n \n`;
  }
  tail += `trailer\n<< /Size ${next + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  chunks.push(Buffer.from(tail));

  return Buffer.concat(chunks);
}

function escapePdfText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** Pages of plain text, `lines` per page. */
export function buildTextPdf(pageCount: number, lines = 3): Buffer {
  return buildPdf(Array.from({ length: pageCount }, (_, page) => ({
    lines: Array.from({ length: lines }, (__, line) => `Page ${page + 1} line ${line + 1}: hello world.`),
  })));
}

/** The same document a scan produces: an image, no text layer. */
export function buildScannedPdf(pageCount: number): Buffer {
  const data = makeImage(400, 300);
  return buildPdf(Array.from({ length: pageCount }, () => ({
    image: { data, width: 400, height: 300, x: 60, y: 300, displayWidth: 300, displayHeight: 225 },
  })));
}
