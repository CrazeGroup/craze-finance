import type { OcrLine, OcrSuggestion } from '@/lib/ocr';
// Facturas mensuales de Wolffstore GmbH (fulfillment B2C, "Fulfillment Abrechnung <Monat>"): se reparten en dos líneas
// - almacenaje → AA-00047 LOGISTIC COSTS - Storage B2C (6740 02): Lagergebühren / Lager (m³-Tage), Wareneingang,
//   Warenannahme (también la de devoluciones), Lagerarbeiten e Inventurarbeiten
// - todo lo demás → AA-00118 LOGISTIC COSTS - Outgoing Freights B2C: Pick & Pack, DHL / Versand y recargos, material de
//   embalaje, tickets de soporte y cuota fija
// Cada posición del PDF termina en "<Gesamt netto> <MwSt>% <E-Preis> <Gesamt brutto>"; la suma de las posiciones tiene
// que dar el "Gesamtpreis Netto" (si no, no se reparte y se avisa). Revisado con las 11 facturas de enero a noviembre de
// 2026, en los dos formatos (por secciones "*****Lager" hasta mayo y con códigos FF-… desde junio).
// Los abonos de Wolffstore (daños de DHL reconocidos) van a envíos: AA-00118.
export const WOLFF_STORAGE = { number: 'AA-00047', description: 'LOGISTIC COSTS - Storage B2C' };
export const WOLFF_SHIPPING = { number: 'AA-00118', description: 'LOGISTIC COSTS - Outgoing Freights B2C' };

const num = (s: string) => parseFloat(s.replace(/\./g, '').replace(',', '.'));
const r2 = (n: number) => Math.round(n * 100) / 100;
const POSITION = /(-?[\d.]+,\d{2})\s+(\d+)%\s+(-?[\d.]+,\d{2})\s+(-?[\d.]+,\d{2})/g;
const STORAGE = /warenannahme|wareneingang|lager|inventur/i;

export const isWolffstore = (vendorName: string) => /wolff\s*store/i.test(vendorName);

export function wolffstoreSplit(text: string): { net: number; storage: number; shipping: number; positions: number } | null {
  const netM = text.match(/Gesamtpreis Netto\s*([\d.]+,\d{2})/i);
  if (!netM) return null;
  const net = num(netM[1]);
  // Solo el cuerpo: sin los totales del final ni los arrastres de página
  const body = text.slice(0, netM.index).replace(/Zwischensumme\s*[\d.]+,\d{2}|Übertrag von Seite \d+(\s*[\d.]+,\d{2})?/gi, ' ');
  let storage = 0, sum = 0, positions = 0, last = 0;
  for (const m of body.matchAll(POSITION)) {
    const desc = body.slice(last, m.index);
    last = m.index! + m[0].length;
    const v = num(m[1]);
    if (!v) continue;
    positions++;
    sum += v;
    if (STORAGE.test(desc)) storage += v;
  }
  if (!positions || Math.abs(r2(sum) - net) > 0.05) return null;
  storage = r2(storage);
  return { net, storage, shipping: r2(net - storage), positions };
}

// Regla del OCR (después de los importes y el IVA): sustituye las líneas del modelo por almacenaje + envíos, con el grupo
// de IVA de la línea del modelo (19% SERVICES en las facturas, OHNE MWST en los abonos de daños DHL)
export function wolffstoreRules(s: OcrSuggestion, text: string, vendorName: string, warnings: string[]) {
  if (!isWolffstore(vendorName)) return;
  const items = s.lines.filter(l => l.lineType !== 'Comment');
  const taxCode = items[0]?.taxCode || (s.documentType === 'credit_note' ? 'OHNE MWST' : '19% SERVICES');
  const line = (it: { number: string; description: string }, amount: number): OcrLine =>
    ({ lineType: 'Item', number: it.number, description: it.description, description2: '', quantity: 1, unitCost: amount, taxCode });
  if (s.documentType === 'credit_note') {
    // Abono (daños de DHL reconocidos): todo a envíos; sin IVA en el PDF ("zzgl. 0,00% MwSt.") → OHNE MWST, como
    // CRZ-PC26-00005 / 00130 / 00557
    const noVat = s.vat === 0;
    for (const l of items) {
      if (l.number === WOLFF_STORAGE.number) Object.assign(l, { number: WOLFF_SHIPPING.number, description: WOLFF_SHIPPING.description });
      if (noVat) l.taxCode = 'OHNE MWST';
    }
    s.comment += ` · Wolffstore credit note (DHL damages) → AA-00118${noVat ? ', OHNE MWST' : ''}.`;
    return;
  }
  const split = wolffstoreSplit(text);
  if (!split) {
    warnings.push('Wolffstore: the invoice positions could not be read to split storage (AA-00047) and shipping (AA-00118): split the amount by hand.');
    return;
  }
  const comments = s.lines.filter(l => l.lineType === 'Comment');
  s.lines = [
    ...(split.storage ? [line(WOLFF_STORAGE, split.storage)] : []),
    ...(split.shipping ? [line(WOLFF_SHIPPING, split.shipping)] : []),
    ...comments,
  ];
  s.net = split.net;
  s.comment += ` · Wolffstore: storage ${split.storage.toFixed(2)} (Lager, Wareneingang, Warenannahme → AA-00047) + shipping ${split.shipping.toFixed(2)} (pick & pack, DHL, material, support → AA-00118), from the ${split.positions} positions of the PDF.`;
}
