import type { HistoryInvoice, OcrLine, OcrSuggestion } from '@/lib/ocr';
// Spesenabrechnung de un empleado (Patrick Hitschmann 7300013, feedback 22.12.2026): una página resumen apaisada
// "Datum | Empfänger | Betrag | Trinkgeld | MwSt. 7% 19% | Beschreibung | Saldo" seguida de los tickets escaneados. Solo
// cuenta el resumen: cada fila es una línea de la factura (1 × importe, Description 2 = "<Empfänger> <dd.mm>"), con el
// artículo de ese Empfänger en las facturas anteriores del empleado (Description 2), si no por el tipo de gasto
// (taxi/vuelo/hotel → viajes, gasolinera/parking → vehículo, restaurante → representación…) y si no el artículo más usado
// del empleado. Nº = "<MES> <AÑO>" de la cabecera ("DEZEMBER 2026", como lo registró Ramon), fecha = la de entrega (expenseReportDate en ocr.ts).
// Los tickets de las páginas siguientes no se leen (el modelo repartía el taxi de 24,30 en 39 líneas de céntimos)

export type ExpenseRow = { date: string; payee: string; amount: number };
export type ExpenseReport = { rows: ExpenseRow[]; total: number | null; period: string; year: number | null; lastDate: string; start: number; end: number };

const AMOUNT = /-?(?:\d{1,3}(?:\.\d{3})+|\d+),\d{2}(?!\d)/g;
const num = (s: string) => parseFloat(s.replace(/\./g, '').replace(',', '.'));
const r2 = (n: number) => Math.round(n * 100) / 100;
const MONTHS: [RegExp, number][] = [
  [/^(januar|january|enero|janvier)$/, 1], [/^(februar|february|febrero|fevrier)$/, 2], [/^(marz|maerz|march|marzo|mars)$/, 3],
  [/^(april|abril|avril)$/, 4], [/^(mai|may|mayo)$/, 5], [/^(juni|june|junio|juin)$/, 6], [/^(juli|july|julio|juillet)$/, 7],
  [/^(august|agosto|aout)$/, 8], [/^(september|septiembre|septembre)$/, 9], [/^(oktober|october|octubre|octobre)$/, 10],
  [/^(november|noviembre|novembre)$/, 11], [/^(dezember|december|diciembre|decembre)$/, 12],
];
const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const monthOf = (w: string) => MONTHS.find(([re]) => re.test(plain(w)))?.[1] || 0;

export const isExpenseReport = (text: string) => /spesen\s*abrechnung|reisekostenabrechnung|expense report|hoja de gastos/i.test(text);

export function expenseReport(text: string): ExpenseReport | null {
  if (!isExpenseReport(text)) return null;
  const head = text.search(/Empf[äa]nger|Recipient|Payee/i);
  if (head < 0) return null;
  const start = text.indexOf('\n', head) + 1;
  const endM = text.slice(start).search(/Datum der Freigabe|Signatur|Unterschrift/i);
  const end = endM < 0 ? text.length : start + endM;
  // Periodo de la cabecera: "Dezember … 2026" o "Januar 2026 - Oktober 2026"
  const header = text.slice(0, head);
  const months = [...header.matchAll(/\p{L}+/gu)].map(m => m[0]).filter(w => monthOf(w));
  const years = [...header.matchAll(/\b(20\d{2})\b/g)].map(m => +m[1]);
  const year = years.length ? Math.max(...years) : null;
  const period = months.length && year
    ? `${[...new Set(months.map(m => m.toUpperCase()))].join(' - ')} ${year}` : '';
  const rows: ExpenseRow[] = [];
  let saldo = 0, lastDate = '';
  const lastMonth = months.length ? monthOf(months[months.length - 1]) : 0;
  for (const line of text.slice(start, end).split('\n')) {
    // (una fecha leída con coma, "15,12 DIOR", no es un importe)
    const amounts = [...line.matchAll(AMOUNT)].filter(m => !(m.index! <= 2 && /^\s+\p{L}/u.test(line.slice(m.index! + m[0].length))));
    if (!amounts.length) continue;
    const first = num(amounts[0][0]);
    let amount = first;
    if (amounts.length >= 2) {
      const bal = num(amounts[amounts.length - 1][0]);
      const diff = r2(bal - saldo);
      // Con propina: Betrag + Trinkgeld = lo que sube el Saldo
      if (Math.abs(diff - first) > 0.01 && amounts.length >= 3 && Math.abs(diff - r2(first + num(amounts[1][0]))) <= 0.01) amount = diff;
      saldo = bal;
    } else saldo = r2(saldo + first);
    const lead = line.slice(0, amounts[0].index).trim();
    const dm = lead.match(/^(\d{1,2})\s*[.,]\s*(\d{1,2})\.?(?:\s*(\d{2,4}))?\s+/);
    let date = '';
    if (dm && year) {
      const d = +dm[1], m = +dm[2];
      if (d >= 1 && d <= 31 && m >= 1 && m <= 12) {
        // (diciembre del informe con una fila de enero: es del año siguiente; al revés, del anterior)
        const y = dm[3] ? (dm[3].length === 2 ? 2000 + +dm[3] : +dm[3]) : (lastMonth && m > lastMonth + 6 ? year - 1 : year);
        date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        if (date > lastDate) lastDate = date;
      }
    }
    // Empfänger: el texto antes del importe sin la fecha; "/////" (leído "71111") = sin nombre
    let payee = (dm ? lead.slice(dm[0].length) : lead).replace(/[€|]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!/\p{L}{2}/u.test(payee)) payee = '';
    rows.push({ date, payee, amount: r2(amount) });
  }
  if (!rows.length) return null;
  const tm = text.slice(end, end + 400).match(AMOUNT);
  const totals = tm ? tm.map(num).filter(n => n > 0) : [];
  return { rows, total: totals.length ? totals[totals.length - 1] : saldo, period, year, lastDate, start, end };
}

// Cabecera y pie de la página resumen, sin las filas (los Empfänger, DIOR / LOUIS VUITTON…, no son el proveedor)
export function expenseZone(text: string) {
  const r = expenseReport(text);
  return r ? `${text.slice(0, r.start)}\n${text.slice(r.end, r.end + 600)}` : null;
}

const payeeKey = (s: string) => plain(s).replace(/\d{1,2}[.,]\d{1,2}\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
// Tipo de gasto por el nombre del Empfänger (artículos OPERATING de CRAZE; solo se usan si el empleado ya los tiene)
const KINDS: [RegExp, string][] = [
  [/\b(aral|shell|esso|jet|avia|agip|eni|omv|tank\w*|tankstelle|parken|parking|park\w*haus|garage|porsche|werkstatt|reifen|adac|maut|vignette|waschanlage|car ?wash|voi|tier|lime|efa)\b/, 'AA-00091'],
  [/\b(taxi|uber|free ?now|bolt|cabify|lufthansa|eurowings|ryanair|easyjet|vueling|iberia|swiss|condor|airline|airlines|flug|flughafen|airport|bahn|db|sbb|renfe|train|zug|hotel|motel|marriott|hilton|hyatt|ibis|novotel|airbnb|booking|fremdenzimmer|sixt|europcar|hertz|avis)\b/, 'AA-00030'],
  [/\b(druck|wirmachendruck|buro|buero|office|staples|papier)\b/, 'AA-00029'],
  [/\b(dm|rossmann|ikea|bauhaus|obi|hornbach|apotheke|apotheka|pharmacy|farmacia|post|dhl|polizei|kantonspolizei|amt|gebuhr)\b/, 'AA-00036'],
  [/\b(restaurant|ristorante|trattoria|pizzeria|pizza|sushi\w*|bar|cafe|caffe|coffee|starbucks|bistro|brasserie|club|beach|mcdonalds?|mc ?donalds|burger|bk|kitchen|grill|steakhouse|osteria|bakery|backerei|baeckerei)\b/, 'AA-00090'],
];

export function expenseReportRules(s: OcrSuggestion, text: string, history: HistoryInvoice[], warnings: string[]) {
  const r = expenseReport(text);
  if (!r) return false;
  // Artículos del empleado: por Empfänger (Description 2 de sus líneas anteriores), los que usa y el más usado
  const byPayee = new Map<string, Map<string, number>>();
  const used = new Map<string, { line: OcrLine; n: number }>();
  for (const h of history) for (const l of h.lines) {
    if (l.lineType === 'Comment' || !l.number) continue;
    const u = used.get(l.number) || { line: l, n: 0 };
    u.n++; used.set(l.number, u);
    const k = payeeKey(l.description2 || '');
    if (k) { const m = byPayee.get(k) || new Map(); m.set(l.number, (m.get(l.number) || 0) + 1); byPayee.set(k, m); }
  }
  const top = [...used.values()].sort((a, b) => b.n - a.n)[0]?.line;
  const model = s.lines.find(l => l.lineType !== 'Comment');
  const taxCode = model?.taxCode || top?.taxCode || 'OHNE MWST';
  let fromHistory = 0, byKind = 0, fallback = 0;
  const pick = (payee: string): OcrLine | undefined => {
    const k = payeeKey(payee);
    const seen = k ? byPayee.get(k) : undefined;
    if (seen) { fromHistory++; return used.get([...seen.entries()].sort((a, b) => b[1] - a[1])[0][0])?.line; }
    const kind = KINDS.find(([re]) => re.test(k))?.[1];
    if (kind && used.has(kind)) { byKind++; return used.get(kind)!.line; }
    fallback++;
    return top || model;
  };
  const lines: OcrLine[] = r.rows.map(row => {
    const it = pick(row.payee);
    const d = row.date ? `${row.date.slice(8, 10)}.${row.date.slice(5, 7)}` : '';
    return {
      lineType: it?.lineType || 'Item', number: it?.number || '', description: it?.description || '',
      description2: [row.payee, d].filter(Boolean).join(' ').slice(0, 50), quantity: 1, unitCost: row.amount, taxCode: it?.taxCode || taxCode,
    };
  });
  const sum = r2(r.rows.reduce((a, x) => a + x.amount, 0));
  s.lines = lines;
  s.net = s.total = sum; s.vat = 0;
  if (r.total != null && Math.abs(r.total - sum) > 0.01) warnings.push(`Expense report: the ${r.rows.length} rows add up to ${sum.toFixed(2)} and the report total is ${r.total.toFixed(2)}: check the amounts.`);
  if (r.period) s.invoiceNo = r.period;
  if (r.lastDate) s.invoiceDate = s.postingDate = r.lastDate;
  // (processPdf los vuelve a poner tras fieldHelpFor, que elige nº y fecha entre lo leído en el PDF)
  (s as OcrSuggestion & { expense?: { invoiceNo: string; invoiceDate: string } }).expense = { invoiceNo: r.period, invoiceDate: r.lastDate };
  s.modelSimilarity = undefined;
  s.comment = `Expense report: one line per row of the summary page (${r.rows.length} rows, ${sum.toFixed(2)}); the receipts on the other pages are not read. Item per recipient: ${fromHistory} from earlier invoices, ${byKind} by type of expense, ${fallback} the employee's most used item (check them).`;
  return true;
}
