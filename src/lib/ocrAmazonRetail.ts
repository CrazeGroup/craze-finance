import type { HistoryInvoice, OcrSuggestion } from '@/lib/ocr';
// Compras en amazon.de / amazon.es (Amazon Business o Marketplace) a nombre de CRAZE, no los documentos de Vendor Central
// (feedback 29.12.2026). Todas llevan un nº de pedido 302-1234567-1234567 y la misma maqueta: tabla "USt. % /
// Zwischensumme / USt." ("IVA % / Precio total / IVA"), "Rechnungsdatum /Lieferdatum", "Rechnungsnummer". Se registran
// siempre en el mismo proveedor de cada empresa sea quien sea el vendedor (un tercero o Amazon Business EU), con
// una sola línea por tipo de IVA. Antes salía el destinatario del envío (un empleado, con las líneas de su
// informe de gastos), y la fecha del pedido en vez de la de la factura
export const AMAZON_RETAIL_VENDOR: Record<string, string> = { CRAZE: '7300238', 'Craze Iberia SL': 'VE-00064' };

const ORDER_NO = /(?<![\d-])\d{3}-\d{7}-\d{7}(?![\d-])/;
export type AmazonRetail = {
  invoice: boolean; // false = resumen del pedido o documento del vendedor que no es una factura
  summary: boolean; // "Übersicht zur Bestellung"
  no: string; date: string; vat: { pct: number; net: number; vat: number }[]; total: number; product: string;
};
const num = (s: string) => { const x = s.replace(/\s/g, ''); return parseFloat(`${x.slice(0, -3).replace(/[.,]/g, '')}.${x.slice(-2)}`); };
const r2 = (n: number) => Math.round(n * 100) / 100;
const AMT = '\\d{1,3}(?:[.,\\s]?\\d{3})*[.,]\\d{2}';

// dates: el lector de fechas de ocr.ts (en orden de aparición)
export function amazonRetail(text: string, dates: (t: string) => { index: number; iso: string }[]): AmazonRetail | null {
  if (!/amazon/i.test(text) || !ORDER_NO.test(text) || !/\bASIN\b|Bestellte Artikel|Productos pedidos|Items Ordered/i.test(text)) return null;
  const t = text.replace(/\s+/g, ' ');
  const after = (re: RegExp) => { const m = t.match(re); return m ? dates(t.slice(m.index! + m[0].length, m.index! + m[0].length + 30))[0]?.iso || '' : ''; };
  const summary = /Dies ist keine Rechnung|Übersicht zur Bestellung|no es una factura|this is not an? (?:vat )?invoice/i.test(t);
  const no = t.match(/(?:Rechnungsnummer|N[úu]mero de la factura|N[úu]mero del documento|Invoice (?:number|#))\s*:?\s*((?=[A-Z-]*\d)[A-Z0-9][A-Z0-9-]{5,})/i)?.[1] || (summary ? t.match(ORDER_NO)![0] : '');
  const date = after(/Rechnungsdatum(?: ?\/ ?Lieferdatum)?\s*:?/i) || after(/Fecha de la factura(?: ?\/ ?Fecha de la entrega)?\s*:?/i)
    || after(/Invoice date(?: ?\/ ?Delivery date)?\s*:?/i) || after(/Fecha de env[íi]o\s*:?/i) || after(/(?:Bestellung aufgegeben am|Bestelldatum|Fecha del pedido|Order date)\s*:?/i);
  // Una fila por tipo de IVA; la tabla puede repetirse en la segunda página
  const vat: AmazonRetail['vat'] = [];
  for (const m of text.matchAll(new RegExp(`^\\s*(\\d{1,2}(?:[.,]\\d+)?)\\s?%\\s+(${AMT})\\s?(?:€|EUR)\\s+(${AMT})\\s?(?:€|EUR)\\s*$`, 'gm'))) {
    const row = { pct: parseFloat(m[1].replace(',', '.')), net: num(m[2]), vat: num(m[3]) };
    if (Math.abs(row.net * row.pct / 100 - row.vat) > 0.05 || vat.some(v => v.pct === row.pct && v.net === row.net)) continue;
    vat.push(row);
  }
  const totals = [...t.matchAll(new RegExp(`(?:Zahlbetrag|Rechnungssumme|Gesamtpreis|Gesamtsumme|Total pendiente|Total de la factura|Invoice total|Total payable)\\s*:?\\s*(${AMT})\\s?(?:€|EUR)`, 'gi'))].map(m => num(m[1]));
  const total = Math.max(0, ...totals) || r2(vat.reduce((a, v) => a + v.net + v.vat, 0));
  if (!total) return null;
  const at = text.search(/Bestellinformationen|Informaci[óo]n del pedido|Bestellte Artikel|Order information/i);
  const product = (at < 0 ? '' : text.slice(at, at + 1500)).replace(/\s+/g, ' ');
  return { invoice: !summary && !/Detalles del documento|N[úu]mero del documento/i.test(t), summary, no, date, vat, total, product };
}

// Lo que se lleva a AA-00036 General expenses y no a AA-00029 Office supplies: comida, limpieza, carretillas, globos
const GENERAL = /\b(chicles?|caramelos?|chocolates?|galletas?|bombones|snacks?|caf[ée]|kaffee|coffee|kekse|getr[äa]nke?|bebidas?|detergente|lej[íi]a|limpiador|fregona|papel higi[ée]nico|toilettenpapier|sp[üu]lmittel|waschmittel|reiniger|seife|jab[óo]n|carretilla|sackkarre|luftballons?|ballongas|helium)\b/i;

// Sustituye la propuesta: una línea por tipo de IVA. Devuelve false si los importes no cuadran con el total (se queda la normal)
export function amazonRetailRules(s: OcrSuggestion, d: AmazonRetail, company: string, history: HistoryInvoice[], items: { no: string; name: string }[], warnings: string[]) {
  const german = company === 'CRAZE';
  if (!AMAZON_RETAIL_VENDOR[company]) return false;
  const sum = r2(d.vat.reduce((a, v) => a + v.net + v.vat, 0));
  const table = d.vat.length > 0 && Math.abs(sum - d.total) <= 0.05;
  const no = GENERAL.test(d.product) ? 'AA-00036' : 'AA-00029';
  const seen = history.flatMap(h => h.lines).find(l => l.number === no);
  const base = { lineType: 'Item', number: no, description: seen?.description || items.find(i => i.no === no)?.name || '', description2: '', quantity: 1 };
  const free = german ? 'OHNE MWST' : 'IVA TICKET';
  const domestic = german ? [19, 7] : [21, 10, 4];
  const charged = d.vat.some(v => v.vat > 0);
  // Solo da derecho a deducir una factura con IVA del país: si no, una línea por el total sin IVA
  if (!d.invoice || (charged && d.vat.some(v => v.vat > 0 && !domestic.includes(v.pct))) || !table) {
    s.lines = [{ ...base, unitCost: d.total, taxCode: free }];
    s.net = s.total = d.total; s.vat = 0;
    if (!d.invoice) warnings.push(`Amazon: this document is ${d.summary ? 'an order summary' : 'a seller document'}, not an invoice: proposed for the total with ${free}. Download the invoice from Amazon to deduct the VAT.`);
    else if (table) warnings.push(`Amazon: foreign VAT in the PDF, not deductible: proposed for the total with ${free}.`);
    else warnings.push(`Amazon: the VAT table could not be read: proposed for the total with ${free}. Check the VAT.`);
  } else if (german) {
    // 19 % alemán: grupo NAC (el proveedor está en UE, donde 19% GOODS es el 0 %). 0 % desde otro país de la UE: grupo UE
    s.vatBusPostingGroup = charged ? 'NAC' : 'UE';
    const kind = no === 'AA-00029' ? 'GOODS' : 'SERVICES';
    s.lines = d.vat.map(v => ({ ...base, unitCost: v.net, taxCode: v.pct === 7 ? (kind === 'GOODS' ? '7% GOODS' : '7% SERVICE') : v.pct === 19 || !charged ? `19% ${kind}` : 'OHNE MWST' }));
  } else {
    // Iberia: 21 % en IVA21 por el neto; la comida (10 % / 4 %) no se deduce, IVA TICKET por el total
    s.lines = d.vat.map(v => v.pct === 21 ? { ...base, unitCost: v.net, taxCode: 'IVA21' } : { ...base, unitCost: r2(v.net + v.vat), taxCode: v.vat ? 'IVA TICKET' : 'EXENTO' });
  }
  if (table && d.invoice) {
    s.net = r2(s.lines.reduce((a, l) => a + l.unitCost, 0));
    s.total = d.total; s.vat = r2(d.total - s.net);
  }
  s.documentType = 'invoice';
  if (d.no) s.invoiceNo = d.no;
  if (d.date) s.invoiceDate = s.postingDate = s.dueDate = d.date;
  s.source = { invoiceNo: d.no ? 'rule' : 'guess', invoiceDate: d.date ? 'rule' : 'guess' };
  s.generic = undefined; s.modelSimilarity = undefined; s.itemFromPdf = undefined;
  s.comment = `Amazon purchase: one line per VAT rate, ${no} by the product (check the item).`;
  return true;
}
