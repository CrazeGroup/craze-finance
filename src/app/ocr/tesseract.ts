'use client';

import type { Worker } from 'tesseract.js';
import { isExpenseReport } from '@/lib/ocrExpenses';

// OCR en el navegador (Tesseract, sin IA ni coste) para los PDFs sin texto: capturas de pantalla (recibos de Uber) y
// escaneos. Cada página se pinta a ~2000 px de ancho y se lee en alemán, inglés y español. El worker (unos MB con los
// idiomas) se carga la primera vez y se reutiliza
const MAX_PAGES = 3;
// Spesenabrechnung: el IVA sale de los tickets escaneados detrás del resumen, así que se leen todas las páginas (con 3 no
// llegaba ninguno: hay informes de 45 páginas, feedback 23.12.2026), con varios workers a la vez
const MAX_REPORT_PAGES = 120;
const newWorker = () => import('tesseract.js').then(t => t.createWorker(['deu', 'eng', 'spa']));
let worker: Promise<Worker> | null = null;
const getWorker = () => (worker ??= newWorker());

async function openPdf(file: File) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // pdfjs-dist completo (build legacy, para navegadores no muy recientes) y no el pdf.js de unpdf: el de unpdf viene recortado y nunca carga los decodificadores wasm (JBIG2 /
  // CCITT, JPEG 2000), así que esas páginas salían en blanco aunque se le pasara wasmUrl (23.12.2026). El worker y los wasm están en public/pdfjs-wasm, de la misma versión que pdfjs-dist (6.1.200)
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdfjs-wasm/pdf.worker.min.mjs';
  return pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), wasmUrl: '/pdfjs-wasm/' }).promise;
}
type Pdf = Awaited<ReturnType<typeof openPdf>>;

async function renderPage(pdf: Pdf, p: number) {
  const page = await pdf.getPage(p);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(4, 2000 / base.width) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;
  page.cleanup();
  return canvas;
}

// Página girada: el escáner de Iberia entrega tickets boca abajo y Tesseract lee basura con poca confianza (36–52 frente a
// 55–85 derechos, feedback 17.12.2026). Con confianza baja se prueba la página girada 180° (y, si sigue baja, 90° y
// 270°) y se queda la lectura más fiable
const LOW_CONFIDENCE = 60;
// Una captura de lado puede dar letras sueltas con confianza 69 (Canva, girada 90°: "g (+) (+) 2 [=] o"; derecha, 93): además
// de la confianza, la lectura tiene que tener palabras (feedback 24.12.2026)
const readable = (t: string) => { const w = t.split(/\s+/).filter(Boolean); return w.length > 0 && w.filter(x => /[\p{L}\d]{3,}/u.test(x)).length / w.length >= 0.3; };
const quality = (d: { text: string; confidence: number }) => d.confidence - (readable(d.text) ? 0 : 50);
function rotated(src: HTMLCanvasElement, deg: 90 | 180 | 270) {
  const c = document.createElement('canvas');
  const side = deg !== 180;
  c.width = side ? src.height : src.width;
  c.height = side ? src.width : src.height;
  const ctx = c.getContext('2d')!;
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(deg * Math.PI / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}

async function readPage(w: Worker, pdf: Pdf, p: number) {
  const canvas = await renderPage(pdf, p);
  let best = (await w.recognize(canvas)).data;
  for (const deg of [180, 90, 270] as const) {
    if (quality(best) >= LOW_CONFIDENCE) break;
    const r = (await w.recognize(rotated(canvas, deg))).data;
    if (quality(r) > quality(best)) best = r;
  }
  canvas.width = canvas.height = 0;
  return best.text;
}

export async function ocrPdf(file: File, onPage?: (done: number, total: number) => void) {
  const w = await getWorker();
  const pdf = await openPdf(file);
  const texts: string[] = [];
  for (let p = 1; p <= Math.min(pdf.numPages, MAX_PAGES); p++) texts.push(await readPage(w, pdf, p));
  if (pdf.numPages > MAX_PAGES && isExpenseReport(texts.join('\n'))) {
    const total = Math.min(pdf.numPages, MAX_REPORT_PAGES);
    let next = MAX_PAGES + 1, done = MAX_PAGES;
    onPage?.(done, total);
    const run = async (wk: Worker) => {
      while (next <= total) {
        const p = next++;
        // (una página que falla no tira la lectura del resto)
        texts[p - 1] = await readPage(wk, pdf, p).catch(() => '');
        onPage?.(++done, total);
      }
    };
    const extra = Math.max(0, Math.min(6, (navigator.hardwareConcurrency || 2) - 1, total - MAX_PAGES) - 1);
    await Promise.all([run(w), ...Array.from({ length: extra }, async () => {
      const wk = await newWorker().catch(() => null);
      if (!wk) return;
      try { await run(wk); } finally { await wk.terminate(); }
    })]);
  }
  // (páginas separadas por \f: la regla de Spesenabrechnung busca el ticket de cada fila en su página)
  return texts.join('\n\f\n');
}
