'use client';

import type { Worker } from 'tesseract.js';

// OCR en el navegador (Tesseract, sin IA ni coste) para los PDFs sin texto: capturas de pantalla (recibos de Uber) y
// escaneos. Cada página se pinta a ~2000 px de ancho y se lee en alemán, inglés y español. El worker (unos MB con los
// idiomas) se carga la primera vez y se reutiliza
const MAX_PAGES = 3;
let worker: Promise<Worker> | null = null;
const getWorker = () => (worker ??= import('tesseract.js').then(t => t.createWorker(['deu', 'eng', 'spa'])));

async function pages(file: File) {
  const { getDocumentProxy } = await import('unpdf');
  // Decodificadores de imagen de pdf.js (JBIG2 / CCITT y JPEG 2000) en public/pdfjs-wasm, de la misma versión que trae
  // unpdf (pdfjs-dist 6.1.200): sin ellos los escaneos con el texto en máscaras JBIG2/CCITT salían en blanco y Tesseract
  // no leía nada (M+F 88328383, feedback 16.12.2026)
  const pdf = await getDocumentProxy(new Uint8Array(await file.arrayBuffer()), { wasmUrl: '/pdfjs-wasm/' } as any);
  const out: HTMLCanvasElement[] = [];
  for (let p = 1; p <= Math.min(pdf.numPages, MAX_PAGES); p++) {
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
    out.push(canvas);
  }
  return out;
}

// Página girada: el escáner de Iberia entrega tickets boca abajo y Tesseract lee basura con poca confianza (36–52 frente a
// 55–85 derechos, feedback 17.12.2026). Con confianza baja se prueba la página girada 180° (y, si sigue baja, 90° y
// 270°) y se queda la lectura más fiable
const LOW_CONFIDENCE = 60;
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

export async function ocrPdf(file: File) {
  const w = await getWorker();
  const texts: string[] = [];
  for (const canvas of await pages(file)) {
    let best = (await w.recognize(canvas)).data;
    for (const deg of [180, 90, 270] as const) {
      if (best.confidence >= LOW_CONFIDENCE) break;
      const r = (await w.recognize(rotated(canvas, deg))).data;
      if (r.confidence > best.confidence) best = r;
    }
    texts.push(best.text);
  }
  // (páginas separadas por \f: la regla de Spesenabrechnung busca el ticket de cada fila en su página)
  return texts.join('\n\f\n');
}
