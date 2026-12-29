import type { HistoryInvoice, OcrLine, OcrSuggestion } from '@/lib/ocr';
// Spesenabrechnung de un empleado (Patrick Hitschmann 7300013, feedback 22.12.2026): una página resumen apaisada
// "Datum | Empfänger | Betrag | Trinkgeld | MwSt. 7% 19% | Beschreibung | Saldo" seguida de los tickets escaneados. Solo
// cuenta el resumen: cada fila es una línea de la factura (1 × importe, Description 2 = "<Empfänger> <dd.mm>"), con el
// artículo de ese Empfänger en las facturas anteriores del empleado (Description 2), si no por el tipo de gasto
// (taxi/vuelo/hotel → viajes, gasolinera/parking → vehículo, restaurante → representación…) y si no el artículo más usado
// del empleado. Nº = "<MES> <AÑO>" de la cabecera ("DEZEMBER 2026", como lo registró Ramon), fecha = la de entrega (expenseReportDate en ocr.ts).
// Los tickets de las páginas siguientes no se leen (el modelo repartía el taxi de 24,30 en 39 líneas de céntimos)

export type ExpenseRow = { date: string; payee: string; amount: number; tip: number };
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

// Meses abreviados solo con el año pegado ("Dec-26" en el Excel "Bill of expenses" de Iberia)
const SHORT_MONTHS = ['jan|ene|gen', 'feb', 'mar|mrz', 'apr|abr', 'may|mai', 'jun', 'jul', 'aug|ago', 'sep|set', 'oct|okt', 'nov', 'dec|dez|dic|des'];
const MONTH_NAMES = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];
function shortPeriod(header: string) {
  for (let i = 0; i < 12; i++) {
    const m = header.match(new RegExp(`\\b(?:${SHORT_MONTHS[i]})[a-z]*[-/. ](\\d{2})\\b(?!\\d)`, 'i'));
    if (m) return { month: i + 1, year: 2000 + +m[1] };
  }
  return null;
}

export const isExpenseReport = (text: string) => /spesen\s*abrechnung|bill of expenses|settlement takes place with the receipt/i.test(text)
  // (estos solo como título: los billetes de Lufthansa nombran la "Reisekostenabrechnung" en la letra pequeña)
  || /reisekostenabrechnung|expense report|hoja de gastos/i.test(text.slice(0, 600));
// Fila sin fecha ni nombre ("///// /////" = lo mismo que la fila de arriba),
// leída por Tesseract como "Hi HT", "Hin Hitt" o "71111"
const DITTO = /^(?:[HhIiLlTtnrfj1\/|\\!]{1,6}\s*){1,3}$/;

export function expenseReport(text: string): ExpenseReport | null {
  if (!isExpenseReport(text)) return null;
  // (Tesseract lee "Empfánger", "Empfanger", "Empfinger"…: con "Empf[äa]nger" no se reconocía el resumen y se copiaban las
  // líneas del informe anterior con céntimos, feedback 24.12.2026; si no, la línea de títulos Datum … Betrag … Saldo)
  let head = text.search(/Empf\S{1,3}nger|Recipient|Payee/i);
  if (head < 0) head = text.search(/^.*\b(?:Datum|Date)\b.*\b(?:Betrag|Amount)\b.*$/im);
  if (head < 0) return null;
  const start = text.indexOf('\n', head) + 1;
  // Los decimales de una fórmula en la descripción ("charge electric vehicle 3,2kWh*0,31") no son importes: salían
  // todas las filas a 0,31 (feedback 29.12.2026). Se cambia la coma por ‚ (misma longitud) y vuelve al leer la fila
  text = text.slice(0, start) + text.slice(start).replace(/(?<=[*×]\s?)\d+,\d+|\d+,\d+(?=\s?k?Wh\b)/gi, x => x.replace(',', '‚'));
  // Importes con punto decimal (Excel en formato inglés, "75.45"): a la forma alemana, con la misma longitud para no mover
  // las posiciones
  const table = text.slice(start);
  if (![...table.slice(0, 4000).matchAll(AMOUNT)].length) {
    text = text.slice(0, start) + table.replace(/(?<![\d.,/])(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?![\d.])/g, x => x.replace(/[.,]/g, c => (c === '.' ? ',' : '.')));
  }
  const endM = text.slice(start).search(/Datum der Freigabe|Date of approval|Signatur|Unterschrift/i);
  const end = endM < 0 ? text.length : start + endM;
  // Periodo de la cabecera: "Dezember … 2026" o "Januar 2026 - Oktober 2026"
  const header = text.slice(0, head);
  const months = [...header.matchAll(/\p{L}+/gu)].map(m => m[0]).filter(w => monthOf(w));
  const years = [...header.matchAll(/\b(20\d{2})\b/g)].map(m => +m[1]);
  const short = months.length ? null : shortPeriod(header);
  // (cabecera solo con el mes, "Oktober": el año de la primera fila con fecha completa)
  const rowYear = text.slice(start, end).match(/^\s*\d{1,2}[.\/]\d{1,2}[.\/](?:20)?(\d{2})\b/m)?.[1];
  const year = short ? short.year : years.length ? Math.max(...years) : rowYear ? 2000 + +rowYear : null;
  const period = short ? `${MONTH_NAMES[short.month - 1]} ${short.year}` : months.length && year
    ? `${[...new Set(months.map(m => m.toUpperCase()))].join(' - ')} ${year}` : '';
  const rows: ExpenseRow[] = [];
  let saldo = 0, lastBal = 0, lastDate = '';
  const lastMonth = short ? short.month : months.length ? monthOf(months[months.length - 1]) : 0;
  // Fechas con barras: M/D/A si alguna solo cabe así ("10/25/25", como las muestra SheetJS) y ninguna es D/M/A
  const slashes = [...text.slice(start, end).matchAll(/^\s*(\d{1,2})\/(\d{1,2})\/\d{2,4}\b/gm)].map(m => [+m[1], +m[2]]);
  const mdy = slashes.some(([, b]) => b > 12) && !slashes.some(([a]) => a > 12);
  // Filas añadidas a mano debajo de la firma ("dd.mm.aaaa Aral 12,27€ <Saldo>"): solo con fecha completa, nombre y un Saldo que
  // sigue al anterior (se comprueba al leerlas)
  const page = text.slice(end).split('\f')[0].slice(0, 800).split('\n');
  const added = page.filter(l => /^\s*\d{1,2}[.\/]\d{1,2}[.\/]\d{2,4}\s+\p{L}/u.test(l) && (l.match(AMOUNT) || []).length >= 2);
  const body = text.slice(start, end).split('\n');
  let addedTotal: number | null = null;
  for (const [n, raw] of [...body, ...added].entries()) {
    if (n >= body.length) {
      const a = raw.match(AMOUNT)!.map(num);
      if (Math.abs(a[a.length - 1] - r2(saldo + a.slice(0, -1).reduce((x, y) => x + y, 0))) > 0.01) continue;
      addedTotal = a[a.length - 1];
    }
    // Tesseract pierde la coma ("4845€" = 48,45, "5.13795€" = 5.137,95, "147795€") o lee ":" por "." ("9:994,35"): todos los
    // importes llevan dos decimales. Sin esto el Trinkgeld se tomaba por el Saldo y el total final salía como una fila más
    const line = raw.replace(/(\d):(\d{3},\d{2})/g, '$1.$2')
      .replace(/(?<![\d.,])\d[\d.]*\d(?=€)/g, x => { const d = x.replace(/\./g, ''); return d.length < 3 ? x : `${d.slice(0, -2)},${d.slice(-2)}`; });
    // (una fecha leída con coma, "15,12 DIOR", no es un importe)
    const amounts = [...line.matchAll(AMOUNT)].filter(m => !(m.index! <= 2 && /^\s+\p{L}/u.test(line.slice(m.index! + m[0].length))));
    if (!amounts.length) continue;
    const first = num(amounts[0][0]);
    let lead = line.slice(0, amounts[0].index).replace(/\s(?:EUR|€)\s*$/, '').replace(/^[_\s]+(?:EUR|€)?\s*$/, '').trim();
    // El total bajo la última fila ("11.933,16 €" solo, = el Saldo acumulado) no es una fila (feedback 22.12.2026)
    const rowsSum = r2(rows.reduce((a, x) => a + x.amount, 0));
    // (con ruido de Tesseract delante, "E S ” ez 11.933,16", si no empieza por una fecha y es la suma de 3 filas o más,
    // feedback 23.12.2026)
    if (amounts.length === 1 && rows.length >= 3 && !/^\d/.test(lead) && [saldo, lastBal, rowsSum].some(v => Math.abs(first - v) <= 0.01)) continue;
    if (amounts.length === 1 && rows.length && !/\p{L}{2}/u.test(lead) && [saldo, lastBal, rowsSum].some(v => Math.abs(first - v) <= 0.01)) continue;
    // Betrag sin coma ("easypark 103€ 521,22€"): el único importe es el Saldo y el Betrag son los dígitos de delante
    // (1,03 = 521,22 − 520,19)
    let lost = 0;
    if (amounts.length === 1 && rows.length) {
      const m = [...lead.matchAll(/(?<![\d.,])(\d{3,6})\s*€?\s*$/g)].find(x => Math.abs(r2(saldo + +x[1] / 100) - first) <= 0.01);
      if (m) { lost = r2(+m[1] / 100); lead = lead.slice(0, m.index).trim(); }
    }
    let amount = first, tip = 0;
    if (lost) { amount = lost; saldo = lastBal = first; } else if (amounts.length >= 2) {
      const bal = num(amounts[amounts.length - 1][0]);
      const diff = r2(bal - saldo);
      // Con propina: Betrag + Trinkgeld = lo que sube el Saldo. Si el Saldo no cuadra (mal leído en esta fila o en la
      // anterior), el importe del medio es el Trinkgeld igualmente (las columnas de MwSt van vacías): moriki 800 + 100,
      // Martinez 441,55 + 48,45, Procope 250,50 + 19,50 salían sin propina (feedback 22.12.2026)
      if (amounts.length >= 3) {
        const second = num(amounts[1][0]);
        if (Math.abs(diff - first) > 0.01 && (Math.abs(diff - r2(first + second)) <= 0.01 || second < first)) { tip = second; amount = r2(first + second); }
      }
      saldo = Math.abs(bal - r2(saldo + amount)) <= 0.01 || !rows.length ? bal : r2(saldo + amount);
      lastBal = bal;
    } else if (!lost) saldo = r2(saldo + first);
    let dm: RegExpMatchArray | null = lead.match(/^(\d{1,2})\s*[.,]\s*(\d{1,2})\.?(?:\s*(\d{2,4}))?\s+/);
    const sl = dm ? null : lead.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+/);
    if (sl) dm = (mdy ? Object.assign([sl[0], sl[2], sl[1], sl[3]], { index: 0 }) : sl) as RegExpMatchArray;
    // Fecha sin el punto ("318" = 31.8, "78" = 7.8: Tesseract pierde el punto de "31.8"): el mes del informe al final
    if (!dm && lastMonth) {
      const g = lead.match(/^(\d{2,4})\s+/);
      const ms = [String(lastMonth), String(lastMonth).padStart(2, '0')].find(x => g && g[1].length > x.length && g[1].endsWith(x));
      if (g && ms && +g[1].slice(0, -ms.length) >= 1 && +g[1].slice(0, -ms.length) <= 31) {
        dm = Object.assign([g[0], g[1].slice(0, -ms.length), String(lastMonth), undefined] as unknown as RegExpMatchArray, { index: 0 });
      }
    }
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
    // (sin la columna "Hospitality Receipt" del Excel "Bill of expenses": Yes added / Not needed)
    let payee = (dm ? lead.slice(dm[0].length) : lead).replace(/\s(?:yes,? added|not needed)\s*$/i, ' ').replace(/[€|]/g, ' ').replace(/‚/g, ',').replace(/\s+/g, ' ').trim();
    if (!/\p{L}{2}/u.test(payee) || (!dm && DITTO.test(payee))) payee = '';
    // Sin nombre ni fecha: los de la fila de arriba (así se registran, feedback 24.12.2026)
    if (!payee && !date && rows.length) { payee = rows[rows.length - 1].payee; date = rows[rows.length - 1].date; }
    rows.push({ date, payee, amount: r2(amount), tip });
  }
  if (!rows.length) return null;
  const tm = text.slice(end, end + 400).match(AMOUNT);
  const totals = tm ? tm.map(num).filter(n => n > 0) : [];
  return { rows, total: addedTotal ?? (totals.length ? totals[totals.length - 1] : saldo), period, year, lastDate, start, end };
}

// Cabecera y pie de la página resumen, sin las filas (los Empfänger, DIOR / LOUIS VUITTON…, no son el proveedor)
export function expenseZone(text: string) {
  const r = expenseReport(text);
  return r ? `${text.slice(0, r.start)}\n${text.slice(r.end, r.end + 600)}` : null;
}

// (sin fechas ni números sueltos: "318 Rimowa" de una fecha mal leída es Rimowa)
const payeeKey = (s: string) => plain(s).replace(/\d{1,2}[.,]\d{1,2}\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').replace(/\b\d+\b/g, ' ').replace(/\s+/g, ' ').trim();
// Tipo de gasto por el nombre del Empfänger (artículos OPERATING de CRAZE; solo se usan si el empleado ya los tiene)
const KINDS: [RegExp, string][] = [
  // Carga del coche eléctrico en casa ("charge electric vehicle 21kWh*0,31")
  [/\b(electric vehicle|kwh|ladestation|ladesaule|charging)\b/, 'AA-00091'],
  // Muestras de producto (Iberia, "… - Essence Samples"): antes que la tienda o la ciudad
  [/\b(samples?|muestras?|muster)\b/, 'AA-00048'],
  [/\b(aral|shell|esso|jet|avia|agip|eni|omv|tank\w*|tankstelle|parken|parking|park\w*haus|garage|porsche|werkstatt|reifen|adac|maut|vignette|waschanlage|car ?wash|voi|tier|lime|efa|easy ?par\w|parkster|paybyphone|park ?now)\b/, 'AA-00091'],
  [/\b(taxi|trip|trip ?com|uber|free ?now|bolt|cabify|lufthansa|eurowings|ryanair|easyjet|vueling|iberia|swiss|condor|airline|airlines|flug|flughafen|airport|bahn|db|sbb|renfe|train|zug|hotel|motel|marriott|hilton|hyatt|ibis|novotel|airbnb|booking|fremdenzimmer|sixt|europcar|hertz|avis|tren|impuestos? turisticos?|tasas? turisticas?|city tax|ortstaxe)\b/, 'AA-00030'],
  [/\b(druck|wirmachendruck|buro|buero|bureau|office|staples|papier)\b/, 'AA-00029'],
  [/\b(dm|rossmann|ikea|bauhaus|obi|hornbach|leroy|apotheke|apotheka|pharmacy|farmacia|post|dhl|polizei|kantonspolizei|amt|gebuhr)\b/, 'AA-00036'],
  [/\b(restaurant|ristorante|trattoria|pizzeria|pizza|sushi\w*|bar|cafe|caffe|coffee|starbucks|bistro|brasserie|club|beach|mcdonalds?|mc ?donalds|burger|bk|kitchen|grill|steakhouse|osteria|bakery|backerei|baeckerei)\b/, 'AA-00090'],
];

// ---------- IVA de los tickets de restaurante alemanes (feedback de Ramon 22.12.2026) ----------
// En Alemania el IVA de una comida de negocios es deducible: cada fila de restaurante con su ticket alemán se registra
// como en las Spesenabrechnungen anteriores del empleado (CRZ-PI26-02662): una línea por tipo con el neto, 7% SERVICE
// (comida) y 19% SERVICES (bebida), y la propina aparte en OHNE MWST. Leo's 170,00 = 7 % 42,52 + 2,98 / 19 % 94,12 +
// 17,88 / Trinkgeld 12,50. Los tickets son fotos leídas con Tesseract y los tipos se leen mal ("Verkaufe 14%" por 19 %),
// así que no se fía de las etiquetas sino de las cuentas: en la página tiene que estar el importe de la fila y, para
// cada tipo, un bruto y su cuota exacta (cuota = bruto × t/(100+t), ±0,01) que con la propina sumen la fila. Si no hay
// una única solución la fila se queda como estaba (OHNE MWST)
// Bewirtungsbeleg: el formulario alemán o el "Entertainment receipt" del grupo (Bewirtete Personen, Anlass, guests…)
const BEWIRTUNG = /bewirt\w*|anlass der|entertain\w*\s*receipt|entertained|guests?\s*\/|business\s*reason|business meals/i;
// Factura completa (§ 14 Abs. 4 UStG) para más de 250 €: destinatario CRAZE (Tesseract lee "Lraze GmbH"), nº fiscal
// del restaurante (USt-IdNr DE… o Steuernummer) y nº de factura
export function fullInvoiceMissing(page: string) {
  const missing: string[] = [];
  // (o "… GmbH" con la calle de CRAZE GmbH debajo: Moriki, "CRAIC GmbH / Moltkestr. 49")
  if (!/\b[CLGc]raze\b|\bcraze|\bGmbH\b[\s\S]{0,60}\bMoltke/i.test(page)) missing.push('CRAZE GmbH as recipient');
  if (!/\bDE ?\d{3} ?\d{3} ?\d{3}\b|steuer\s*-?\s*n(?:ummer|r)\.?\s*:?\s*\d|\b\d{2,3}\/\d{3,4}\/\d{4,5}\b/i.test(page)) missing.push("the restaurant's VAT ID or tax number");
  if (!/\b(ch[ke]|check)\s*(no\.?|nr\.?|#)?\s*\d{4,}|(rechnung|rechn\.?|beleg|invoice|bon)\s*-?\s*(nr|nummer|no|#)\.?\s*:?\s*[A-Z0-9][A-Z0-9-/]{2,}|\b[A-Z]{1,3}-[A-Z0-9]{2,6}-\d{4}-\d{3,}\b/i.test(page)) missing.push('invoice number');
  return missing;
}
// Resto del mismo ticket en la página siguiente, sin importes propios (Moriki: el formulario de Bewirtung y la USt-IdNr de
// Roomers Baden-Baden van en la segunda página)
const isContinuation = (page?: string) => !!page && /bewirt\w*|vielen dank/i.test(page) && [...page.matchAll(AMOUNT)].length < 3;
const RESTAURANT_PAGE = /\b(tisch|table|speisen|getr[aä]nke|trinkg\w*|bewirtung\w*|kellner|bedienung|restaurant|entertainment|g[aä]ste?|gastst[aä]tte)\b/i;
export type ReceiptSplit = { g7: number; t7: number; g19: number; t19: number; tip: number; zero: number };
// Importes del ticket: "1.184,50", "45,5"; también "800, 00" (espacio tras la coma) y "643,002" / "51,005" (Tesseract pega
// el grupo de IVA de la columna de al lado: Moriki "643,00 2"), que dan 643,00 / 51,00; y "749 .00"
const RECEIPT_NUM = /(?<![\d.,])\d{1,4}(?:\.\d{3})*(?:[.,] ?\d{1,3}| [.,]\d{2})(?![\d])/g;
function receiptNums(page: string) {
  const out: number[] = [];
  for (const m of page.matchAll(RECEIPT_NUM)) {
    const x = m[0].replace(' ', '');
    const dec = x.match(/[.,](\d+)$/)![1];
    const intPart = x.slice(0, x.length - dec.length - 1).replace(/[.,]/g, '');
    if (dec.length === 3) {
      // "1.184" (miles) o "643,002" (importe + grupo): los dos
      out.push(+`${intPart}${dec}`, +`${intPart}.${dec.slice(0, 2)}`);
    } else out.push(+`${intPart}.${dec}`);
  }
  return out;
}
// Página alemana: Steuernummer / USt-IdNr DE… / MwSt / Trinkgeld / Bewirtung, o los dos tipos alemanes (19 % y 7 %: el
// ticket de Moriki está en inglés, "Tax 19,00% / Tax 7,00%"), y no francesa/italiana/española
export const isGermanReceipt = (page: string) =>
  (/\b(mwst|must|ust|umsatzsteuer|steuernummer|trinkgeld|bewirtung\w*|verk[aä]ufe|netto|brutto)\b|\bDE ?\d{3} ?\d{3} ?\d{3}\b/i.test(page)
    || (/\b19(?:[.,]\d{1,2})? ?%/.test(page) && /(?<![\d.,])7(?:[.,]\d{1,2})? ?%/.test(page)))
  && !FOREIGN_VAT.test(page);

const FOREIGN_VAT = /\b(TVA|IVA|P\. ?IVA|IGIC|TTC|HTVA|imponibile|base imponible)\b/i;
// Ticket en inglés con el 19 % leído y el 7 % ilegible (Moriki: "Tax 19,00%", "Tax 1.00%"): alemán solo si el reparto da
// los dos tipos con sus cuentas exactas
const maybeGerman = (page: string) => /\b19(?:[.,]\d{1,2})? ?%/.test(page) && !FOREIGN_VAT.test(page);

// Reparto de la fila: bruto 7 % + bruto 19 % + parte al 0 % + propina = importe. Cada tipo con bruto necesita su prueba en
// el ticket: la cuota exacta (bruto × t/(100+t)) o el neto exacto (bruto × 100/(100+t)), ±0,01. Uno de los dos brutos
// puede no estar leído (5 Senses: "810,00" ilegible) si el otro tiene prueba y el neto total o la cuota total del ticket
// cuadran con los dos (1.071,72 = 314,71 + 757,01). La parte al 0 % ("Taxable Total 0,00% 51,00", que el asesor pone con
// la propina) solo con un 0 % en el ticket. Si hay más de una solución, ninguna
export function receiptSplit(page: string, amount: number, summaryTip: number): ReceiptSplit | null {
  const nums = [...new Set(receiptNums(page).map(r2).filter(n => n > 0 && n <= amount + 0.01))];
  const has = (v: number, tol = 0.011) => nums.some(n => Math.abs(n - v) <= tol);
  // Con ":" en vez de coma ("Must 7% 2:98", Leo's): solo valen como prueba de una cuota o un neto, no como importes
  const colon = [...page.matchAll(/(?<![\d:.,])(\d{1,3}):(\d{2})(?![\d:])/g)].map(m => +`${m[1]}.${m[2]}`);
  const proves = (v: number) => has(v) || colon.some(n => Math.abs(n - v) <= 0.011);
  if (!has(amount) && !(summaryTip && has(r2(amount - summaryTip)))) return null;
  const zeroRate = /(?<![\d.,])0[.,]0{1,2} ?%/.test(page);
  // Cuota del bruto g al tipo t si el ticket la prueba (cuota o neto exactos), si no undefined
  const proof = (g: number, rate: number) => {
    const t = r2(g * rate / (100 + rate));
    if (proves(t) || proves(r2(g - t))) return t;
    return undefined;
  };
  // Bruto al 19 % sacado de su neto leído cuando el bruto sale mal (5 Senses "314,71 374.0" = 374,50)
  const fromNet = nums.map(n => r2(n * 1.19)).filter(g => !has(g));
  const labelled = [...page.matchAll(/(?:trinkg\w*|\btip\b|propina|pourboire)\D{0,15}?(\d{1,4}[.,] ?\d{1,2})/gi)].map(m => r2(+m[1].replace(' ', '').replace(',', '.')));
  const tips = [...new Set(summaryTip ? [summaryTip, ...labelled.map(t => r2(summaryTip + t))] : [...labelled, 0])];
  const found = new Map<string, ReceiptSplit>();
  const add = (sp: ReceiptSplit) => found.set(`${sp.g7}|${sp.g19}|${sp.zero}|${sp.tip}`, sp);
  for (const tip of tips) {
    const base = r2(amount - tip);
    for (const zero of zeroRate ? [0, ...nums.filter(n => n < base)] : [0]) {
      const goods = r2(base - zero);
      // (la parte al 0 % es menor que la comida: el neto del 7 % de Moriki, 600,93, no es una parte sin IVA)
      if (goods <= 0 || zero > goods) continue;
      for (const g19 of [0, ...nums.filter(n => n <= goods + 0.01), ...fromNet.filter(n => n < goods)]) {
        const g7 = r2(goods - g19);
        const t19 = g19 ? proof(g19, 19) : 0;
        const t7 = g7 > 0.01 ? proof(g7, 7) : 0;
        if (!g19 && g7 <= 0.01) continue;
        const read7 = g7 <= 0.01 || has(g7, 0.05), read19 = !g19 || has(g19);
        if (t19 !== undefined && t7 !== undefined && read7 && read19) { add({ g7: g7 > 0.01 ? g7 : 0, t7: t7 || 0, g19, t19: t19 || 0, tip, zero }); continue; }
        // Un bruto sin leer: el otro con prueba y el neto o la cuota totales del ticket cuadran
        if (g19 && g7 > 0.01 && t19 !== undefined && read19 && !read7) {
          const c7 = r2(g7 * 7 / 107);
          // …o el bruto de los dos está en el ticket y el del 7 % tiene su cuota o su neto exactos (Moriki: 643,00 leído
          // "642.00", con neto 600,93 y "vibret 749.00€")
          if (has(r2(g19 - t19 + g7 - c7)) || has(r2(t19 + c7)) || (t7 !== undefined && has(goods))) add({ g7, t7: c7, g19, t19, tip, zero });
        }
        // Ninguno de los dos brutos leído: el neto del 19 %, el neto total y el bruto total exactos (5 Senses: 314,71,
        // 1.071,72 y 1.184,50)
        if (g19 && !read19 && g7 > 0.01 && has(goods)) {
          const c19 = r2(g19 * 19 / 119), c7 = r2(g7 * 7 / 107);
          if (has(r2(g19 - c19 + g7 - c7))) add({ g7, t7: c7, g19, t19: c19, tip, zero });
        }
      }
    }
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

// Trozos del texto donde buscar el ticket de cada fila: las páginas (el OCR del navegador las separa con \f) o, sin
// separador, ventanas alrededor de donde aparece el importe
function receiptPages(text: string, start: number, end: number): string[] {
  // (lo que queda de las páginas del resumen no es un ticket: su cabecera "MwSt." pasaba por alemana y, unida al ticket
  // siguiente, repartía la Osteria de Venecia, 23.12.2026)
  if (text.includes('\f')) return [...text.slice(0, start).split('\f').slice(0, -1), ...text.slice(end).split('\f').slice(1)].map(p => p.trim()).filter(Boolean);
  const rest = `${text.slice(0, start)}\n${text.slice(end)}`;
  const lines = rest.split('\n');
  return lines.map((_, i) => lines.slice(Math.max(0, i - 45), i + 45).join('\n')).filter((_, i) => i % 30 === 0);
}

// Mes y año de un nº de informe ("DEZEMBER 2026", "DEZEMBER/26_2", "JUNI2026/1") → "12/2026"
function periodKey(no: string) {
  const w = (no.match(/\p{L}+/gu) || []).filter(x => monthOf(x));
  const y = no.match(/20(\d{2})(?!\d)/)?.[1] || no.match(/\p{L}[\/ ]?(\d{2})(?!\d)/u)?.[1];
  return w.length && y ? `${w.map(monthOf).join('-')}/20${y}` : '';
}
// Segundo informe del mismo mes: "DEZEMBER 2026_2". Con el mismo total es el mismo informe subido
// otra vez: su nº, para que salte el aviso de duplicado
function reportNo(period: string, total: number, history: HistoryInvoice[]) {
  const key = periodKey(period);
  const same = history.filter(h => key && periodKey(h.vendorInvoiceNumber) === key);
  const dup = same.find(h => Math.abs(h.total - total) <= 0.05);
  return dup ? dup.vendorInvoiceNumber : same.length ? `${period}_${same.length + 1}` : period;
}

// services: artículos de servicio de la empresa, para un empleado sin (casi) historial; zeroTax: grupo de IVA sin IVA de la
// empresa (IVA TICKET en Iberia, OHNE MWST en CRAZE); exempt: EXENTO si existe (tasas turísticas)
export function expenseReportRules(s: OcrSuggestion, text: string, history: HistoryInvoice[], warnings: string[],
  opts: { services?: { no: string; name: string }[]; zeroTax?: string; exempt?: boolean } = {}) {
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
  const service = (no: string): OcrLine | undefined => {
    const it = opts.services?.find(x => x.no === no);
    return it && { lineType: 'Item', number: it.no, description: it.name, description2: '', quantity: 1, unitCost: 0, taxCode: '' };
  };
  const top = (history.length < 3 && (used.get('AA-00036')?.line || service('AA-00036'))) || [...used.values()].sort((a, b) => b.n - a.n)[0]?.line;
  const model = s.lines.find(l => l.lineType !== 'Comment');
  // Grupo de IVA: el más usado por el empleado (no el de la primera línea vista, que puede ser un 7% / 19% de un reparto)
  const taxes = new Map<string, number>();
  for (const h of history) for (const l of h.lines) if (l.taxCode) taxes.set(l.taxCode, (taxes.get(l.taxCode) || 0) + 1);
  const taxCode = [...taxes].sort((a, b) => b[1] - a[1])[0]?.[0] || opts.zeroTax || model?.taxCode || 'OHNE MWST';
  let fromHistory = 0, byKind = 0, fallback = 0;
  const pick = (payee: string): OcrLine | undefined => {
    const k = payeeKey(payee);
    // El Empfänger puede llevar detrás la descripción (Excel: "Uber Fahrt zum SRTL Event" = "uber" de antes)
    const head = k ? [...byPayee.keys()].filter(x => x.length >= 4 && k.startsWith(`${x} `)).sort((a, b) => b.length - a.length)[0] : undefined;
    const seen = k ? byPayee.get(k) || (head ? byPayee.get(head) : undefined) : undefined;
    if (seen) { fromHistory++; return used.get([...seen.entries()].sort((a, b) => b[1] - a[1])[0][0])?.line; }
    const kind = KINDS.find(([re]) => re.test(k))?.[1];
    // (un artículo que el empleado no usa, solo si casi no tiene historial)
    const known = kind ? used.get(kind)?.line || (history.length < 3 || kind === 'AA-00048' ? service(kind) : undefined) : undefined;
    if (known) { byKind++; return known; }
    fallback++;
    return top || model;
  };
  // Grupos de IVA de los tickets alemanes: los que el empleado ya usa, si no los de CRAZE
  const histTax = history.flatMap(h => h.lines.map(l => l.taxCode || ''));
  const code7 = histTax.find(t => /^7\s?%\s*SERVICE/i.test(t)) || histTax.find(t => /^7\s?%/.test(t)) || '7% SERVICE';
  const code19 = histTax.find(t => /^19\s?%\s*SERVICE/i.test(t)) || histTax.find(t => /^19\s?%/.test(t)) || '19% SERVICES';
  const allPages = receiptPages(text, r.start, r.end);
  const pages = allPages.map((p, i) => ({ p, i })).filter(x => isGermanReceipt(x.p) || maybeGerman(x.p));
  const usedPages = new Set<number>();
  const vatWarnings: string[] = [];
  const splitDone: string[] = [];
  let vat = 0;
  const lines: OcrLine[] = r.rows.flatMap(row => {
    const it = pick(row.payee);
    const d = row.date ? `${row.date.slice(8, 10)}.${row.date.slice(5, 7)}` : '';
    const line: OcrLine = {
      lineType: it?.lineType || 'Item', number: it?.number || '', description: it?.description || '',
      description2: [row.payee.slice(0, d ? 44 : 50).trim(), d].filter(Boolean).join(' '), quantity: 1, unitCost: row.amount,
      taxCode: opts.exempt && /\b(impuestos? turisticos?|tasas? turisticas?|city tax)\b/.test(payeeKey(row.payee)) ? 'EXENTO' : taxCode,
    };
    // Solo filas de restaurante / representación (AA-00090 o un nombre de restaurante)
    const food = line.number === 'AA-00090' || KINDS.find(([, n]) => n === 'AA-00090')![0].test(payeeKey(row.payee));
    if (!food || row.amount <= 0) return [line];
    // (ticket de restaurante: mesa, comida/bebida, propina o el formulario de Bewirtung; no Media Markt ni Kaufland)
    // El ticket solo, o el ticket y la página siguiente (5 Senses: la propina y el total están en el comprobante de la
    // tarjeta de la página de después)
    const tryPages = (pair: boolean) => pages.map(({ p, i }) => {
      const text = pair ? `${p}\n${allPages[i + 1] || ''}` : p;
      const ok = !usedPages.has(i) && !(pair && usedPages.has(i + 1)) && (!pair || allPages[i + 1]) && RESTAURANT_PAGE.test(p);
      const sp = ok ? receiptSplit(text, row.amount, row.tip) : null;
      return { i, p: text, pair, sp: sp && !isGermanReceipt(p) && !(sp.g7 && sp.g19) ? null : sp };
    }).filter(h => h.sp);
    let hits = tryPages(false);
    if (!hits.length) hits = tryPages(true);
    if (hits.length !== 1) return [line];
    const { i, p, sp, pair } = hits[0];
    usedPages.add(i);
    if (pair) usedPages.add(i + 1);
    const who = `${row.payee || '?'} ${d} ${row.amount.toFixed(2)}`.replace(/\s+/g, ' ');
    // Más de 250 € con IVA: solo una factura completa da derecho a deducir (§ 14 Abs. 4 UStG): a nombre de CRAZE GmbH,
    // con la Steuernummer o la USt-IdNr del restaurante y un nº de factura. Si el ticket no lo muestra, sin IVA
    const missing = row.amount - row.tip > 250 ? fullInvoiceMissing(isContinuation(allPages[i + 1]) ? `${p}\n${allPages[i + 1]}` : p) : [];
    if (missing.length) {
      vatWarnings.push(`${who}: over 250 € a full invoice addressed to CRAZE GmbH is needed to deduct the VAT; not found on the receipt: ${missing.join(', ')}. Left OHNE MWST: split it by hand only if the invoice has them.`);
      return [line];
    }
    // Bewirtungsbeleg (asistentes y motivo, § 4 Abs. 5 Nr. 2 EStG): en la página del ticket o en la de al lado; solo aviso
    if (![allPages[i - 1], p, allPages[i + 1], allPages[i + 2]].some(x => x && BEWIRTUNG.test(x))) {
      vatWarnings.push(`${who}: no Bewirtungsbeleg (guests and business reason) found next to the receipt: check that it is in the report before deducting the VAT.`);
    }
    const out: OcrLine[] = [];
    if (sp!.g7) out.push({ ...line, unitCost: r2(sp!.g7 - sp!.t7), taxCode: code7 });
    if (sp!.g19) out.push({ ...line, unitCost: r2(sp!.g19 - sp!.t19), taxCode: code19 });
    // Propina y la parte al 0 % juntas sin IVA (Moriki: 100 + TIP 51,00 = 151, como lo pone el asesor)
    if (sp!.tip || sp!.zero) out.push({ ...line, unitCost: r2(sp!.tip + sp!.zero), taxCode: 'OHNE MWST' });
    vat = r2(vat + sp!.t7 + sp!.t19);
    splitDone.push(`${row.payee || '?'} ${row.amount.toFixed(2)} (7 %: ${r2(sp!.g7 - sp!.t7).toFixed(2)} + ${sp!.t7.toFixed(2)}, 19 %: ${r2(sp!.g19 - sp!.t19).toFixed(2)} + ${sp!.t19.toFixed(2)}${sp!.tip || sp!.zero ? `, without VAT ${r2(sp!.tip + sp!.zero).toFixed(2)}` : ''})`);
    return out;
  });
  const sum = r2(r.rows.reduce((a, x) => a + x.amount, 0));
  s.lines = lines;
  s.total = sum; s.vat = vat; s.net = r2(sum - vat);
  warnings.push(...vatWarnings);
  if (r.total != null && Math.abs(r.total - sum) > 0.01) warnings.push(`Expense report: the ${r.rows.length} rows add up to ${sum.toFixed(2)} and the report total is ${r.total.toFixed(2)}: check the amounts.`);
  const no = r.period && reportNo(r.period, sum, history);
  if (no) s.invoiceNo = no;
  if (r.lastDate) s.invoiceDate = s.postingDate = r.lastDate;
  // (processPdf los vuelve a poner tras fieldHelpFor, que elige nº y fecha entre lo leído en el PDF)
  (s as OcrSuggestion & { expense?: { invoiceNo: string; invoiceDate: string } }).expense = { invoiceNo: no, invoiceDate: r.lastDate };
  s.modelSimilarity = undefined;
  s.comment = `Expense report: one line per row of the summary page (${r.rows.length} rows, ${sum.toFixed(2)}); ${pages.length ? 'the receipts on the other pages are only read for the VAT of German restaurant bills. ' : ''}Item per recipient: ${fromHistory} from earlier invoices, ${byKind} by type of expense, ${fallback} the employee's most used item (check them).${splitDone.length ? ` German restaurant receipts split by VAT (net 7 % / 19 %, tip without VAT): ${splitDone.join('; ')}.` : ''}${pages.length ? ' Other German restaurant receipts stay OHNE MWST when their VAT could not be read: split them by hand (7% SERVICE / 19% SERVICES on the net, tip OHNE MWST).' : ''}`;
  return true;
}
