import { appError } from '../data/errors';

/** Longest side of a page image (px). Enough for OCR and zooming, keeps the PDF small. */
const MAX_SIDE = 2400;
/** A4 width in PDF points; page height follows the image's aspect ratio. */
const PAGE_WIDTH_PT = 595;

/**
 * Combine photos of a multi-page document (one image per page, in order)
 * into a single PDF, entirely on the device. Each image is re-encoded as JPEG
 * (this also decodes HEIC where the browser can) and embedded as-is (DCTDecode),
 * so no PDF library is needed.
 */
export async function imagesToPdf(images: Blob[], filename: string): Promise<File> {
  const pages: Awaited<ReturnType<typeof toJpeg>>[] = [];
  for (const img of images) pages.push(await toJpeg(img));

  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? enc.encode(part) : part;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (n: number, body: () => void) => {
    offsets[n] = length;
    push(`${n} 0 obj\n`);
    body();
    push('\nendobj\n');
  };

  // Object numbers: 1 catalog, 2 pages, then per page: page, content, image.
  const pageRef = (i: number) => 3 + i * 3;
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  object(1, () => push('<< /Type /Catalog /Pages 2 0 R >>'));
  object(2, () => push(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${pageRef(i)} 0 R`).join(' ')}] >>`));
  pages.forEach((p, i) => {
    const w = PAGE_WIDTH_PT;
    const h = Math.round((PAGE_WIDTH_PT * p.height) / p.width);
    const [page, content, image] = [pageRef(i), pageRef(i) + 1, pageRef(i) + 2];
    object(page, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents ${content} 0 R /Resources << /XObject << /Im0 ${image} 0 R >> >> >>`));
    const draw = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    object(content, () => push(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`));
    object(image, () => {
      push(`<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.bytes.length} >>\nstream\n`);
      push(p.bytes);
      push('\nendstream');
    });
  });
  const count = 3 + pages.length * 3;
  const xref = length;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let n = 1; n < count; n++) push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  return new File(chunks as BlobPart[], filename, { type: 'application/pdf' });
}

async function toJpeg(blob: Blob): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
    } catch {
      throw appError('upload', null, 'Jednu od slika ovaj pregledač ne može da otvori (npr. HEIC van Safarija). Izaberite JPG ili PNG.');
    }
    const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff'; // transparent PNG → white paper, not black
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const jpeg = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('JPEG'))), 'image/jpeg', 0.85));
    canvas.width = canvas.height = 0;
    return { bytes: new Uint8Array(await jpeg.arrayBuffer()), width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
}
