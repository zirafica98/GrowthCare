import { SupabaseClient } from '@supabase/supabase-js';
import { appError } from '../data/errors';
import { OcrInput, OcrOutput, OcrProvider } from './ocr-provider';

/** Max PDF pages read per document (reports are 1–3 pages; keeps phones responsive). */
const MAX_PDF_PAGES = 6;
/** A PDF page with fewer characters than this in its text layer is treated as a scan. */
const MIN_TEXT_LAYER_CHARS = 40;

/**
 * On-device OCR with Tesseract (Serbian Latin + English). Everything runs
 * locally; only the language model is downloaded (once, cached).
 *  - JPG/PNG/WebP: read directly.
 *  - HEIC/HEIF: decoded by the browser (Safari/iOS) to PNG first.
 *  - PDF: the embedded text layer is used when present (exact, instant);
 *    scanned pages are rendered with pdf.js and read with Tesseract.
 */
export class BrowserOcrProvider implements OcrProvider {
  readonly name = 'tesseract';

  supports(mimeType: string): boolean {
    return /^image\/(png|jpe?g|webp|bmp|gif|heic|heif)$/i.test(mimeType) || mimeType === 'application/pdf';
  }

  async recognize(input: OcrInput, onProgress?: (p: number) => void): Promise<OcrOutput> {
    if (!this.supports(input.mimeType)) throw appError('ocr', null, 'Ovaj format se ne može očitati na uređaju. Unesite podatke ručno.');
    if (input.mimeType === 'application/pdf') return this.recognizePdf(input.file, onProgress);
    // Phone photos (12+ MP) are downscaled first: faster, and avoids running out of memory on iPhone.
    const image = await decodeToPng(input.file);
    return this.withWorker(async (read) => {
      const r = await read(image, (p) => onProgress?.(p));
      return { text: r.text, confidence: r.confidence, provider: this.name };
    });
  }

  private async recognizePdf(file: Blob, onProgress?: (p: number) => void): Promise<OcrOutput> {
    const pdfjs = await import('pdfjs-dist');
    pdfjs.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.min.mjs';
    const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
    const pdf = await task.promise;
    try {
      const count = Math.min(pdf.numPages, MAX_PDF_PAGES);
      const texts: string[] = [];
      const scanned: number[] = [];
      for (let i = 1; i <= count; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const text = content.items.map((it) => ('str' in it ? it.str + (it.hasEOL ? '\n' : '') : '')).join('');
        texts[i - 1] = text;
        if (text.replace(/\s/g, '').length < MIN_TEXT_LAYER_CHARS) scanned.push(i);
      }
      if (!scanned.length) {
        onProgress?.(100);
        return { text: texts.join('\n\n'), confidence: 95, provider: 'pdf-text' };
      }
      // Scanned pages → render to an image and OCR them.
      const confidences: number[] = [];
      await this.withWorker(async (read) => {
        for (const [n, i] of scanned.entries()) {
          const page = await pdf.getPage(i);
          const viewport = page.getViewport({ scale: 2.5 });
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          await page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport }).promise;
          const png = await canvasToBlob(canvas);
          canvas.width = canvas.height = 0;
          const r = await read(png, (p) => onProgress?.(Math.round(((n + p / 100) / scanned.length) * 100)));
          texts[i - 1] = r.text;
          if (r.confidence != null) confidences.push(r.confidence);
        }
      });
      const confidence = confidences.length ? confidences.reduce((a, b) => a + b, 0) / confidences.length : null;
      return { text: texts.join('\n\n'), confidence, provider: this.name };
    } finally {
      void task.destroy();
    }
  }

  /** One Tesseract worker for all pages of a document. */
  private async withWorker<T>(fn: (read: (img: Blob, onProgress: (p: number) => void) => Promise<{ text: string; confidence: number | null }>) => Promise<T>): Promise<T> {
    // tesseract.js is CommonJS: the production bundle exposes it under `default`.
    const mod = (await import('tesseract.js')) as typeof import('tesseract.js') & { default?: typeof import('tesseract.js') };
    const createWorker = mod.createWorker ?? mod.default?.createWorker;
    if (!createWorker) throw appError('ocr', null, 'OCR modul nije učitan.');
    let report: (p: number) => void = () => undefined;
    const worker = await createWorker(['srp_latn', 'eng'], 1, {
      logger: (m: { status: string; progress: number }) => {
        if (m.status === 'recognizing text') report(Math.round(m.progress * 100));
      },
    });
    try {
      return await fn(async (img, onProgress) => {
        report = onProgress;
        const { data } = await worker.recognize(img);
        return { text: data.text, confidence: data.confidence ?? null };
      });
    } finally {
      await worker.terminate();
    }
  }
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(appError('ocr'))), 'image/png'));
}

/** Longest side for OCR input; plenty for A4 text, far below phone camera resolution. */
const OCR_MAX_SIDE = 2600;

/**
 * Decode with the browser (also HEIC on Safari/iOS) and re-encode as PNG,
 * downscaled to OCR_MAX_SIDE.
 */
async function decodeToPng(file: Blob): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, OCR_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await canvasToBlob(canvas);
  } catch {
    throw appError('ocr', null, 'Ovaj pregledač ne može da otvori ovu sliku (npr. HEIC van Safarija). Otpremite JPG/PNG ili PDF, ili unesite podatke ručno.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Server-side OCR through the `ocr-extract` Edge Function. The function
 * downloads the file from private storage itself (after checking the caller's
 * family membership) and calls whichever provider is configured server-side.
 */
export class EdgeOcrProvider implements OcrProvider {
  readonly name = 'edge';
  constructor(private readonly sb: SupabaseClient) {}

  supports(): boolean {
    return true;
  }

  async recognize(input: OcrInput): Promise<OcrOutput> {
    const { data, error } = await this.sb.functions.invoke<OcrOutput>('ocr-extract', {
      body: { document_id: input.documentId },
    });
    if (error || !data) throw appError('ocr', error);
    return data;
  }
}

/** Deterministic provider for demos and tests. */
export class MockOcrProvider implements OcrProvider {
  readonly name = 'mock';
  constructor(private readonly text = MOCK_LAB_TEXT, private readonly fail = false) {}

  supports(): boolean {
    return true;
  }

  async recognize(): Promise<OcrOutput> {
    await new Promise((r) => setTimeout(r, 600));
    if (this.fail) throw appError('ocr');
    return { text: this.text, confidence: 88, provider: this.name };
  }
}

export const MOCK_LAB_TEXT = `BIOHEMIJSKA LABORATORIJA
Datum uzorkovanja: 12.10.2026.
Laboratorijski nalazi urađeni 12.10.2026.: IGF-1 245.6 [100-400] (ng/mL), TSH 2.1 [0.4-4.0] (mIU/L), FT4 16.8 [12-22] (pmol/L), IGF-BP3 4.8 [2.8-6.3] (mg/L)`;
