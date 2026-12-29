import { bcFetchAll, odataUrl, type BcContext } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';
import * as XLSX from 'xlsx';
import { customerApplyAllowed, entriesToApply, markEntries, mergeApplied, type EntryToApply } from '@/lib/bancoApply';
import { discAt, discLate, exactDiscounts } from '@/lib/pmtDisc';

// BANCO: extracto del banco en CSV (CSV-CAMT de Sparkasse…) o Excel (.xls/.xlsx: Sabadell…) → movimientos que aún no están en las Bank Account Ledger
// Entries de la cuenta → sugerencia de líneas para el General Journal (lote con esa cuenta de banco como contrapartida).
// - Cuadre: cada movimiento con un movimiento de banco del mismo importe (±7 días) o con varios del mismo nº de
//   documento que suman su importe (cobros repartidos por factura, comisiones descontadas…).
// - Sugerencia, por orden: lo que se hizo con la misma contrapartida (IBAN o nombre) en los movimientos del extracto
//   que ya están registrados; las facturas abiertas citadas en el concepto; el cliente o proveedor con ese nombre.

export type Movement = {
  idx: number; date: string; valueDate: string; text: string; purpose: string; name: string; iban: string;
  endToEnd: string; amount: number; pending: boolean; account: string;
  // Saldo de la cuenta tras el movimiento, si el extracto lo trae (columna Saldo / Kontostand)
  balance?: number;
  // Pago colectivo (Acrevis "Belast. E-Banking (3 Transaktionen)" y debajo una fila por pago, "1. Westhive…"): el detalle
  // lleva el idx de la fila del total
  group?: number;
};
export type LedgerEntry = {
  entryNo: number; date: string; docNo: string; description: string; amount: number; balType: string; balNo: string;
  reversed?: boolean;
};
export type AppliesType = 'Invoice' | 'Credit Memo' | 'Payment' | 'Refund';
export type AccountType = 'G/L Account' | 'Customer' | 'Vendor' | 'Bank Account';
// Documento que liquida una línea junto con otros: amount = su parte de la línea (pendiente − descuento)
// disc = descuento por pronto pago ya restado; late = tomado fuera de fecha (BC no lo concede solo)
export type AppliedDoc = { docType: AppliesType; docNo: string; amount: number; disc?: number; late?: boolean };
export type SuggestedLine = {
  accountType: AccountType | ''; accountNo: string; accountName: string; description: string;
  // Un documento: Applies-to Doc. Type / No.; varios con una sola línea de pago: applies (Applies-to ID, bancoApply.ts)
  amount: number; appliesToDocType?: AppliesType; appliesToDocNo?: string; applies?: AppliedDoc[]; disc?: number; late?: boolean;
};
export type Suggestion = { documentNo: string; source: string; note: string; lines: SuggestedLine[] };
// Pago de Amazon Vendor: país que da la API (countryCode) y marketplace con cuyo acceso se ha leído (DE, FR, UK…)
export type AmazonOrigin = { country: string; marketplace: string };
export type MovementResult = Movement & {
  amazon?: AmazonOrigin;
  status: 'posted' | 'batch' | 'new';
  matched: { docNo: string; date: string; description: string; balType: string; balNo: string; amount: number }[];
  suggestion: Suggestion | null;
  doubtful?: boolean;
  // Sin movimiento de banco que cuadre, pero BC tiene el mismo saldo que el extracto en una fecha posterior o igual
  byBalance?: boolean;
  // Cuadrado con BC por contrapartida con otra fecha, otro importe o agrupado con otros movimientos (matchLoose)
  loose?: LooseNote;
  // Cuadrado con un apunte de BC, pero había otros igual de buenos (P4, 17.12.2026): se enseñan para revisarlo
  alternatives?: { docNo: string; date: string; description: string; balNo: string; amount: number }[];
};
export type OpenEntry = { side: 'Customer' | 'Vendor'; no: string; name: string; docType: string; docNo: string; extDocNo: string; remaining: number;
  description?: string; dueDate?: string;
  // Partida en otra divisa: lo pendiente en la moneda de la empresa (al cambio de la factura)
  currency?: string; remainingLCY?: number;
  // Descuento por pronto pago aún posible y hasta cuándo (Pmt. Disc. Tolerance Date, si no Pmt. Discount Date)
  pmtDisc?: number; pmtDiscDate?: string };
export type Party = { side: 'Customer' | 'Vendor'; no: string; name: string };
export type BatchLine = { date: string; bankAmount: number; docNo: string; description: string; account?: string };

const WINDOW_DAYS = 7;
const cents = (v: number) => Math.round(v * 100);
const r2 = (v: number) => Math.round(v * 100) / 100;
const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
const q = (s: string) => s.replace(/'/g, "''");

// ---------- CSV ----------

function splitCsvLine(line: string, sep: string) {
  const out: string[] = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// Fecha de una celda, en cualquier formato habitual de los bancos: Date (Excel), nº de serie de Excel, "03.11.26",
// "03/11/2026", "2026-11-03", "2026/11/03 10:22", "20261103", "01 Dec 2026", "30-nov-26", "Dec 1, 2026",
// "1. Dezember 2026" → "2026-11-03". mdy = la columna viene como mes/día/año (bancos de EE. UU.)
const MONTHS: Record<string, number> = { jan: 1, ene: 1, gen: 1, feb: 2, fev: 2, mar: 3, mae: 3, apr: 4, abr: 4, avr: 4, may: 5, mai: 5, mag: 5, jun: 6, giu: 6, jul: 7, lug: 7, aug: 8, ago: 8, aou: 8, sep: 9, set: 9, oct: 10, okt: 10, ott: 10, nov: 11, dec: 12, dic: 12, dez: 12 };
const monthOf = (w: string) => MONTHS[w.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/^m[aä]r/, 'mar').slice(0, 3)];
const ymd = (y: string | number, m: number, d: number) => {
  const yy = String(y).length === 2 ? `20${y}` : String(y);
  if (m < 1 || m > 12 || d < 1 || d > 31 || +yy < 1990 || +yy > 2100) return '';
  return `${yy}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};
function cellDate(v: unknown, mdy = false) {
  if (v instanceof Date && !isNaN(v.getTime())) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  // Nº de serie de Excel, sin zona horaria (con cellDates los .xls salían un día antes)
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = XLSX.SSF.parse_date_code(v);
    return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!s || s.length > 40) return '';
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/);
  if (m) return ymd(m[1], +m[2], +m[3]);
  m = s.match(/^(20\d{2})(\d{2})(\d{2})$/);
  if (m) return ymd(m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})(?:[ T,].*)?$/);
  if (m) return mdy ? ymd(m[3], +m[1], +m[2]) : ymd(m[3], +m[2], +m[1]);
  // Mes en letras: "01 Dec 2026", "30-nov-26", "1. Dezember 2026"
  m = s.match(/^(\d{1,2})\.?[\s./-]+([A-Za-zÀ-ÿ]{3,})\.?,?[\s./-]+(\d{2}|\d{4})(?:[ T,].*)?$/);
  if (m && monthOf(m[2])) return ymd(m[3], monthOf(m[2]), +m[1]);
  // "Dec 1, 2026", "December 01 2026"
  m = s.match(/^([A-Za-zÀ-ÿ]{3,})\.?\s+(\d{1,2}),?\s+(\d{4})(?:[ T,].*)?$/);
  if (m && monthOf(m[1])) return ymd(m[3], monthOf(m[1]), +m[2]);
  return '';
}
// ¿La columna de fechas va como mes/día/año? (algún valor con el segundo número > 12 y ninguno con el primero > 12)
function detectMdy(values: unknown[]) {
  let first = false, second = false;
  for (const v of values) {
    const m = String(v ?? '').trim().match(/^(\d{1,2})[./-](\d{1,2})[./-]\d{2,4}/);
    if (!m) continue;
    if (+m[1] > 12) first = true;
    if (+m[2] > 12) second = true;
  }
  return second && !first;
}
// Importe de una celda: número, "-1.234,56", "1,234.56", "-12.50", "1.234 €" → -1234.56…
function cellNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  const raw = String(v ?? '').trim();
  // (123,45) / 123,45- / 123,45 DR = negativo; "CR" positivo
  const neg = /^\(.*\)$/.test(raw) || /\d\s*-$/.test(raw) || /\b(DR|DEBIT|S|Soll)$/i.test(raw);
  if (neg) { const n = cellNumber(raw.replace(/[()]/g, '').replace(/-\s*$/, '').replace(/\s*\b(DR|DEBIT|S|Soll)$/i, '')); return Number.isFinite(n) ? -Math.abs(n) : n; }
  let s = raw.replace(/\s*\b(CR|CREDIT|H|Haben)$/i, '').replace(/[^\d,.\-+]/g, '');
  if (!s) return NaN;
  const lastComma = s.lastIndexOf(','), lastDot = s.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (lastComma >= 0) s = /,\d{3}$/.test(s) && s.split(',').length > 2 ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d{1,3}(\.\d{3}){2,}$/.test(s)) s = s.replace(/\./g, '');
  return parseFloat(s);
}

// Nombres de columna de los bancos (Sparkasse CSV-CAMT, Sabadell, Santander, BBVA, inglés…), sin acentos ni ":"
const COLUMNS = {
  account: ['auftragskonto', 'cuenta', 'numero de cuenta', 'account'],
  date: ['buchungstag', 'buchungsdatum', 'datum', 'fecha', 'fecha operacion', 'fecha operativa', 'f. operativa', 'fecha contable', 'f. contable', 'fecha de operacion', 'booking date', 'date', 'transaction date', 'posting date', 'posted date', 'date posted', 'trans. date', 'trans date', 'data', 'data operazione', 'date operation', 'date de l\'operation', 'buchung', 'fecha movimiento'],
  value: ['valutadatum', 'valuta', 'wertstellung', 'fecha valor', 'f. valor', 'value date', 'fecha de valor', 'data valuta', 'date de valeur'],
  text: ['buchungstext', 'tipo', 'tipo de movimiento', 'booking text', 'type'],
  purpose: ['verwendungszweck', 'concepto', 'descripcion', 'concepto comun', 'description', 'details', 'reference', 'narrative', 'memo', 'transaction description', 'transaction details', 'particulars', 'beschreibung', 'buchungsdetails', 'verwendung', 'remittance information', 'libelle', 'libellé', 'descrizione', 'causale', 'movimiento', 'detalle'],
  extra: ['mas datos', 'concepto propio', 'referencia 1', 'referencia 2', 'referencia', 'observaciones', 'informacion adicional'],
  name: ['beguenstigter/zahlungspflichtiger', 'begunstigter/zahlungspflichtiger', 'ordenante', 'beneficiario', 'ordenante/beneficiario', 'nombre', 'name', 'counterparty', 'payee', 'counter party', 'counterparty name', 'beneficiary', 'payer', 'auftraggeber', 'empfanger', 'zahlungsempfanger', 'auftraggeber/empfanger'],
  iban: ['kontonummer/iban', 'kontonummer', 'iban', 'iban contrapartida'],
  e2e: ['kundenreferenz (end-to-end)', 'end-to-end'],
  amount: ['betrag', 'importe', 'importe (eur)', 'importe eur', 'amount', 'cantidad', 'betrag (eur)', 'value', 'transaction amount', 'montant', 'importo', 'umsatz', 'net amount'],
  debit: ['cargo', 'cargos', 'debe', 'soll', 'debit', 'ausgang', 'belastung', 'lastschrift', 'paid out', 'money out', 'withdrawals', 'withdrawal', 'debit amount', 'debits', 'auszahlung', 'soll-betrag', 'debito', 'débit'],
  credit: ['abono', 'abonos', 'haber', 'haben', 'credit', 'eingang', 'gutschrift', 'paid in', 'money in', 'deposits', 'deposit', 'credit amount', 'credits', 'einzahlung', 'haben-betrag', 'credito', 'crédit'],
  info: ['info', 'estado', 'status'],
  balance: ['saldo', 'kontostand', 'saldo nach buchung', 'balance', 'running balance', 'closing balance', 'saldo final', 'saldo disponible', 'solde', 'saldo contable'],
};
// Cabecera normalizada: sin acentos, sin ":" ni "*", sin la divisa ("Amount (GBP)", "Betrag in EUR" → "amount", "betrag")
const normHead = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[:*]+$/, '')
  .replace(/\((eur|gbp|usd|chf|€|£|\$)\)|\b(in )?(eur|gbp|usd|chf|euros?)\b|[€£$]/g, '').replace(/\s+/g, ' ').trim();

// Movimientos de una tabla (filas × celdas) de CSV o Excel: la cabecera es la primera fila (de las 40 primeras) con
// columna de fecha y de importe (o de cargo/abono); los bancos ponen antes el titular, la cuenta, el periodo…
// Cualquier extracto: primero por los nombres de las columnas; si no hay cabecera reconocible (o no sale ningún
// movimiento), las columnas se deducen por su contenido (inferBankRows): fecha, descripción e importe siempre
function parseBankRows(rows: unknown[][]): Movement[] {
  let error: unknown = null;
  try {
    const out = parseBankRowsByHeader(rows);
    if (out.length) return out;
  } catch (e) { error = e; }
  const inferred = inferBankRows(rows);
  if (inferred.length) return inferred;
  if (error) throw error;
  return [];
}

// Columnas por su contenido: fecha = la que casi siempre es una fecha (la 2ª, si la hay, valor); importe = la numérica
// con decimales que no es el saldo (el saldo es la que cambia en lo que suma otra), o cargo/abono = dos numéricas que
// nunca van llenas a la vez; descripción = el texto más largo (el resto de textos se añaden al concepto)
function inferBankRows(rows: unknown[][]): Movement[] {
  const str = (v: unknown) => String(v ?? '').trim();
  const width = Math.max(0, ...rows.map(r => r?.length || 0));
  if (width < 2) return [];
  const cols = Array.from({ length: width }, (_, j) => rows.map(r => (r || [])[j]));
  const isNum = (v: unknown) => { const t = str(v); return typeof v === 'number' || (/\d/.test(t) && /^[-+(]?\s*[€£$]?\s*-?[\d.,' ]+\s*(?:[€£$]|eur|gbp|usd|chf)?\s*(?:-|\)|cr|dr|s|h)?$/i.test(t)); };
  // Filas de datos: las que tienen una fecha en alguna columna
  const dateCols = cols.map((c, j) => ({ j, mdy: detectMdy(c), hits: 0 })).map(x => ({ ...x, hits: cols[x.j].filter(v => cellDate(v, x.mdy)).length }))
    .filter(x => x.hits >= 1).sort((a, b) => b.hits - a.hits || a.j - b.j);
  if (!dateCols.length) return [];
  const dc = dateCols[0];
  const dataRows = rows.map((r, i) => ({ r: r || [], i })).filter(x => cellDate(x.r[dc.j], dc.mdy));
  if (!dataRows.length) return [];
  const vc = dateCols.find(x => x.j !== dc.j && x.hits >= dataRows.length * 0.8);
  const used = new Set([dc.j, ...(vc ? [vc.j] : [])]);
  const numCols = Array.from({ length: width }, (_, j) => j).filter(j => !used.has(j)).map(j => {
    const vals = dataRows.map(x => x.r[j]);
    const filled = vals.filter(v => str(v) !== '' && typeof v !== 'object');
    const nums = filled.filter(v => isNum(v) && Number.isFinite(cellNumber(v)));
    const decimals = nums.filter(v => typeof v === 'number' ? !Number.isInteger(v) || true : /[.,]\d{1,2}\s*(?:[€£$]|eur|gbp|usd|chf)?\s*(?:-|\)|cr|dr|s|h)?$/i.test(str(v))).length;
    return { j, filled: filled.length, nums: nums.length, decimals, values: vals.map(v => (str(v) === '' ? null : cellNumber(v))) };
  }).filter(c => c.nums >= Math.max(1, c.filled * 0.8) && c.decimals >= c.nums * 0.5 && c.nums > 0);
  // Saldo: columna cuyo cambio entre filas es el importe de otra (en cualquier orden de las filas)
  const close = (a: number, b: number) => Math.abs(a - b) < 0.015;
  const balanceOf = (bal: typeof numCols[number], amt: (k: number) => number | null) => {
    let ok = 0, n = 0;
    for (let k = 1; k < dataRows.length; k++) {
      const b0 = bal.values[k - 1], b1 = bal.values[k], a0 = amt(k - 1), a1 = amt(k);
      if (b0 == null || b1 == null) continue;
      n++;
      if ((a1 != null && close(b1 - b0, a1)) || (a0 != null && close(b0 - b1, a0))) ok++;
    }
    return n > 0 && ok >= n * 0.7;
  };
  let amountOf: ((k: number) => number | null) | null = null, balanceCol: typeof numCols[number] | undefined;
  // Cargo / abono: dos columnas numéricas que no van llenas a la vez
  const pairs: [typeof numCols[number], typeof numCols[number]][] = [];
  for (const a of numCols) for (const b of numCols) if (a.j < b.j && a.values.every((v, k) => v == null || b.values[k] == null) && a.filled + b.filled >= dataRows.length * 0.8) pairs.push([a, b]);
  for (const [a, b] of pairs) {
    for (const [out, inn] of [[a, b], [b, a]] as const) {
      const amt = (k: number) => (out.values[k] != null ? -Math.abs(out.values[k]!) : inn.values[k] != null ? Math.abs(inn.values[k]!) : null);
      const bal = numCols.find(c => c !== a && c !== b && balanceOf(c, amt));
      if (bal || !amountOf) { amountOf = amt; balanceCol = bal; }
      if (bal) break;
    }
    if (balanceCol) break;
  }
  if (!amountOf || !balanceCol) {
    for (const c of numCols) {
      const amt = (k: number) => c.values[k];
      const bal = numCols.find(x => x !== c && balanceOf(x, amt));
      if (bal) { amountOf = amt; balanceCol = bal; break; }
    }
  }
  // Sin saldo: la primera numérica que está en (casi) todas las filas
  if (!amountOf) {
    const c = numCols.find(x => x.nums >= dataRows.length * 0.9) || numCols[0];
    if (!c) return [];
    amountOf = (k: number) => c.values[k];
  }
  const numSet = new Set(numCols.map(c => c.j));
  const textCols = Array.from({ length: width }, (_, j) => j).filter(j => !used.has(j) && !numSet.has(j))
    .map(j => ({ j, len: dataRows.reduce((a, x) => a + str(x.r[j]).length, 0) / dataRows.length })).filter(c => c.len > 0);
  const desc = [...textCols].sort((a, b) => b.len - a.len)[0];
  const shortText = textCols.filter(c => c !== desc && c.len <= 6).sort((a, b) => a.j - b.j)[0];
  const others = textCols.filter(c => c !== desc && c !== shortText);
  const out: Movement[] = [];
  dataRows.forEach((x, k) => {
    const amount = amountOf!(k);
    if (amount == null || !Number.isFinite(amount) || amount === 0) return;
    const purpose = [desc ? str(x.r[desc.j]) : '', ...others.map(c => str(x.r[c.j]))].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    const balance = balanceCol?.values[k];
    out.push({
      idx: out.length, date: cellDate(x.r[dc.j], dc.mdy), valueDate: vc ? cellDate(x.r[vc.j], vc.mdy) : '', text: shortText ? str(x.r[shortText.j]) : '',
      purpose, name: '', iban: '', endToEnd: '', amount: Math.round(amount * 100) / 100, pending: false, account: '',
      ...(balance != null && Number.isFinite(balance) ? { balance } : {}),
    });
  });
  return out;
}

function parseBankRowsByHeader(rows: unknown[][]): Movement[] {
  let h = -1;
  let c: Record<keyof typeof COLUMNS, number> | null = null;
  // Columnas que completan el concepto (Sabadell: Más datos, Referencia 1, Referencia 2), todas
  let extras: number[] = [];
  for (let i = 0; i < Math.min(rows.length, 40) && !c; i++) {
    const head = (rows[i] || []).map(normHead);
    const col = (k: keyof typeof COLUMNS) => head.findIndex(x => COLUMNS[k].includes(x));
    const found = Object.fromEntries(Object.keys(COLUMNS).map(k => [k, col(k as keyof typeof COLUMNS)])) as Record<keyof typeof COLUMNS, number>;
    if (found.date >= 0 && (found.amount >= 0 || (found.debit >= 0 && found.credit >= 0))) {
      h = i; c = found;
      extras = head.map((x, j) => (COLUMNS.extra.includes(x) ? j : -1)).filter(j => j >= 0);
    }
  }
  if (!c) throw new Error('Unrecognised format: there is no row with date and amount columns (e.g. Buchungstag/Betrag, Fecha/Importe or Cargo/Abono).');
  const cols = c;
  const get = (row: unknown[], i: number) => (i >= 0 ? String(row[i] ?? '').trim() : '');
  const mdy = detectMdy(rows.slice(h + 1).map(r => r[cols.date]));
  // Si la fila de cabecera tiene la cuenta encima (Sabadell: "Cuenta: ES12 …"), es la del extracto
  const above = rows.slice(0, h).flat().map(x => String(x ?? '')).join(' ').match(/\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){4,7}(?:\s?[A-Z0-9]{1,3})?)\b/)?.[1] || '';
  // Columna IBAN con el mismo valor en todas las filas (Acrevis: la cuenta del extracto, no la contrapartida)
  const ibans = new Set(rows.slice(h + 1).map(row => get(row, cols.iban)).filter(Boolean));
  const ownIban = cols.account < 0 && ibans.size === 1 && rows.length - h > 2 ? Array.from(ibans)[0] : '';
  return rows.slice(h + 1).map((row, idx) => {
    // Sin columna de concepto, el texto puede venir en varias líneas (Acrevis: "Belastung LSV+ SALT MOBILE SA",
    // el nombre, la dirección, "Zahlungszweck: …", "Referenznummer: …"): 1ª línea = texto, 2ª = nombre, el resto = concepto
    const lines = cols.purpose < 0 ? get(row, cols.text).split(/\r?\n/).map(x => x.trim()).filter(Boolean) : [];
    // Pago de un colectivo: "1. <nombre>", la dirección y "Zahlungszweck: …" (sin texto propio)
    const part = lines[0]?.match(/^\d+\.\s+(.+)$/);
    if (part) lines.splice(0, 1, '', part[1]);
    const multi = lines.length > 1;
    const amount = cols.amount >= 0 ? cellNumber(row[cols.amount]) : (cellNumber(row[cols.credit]) || 0) - Math.abs(cellNumber(row[cols.debit]) || 0);
    const balance = cols.balance >= 0 ? cellNumber(row[cols.balance]) : NaN;
    // Una sola línea sin columnas de concepto ni de nombre (Excel acrevis de la tarjeta Amex: "SWISSCARD AECS GMBH"):
    // ese texto es el comercio / la contrapartida, también nombre y concepto (feedback 03.12.2026: salía sin propuesta)
    const single = !multi && lines.length === 1 && cols.name < 0 ? lines[0] : '';
    const purpose = [get(row, cols.purpose), ...(multi ? lines.slice(1) : []), single, ...extras.map(j => get(row, j))].filter(Boolean).join(' ');
    return {
      idx, date: cellDate(row[cols.date], mdy), valueDate: cellDate(row[cols.value], mdy), text: multi ? lines[0] : get(row, cols.text),
      purpose: purpose.replace(/\s+/g, ' '), name: get(row, cols.name) || (multi ? lines[1] : single),
      iban: ownIban ? '' : get(row, cols.iban).replace(/\s/g, '').toUpperCase(),
      endToEnd: get(row, cols.e2e), amount, pending: /vorgemerkt|pendiente/i.test(get(row, cols.info)),
      account: (get(row, cols.account) || ownIban || above).replace(/\s/g, '').toUpperCase(),
      ...(Number.isFinite(balance) ? { balance } : {}),
    };
  }).filter(m => m.date && Number.isFinite(m.amount) && m.amount !== 0).map((m, idx) => ({ ...m, idx }))
    .map((m, i, all) => {
      if (m.text) return m;
      // Detalle de un pago colectivo: el total es la fila anterior con texto "(N Transaktionen)" del mismo día
      let j = i - 1;
      while (j >= 0 && !all[j].text) j--;
      return j >= 0 && /\(\d+ Transaktion(en)?\)/i.test(all[j].text) && all[j].date === m.date ? { ...m, group: all[j].idx, text: all[j].text } : m;
    });
}

// Pagos colectivos: BC unas veces los tiene registrados por el total y otras pago a pago. Si el total cuadra con BC, se
// quitan sus pagos; si no, se quita el total y quedan los pagos (cuadrados o para registrar cada uno a su proveedor)
export function collapseGroups<T extends Movement>(movements: T[], matched: Map<number, unknown>): T[] {
  const heads = new Set(movements.filter(m => m.group != null).map(m => m.group!));
  return movements.filter(m => (m.group != null ? !matched.has(m.group) : !heads.has(m.idx) || matched.has(m.idx)));
}

export function parseBankCsv(text: string): Movement[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) throw new Error('The file is empty.');
  // Separador: el que da el mismo nº de columnas (≥ 2) en más líneas
  const sample = lines.slice(0, 60);
  const sep = [';', '\t', ',', '|'].map(x => {
    const counts = sample.map(l => splitCsvLine(l, x).length).filter(n => n >= 2);
    const freq = new Map<number, number>(); for (const n of counts) freq.set(n, (freq.get(n) || 0) + 1);
    return { x, score: Math.max(0, ...freq.values()) };
  }).sort((a, b) => b.score - a.score)[0]?.x || ';';
  return parseBankRows(lines.map(l => splitCsvLine(l, sep)));
}

// Extracto de tarjeta de crédito de Sabadell ("Saldos y movimientos" → "Tarjeta: 5566________8012", "Titular tarjeta",
// "MOVIMIENTOS DE CREDITO"): bloques FECHA | CONCEPTO | LOCALIDAD | [SIT. MOV.] | IMPORTE, fecha sin año ("29/11") e
// importe en positivo = cargo. Las de SIT. MOV. AUT / "EUR(1)" están pendientes de confirmar (no se registran aún). El
// año sale del nombre del fichero ("01122026 5566…8012.xls") o de hoy; un mes posterior es del año anterior
export function parseCardRows(rows: unknown[][], fileName = ''): Movement[] | null {
  const cell = (r: unknown[] | undefined, i: number) => String(r?.[i] ?? '').trim();
  const card = rows.find(r => /^tarjeta:?$/i.test(cell(r, 0)));
  if (!card || !rows.some(r => /movimientos de credito|movimientos de crédito/i.test(cell(r, 0)))) return null;
  const holder = cell(rows.find(r => /^titular tarjeta/i.test(cell(r, 0))), 1).replace(/\s*,\s*/, ', ').replace(/^(.+), (.+)$/, '$2 $1').trim();
  const fm = fileName.match(/(?:^|\D)(\d{2})(\d{2})(20\d{2})(?:\D|$)/);
  const ref = fm ? new Date(Date.UTC(+fm[3], +fm[2] - 1, +fm[1])) : new Date();
  const out: Movement[] = [];
  let pendingBlock = false;
  for (const r of rows) {
    if (/^fecha$/i.test(cell(r, 0))) { pendingBlock = (r || []).some(x => /sit\.? ?mov/i.test(String(x))); continue; }
    const dm = cell(r, 0).match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
    if (!dm) continue;
    const cells = (r || []).map(x => String(x ?? '').trim());
    // El importe: la última celda con número antes de la divisa ("EUR", "EUR(1)"); las columnas no siempre cuadran
    const cur = cells.findIndex((x, i) => i >= 3 && /^[A-Z]{3}(\(\d\))?$/.test(x));
    const nums = cells.slice(3, cur > 0 ? cur : undefined).map(x => cellNumber(x)).filter(v => Number.isFinite(v) && v !== 0);
    if (!nums.length) continue;
    let year = dm[3] ? (dm[3].length === 2 ? 2000 + +dm[3] : +dm[3]) : ref.getUTCFullYear();
    if (!dm[3] && +dm[2] - 1 > ref.getUTCMonth()) year--;
    const date = `${year}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
    const place = cells[2];
    out.push({
      // La localidad va aparte (en el texto): "BARCELONA" no identifica a nadie (PUR salía como "COMPARTIR BARCELONA")
      idx: out.length, date, valueDate: '', text: [holder ? `TARJ. ${holder}` : 'TARJETA', place].filter(Boolean).join(' · '), purpose: cells[1], name: '',
      iban: '', endToEnd: '', amount: -nums[nums.length - 1], pending: pendingBlock || /\(1\)/.test(cells[cur] || '') || /^AUT$/i.test(cells[3]),
      account: `CARD:${cell(card, 1).replace(/\D/g, '').slice(-4)}`,
    });
  }
  return out;
}

// Extracto CSV o Excel (.xls/.xlsx, la primera hoja con movimientos)
export function parseBankFile(bytes: Uint8Array, fileName: string): Movement[] {
  if (/\.xlsx?$/i.test(fileName) || (bytes[0] === 0x50 && bytes[1] === 0x4b) || (bytes[0] === 0xd0 && bytes[1] === 0xcf)) {
    const wb = XLSX.read(bytes, { type: 'array' });
    let error: unknown = null;
    for (const name of wb.SheetNames) {
      const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: true, defval: '' });
      const cardRows = parseCardRows(rows, fileName);
      if (cardRows) return cardRows;
      try {
        const out = parseBankRows(rows);
        if (out.length) return out;
      } catch (e) { error = e; }
    }
    if (error) throw error;
    return [];
  }
  // Los CSV de Sparkasse vienen en ISO-8859-1; si es UTF-8 válido se lee como UTF-8
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('latin1').decode(bytes); }
  return parseBankCsv(text);
}

// ---------- BC ----------

export async function bankLedgerEntries(ctx: BcContext, bankNo: string, from: string): Promise<LedgerEntry[]> {
  const rows = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Bank_Account_Ledger_Entries_Excel`, {
    $filter: `Bank_Account_No eq '${q(bankNo)}' and Posting_Date ge ${from}`,
    $select: 'Entry_No,Posting_Date,Document_No,Description,Amount,Bal_Account_Type,Bal_Account_No,Reversed',
  }), ctx.token);
  // Un movimiento anulado y su anulación no cuentan como registrados (reversed: solo para aprender de las correcciones)
  return rows.map((r: any) => ({
    entryNo: r.Entry_No, date: r.Posting_Date, docNo: String(r.Document_No || ''), description: String(r.Description || ''),
    amount: Number(r.Amount) || 0, balType: String(r.Bal_Account_Type || ''), balNo: String(r.Bal_Account_No || ''), reversed: !!r.Reversed,
  }));
}

// Cuenta de tarjeta (lote con contrapartida en una cuenta contable: C.C.ASCHEN → 4600998 TARJ. VISA MICHAEL
// ASCHENBRENNER): sus movimientos de contabilidad, con la contrapartida de cada uno (Bal. Account, o el origen
// proveedor/cliente si el documento no la lleva)
export async function glLedgerEntries(ctx: BcContext, accountNo: string, from: string): Promise<LedgerEntry[]> {
  const url = (withType: boolean) => odataUrl(`${ctx.odataCompanyBase}/General_Ledger_Entries_Excel`, {
    $filter: `G_L_Account_No eq '${q(accountNo)}' and Posting_Date ge ${from}`,
    $select: `Entry_No,Posting_Date,Document_No,Description,Amount,Bal_Account_No,Source_Type,Source_No,Reversed${withType ? ',Bal_Account_Type' : ''}`,
  });
  const rows = await bcFetchAll(url(true), ctx.token).catch(() => bcFetchAll(url(false), ctx.token));
  const typeOf = (v: unknown) => String(v || '').replace(/_x002F_/g, '/').replace(/_x0020_/g, ' ').replace(/^G_L_Account$|^GLAccount$/, 'G/L Account').replace(/_/g, ' ');
  return rows.map((r: any) => {
    const balNo = String(r.Bal_Account_No || '');
    const balType = balNo ? typeOf(r.Bal_Account_Type) || 'G/L Account' : '';
    const src = typeOf(r.Source_Type);
    const useSource = !balNo && (src === 'Vendor' || src === 'Customer' || src === 'Bank Account') && r.Source_No;
    return {
      entryNo: r.Entry_No, date: r.Posting_Date, docNo: String(r.Document_No || ''), description: String(r.Description || ''), amount: Number(r.Amount) || 0,
      balType: useSource ? src : balType, balNo: useSource ? String(r.Source_No) : balNo, reversed: !!r.Reversed,
    };
  });
}

// Saldo de la cuenta en BC antes de una fecha (suma de todos sus movimientos anteriores)
export async function bankBalanceBefore(ctx: BcContext, bankNo: string, date: string): Promise<number> {
  const rows = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Bank_Account_Ledger_Entries_Excel`, {
    $filter: `Bank_Account_No eq '${q(bankNo)}' and Posting_Date lt ${date}`, $select: 'Amount',
  }), ctx.token);
  return rows.reduce((t: number, r: any) => t + (Number(r.Amount) || 0), 0);
}

// Dueños de cada IBAN (17.12.2026): las cuentas bancarias de los proveedores (página 426 publicada como
// Vendor_Bank_Account_Card) y de los clientes (página 423 Customer_Bank_Account_Card, en cuanto esté publicada: hasta
// entonces da 404 y no cuenta). Sirve para saber a qué proveedor o cliente va un movimiento por su IBAN, aunque en BC la
// descripción sea otra. Caché de 1 h por empresa.
export type IbanOwners = Map<string, { side: 'Customer' | 'Vendor'; no: string }[]>;
const ownersCache = new Map<string, { at: number; owners: IbanOwners }>();
export async function ibanOwners(ctx: BcContext, company: string): Promise<IbanOwners> {
  const hit = ownersCache.get(company);
  if (hit && Date.now() - hit.at < 3600000) return hit.owners;
  const read = (service: string, noField: string, side: 'Customer' | 'Vendor') =>
    bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${service}`, { $select: `${noField},IBAN` }), ctx.token)
      .then(rows => rows.map((r: any) => ({ side, no: String(r[noField] || ''), iban: String(r.IBAN || '').replace(/\s/g, '').toUpperCase() })))
      .catch(() => [] as { side: 'Customer' | 'Vendor'; no: string; iban: string }[]);
  const rows = (await Promise.all([read('Vendor_Bank_Account_Card', 'Vendor_No', 'Vendor'), read('Customer_Bank_Account_Card', 'Customer_No', 'Customer')])).flat();
  const owners: IbanOwners = new Map();
  for (const r of rows) {
    if (!r.no || r.iban.length < 15) continue;
    const list = owners.get(r.iban) || [];
    if (!list.some(x => x.side === r.side && x.no === r.no)) list.push({ side: r.side, no: r.no });
    owners.set(r.iban, list);
  }
  ownersCache.set(company, { at: Date.now(), owners });
  return owners;
}

// El dueño del IBAN del movimiento, solo del lado que toca: un pago va a la ficha de un proveedor y un cobro a la de un
// cliente (VEDES, dm, REWE, Galeria tienen ficha de proveedor y sus cobros van a su cliente); uno solo
export function ibanOwners2(m: Movement, owners?: IbanOwners) {
  const list = m.iban && owners?.get(m.iban);
  return (list || []).filter(o => o.side === (m.amount > 0 ? 'Customer' : 'Vendor'));
}
export function ibanOwner(m: Movement, owners?: IbanOwners) {
  const side = ibanOwners2(m, owners);
  return side.length === 1 ? side[0] : null;
}

// Cuadre por saldo: la última fecha del extracto en la que el saldo del banco (al cierre del día) es igual al de BC.
// Hasta esa fecha todo está registrado en BC, aunque sea con otra fecha, otro importe o agrupado.
// history: todos los movimientos de BC desde start (incluidos los anulados, que se compensan con su anulación)
// diffs (P1, 17.12.2026): diferencias de importe de movimientos ya cuadrados con BC (Westhive 7.398,36 en BC vs 7.398,37
// en el banco): se suman al saldo de BC desde su fecha, así unos céntimos no dejan sin corte meses de extracto (con
// Acrevis CHF, 0,02 de bexio el 24.06.2025 dejó el corte ahí 18 meses).
// Saldo inicial del extracto (el del primer movimiento menos su importe) igual al de BC al final del día anterior: todo lo
// que BC tiene hasta ese día es de extractos anteriores y no puede ser uno de estos movimientos. HSBC Craze UK
// (feedback 22.12.2026): el -500,61 del 21.12 salía "registrado" por el -500,62 del 09.12 (cargos de Amazon Ads casi
// iguales todos los días), con el saldo cuadrado al 15.12. Devuelve ese día o '' si no cuadra
export function statementOpensAt(movements: Movement[], history: LedgerEntry[], opening: number, start: string) {
  const withBal = movements.filter(m => m.balance != null && !m.pending);
  if (!withBal.length) return '';
  const chrono = movements[0].date > movements[movements.length - 1].date ? [...withBal].reverse() : withBal;
  const first = chrono[0];
  if (first.date < start) return '';
  const before = new Date(Date.parse(first.date) - 86400000).toISOString().slice(0, 10);
  const bc = opening + history.filter(e => e.date >= start && e.date <= before).reduce((t, e) => t + e.amount, 0);
  return cents(first.balance! - first.amount) === cents(bc) ? before : '';
}

export function balanceCutoff(movements: Movement[], history: LedgerEntry[], opening: number, start: string, diffs: { date: string; diff: number }[] = []) {
  const withBal = movements.filter(m => m.balance != null && !m.pending);
  if (!withBal.length) return null;
  // Orden cronológico (los extractos suelen venir del más nuevo al más antiguo)
  const chrono = movements[0].date > movements[movements.length - 1].date ? [...withBal].reverse() : withBal;
  const eod = new Map<string, number>();
  for (const m of chrono) eod.set(m.date, m.balance!);
  const sorted = [...history].sort((a, b) => a.date.localeCompare(b.date));
  const bcAt = (d: string) => r2(opening + sorted.filter(e => e.date <= d).reduce((t, e) => t + e.amount, 0));
  const diffAt = (d: string) => r2(diffs.filter(x => x.date <= d).reduce((t, x) => t + x.diff, 0));
  const dates = Array.from(eod.keys()).filter(d => d >= start).sort().reverse();
  if (!dates.length) return null;
  const last = { date: dates[0], bank: r2(eod.get(dates[0])!), bc: bcAt(dates[0]), diffs: diffAt(dates[0]) };
  // Diferencia ajustada = extracto − BC + diferencias de importe ya conocidas (diff = BC − banco de cada una)
  // Vale el saldo directo o el ajustado: un cuadre por importe aproximado puede ser una casualidad (B080 EUR: 0,02 que en
  // realidad no era diferencia, y el saldo directo sí cuadraba el 12.11.2026)
  const rawAt = (d: string) => r2(eod.get(d)! - bcAt(d));
  const until = dates.find(d => cents(rawAt(d)) === 0 || cents(rawAt(d) + diffAt(d)) === 0);
  const adjusted = !!until && cents(rawAt(until)) !== 0;
  const gapAt = (d: string) => r2(rawAt(d) + (adjusted || !until ? diffAt(d) : 0));
  // Punto de partida de la comprobación final (P2): el corte, o el día anterior al primer movimiento del extracto
  const first = chrono.find(m => m.date >= start);
  const before = first ? new Date(Date.parse(first.date) - 86400000).toISOString().slice(0, 10) : '';
  const base = until
    ? { date: until, gap: 0 }
    : first ? { date: before, gap: r2(first.balance! - first.amount - bcAt(before) + diffAt(before)) } : null;
  return { until: until || '', balance: until ? r2(eod.get(until)!) : 0, last, base, lastGap: gapAt(dates[0]) };
}

export async function openEntries(ctx: BcContext): Promise<OpenEntry[]> {
  const foreign = (r: any) => (r.currencyCode && Number(r.amount)
    ? { currency: String(r.currencyCode), remainingLCY: r2((Number(r.remainingAmount) || 0) * Number(r.amountLCY) / Number(r.amount)) } : {});
  const [cust, vend] = await Promise.all([
    bcFetchAll(odataUrl(`${ctx.customApiBase}/custLedgerEntries`, { $filter: 'open eq true', $select: 'customerNo,customerName,documentType,documentNo,externalDocumentNo,description,dueDate,remainingAmount,remainingPmtDiscPossible,pmtDiscountDate,pmtDiscToleranceDate' }), ctx.token),
    bcFetchAll(odataUrl(`${ctx.customApiBase}/vendorLedgerEntries`, { $filter: 'open eq true', $select: 'vendorNo,vendorName,documentType,documentNo,externalDocumentNo,description,dueDate,currencyCode,amount,amountLCY,remainingAmount,remainingPmtDiscPossible,pmtDiscountDate,pmtDiscToleranceDate' }), ctx.token),
  ]);
  const docType = (t: string) => String(t || '').replace(/_x0020_/g, ' ');
  const realDate = (d: any) => (d && !String(d).startsWith('0001') ? String(d).slice(0, 10) : '');
  const disc = (r: any) => {
    const pmtDisc = Number(r.remainingPmtDiscPossible) || 0;
    const pmtDiscDate = [realDate(r.pmtDiscToleranceDate), realDate(r.pmtDiscountDate)].filter(Boolean).sort().pop() || '';
    return pmtDisc && pmtDiscDate ? { pmtDisc, pmtDiscDate } : {};
  };
  return [
    ...cust.map((r: any) => ({ side: 'Customer' as const, no: r.customerNo, name: r.customerName, description: String(r.description || ''), docType: docType(r.documentType), docNo: String(r.documentNo || ''), extDocNo: String(r.externalDocumentNo || ''), remaining: Number(r.remainingAmount) || 0, dueDate: realDate(r.dueDate), ...disc(r) })),
    ...vend.map((r: any) => ({ side: 'Vendor' as const, no: r.vendorNo, name: r.vendorName, description: String(r.description || ''), docType: docType(r.documentType), docNo: String(r.documentNo || ''), extDocNo: String(r.externalDocumentNo || ''), remaining: Number(r.remainingAmount) || 0, dueDate: realDate(r.dueDate), ...foreign(r), ...disc(r) })),
  ];
}

export async function journalByCode(ctx: BcContext, code: string) {
  const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/journals`, { $filter: `code eq '${q(code)}'`, $select: 'id,code,balancingAccountNumber' }), ctx.token);
  if (!rows.length) throw new Error(`Batch ${code} does not exist in the BC General Journal.`);
  return rows[0] as { id: string; code: string; balancingAccountNumber: string };
}

// Líneas que ya están en el lote (sin registrar), con el importe visto desde el banco
export async function batchLines(ctx: BcContext, journalId: string, bankNo: string, bankType: AccountType = 'Bank Account'): Promise<BatchLine[]> {
  const rows = await bcFetchAll(`${ctx.apiBase}/journals(${journalId})/journalLines`, ctx.token);
  return rows.map((r: any) => {
    const amount = Number(r.amount) || 0;
    const isBankAccount = (r.accountType === bankType || (bankType === 'G/L Account' && r.accountType === 'G_L_Account')) && r.accountNumber === bankNo;
    // La contrapartida de la línea (proveedor, cliente o cuenta): la otra cuenta de la línea
    const account = String((isBankAccount ? r.balancingAccountNumber : r.accountNumber) || '');
    return { date: r.postingDate, bankAmount: isBankAccount ? amount : -amount, docNo: String(r.documentNumber || ''), description: String(r.description || ''), account };
  });
}

// ---------- Cuadre ----------

// ---------- Contrapartida (P3, 17.12.2026) ----------
// ¿Es este apunte de BC de la contrapartida del movimiento? 'yes' = su nombre está en la descripción de BC o el apunte
// va a una cuenta a la que ya se registró esa contrapartida; 'no' = sabemos a qué cuenta(s) va y este apunte va a otra;
// 'unknown' = no se sabe. Ordena los candidatos (yes → unknown → no); no excluye ninguno.
export type PartyCheck = { entry: (m: Movement, e: LedgerEntry) => 'yes' | 'no' | 'unknown'; account: (m: Movement, account: string) => 'yes' | 'no' | 'unknown' };
const partyKey = (m: Movement) => m.iban || (m.name ? `n:${normName(m.name)}` : '');
const nameWords = (m: Movement) => normName(m.name || m.purpose.substring(0, 60)).split(' ').filter(w => w.length >= 4 && !GENERIC.has(w) && !PLACES.has(w));
const namedIn = (m: Movement, description: string) => { const d = normName(description); return nameWords(m).some(w => d.includes(w)); };

// Cuentas de cada contrapartida (IBAN o nombre del extracto), aprendidas de los movimientos del extracto ya cuadrados con
// un apunte cuyo texto lleva su nombre (un primer cuadre sin comprobar contrapartida)
export function partyChecker(movements: Movement[], matched: Map<number, LedgerEntry[]>, owners?: IbanOwners): PartyCheck {
  const accounts = new Map<string, Set<string>>();
  // El IBAN del movimiento en la ficha bancaria de un proveedor/cliente: esa es su cuenta, desde el primer movimiento
  for (const m of movements) {
    for (const o of ibanOwners2(m, owners)) accounts.set(m.iban, (accounts.get(m.iban) || new Set()).add(o.no));
  }
  for (const m of movements) {
    const es = matched.get(m.idx);
    const k = partyKey(m);
    if (!k || !es || es.length !== 1 || !es[0].balNo || !namedIn(m, es[0].description)) continue;
    accounts.set(k, (accounts.get(k) || new Set()).add(es[0].balNo));
  }
  const account = (m: Movement, acc: string) => {
    const known = accounts.get(partyKey(m));
    if (!known || !acc) return 'unknown' as const;
    return known.has(acc) ? 'yes' as const : 'no' as const;
  };
  return {
    account,
    entry: (m, e) => (namedIn(m, e.description) ? 'yes' : account(m, e.balNo)),
  };
}

export type MatchInfo = { weak: Set<number>; alternatives: Map<number, LedgerEntry[]> };

// Devuelve, por movimiento, los movimientos de banco con los que cuadra. Con party (P3): un apunte de otra contrapartida
// no vale y, si alguno es de la contrapartida, solo esos; con varios candidatos igual de buenos sin saber la
// contrapartida se apunta en info.alternatives (P4) y el cuadre queda como débil (info.weak)
// accountNames: nombre en BC de cada cuenta de cliente / proveedor (accountNamesOf)
export function matchMovements(movements: Movement[], entries: LedgerEntry[], party?: PartyCheck, info?: MatchInfo, accountNames?: Map<string, string>) {
  const used = new Set<number>();
  const result = new Map<number, LedgerEntry[]>();
  const dist = (m: Movement, d: string) => Math.min(days(m.date, d), m.valueDate ? days(m.valueDate, d) : Infinity);

  // Un apunte anterior al primer día del extracto, a una cuenta de cliente/proveedor cuyo nombre encabeza su descripción y que
  // no tiene nada que ver con el movimiento, es de un extracto anterior: en un extracto de un solo día se
  // cuadraba con el mismo importe de otra contrapartida del día anterior (feedback 29.12.2026). Dentro de las fechas del extracto la
  // contrapartida sigue siendo solo una preferencia
  const first = movements.reduce((a, m) => [a, m.date, m.valueDate || m.date].sort()[0], movements[0]?.date || '');
  const foreign = (m: Movement, e: LedgerEntry) => {
    if (!party || !accountNames || e.date >= first || !m.name || party.entry(m, e) === 'yes') return false;
    const account = normName(accountNames.get(`${e.balType}|${e.balNo}`) || ''), text = normName(e.description);
    if (!account || !text.startsWith(account)) return false;
    const mine = normName(`${m.name} ${m.purpose}`);
    if (account.split(' ').some(w => w.length >= 4 && !GENERIC.has(w) && !PLACES.has(w) && mine.includes(w))) return false;
    const refs = m.purpose.match(/\d{6,}/g) || [];
    return !refs.some(r => e.description.includes(r));
  };

  // Asigna a cada movimiento el candidato más cercano en fecha que siga libre. Con party: fuera los de otra contrapartida,
  // los de la contrapartida primero, y si hay otro candidato sin contrapartida conocida a la misma distancia, ambiguo
  const assign = (candidates: { m: Movement; es: LedgerEntry[]; d: number }[]) => {
    const check = (m: Movement, es: LedgerEntry[]) => (party && es.length === 1 ? party.entry(m, es[0]) : 'unknown');
    // P3 como preferencia, no como requisito (17.12.2026): una misma contrapartida va de verdad a varias cuentas (ALDI y
    // REWE con un cliente por sociedad, Finanzamt a varias cuentas, las comisiones de −59,50 de las transferencias a Magic
    // Rainbow registradas al 7300277 Sparkasse Karlsruhe), así que primero los apuntes de la contrapartida, luego los de
    // contrapartida desconocida y al final los de otra cuenta
    const rank = { yes: 0, unknown: 1, no: 2 } as const;
    const list = candidates.filter(c => c.es.length !== 1 || !foreign(c.m, c.es[0])).map(c => ({ ...c, p: check(c.m, c.es) }));
    list.sort((a, b) => rank[a.p] - rank[b.p] || a.d - b.d || a.es[0].entryNo - b.es[0].entryNo);
    for (const { m, es, d, p } of list) {
      if (result.has(m.idx) || es.some(e => used.has(e.entryNo))) continue;
      result.set(m.idx, es);
      es.forEach(e => used.add(e.entryNo));
      if (p === 'no') { info?.weak.add(m.idx); continue; }
      if (p !== 'yes' && info) {
        info.weak.add(m.idx);
        const others = list.filter(o => o.m.idx === m.idx && o.es !== es && o.p === p && o.d === d && !o.es.some(e => used.has(e.entryNo))).flatMap(o => o.es);
        if (others.length) info.alternatives.set(m.idx, others);
      }
    }
  };
  const docs = new Map<string, LedgerEntry[]>();
  for (const e of entries) docs.set(`${e.docNo}|${e.date}`, [...(docs.get(`${e.docNo}|${e.date}`) || []), e]);
  const sum = (es: LedgerEntry[]) => cents(es.reduce((t, e) => t + e.amount, 0));
  const pending = () => movements.filter(m => !result.has(m.idx));

  // 1. Un documento entero (mismo nº y fecha) que suma el importe: un movimiento suelto o un cobro repartido por factura
  const docsBySum = new Map<number, LedgerEntry[][]>();
  for (const es of docs.values()) docsBySum.set(sum(es), [...(docsBySum.get(sum(es)) || []), es]);
  assign(movements.flatMap(m => (docsBySum.get(cents(m.amount)) || [])
    .map(es => ({ m, es, d: dist(m, es[0].date) })).filter(c => c.d <= WINDOW_DAYS)));

  // 1b. Un documento entero con líneas en fechas distintas (hasta 7 días) que suma el importe: REWE CRZ-GJ26-03402 =
  // cobro 43.267,92 del 20/11 menos dos refunds de 315,45, uno con fecha 19/11 por error; el extracto trae 42.637,02
  // (feedback Jordi Osorio 22.12.2026: salía como pendiente de contabilizar)
  const byDocNo = new Map<string, LedgerEntry[]>();
  for (const e of entries) if (e.docNo) byDocNo.set(e.docNo, [...(byDocNo.get(e.docNo) || []), e]);
  const spread = [...byDocNo.values()].filter(es => {
    const ds = [...new Set(es.map(e => e.date))].sort();
    return ds.length > 1 && days(ds[0], ds[ds.length - 1]) <= WINDOW_DAYS;
  });
  const main = (es: LedgerEntry[]) => es.reduce((a, e) => (Math.abs(e.amount) > Math.abs(a.amount) ? e : a), es[0]);
  assign(pending().flatMap(m => spread.filter(es => sum(es) === cents(m.amount))
    .map(es => ({ m, es, d: dist(m, main(es).date) })).filter(c => c.d <= WINDOW_DAYS)));

  // 2. Un movimiento de banco del mismo importe dentro de un documento con más líneas
  const byAmount = new Map<number, LedgerEntry[]>();
  for (const e of entries) byAmount.set(cents(e.amount), [...(byAmount.get(cents(e.amount)) || []), e]);
  assign(pending().flatMap(m => (byAmount.get(cents(m.amount)) || [])
    .map(e => ({ m, es: [e], d: dist(m, e.date) })).filter(c => c.d <= WINDOW_DAYS)));

  // 3. Parte de un documento que suma el importe (el resto del documento es otro movimiento)
  for (const m of pending()) {
    const target = cents(m.amount);
    for (const es of docs.values()) {
      const free = es.filter(e => !used.has(e.entryNo));
      if (free.length < 2 || dist(m, free[0].date) > WINDOW_DAYS) continue;
      const found = subsetWithSum(free, target);
      if (found) {
        result.set(m.idx, found);
        found.forEach(e => used.add(e.entryNo));
        break;
      }
    }
  }

  // 4. Remesa ("DATUM … ANZAHL n"): n movimientos de banco de un mismo día (documentos distintos) que suman el importe
  for (const m of movements) {
    const n = Number(m.purpose.match(/ANZAHL\s+(\d+)/i)?.[1] || 0);
    if (result.has(m.idx) || n < 2) continue;
    const dates = Array.from(new Set(entries.filter(e => !used.has(e.entryNo)).map(e => e.date)))
      .filter(d => dist(m, d) <= WINDOW_DAYS).sort((a, b) => dist(m, a) - dist(m, b));
    for (const d of dates) {
      const group = entries.filter(e => !used.has(e.entryNo) && e.date === d && Math.sign(e.amount) === Math.sign(m.amount));
      const found = combinationWithSum(group, n, cents(m.amount));
      if (found) {
        result.set(m.idx, found);
        found.forEach(e => used.add(e.entryNo));
        break;
      }
    }
  }

  // 4b. Pago del Payment Journal (Iberia: "TRANSFERENCIA CRAZE IBERIA S.L." -18.404,59): BC registra un movimiento de
  //     banco por proveedor, cada uno con su nº de documento, el mismo día; el extracto trae uno solo con la suma
  for (const m of pending()) {
    const dates = Array.from(new Set(entries.filter(e => !used.has(e.entryNo)).map(e => e.date)))
      .filter(d => dist(m, d) <= 3).sort((a, b) => dist(m, a) - dist(m, b));
    for (const d of dates) {
      const group = entries.filter(e => !used.has(e.entryNo) && e.date === d && Math.sign(e.amount) === Math.sign(m.amount));
      const found = group.length >= 2 ? subsetAnySize(group, cents(m.amount)) : null;
      if (found) {
        result.set(m.idx, found);
        found.forEach(e => used.add(e.entryNo));
        info?.weak.add(m.idx);
        break;
      }
    }
  }

  // 5. Cobro neto de una factura de compra (o al revés): movimientos del mismo día de documentos distintos con el
  //    nombre de la contrapartida (p. ej. dm drogerie markt GmbH 17.689,69 y dm drogerie markt GmbH AT -308,16)
  for (const m of pending()) {
    const key = firstWord(m.name);
    if (!key) continue;
    const dates = Array.from(new Set(entries.filter(e => !used.has(e.entryNo)).map(e => e.date)))
      .filter(d => dist(m, d) <= WINDOW_DAYS).sort((a, b) => dist(m, a) - dist(m, b));
    for (const d of dates) {
      // (la línea del cliente puede llevar el concepto del banco en vez del nombre: dm "ADV/7000499276 3.12.2026"
      // 17.210,84 + "dm drogerie markt GmbH AT" -1.268,66 = 15.942,18, feedback 10.12.2026)
      const purpose = normName(m.purpose);
      const ofParty = (e: LedgerEntry) => { const n = normName(e.description); return firstWord(e.description) === key || (purpose.length >= 8 && n.length >= 8 && (purpose.startsWith(n) || n.startsWith(purpose))); };
      const group = entries.filter(e => !used.has(e.entryNo) && e.date === d && ofParty(e));
      const found = group.length >= 2 ? subsetWithSum(group, cents(m.amount)) : null;
      if (found) {
        result.set(m.idx, found);
        found.forEach(e => used.add(e.entryNo));
        break;
      }
    }
  }

  // 5b. Lo mismo con líneas de cliente y de proveedor en días o documentos distintos, o sin el nombre en la descripción
  //     (dm "CRZ-PI26-06518"): cuenta el nombre de la cuenta en BC (petición del usuario, 28.12.2026)
  for (const m of pending()) {
    const found = mixedNet(m, entries.filter(e => !used.has(e.entryNo) && dist(m, e.date) <= WINDOW_DAYS), dist, party, accountNames);
    if (found) { result.set(m.idx, found); found.forEach(e => used.add(e.entryNo)); }
  }
  return result;
}

export const accountNamesOf = (parties: Party[]) => new Map(parties.map(p => [`${p.side}|${p.no}`, p.name]));
// ¿Es la cuenta de la contrapartida del movimiento, por su nombre en BC? ("dm-drogerie markt GmbH" del extracto = cliente
// 909291 y proveedores 7300281 / 7300438 "dm drogerie markt GmbH")
function accountOfParty(m: Movement, type: string, no: string, names?: Map<string, string>) {
  const a = normName(m.name), b = normName(names?.get(`${type}|${no}`) || '');
  return !!a && !!b && a.length >= 2 && (a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `));
}
// Cobro o pago neto: líneas de cliente Y de proveedor de la misma contrapartida que suman justo el importe. Entre las 14
// más cercanas en fecha, el grupo con menos líneas (como mucho 6) y, a igualdad, el más cercano
// tolerance (céntimos): cuánto puede diferir la suma; con ella, todas las líneas son del mismo día
function mixedNet(m: Movement, entries: LedgerEntry[], dist: (m: Movement, d: string) => number, party?: PartyCheck, names?: Map<string, string>, tolerance = 0) {
  const group = entries.filter(e => (e.balType === 'Customer' || e.balType === 'Vendor')
    && (accountOfParty(m, e.balType, e.balNo, names) || party?.entry(m, e) === 'yes'))
    .sort((a, b) => dist(m, a.date) - dist(m, b.date)).slice(0, 14);
  if (!group.some(e => e.balType === 'Customer') || !group.some(e => e.balType === 'Vendor')) return null;
  const target = cents(m.amount);
  let best: { es: LedgerEntry[]; d: number; off: number } | null = null;
  for (let mask = 3; mask < (1 << group.length); mask++) {
    const es = group.filter((_, i) => mask & (1 << i));
    if (es.length < 2 || es.length > 6 || (best && es.length > best.es.length)) continue;
    const off = Math.abs(es.reduce((t, e) => t + cents(e.amount), 0) - target);
    if (off > tolerance || new Set(es.map(e => e.balType)).size < 2) continue;
    if (tolerance && new Set(es.map(e => e.date)).size > 1) continue;
    const d = Math.max(...es.map(e => dist(m, e.date)));
    if (!best || es.length < best.es.length || off < best.off || (off === best.off && d < best.d)) best = { es, d, off };
  }
  return best?.es || null;
}

// Cuadre flexible, después del exacto: movimientos de la misma contrapartida (una palabra de ≥ 4 letras del nombre en la
// descripción de BC) que BC tiene registrados con otra fecha, con céntimos de diferencia o agrupados. Acrevis CHF de
// CRAZE Group AG (16.12.2026): 16 de 18 "para registrar" estaban en BC (Westhive 7.398,36 vs 7.398,37, Aschenbrenner
// 3.841,00 vs 3.841,40, Salt 2 × 38,15 = 76,30, Thouvenin 4.335,75 + 1.999,85 = 6.335,60, Salt 253,80 + 363,80 + 43,20
// = 660,80, Handelsregisteramt 29 días antes…). Rellena `result` y devuelve, por movimiento, en qué difiere de BC.
const LOOSE_DAYS = 31;
export type LooseNote = { kind: 'date' | 'amount' | 'group'; bcAmount: number; bcDate: string; diff: number; others: number };
export function matchLoose(movements: Movement[], entries: LedgerEntry[], result: Map<number, LedgerEntry[]>, party?: PartyCheck, accountNames?: Map<string, string>) {
  const notes = new Map<number, LooseNote>();
  const used = new Set(Array.from(result.values()).flat().map(e => e.entryNo));
  // Misma contrapartida: el nombre en la descripción de BC o la cuenta a la que ya se le registra (P3)
  const ofParty = (m: Movement, e: LedgerEntry) => (party ? party.entry(m, e) === 'yes' : namedIn(m, e.description));
  // (el detalle de un colectivo cuyo total ya cuadra no cuenta)
  const pending = () => movements.filter(m => !result.has(m.idx) && (m.group == null || !result.has(m.group)));
  const free = () => entries.filter(e => !used.has(e.entryNo));
  const take = (m: Movement, e: LedgerEntry, note: LooseNote) => { result.set(m.idx, [e]); used.add(e.entryNo); notes.set(m.idx, note); };

  // 1. Mismo importe y contrapartida, otra fecha (hasta un mes): el más cercano
  const exact = pending().flatMap(m => free().filter(e => cents(e.amount) === cents(m.amount) && days(m.date, e.date) <= LOOSE_DAYS && ofParty(m, e)).map(e => ({ m, e, d: days(m.date, e.date) })));
  exact.sort((a, b) => a.d - b.d);
  for (const { m, e } of exact) if (!result.has(m.idx) && !used.has(e.entryNo)) take(m, e, { kind: 'date', bcAmount: e.amount, bcDate: e.date, diff: 0, others: 0 });

  // 1b. Cobro neto con líneas de cliente y de proveedor (mixedNet), hasta un mes
  for (const m of pending()) {
    const es = mixedNet(m, free().filter(e => days(m.date, e.date) <= LOOSE_DAYS), (x, d) => days(x.date, d), party, accountNames);
    if (!es) continue;
    result.set(m.idx, es); es.forEach(e => used.add(e.entryNo));
    notes.set(m.idx, { kind: 'date', bcAmount: m.amount, bcDate: es.reduce((a, e) => (Math.abs(e.amount) > Math.abs(a.amount) ? e : a), es[0]).date, diff: 0, others: 0 });
  }

  // 2. Varios movimientos registrados juntos en BC (un apunte por la suma)
  for (const e of free()) {
    const cands = pending().filter(m => Math.sign(m.amount) === Math.sign(e.amount) && days(m.date, e.date) <= LOOSE_DAYS && ofParty(m, e))
      .sort((a, b) => days(a.date, e.date) - days(b.date, e.date)).slice(0, 14);
    if (cands.length < 2) continue;
    const pick = subsetIndexes(cands.map(m => cents(m.amount)), cents(e.amount));
    if (!pick || pick.length < 2) continue;
    used.add(e.entryNo);
    for (const i of pick) { result.set(cands[i].idx, [e]); notes.set(cands[i].idx, { kind: 'group', bcAmount: e.amount, bcDate: e.date, diff: 0, others: pick.length - 1 }); }
  }

  // 3. Mismo movimiento con otro importe en BC (diferencia ≤ 1,00 y ≤ 1 %), misma contrapartida, hasta un mes (Coin Finance 1.731,40 el 13.01 = 1.731,38 el 28.01)
  const near = pending().flatMap(m => free().filter(e => {
    const diff = Math.abs(cents(e.amount) - cents(m.amount));
    return Math.sign(e.amount) === Math.sign(m.amount) && diff <= 100 && diff <= Math.abs(cents(m.amount)) / 100 && days(m.date, e.date) <= LOOSE_DAYS && ofParty(m, e);
  }).map(e => ({ m, e, d: Math.abs(cents(e.amount) - cents(m.amount)) * 1000 + days(m.date, e.date) })));
  near.sort((a, b) => a.d - b.d);
  for (const { m, e } of near) if (!result.has(m.idx) && !used.has(e.entryNo)) take(m, e, { kind: 'amount', bcAmount: e.amount, bcDate: e.date, diff: r2(e.amount - m.amount), others: 0 });

  // 4. Un documento entero de BC (varias líneas, fechas hasta 7 días entre sí) con otro importe (≤ 1,00 y ≤ 1 %): EDEKA
  // 24/11/2026 41.271,31 en el extracto = CRZ-GJ26-03441 cliente 41.393,32 − proveedor 122,00 = 41.271,32 (cobro neto
  // de una deducción, registrado con un céntimo de más; salía como pendiente). Contrapartida: una línea de la misma
  // cuenta/nombre, o un nº de referencia (≥ 6 cifras) del concepto en la descripción ("/ADV/5008272850")
  const docs = new Map<string, LedgerEntry[]>();
  for (const e of free()) if (e.docNo) docs.set(e.docNo, [...(docs.get(e.docNo) || []), e]);
  const refs = (s: string) => new Set((s.match(/\d{6,}/g) || []));
  const groups = [...docs.values()].filter(es => {
    const ds = es.map(e => e.date).sort();
    return es.length >= 2 && days(ds[0], ds[ds.length - 1]) <= WINDOW_DAYS;
  });
  const nearDocs = pending().flatMap(m => {
    const mine = refs(`${m.purpose} ${m.text || ''}`);
    return groups.filter(es => {
      const s = cents(es.reduce((t, e) => t + e.amount, 0)), diff = Math.abs(s - cents(m.amount));
      return Math.sign(s) === Math.sign(m.amount) && diff <= 100 && diff <= Math.abs(cents(m.amount)) / 100
        && days(m.date, es[0].date) <= LOOSE_DAYS
        && es.some(e => ofParty(m, e) || [...refs(e.description)].some(r => mine.has(r)));
    }).map(es => ({ m, es, d: Math.abs(cents(es.reduce((t, e) => t + e.amount, 0)) - cents(m.amount)) * 1000 + days(m.date, es[0].date) }));
  });
  nearDocs.sort((a, b) => a.d - b.d);
  for (const { m, es } of nearDocs) {
    if (result.has(m.idx) || es.some(e => used.has(e.entryNo))) continue;
    const s = r2(es.reduce((t, e) => t + e.amount, 0));
    result.set(m.idx, es); es.forEach(e => used.add(e.entryNo));
    notes.set(m.idx, { kind: 'amount', bcAmount: s, bcDate: es.reduce((a, e) => (Math.abs(e.amount) > Math.abs(a.amount) ? e : a), es[0]).date, diff: r2(s - m.amount), others: 0 });
  }

  // 5. Cobro neto de cliente y proveedor (mixedNet) registrado con céntimos de diferencia, las líneas el mismo día y hasta 7
  // días del movimiento (≤ 1,00 y ≤ 1 %): EDEKA 28/12/2026 34.358,11 = cliente 191195 35.006,92 (CRZ-GJ26-03631) − proveedor
  // 7300087 648,79 (CRZ-GJ26-03632) = 34.358,13 (feedback 29.12.2026)
  for (const m of pending()) {
    const es = mixedNet(m, free().filter(e => days(m.date, e.date) <= WINDOW_DAYS), (x, d) => days(x.date, d), party, accountNames, Math.min(100, Math.floor(Math.abs(cents(m.amount)) / 100)));
    if (!es) continue;
    const s = r2(es.reduce((t, e) => t + e.amount, 0));
    result.set(m.idx, es); es.forEach(e => used.add(e.entryNo));
    notes.set(m.idx, { kind: 'amount', bcAmount: s, bcDate: es[0].date, diff: r2(s - m.amount), others: 0 });
  }
  return notes;
}

// Primera palabra del nombre normalizado ("dm drogerie markt GmbH AT" → "dm")
const firstWord = (s: string) => normName(s).split(' ')[0] || '';

// k movimientos del grupo que suman target (busca por el lado más corto: los k o los que sobran)
function combinationWithSum(group: LedgerEntry[], k: number, target: number): LedgerEntry[] | null {
  if (k > group.length) return null;
  const total = group.reduce((t, e) => t + cents(e.amount), 0);
  const invert = k > group.length - k;
  const size = invert ? group.length - k : k;
  const goal = invert ? total - target : target;
  const values = group.map(e => cents(e.amount));
  const pick: number[] = [];
  let steps = 0;
  const dfs = (start: number, left: number, sum: number): boolean => {
    if (++steps > 2_000_000) return false;
    if (left === 0) return sum === goal;
    for (let i = start; i <= values.length - left; i++) {
      pick.push(i);
      if (dfs(i + 1, left - 1, sum + values[i])) return true;
      pick.pop();
    }
    return false;
  };
  if (!dfs(0, size, 0)) return null;
  const chosen = new Set(pick);
  return group.filter((_, i) => chosen.has(i) !== invert);
}

// Dos o más movimientos (de hasta 34) que suman target: mitad y mitad (2^17 sumas por lado, cada suma a partir de la
// de la máscara sin su bit más bajo)
function subsetAnySize(group: LedgerEntry[], target: number): LedgerEntry[] | null {
  if (group.length > 34) return null;
  const values = group.map(e => cents(e.amount));
  // Todos juntos no llegan al importe: no hay solución
  if (Math.abs(values.reduce((t, v) => t + v, 0)) < Math.abs(target)) return null;
  const half = Math.floor(values.length / 2);
  const sums = (from: number, n: number) => {
    const out = new Float64Array(1 << n);
    for (let mask = 1; mask < out.length; mask++) {
      const low = 31 - Math.clz32(mask & -mask);
      out[mask] = out[mask & (mask - 1)] + values[from + low];
    }
    return out;
  };
  const left = sums(0, half), right = sums(half, values.length - half);
  const index = new Map<number, number>();
  for (let mask = 0; mask < left.length; mask++) if (!index.has(left[mask])) index.set(left[mask], mask);
  for (let maskR = 0; maskR < right.length; maskR++) {
    const maskL = index.get(target - right[maskR]);
    if (maskL == null) continue;
    const pick = group.filter((_, i) => (i < half ? maskL & (1 << i) : maskR & (1 << (i - half))));
    if (pick.length >= 2) return pick;
  }
  return null;
}

function subsetWithSum(group: LedgerEntry[], target: number): LedgerEntry[] | null {
  if (cents(group.reduce((t, e) => t + e.amount, 0)) === target) return group;
  if (group.length > 16) return null;
  const n = group.length;
  for (let mask = 3; mask < (1 << n) - 1; mask++) {
    if ((mask & (mask - 1)) === 0) continue; // un solo movimiento: ya se ha probado en el paso 1
    let sum = 0;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) sum += cents(group[i].amount);
    if (sum === target) return group.filter((_, i) => mask & (1 << i));
  }
  return null;
}

// Movimientos sin registrar que ya están en el lote (mismo importe, ±7 días)
export function matchBatch(movements: Movement[], lines: BatchLine[], party?: PartyCheck) {
  const used = new Set<number>();
  const result = new Map<number, BatchLine>();
  for (const m of movements) {
    // Con party (P3): primero la línea de la contrapartida, luego las desconocidas, al final las de otra cuenta
    const rank = { yes: 0, unknown: 1, no: 2 } as const;
    const cands = lines.map((l, j) => ({ l, j, p: party && l.account ? party.account(m, l.account) : 'unknown' as const }))
      .filter(c => !used.has(c.j) && cents(c.l.bankAmount) === cents(m.amount) && days(c.l.date, m.date) <= WINDOW_DAYS)
      .sort((a, b) => rank[a.p] - rank[b.p] || days(a.l.date, m.date) - days(b.l.date, m.date));
    if (cands.length) { used.add(cands[0].j); result.set(m.idx, cands[0].l); }
  }
  // Un movimiento repartido en varias líneas del lote (cliente − proveedor, o una por factura): el documento entero suma
  // el importe (28.12.2026: solo se miraba línea a línea y volvía a salir como pendiente)
  const docs = new Map<string, number[]>();
  lines.forEach((l, j) => { if (l.docNo && !used.has(j)) docs.set(`${l.docNo}|${l.date}`, [...(docs.get(`${l.docNo}|${l.date}`) || []), j]); });
  for (const m of movements) {
    if (result.has(m.idx)) continue;
    const hit = [...docs.values()].filter(js => js.length > 1 && !js.some(j => used.has(j)) && days(lines[js[0]].date, m.date) <= WINDOW_DAYS
      && js.reduce((t, j) => t + cents(lines[j].bankAmount), 0) === cents(m.amount))
      .sort((a, b) => days(lines[a[0]].date, m.date) - days(lines[b[0]].date, m.date))[0];
    if (!hit) continue;
    hit.forEach(j => used.add(j));
    result.set(m.idx, { ...lines[hit[0]], bankAmount: m.amount, description: hit.map(j => lines[j].description).join(' + ').substring(0, 200) });
  }
  return result;
}

// ---------- Sugerencias ----------

const LEGAL = /\b(gmbh|ag|kg|co|ohg|se|sa|s a|sas|sarl|sl|slu|s l|bv|nv|ltd|limited|llc|inc|plc|eood|ood|spa|srl|s r l|sp z o o|z o o|spolka|ograniczona|odpowiedzialnoscia|beschraenkter|haftung|mit|ab|as|oy|mbh|und|and|the|eu|europe|deutschland)\b/g;
export const normName = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').replace(LEGAL, ' ').replace(/\s+/g, ' ').trim();

const toAccountType = (t: string): AccountType | '' =>
  t === 'G/L Account' || t === 'Customer' || t === 'Vendor' || t === 'Bank Account' ? t : '';
const docType = (t: string): AppliesType => (/credit/i.test(t) ? 'Credit Memo' : /refund/i.test(t) ? 'Refund' : /payment/i.test(t) ? 'Payment' : 'Invoice');
const amazonPaymentNo = (purpose: string) => purpose.match(/PAYMENT-NUM\s+([\d ]{6,})/i)?.[1].replace(/\s/g, '') || '';

const ownAccount = (m: Movement) => !!m.iban && !!m.account && (m.account === m.iban || m.account.endsWith(m.iban));

type Rule = {
  accountType: AccountType; accountNo: string; description: string; usesPurpose: boolean; date: string; text: string; amount: number; obo: string;
  lines: { accountType: AccountType; accountNo: string; description: string; amount: number }[];
};

// En nombre de quién se cobra o paga ("/OBO/DHL PAKET GMBH/KD …"): DHL AG carga desde el mismo IBAN los recibos de DHL
// Paket (7030900) y de Deutsche Post (7300113); feedback 28.12.2026
const onBehalfOf = (m: Movement) => normName(m.purpose.match(/\/OBO\/([^/]+)/)?.[1] || '');

// Lo que se hizo con cada contrapartida (IBAN y nombre) en los movimientos ya registrados
function learnRules(movements: Movement[], matched: Map<number, LedgerEntry[]>, bankNo: string) {
  const byIban = new Map<string, Rule[]>();
  const byName = new Map<string, Rule[]>();
  const byObo = new Map<string, Rule[]>();
  for (const m of movements) {
    const entries = (matched.get(m.idx) || []).filter(e => e.balNo !== bankNo);
    if (!entries.length) continue;
    const main = entries.reduce((a, b) => (Math.abs(b.amount) > Math.abs(a.amount) ? b : a));
    const accountType = toAccountType(main.balType);
    if (!accountType || !main.balNo) continue;
    const desc = normName(main.description);
    const usesPurpose = !!desc && (normName(m.purpose).includes(desc) || desc.includes(normName(m.purpose)) || main.description === main.docNo);
    const lines = entries.flatMap(e => {
      const t = toAccountType(e.balType);
      return t && e.balNo ? [{ accountType: t, accountNo: e.balNo, description: e.description, amount: e.amount }] : [];
    });
    const rule: Rule = { accountType, accountNo: main.balNo, description: main.description, usesPurpose, date: m.date, text: m.text, amount: m.amount, obo: onBehalfOf(m), lines };
    const keep = (map: Map<string, Rule[]>, key: string) => { if (key) map.set(key, [...(map.get(key) || []), rule]); };
    // Las remesas y traspasos llevan la propia cuenta como contrapartida: no identifican a nadie
    if (!ownAccount(m)) keep(byIban, m.iban);
    keep(byName, normName(m.name));
    keep(byObo, rule.obo);
  }
  return { byIban, byName, byObo };
}

// Contrapartida → cuentas a las que se ha registrado, aprendido de cada extracto y guardado (ApiConfig
// banco:iban-accounts:<empresa>:<cuenta>) para los extractos cortos, sin movimientos anteriores de donde copiar: el CSV de
// un solo día daba 6855 00 para un cobro de REWE International (feedback 28.12.2026). Clave: en nombre de quién (/OBO/) o
// el IBAN. Solo se usa si siempre ha ido a la misma cuenta
export type KnownAccounts = Record<string, Record<string, string>>;
const knownKey = (m: Movement) => { const o = onBehalfOf(m); return o ? `obo:${o}` : ownAccount(m) ? '' : m.iban; };
export function learnAccounts(known: KnownAccounts, movements: Movement[], matched: Map<number, LedgerEntry[]>, bankNo: string) {
  let changed = false;
  for (const m of movements) {
    const k = knownKey(m);
    const entries = (matched.get(m.idx) || []).filter(e => e.balNo && e.balNo !== bankNo && toAccountType(e.balType));
    if (!k || !entries.length) continue;
    const main = entries.reduce((a, b) => (Math.abs(b.amount) > Math.abs(a.amount) ? b : a));
    const account = `${toAccountType(main.balType)}|${main.balNo}`;
    if ((known[k]?.[account] || '') >= m.date) continue;
    known[k] = { ...known[k], [account]: m.date };
    changed = true;
  }
  return changed;
}

// De lo hecho con la contrapartida: el mismo importe (cuota, alquiler, comisión); si no, el mismo tipo de movimiento
// (p. ej. la transferencia y su comisión), y si no, lo más reciente
function pickRule(m: Movement, rules: Rule[] | undefined) {
  if (!rules?.length) return null;
  const obo = onBehalfOf(m);
  const sameObo = obo ? rules.filter(r => r.obo === obo) : [];
  const recent = [...(sameObo.length ? sameObo : rules)].sort((a, b) => b.date.localeCompare(a.date));
  return recent.find(r => cents(r.amount) === cents(m.amount)) || recent.find(r => r.text === m.text) || recent[0];
}

// ---------- Histórico de la cuenta ----------
// Lo registrado en la cuenta de banco en los últimos 12 meses, por el texto: la descripción de los movimientos de banco
// suele ser el texto del extracto ("TRAMISEC SL-Hospitalet de", "INTERESES Y/O COMISIONES CUENTA", "TIKET CONSUM") o
// el nombre de la contrapartida ("Deutsche Lufthansa Aktiengesellschaft"). Sirve aunque el extracto no traiga el
// nombre (Sabadell) y para movimientos de otros extractos.
type Booking = { date: string; amount: number; description: string; balType: AccountType; balNo: string; via?: string };

// Payment run de nóminas de Alemania: importe y desde qué día del mes (ver sugerencias)
const PAYROLL_RUN = { min: 25000, max: 40000, fromDay: 20 };

// Palabras que no distinguen un movimiento
const GENERIC = new Set(['compra', 'compras', 'tarj', 'tarjeta', 'card', 'transferencia', 'transf', 'trf', 'recibo', 'pago', 'pagos', 'cargo',
  'abono', 'adeudo', 'sepa', 'devolucion', 'anul', 'anulacion', 'payment', 'paypal', 'sumup', 'visa', 'mastercard', 'xxxx', 'xxxxxxxx',
  'aktiengesellschaft', 'company', 'unlimited', 'spain', 'espana', 'services', 'servicios', 'international', 'group', 'holding', 'gutschrift',
  'lastschrift', 'ueberweisung', 'uberweisung', 'folgelastschrift', 'erstlastschrift', 'kartenzahlung', 'girocard', 'sabadell', 'santander',
  // Sammelüberweisung del online banking ("DATUM 23.11.2026, 18.01 UHR ANZAHL 11"): no dice a quién se paga
  'datum', 'uhr', 'anzahl', 'conto', 'online', 'term',
  // "Siehe Avis …" / "siehe Anlage": un cobro de REWE International salía como "Entgeltabrechnung siehe Anlage" (28.12.2026)
  'siehe', 'anlage']);
const PLACES = new Set(['barcelona', 'madrid', 'valencia', 'sevilla', 'bilbao', 'palma', 'malaga', 'zaragoza', 'terrassa', 'badalona', 'hospitalet',
  'karlsruhe', 'berlin', 'hamburg', 'munchen', 'muenchen', 'frankfurt', 'koln', 'koeln', 'stuttgart', 'dusseldorf', 'london', 'zurich', 'wien', 'paris']);
const words = (s: string, own: Set<string>) => new Set(normName(s).split(' ').filter(w => w.length >= 3 && !/\d/.test(w) && !GENERIC.has(w) && !own.has(w)));

// Correcciones: un movimiento anulado (Reversed, o a mano con el mismo importe en positivo y en negativo contra la
// misma cuenta en el mismo documento) y, por ese importe y ±3 días, el bueno con otra cuenta (TRAMISEC: VE-00078
// anulado → UPS VE-00010): el texto anulado vale para la cuenta buena
export function bookings(history: LedgerEntry[], bankNo: string): Booking[] {
  const valid = history.filter(e => toAccountType(e.balType) && e.balNo && e.balNo !== bankNo);
  const cancelled = new Set<number>();
  const byDoc = new Map<string, LedgerEntry[]>();
  for (const e of valid) byDoc.set(e.docNo, [...(byDoc.get(e.docNo) || []), e]);
  const out: Booking[] = [];
  const add = (a: LedgerEntry) => {
    const good = valid.find(x => !x.reversed && x.docNo !== a.docNo && cents(x.amount) === cents(a.amount) && x.balNo !== a.balNo && days(x.date, a.date) <= 3);
    if (good) out.push({ date: good.date, amount: good.amount, description: a.description, balType: toAccountType(good.balType) as AccountType, balNo: good.balNo, via: good.description });
  };
  // Anulados en BC: el original (no la anulación, que lleva el signo contrario)
  for (const e of valid) {
    if (!e.reversed) continue;
    cancelled.add(e.entryNo);
    const twin = valid.find(x => x.reversed && x.docNo === e.docNo && x.entryNo !== e.entryNo && cents(x.amount) === -cents(e.amount));
    if (!twin || e.entryNo < twin.entryNo) add(e);
  }
  for (const es of byDoc.values()) {
    for (const a of es) {
      if (cancelled.has(a.entryNo) || a.amount >= 0) continue;
      const b = es.find(x => !cancelled.has(x.entryNo) && x.entryNo !== a.entryNo && x.balNo === a.balNo && cents(x.amount) === -cents(a.amount));
      if (!b) continue;
      cancelled.add(a.entryNo); cancelled.add(b.entryNo);
      add(a);
    }
  }
  for (const e of valid) if (!cancelled.has(e.entryNo)) out.push({ date: e.date, amount: e.amount, description: e.description, balType: toAccountType(e.balType) as AccountType, balNo: e.balNo });
  return out;
}

// Cuentas "cajón de sastre" (p. ej. VE-00078 Expenses Credit Card (Tickets)): muchos textos distintos registrados en ella
const catchAllCache = new WeakMap<Booking[], Set<string>>();
function catchAllAccounts(books: Booking[], own: Set<string>) {
  let set = catchAllCache.get(books);
  if (set) return set;
  const texts = new Map<string, { n: number; distinct: Set<string> }>();
  for (const b of books) {
    const key = `${b.balType}|${b.balNo}`;
    const t = texts.get(key) || { n: 0, distinct: new Set<string>() };
    t.n++; t.distinct.add([...words(b.description, own)].sort().join(' '));
    texts.set(key, t);
  }
  set = new Set([...texts].filter(([, t]) => t.distinct.size >= 8 && t.distinct.size / t.n >= 0.4).map(([k]) => k));
  catchAllCache.set(books, set);
  return set;
}

// Tarjeta: comercio sin historial (PUR, un restaurante) → la cuenta de gastos generales de la tarjeta (la "cajón de
// sastre" con más cargos: VE-00078 Expenses Credit Card (Tickets)), como duda para revisarla
export function cardCatchAll(history: LedgerEntry[], bankNo: string) {
  const books = bookings(history, bankNo).filter(b => b.amount < 0);
  const generic = catchAllAccounts(books, new Set());
  const n = new Map<string, { b: Booking; n: number }>();
  for (const b of books) { const k = `${b.balType}|${b.balNo}`; if (generic.has(k)) n.set(k, { b, n: (n.get(k)?.n || 0) + 1 }); }
  return [...n.values()].sort((a, b) => b.n - a.n)[0] || null;
}

// La cuenta con la que más se parece el texto del movimiento: palabras en común (ponderadas por lo raras que son en la
// cuenta) sobre las de la descripción o las del movimiento, la que tenga menos; ≥ 50 % y una palabra de ≥ 4 letras.
// Entre las cuentas que pasan, la de más peso (mismo signo × 2, más recientes primero). Si gana una cuenta cajón de
// sastre y hay una cuenta específica con ≥ 2 movimientos que comparten una palabra distintiva (≥ 30 %), la específica:
// "COMPRA TARJ. VIENA FILADORS-SABADELL" → VE-00066 ESTABLIMENTS VIENA S.A. (60 pagos) y no VE-00078 por dos "TIKET
// VIENA FILADORS" registrados ahí una vez
// Números de referencia del concepto (≥ 8 cifras: nº de contribuyente, Kassenzeichen…), sin fechas ni importes
// El nº completo de la tarjeta ("COMPRA TARJ. 5540XXXXXXXX6011 … 5540015047866011") no es una referencia: sale en
// todas las compras con ella (El Corte Inglés salía como UPS por una compra en SumUp con la misma tarjeta)
const refNumbers = (s: string) => {
  const cards = [...s.matchAll(/(\d{4,6})X{4,}(\d{4})/gi)].map(m => [m[1], m[2]]);
  return new Set((s.match(/\d{8,}/g) || []).filter(x => !/^(19|20)\d{6}$/.test(x) && !cards.some(([a, b]) => x.length >= 13 && x.startsWith(a) && x.endsWith(b))));
};
// Texto del movimiento sin espacios, para encontrar palabras pegadas ("ZOLLAUFSCHUB" contiene "zoll")
const compactText = (m: Movement) => normName(`${m.name} ${m.purpose}`).replace(/\s/g, '');

// Comisión del banco: no sirve de modelo para un movimiento que no la cita y es muchísimo mayor (HSBC Craze UK,
// feedback 22.12.2026: "Open payments RBD… PAYMENT CHARGE" -0,24 → 404 salía para "Open transfers RBD… CRAZE GmbH"
// -32.648,92 por la palabra "open")
const FEE = /\b(charges?|fees?|comisi[oó]n|geb[uü]hr(?:en)?|entgelt)\b/i;
const feeMismatch = (m: Movement, b: Booking) => FEE.test(b.description) && !FEE.test(`${m.name} ${m.purpose}`)
  && Math.abs(m.amount) > 100 && Math.abs(m.amount) > 50 * Math.abs(b.amount);

// Otra empresa del grupo escrita en el movimiento ("Open transfers … 1/CRAZE GmbH"): su cliente/proveedor, el que más se
// ha usado en este banco (en Craze UK, CRAZE GmbH es VE-00009 y también 7300136). El histórico no la encuentra porque
// "craze" es el nombre propio. Con nombre de contrapartida solo cuenta ese nombre, no el concepto
const GROUP_NAMES: [RegExp, string][] = [
  [/\bcraze\s+gmbh\b/i, 'CRAZE'], [/\bcraze\s+iberia\b/i, 'Craze Iberia SL'], [/\bcraze\s+entertainment\b/i, 'Craze Entertainment'],
  [/\bcraze\s+group\s+ag\b/i, 'CRAZE Group AG'], [/\bcraze\s+(?:toys|uk)\b/i, 'Craze UK'],
];
function groupParty(m: Movement, books: Booking[], parties: Party[], companyId: string) {
  const text = m.name.trim() || m.purpose;
  if (!companyId || FEE.test(m.purpose)) return null;
  const hits = GROUP_NAMES.filter(([re, c]) => re.test(text) && !(c === 'CRAZE' ? companyId === c : companyId.toLowerCase().startsWith(c.toLowerCase())));
  if (hits.length !== 1) return null;
  const uses = (p: Party) => books.filter(b => b.balType === p.side && b.balNo === p.no).length;
  const best = parties.filter(p => hits[0][0].test(p.name)).map(p => ({ p, n: uses(p) })).sort((a, b) => b.n - a.n)[0];
  return best?.n ? best.p : null;
}

// Pago devuelto por el banco del destinatario ("Retour I/Zahlung vom 11.12.2026;Ohne Grundangabe", Acrevis, feedback
// 23.12.2026): vuelve a la cuenta del pago original = el apunte con el importe contrario (±5 días de la fecha que cita, si
// no los 31 días anteriores). Con pagos iguales a cuentas distintas, solo si la fecha citada señala una
const RETURNED = /\b(retour|r[üu]ck(?:zahlung|[üu]berweisung|buchung|gabe)|returned|payment return|devoluci[oó]n|retrocesi[oó]n|rejected|bounced)\b/i;
function returnedPayment(m: Movement, books: Booking[]) {
  const text = `${m.name} ${m.purpose} ${m.text}`;
  if (m.amount <= 0 || !RETURNED.test(text)) return null;
  const d = m.purpose.match(/\b(\d{1,2})[./](\d{1,2})[./](20\d{2})\b/);
  const cited = d ? `${d[3]}-${d[2].padStart(2, '0')}-${d[1].padStart(2, '0')}` : '';
  const hits = books.filter(b => cents(b.amount) === -cents(m.amount) && b.date <= m.date && (cited ? days(b.date, cited) <= 5 : days(b.date, m.date) <= 31));
  const dist = (b: Booking) => (cited ? days(b.date, cited) : 0);
  const near = hits.filter(b => dist(b) === Math.min(...hits.map(dist)));
  return near.length && new Set(near.map(b => `${b.balType}|${b.balNo}`)).size === 1 ? near[0] : null;
}

function fromHistory(m: Movement, books: Booking[], own: Set<string>) {
  if (!books.length) return null;
  // La misma referencia que un movimiento anterior ("501010093839/Gewerbesteuer"): el más reciente del mismo signo
  const refs = refNumbers(m.purpose);
  if (refs.size) {
    // Una referencia registrada en cuentas distintas no identifica a nadie: el nº de la tarjeta en "COMPRA TARJ.
    // 5540XXXXXXXX6011 … 5540015047866011" sale en todas las compras con esa tarjeta (Sabadell)
    const accounts = new Map<string, Set<string>>();
    for (const b of books) for (const r of refNumbers(b.description)) if (refs.has(r)) accounts.set(r, (accounts.get(r) || new Set()).add(`${b.balType}|${b.balNo}`));
    for (const [r, a] of accounts) if (a.size > 1) refs.delete(r);
    const hits = books.filter(b => [...refNumbers(b.description)].some(r => refs.has(r)) && Math.sign(b.amount) === Math.sign(m.amount))
      .sort((a, b) => b.date.localeCompare(a.date));
    if (hits.length) {
      const b = hits[0];
      return { key: `${b.balType}|${b.balNo}`, weight: 99, best: b, score: 1, n: hits.length, words: new Map<string, number>(), ref: true };
    }
  }
  const compact = compactText(m);
  const purposeCompact = normName(m.purpose).replace(/\s/g, '');
  const docs = books.map(b => words(b.description, own));
  const df = new Map<string, number>();
  for (const ws of docs) for (const w of ws) df.set(w, (df.get(w) || 0) + 1);
  const idf = (w: string) => Math.log(1 + books.length / (df.get(w) || 1));
  const mw = words(`${m.name} ${m.purpose}`, own);
  if (!mw.size) return null;
  const mWeight = [...mw].reduce((t, w) => t + idf(w), 0);
  type Vote = { key: string; weight: number; best: Booking; score: number; n: number; words: Map<string, number>; ref?: boolean; purposeHit?: boolean };
  const strong = new Map<string, Vote>();
  const weak = new Map<string, Vote>();
  books.forEach((b, i) => {
    const ws = docs[i];
    if (!ws.size || feeMismatch(m, b)) return;
    // Palabras en común, también pegadas: la de la cuenta dentro del texto del movimiento ("zoll" en "zollaufschub")
    // o la del movimiento dentro de la de la cuenta ("gewerbesteuer" en "gewerbesteuerruckstellung")
    const shared = [...ws].filter(w => mw.has(w) || (w.length >= 4 && compact.includes(w)) || [...mw].some(x => x.length >= 6 && w.includes(x)));
    // Solo una ciudad en común no basta ("MERCADONA CONSELL DE CENT-BARCELONA" salía como "FGC- Barcelona", feedback
    // 11.12.2026); con otra palabra sí ("FGC-BARCELONA")
    if (!shared.some(w => w.length >= 4) || shared.every(w => PLACES.has(w))) return;
    const score = shared.reduce((t, w) => t + idf(w), 0) / Math.min([...ws].reduce((t, w) => t + idf(w), 0), mWeight);
    if (score < 0.3) return;
    const key = `${b.balType}|${b.balNo}`;
    const weight = score * (Math.sign(b.amount) === Math.sign(m.amount) ? 2 : 1);
    // Una palabra de la cuenta que está en el concepto (no solo en el nombre) basta con menos parecido: "ZOLL Aufschubkonto"
    // para "ZOLLAUFSCHUB …" aunque "Aufschubkonto (Sammelkonto)" también lo tenga la de EUST
    const inPurpose = shared.some(w => w.length >= 4 && purposeCompact.includes(w));
    for (const votes of score >= 0.5 || (inPurpose && score >= 0.3) ? [strong, weak] : [weak]) {
      const v = votes.get(key) || { key, weight: 0, best: b, score, n: 0, words: new Map<string, number>(), purposeHit: false };
      if (shared.some(w => w.length >= 4 && purposeCompact.includes(w))) v.purposeHit = true;
      votes.set(key, v);
      for (const w of shared) v.words.set(w, (v.words.get(w) || 0) + 1);
      if (v.n++ === 0) v.weight = weight;
      else { v.weight += weight; if (score > v.score || (score === v.score && b.date > v.best.date)) { v.best = b; v.score = score; } }
    }
  });
  const byWeight = (a: Vote, b: Vote) => b.weight - a.weight;
  const top = [...strong.values()].sort(byWeight)[0];
  if (!top) return null;
  const generic = catchAllAccounts(books, own);
  if (generic.has(top.key)) {
    // Una palabra en común casi exclusiva de esa cuenta (VIENA: 60 de 62 movimientos), no una genérica (STORE)
    const owns = (v: Vote) => [...v.words].some(([w, n]) => w.length >= 4 && n >= 3 && n / (df.get(w) || 1) >= 0.8);
    const specific = [...weak.values()].filter(v => !generic.has(v.key) && v.n >= 2 && owns(v)).sort(byWeight)[0];
    if (specific) return specific;
  }
  return top;
}

// Facturas abiertas citadas en el concepto (nº de documento o nº de documento externo)
function citedEntries(m: Movement, open: OpenEntry[], side: 'Customer' | 'Vendor' = m.amount > 0 ? 'Customer' : 'Vendor') {
  const text = ` ${m.purpose.toUpperCase().replace(/[^A-Z0-9-]+/g, ' ')} `;
  const compact = m.purpose.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const runs = new Set(m.purpose.match(/\d{6,}/g) || []);
  return open.filter(o => {
    if (o.side !== side) return false;
    if (o.docNo.length >= 6 && text.includes(` ${o.docNo.toUpperCase()} `)) return true;
    // Nº de factura escrito como año + número: CRZ-SI26-03170 = "Nr. 2603170" (REWE, feedback 10.12.2026)
    const yn = o.docNo.match(/(\d{2})-(\d{4,6})$/);
    // y desde diciembre con un 1 delante: CRZ-SI26-03558 = "Nr. 12603558" (REWE, feedback 28.12.2026)
    if (yn && (runs.has(yn[1] + yn[2]) || runs.has(`1${yn[1]}${yn[2]}`))) return true;
    const ext = o.extDocNo.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return ext.length >= 6 && compact.includes(ext);
  });
}

// Descuentos tomados (taken, uno por documento) fuera de su fecha: BC no los concede solo
function lateDiscNote(m: Movement, entries: OpenEntry[], taken: number[]) {
  const late = entries.filter((c, i) => taken[i] && discLate(m.date, c));
  return late.length
    ? ` · Cash discount taken after its date on ${late.map(c => `${c.docNo} (${c.pmtDiscDate!.split('-').reverse().join('.')}, ${r2(c.pmtDisc!).toFixed(2)})`).join(', ')}: BC will not grant it on its own, adjust the Pmt. Disc. Tolerance Date or post the difference`
    : '';
}

// Índices de values (hasta 14) que suman target
function subsetIndexes(values: number[], target: number): number[] | null {
  const n = Math.min(values.length, 14);
  for (let mask = 1; mask < (1 << n); mask++) {
    let sum = 0;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) sum += values[i];
    if (sum === target) return Array.from({ length: n }, (_, i) => i).filter(i => mask & (1 << i));
  }
  return null;
}

// Facturas abiertas de la cuenta ya elegida que liquida el movimiento: las que cita el concepto (nº de documento,
// nº externo o solo su número, p. ej. "Rechnung 02657" o "RG 1215217008"); si no cita ninguna, la que tiene pendiente
// el importe o varias que lo suman
function applyWithinAccount(m: Movement, side: 'Customer' | 'Vendor', no: string, name: string, open: OpenEntry[]) {
  const own = open.filter(o => o.side === side && o.no === no && o.remaining);
  const compact = m.purpose.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const runs = new Set((m.purpose.match(/\d{4,}/g) || []).filter(r => !/^20[2-3]\d$/.test(r)).map(r => r.replace(/^0+/, '')));
  const cites = (o: OpenEntry) => [o.docNo, o.extDocNo].some(d => {
    const c = d.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const tail = d.match(/(\d{4,})\D*$/)?.[1].replace(/^0+/, '') || '';
    return (c.length >= 4 && compact.includes(c)) || (!!tail && runs.has(tail));
  });
  const discFields = (o: OpenEntry, disc: number) => (disc ? { disc, ...(discLate(m.date, o) ? { late: true } : {}) } : {});
  const withDisc = (docs: OpenEntry[], taken: number[]) => docs.map((o, i) => ({ ...lineFor(o, o.remaining - taken[i]), ...discFields(o, taken[i]) }));
  const discText = (taken: number[]) => `with cash discount (${r2(taken.reduce((t, v) => t + v, 0)).toFixed(2)})`;
  const lineFor = (o: OpenEntry, amount = o.remaining): SuggestedLine => ({
    accountType: side, accountNo: no, accountName: name, description: `${name} ${o.docNo}`.substring(0, 100), amount: r2(amount),
    appliesToDocType: docType(o.docType), appliesToDocNo: o.docNo,
  });
  const target = cents(m.amount);
  const cited = own.filter(cites);
  if (cited.length) {
    const total = cents(cited.reduce((t, o) => t + o.remaining, 0));
    if (total === target) return { lines: cited.map(o => lineFor(o)), note: `The description cites ${cited.map(o => o.docNo).join(', ')} (same amount)` };
    const taken = exactDiscounts(m.date, cited, m.amount);
    if (taken) return { lines: withDisc(cited, taken), note: `The description cites ${cited.map(o => o.docNo).join(', ')} ${discText(taken)} (same amount)${lateDiscNote(m, cited, taken)}` };
    if (cited.length === 1) return { lines: [lineFor(cited[0], m.amount)], note: `The description cites ${cited[0].docNo}, with ${r2(cited[0].remaining).toFixed(2)} outstanding: check the difference` };
  }
  const same = own.filter(o => cents(o.remaining) === target);
  if (same.length) return { lines: [lineFor(same[0])], note: `Document ${same[0].docNo} has the same amount outstanding${same.length > 1 ? ` (and ${same.length - 1} more)` : ''}` };
  // Una sola con el descuento por pronto pago (petición del usuario, 28.12.2026)
  const net = own.filter(o => discAt(m.date, o) && cents(o.remaining) - cents(discAt(m.date, o)) === target);
  if (net.length) {
    const taken = [discAt(m.date, net[0])];
    return { lines: withDisc([net[0]], taken), note: `Document ${net[0].docNo} ${discText(taken)} matches the amount${net.length > 1 ? ` (and ${net.length - 1} more)` : ''}${lateDiscNote(m, [net[0]], taken)}` };
  }
  const invoices = own.filter(o => /invoice|credit/i.test(o.docType));
  // Las que vencen el mismo día, hasta 10 días antes o 3 después del movimiento (feedback 28.12.2026): REWE International
  // paga juntas las 3 del vencimiento, con su descuento; el Zollaufschub, las 14 del mes, con pequeñas diferencias por
  // declaraciones de DHL aún sin registrar (23,61 de 228.553,78): hasta el 0,05 % y 100, solo con 5 o más facturas
  const gap = (d: string) => (Date.parse(d) - Date.parse(m.date)) / 86400000;
  const dues = [...new Set(invoices.map(o => o.dueDate || ''))].filter(d => d && gap(d) >= -10 && gap(d) <= 3).sort((a, b) => Math.abs(gap(a)) - Math.abs(gap(b)));
  let nearly: { docs: OpenEntry[]; diff: number; due: string } | null = null;
  for (const due of dues) {
    const docs = invoices.filter(o => o.dueDate === due);
    if (docs.length < 2) continue;
    const when = due.split('-').reverse().join('.');
    const taken = exactDiscounts(m.date, docs, m.amount);
    if (taken) return { lines: withDisc(docs, taken), note: `The ${docs.length} documents due on ${when} ${taken.some(Boolean) ? `${discText(taken)} ` : ''}add up to the amount${lateDiscNote(m, docs, taken)}` };
    const diff = target - docs.reduce((t, o) => t + cents(o.remaining), 0);
    if (!nearly && docs.length >= 5 && Math.abs(diff) <= Math.min(10000, Math.abs(target) * 0.0005)) nearly = { docs, diff: diff / 100, due: when };
  }
  if (nearly) {
    const line: SuggestedLine = {
      accountType: side, accountNo: no, accountName: name, description: `${name} ${m.purpose}`.substring(0, 100), amount: r2(m.amount),
      applies: nearly.docs.map(o => ({ docType: docType(o.docType), docNo: o.docNo, amount: r2(o.remaining) })),
    };
    return { lines: [line], note: `The ${nearly.docs.length} documents due on ${nearly.due} add up to the amount except ${nearly.diff.toFixed(2)}: check the difference` };
  }
  // Una sola con unos céntimos de diferencia (HENNER: factura 132,32, recibo 132,31): la que antes vence
  const almost = invoices.filter(o => Math.abs(target) >= 2000 && Math.abs(cents(o.remaining) - target) <= 5).sort((a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || '')))[0];
  if (almost) return { lines: [lineFor(almost, m.amount)], note: `Document ${almost.docNo} has ${r2(almost.remaining).toFixed(2)} outstanding, ${Math.abs(r2(almost.remaining - m.amount)).toFixed(2)} of difference` };
  // Varias que suman el importe: solo facturas / abonos (sin pagos sueltos), como mucho 4, y en una cuenta con pocas
  // partidas abiertas (en el proveedor de tickets VE-00078, con decenas, 7 partidas mezcladas sumaban por casualidad
  // los 73,08 de un ticket de CONSUM; feedback 10.12.2026)
  const docs = own.filter(o => /invoice|credit/i.test(o.docType));
  const found = own.length >= 2 && own.length <= 14 ? subsetIndexes(docs.map(o => cents(o.remaining)), target) : null;
  const idx = found && found.length <= 4 ? found.map(i => own.indexOf(docs[i])) : null;
  if (idx) return { lines: idx.map(i => lineFor(own[i])), note: `Documents ${idx.map(i => own[i].docNo).join(' + ')} add up to the amount` };
  // Lo mismo restando a cada una su descuento
  if (docs.some(o => discAt(m.date, o)) && own.length >= 2 && own.length <= 14) {
    const hit = subsetIndexes(docs.map(o => cents(o.remaining) - cents(discAt(m.date, o))), target);
    if (hit && hit.length <= 4) {
      const chosen = hit.map(i => docs[i]), taken = chosen.map(o => discAt(m.date, o));
      return { lines: withDisc(chosen, taken), note: `Documents ${chosen.map(o => o.docNo).join(' + ')} ${discText(taken)} add up to the amount${lateDiscNote(m, chosen, taken)}` };
    }
  }
  const refs = m.purpose.toUpperCase().match(/\b(?:[A-Z]{2,5}-)?[A-Z]{2,5}\d{2}-\d{4,6}\b/g);
  return refs ? { lines: null, note: `The description cites ${Array.from(new Set(refs)).join(', ')}, with nothing outstanding on this account` } : null;
}

// Pago con el nombre del proveedor en el concepto, también pegado ("COMPRA TARJ. … ELEVENLABS.IO-NEW YORK" = Eleven Labs
// Inc.), y una factura suya abierta por ese importe; en otra divisa (11 USD = 10,30 €, cargo de 10,71 € con el cambio de la
// tarjeta), hasta un 5 % de diferencia. Solo si es un único proveedor (feedback 24.12.2026: salía VE-00078 por un tiket
// de CONSUM)
const FX_TOLERANCE = 0.05;
function namedInvoice(m: Movement, open: OpenEntry[]) {
  if (m.amount >= 0) return null;
  const text = normName(`${m.name} ${m.purpose}`).replace(/ /g, '');
  const diff = (o: OpenEntry) => Math.abs((o.remainingLCY ?? o.remaining) - m.amount);
  const hits = open.filter(o => {
    if (o.side !== 'Vendor' || !/invoice/i.test(o.docType) || !(o.remaining < 0)) return false;
    const name = normName(o.name).replace(/ /g, '');
    if (name.length < 8 || !text.includes(name)) return false;
    return o.remainingLCY != null ? diff(o) <= Math.abs(m.amount) * FX_TOLERANCE : cents(o.remaining) === cents(m.amount);
  }).sort((a, b) => diff(a) - diff(b));
  return new Set(hits.map(o => o.no)).size === 1 ? hits[0] : null;
}

function matchParty(m: Movement, parties: Party[]) {
  const name = normName(m.name);
  if (name.length < 3) return null;
  const preferred = m.amount > 0 ? 'Customer' : 'Vendor';
  const hits = parties.filter(p => {
    const n = normName(p.name);
    return n && (n === name || (Math.min(n.length, name.length) >= 5 && (n.startsWith(name) || name.startsWith(n))));
  });
  if (hits.length) return hits.find(p => p.side === preferred) || hits[0];
  // Nombre corto que es la primera palabra de un solo cliente/proveedor ("UBER" → 7300610 Uber Belege; feedback 03.12.2026)
  if (name.length < 4 || name.includes(' ')) return null;
  const first = parties.filter(p => normName(p.name).startsWith(`${name} `));
  const pref = first.filter(p => p.side === preferred);
  return pref.length === 1 ? pref[0] : first.length === 1 ? first[0] : null;
}

// history: movimientos de banco de la cuenta de los últimos 12 meses; ownName: la empresa (no distingue: "TRANSFERENCIA
// CRAZE IBERIA S.L." no es un cobro de CRAZE GmbH)
export function suggest(
  movements: Movement[], matched: Map<number, LedgerEntry[]>, bankNo: string, open: OpenEntry[], parties: Party[],
  history: LedgerEntry[] = [], ownName = '', owners?: IbanOwners, known: KnownAccounts = {},
): Map<number, Suggestion> {
  const { byIban, byName, byObo } = learnRules(movements, matched, bankNo);
  const books = bookings(history, bankNo);
  const own = new Set(normName(ownName).split(' '));
  const partyName = new Map(parties.map(p => [`${p.side}|${p.no}`, p.name]));
  const out = new Map<number, Suggestion>();
  const defaultDescription = (m: Movement) => (m.name || m.purpose).substring(0, 100);

  for (const m of movements) {
    if (matched.has(m.idx)) continue;
    const documentNo = amazonPaymentNo(m.purpose);
    const line = (accountType: AccountType | '', accountNo: string, description: string, amount = m.amount): SuggestedLine => ({
      accountType, accountNo, accountName: accountType === 'Customer' || accountType === 'Vendor' ? partyName.get(`${accountType}|${accountNo}`) || '' : '',
      description: description.substring(0, 100), amount: r2(amount),
    });

    // Con la cuenta de un cliente o proveedor, las facturas que liquida (si no, la línea tal cual)
    const withApply = (l: SuggestedLine) => {
      if (l.accountType !== 'Customer' && l.accountType !== 'Vendor') return { lines: [l], note: '' };
      const a = applyWithinAccount(m, l.accountType, l.accountNo, l.accountName || partyName.get(`${l.accountType}|${l.accountNo}`) || m.name, open);
      return { lines: a?.lines || [l], note: a?.note || '' };
    };

    // Facturas abiertas citadas en el concepto
    const cited = citedEntries(m, open);
    const citedParties = new Set(cited.map(o => o.no));
    // Varias cuentas o facturas del otro lado citadas (VEDES, feedback de Jordi Osorio 22.12.2026: un cobro de
    // 31.500,49 = 3 facturas de dos clientes VEDES, Penny 300005 y Netto 300384, con el 3 % de Skonto, menos la factura
    // de compra 99083351 del proveedor 7003147 VEDES): solo cuando todo junto da el importe, con o sin el descuento
    // por pronto pago aún posible a la fecha del movimiento
    const citedOther = citedEntries(m, open, m.amount > 0 ? 'Vendor' : 'Customer');
    if (cited.length && (citedParties.size > 1 || citedOther.length)) {
      const all = [...cited, ...citedOther];
      const taken = exactDiscounts(m.date, all, m.amount);
      if (taken) {
        const lines = all.map((c, i): SuggestedLine => {
          const name = c.name || partyName.get(`${c.side}|${c.no}`) || m.name;
          return { ...line(c.side, c.no, `${name} ${c.docNo}`, c.remaining - taken[i]), accountName: name, appliesToDocType: docType(c.docType), appliesToDocNo: c.docNo, ...(taken[i] ? { disc: taken[i], late: discLate(m.date, c) || undefined } : {}) };
        });
        const disc = r2(taken.reduce((t, v) => t + v, 0));
        const less = citedOther.length ? ` less ${citedOther.map(c => `${c.docNo} (${c.extDocNo || c.docNo}) from ${c.name}`).join(', ')}` : '';
        const late = lateDiscNote(m, all, taken);
        out.set(m.idx, { documentNo, source: 'Invoice', note: `Invoices ${cited.map(c => c.docNo).join(', ')}${disc ? ` with cash discount (${disc.toFixed(2)})` : ''}${less} match the amount${late}`, lines });
        continue;
      }
    }
    if (cited.length && citedParties.size === 1) {
      const o = cited[0];
      const total = cents(cited.reduce((t, c) => t + c.remaining, 0));
      const name = o.name || partyName.get(`${o.side}|${o.no}`) || m.name;
      const applied = (c: OpenEntry): SuggestedLine => ({ ...line(o.side, o.no, `${name} ${c.docNo}`, c.remaining), accountName: name, appliesToDocType: docType(c.docType), appliesToDocNo: c.docNo });
      // La diferencia puede ser una factura abierta del otro lado con nombre parecido (cobro neto de una factura de compra)
      const other = open.find(c => c.side !== o.side && cents(c.remaining) === cents(m.amount) - total && firstWord(c.name) === firstWord(name));
      const taken = exactDiscounts(m.date, cited, m.amount);
      const disc = r2((taken || []).reduce((t, v) => t + v, 0));
      if (total === cents(m.amount)) {
        out.set(m.idx, { documentNo, source: 'Invoice', note: `Invoices ${cited.map(c => c.docNo).join(', ')} match the amount`, lines: cited.map(applied) });
      } else if (taken) {
        out.set(m.idx, { documentNo, source: 'Invoice', note: `Invoices ${cited.map(c => c.docNo).join(', ')} with cash discount (${disc.toFixed(2)}) match the amount${lateDiscNote(m, cited, taken)}`, lines: cited.map((c, i) => ({ ...applied(c), amount: r2(c.remaining - taken[i]), ...(taken[i] ? { disc: taken[i], late: discLate(m.date, c) || undefined } : {}) })) });
      } else if (other) {
        const otherLine: SuggestedLine = { ...line(other.side, other.no, `${other.name} ${other.docNo}`, other.remaining), accountName: other.name, appliesToDocType: docType(other.docType), appliesToDocNo: other.docNo };
        out.set(m.idx, { documentNo, source: 'Invoice', note: `Invoices ${cited.map(c => c.docNo).join(', ')} less ${other.docNo} from ${other.name} match the amount`, lines: [...cited.map(applied), otherLine] });
      } else if (cited.length === 1) {
        out.set(m.idx, { documentNo, source: 'Invoice', note: `Outstanding on ${o.docNo}: ${r2(o.remaining).toFixed(2)}; check the difference (Skonto, fee…)`, lines: [{ ...applied(o), amount: r2(m.amount) }] });
      } else if (Math.sign(total) === Math.sign(m.amount) && Math.abs(total) > Math.abs(cents(m.amount)) && Math.abs(total) - Math.abs(cents(m.amount)) <= Math.abs(total) * 0.02) {
        // Paga las citadas menos una deducción pequeña (dm 29.12.2026: 3 facturas, 29.156,05, menos 105,00 de "WE2026/27-194"):
        // una línea por lo cobrado que las liquida todas; el resto queda pendiente en la última
        out.set(m.idx, { documentNo, source: 'Invoice', note: `Cited invoices ${cited.map(c => `${c.docNo} (${r2(c.remaining).toFixed(2)})`).join(', ')}: ${(Math.abs(total - cents(m.amount)) / 100).toFixed(2)} less was paid; check the deduction`,
          lines: [{ ...line(o.side, o.no, name), accountName: name, applies: cited.map(c => ({ docType: docType(c.docType), docNo: c.docNo, amount: r2(c.remaining) })) }] });
      } else {
        out.set(m.idx, { documentNo, source: 'Invoice', note: `Cited invoices ${cited.map(c => `${c.docNo} (${r2(c.remaining).toFixed(2)})`).join(', ')} do not add up to the amount: apply them in BC`, lines: [{ ...line(o.side, o.no, name), accountName: name }] });
      }
      continue;
    }

    const back = returnedPayment(m, books);
    if (back) {
      const applied = withApply(line(back.balType, back.balNo, back.via || back.description));
      out.set(m.idx, { documentNo, source: 'History', note: [`Returned payment: the ${back.date.split('-').reverse().join('.')} payment of the same amount "${back.description.substring(0, 40)}"`, applied.note].filter(Boolean).join(' · '), lines: applied.lines });
      continue;
    }

    const named = namedInvoice(m, open);
    if (named) {
      const fx = named.remainingLCY != null ? ` (${r2(-named.remaining).toFixed(2)} ${named.currency} = ${r2(-named.remainingLCY).toFixed(2)} at the invoice rate)` : '';
      out.set(m.idx, { documentNo, source: 'Invoice', note: `${named.name} is named in the statement and ${named.docNo} is open for this amount${fx}`,
        lines: [{ ...line('Vendor', named.no, `${named.name} ${named.docNo}`), accountName: named.name, appliesToDocType: docType(named.docType), appliesToDocNo: named.docNo }] });
      continue;
    }

    // Misma contrapartida en movimientos ya registrados
    let rule = pickRule(m, byObo.get(onBehalfOf(m)) || (m.iban && !ownAccount(m) && byIban.get(m.iban)) || byName.get(normName(m.name)));
    if (!rule) {
      const accounts = Object.entries(known[knownKey(m)] || {});
      if (accounts.length === 1) {
        const [accountType, accountNo] = accounts[0][0].split('|') as [AccountType, string];
        rule = { accountType, accountNo, description: '', usesPurpose: true, date: accounts[0][1], text: m.text, amount: m.amount, obo: '', lines: [] };
      }
    }
    // La misma contrapartida a veces se registra en cuentas distintas según el concepto (Bundeskasse: ZOLL o EUST;
    // Stadt Karlsruhe: Gewerbesteuer 3035 o Grundsteuer 7680): si lo copiado no tiene nada que ver con este concepto y
    // el histórico encuentra una cuenta por la referencia o por una palabra del concepto, gana el histórico
    if (rule && !rule.usesPurpose) {
      const compact = compactText(m);
      const ruleWords = [...words(rule.description, own)].filter(w => w.length >= 4);
      const related = !ruleWords.length || ruleWords.some(w => compact.includes(w));
      const hist = related ? null : fromHistory(m, books, own);
      if (hist && (hist.ref || hist.purposeHit) && hist.key !== `${rule.accountType}|${rule.accountNo}`) rule = null;
    }
    // La misma referencia (≥ 8 cifras, siempre en una sola cuenta) registrada antes en otra cuenta manda sobre lo último de
    // la contrapartida: "ZOLLAUFSCHUB 700080055857" es EUST 7300185 y "ZOLLAUFSCHUB 700160948752" ZOLL 7300184 (28.12.2026)
    if (rule?.usesPurpose) {
      const hist = fromHistory(m, books, own);
      if (hist?.ref && hist.key !== `${rule.accountType}|${rule.accountNo}`) rule = null;
    }
    if (rule) {
      const when = `Same as the ${rule.date.split('-').reverse().join('.')} posting`;
      // Varias líneas (p. ej. leasing: cuota, intereses e IVA): las mismas; con otro importe, solo si son cuentas de
      // G/L, y la principal se queda la diferencia (las de clientes y proveedores van por factura)
      const same = cents(rule.amount) === cents(m.amount);
      if (rule.lines.length > 1 && (same || rule.lines.every(l => l.accountType === 'G/L Account'))) {
        const main = rule.lines.reduce((a, b) => (Math.abs(b.amount) > Math.abs(a.amount) ? b : a));
        const lines = rule.lines.map(l => line(l.accountType, l.accountNo, rule.usesPurpose ? m.purpose : l.description, l === main ? l.amount + m.amount - rule.amount : l.amount));
        out.set(m.idx, { documentNo, source: 'History', note: same ? `${when}, same amount` : `${when}: check the split between the lines`, lines });
        continue;
      }
      const description = documentNo || (rule.usesPurpose ? m.purpose : rule.description) || defaultDescription(m);
      const single = line(rule.accountType, rule.accountNo, description);
      const applied = withApply(single);
      out.set(m.idx, { documentNo, source: 'History', note: [when, applied.note].filter(Boolean).join(' · '), lines: applied.lines });
      continue;
    }

    // Payment run del online banking ("DATUM 23.11.2026, 18.01 UHR ANZAHL 11"): el texto no dice a quién se paga. Las
    // nóminas de Alemania son el payment run de 25.000–40.000 € desde el día 20 del mes; los de proveedores suelen ser
    // mayores. Van a la cuenta de las nóminas anteriores ("Verbind. Lohn u. Gehalt" 3720 00)
    const batch = m.amount < 0 && Number(m.purpose.match(/\bDATUM\b.*\bUHR\b.*\bANZAHL\s+(\d+)/i)?.[1] || 0);
    const payrollRun = !!batch && batch >= 2 && -m.amount >= PAYROLL_RUN.min && -m.amount <= PAYROLL_RUN.max
      && Number(m.date.slice(8, 10)) >= PAYROLL_RUN.fromDay;
    const payroll = payrollRun ? books.filter(b => b.amount < 0 && b.balType === 'G/L Account' && /lohn|gehalt|n[oó]mina|salar|payroll/i.test(b.description))
      .sort((a, b) => b.date.localeCompare(a.date))[0] : null;
    if (payroll) {
      const when = `Payment run of ${batch} payments, 25,000–40,000 € at month end: German payroll, as the ${payroll.date.split('-').reverse().join('.')} posting "${payroll.description.substring(0, 40)}"`;
      out.set(m.idx, { documentNo, source: 'History', note: when, lines: [line(payroll.balType, payroll.balNo, documentNo || payroll.description)] });
      continue;
    }

    const group = groupParty(m, books, parties, ownName);
    if (group) {
      const applied = withApply({ ...line(group.side, group.no, `${group.name} ${m.purpose}`), accountName: group.name });
      out.set(m.idx, { documentNo, source: 'History', note: [`${group.name} is named in the statement: ${group.side.toLowerCase()} ${group.no}, the one used before in this bank`, applied.note].filter(Boolean).join(' · '), lines: applied.lines });
      continue;
    }

    // Lo registrado antes en la cuenta con un texto parecido
    const hist = fromHistory(m, books, own);
    // El IBAN es la cuenta bancaria de un proveedor (pago) o cliente (cobro) en su ficha de BC (17.12.2026): ese, salvo
    // que el histórico encuentre la cuenta por una referencia o una palabra del concepto (Finanzamt: LOHNST → 3730 00 y
    // no el proveedor 7300000; Bundeskasse: ZOLL 7300184 / EUST 7300185 con el mismo IBAN)
    // (y salvo que haya histórico y el dueño no tenga ningún apunte en este banco en 12 meses: Finanzamt Karlsruhe-Stadt
    // tiene el IBAN en la ficha del 7300000, pero sus pagos van al 7300447 o a 3730 00)
    const owner = ownAccount(m) ? null : ibanOwner(m, owners);
    const ownerUsed = !!owner && books.some(b => b.balNo === owner.no);
    if (owner && !(hist && (hist.ref || hist.purposeHit || !ownerUsed))) {
      const name = partyName.get(`${owner.side}|${owner.no}`) || m.name;
      const applied = withApply({ ...line(owner.side, owner.no, name), accountName: name });
      out.set(m.idx, { documentNo, source: 'IBAN', note: [`IBAN ${m.iban} is the bank account of ${owner.side.toLowerCase()} ${owner.no} ${name}`, applied.note].filter(Boolean).join(' · '), lines: applied.lines });
      continue;
    }
    if (hist) {
      const b = hist.best;
      const applied = withApply(line(b.balType, b.balNo, b.via || b.description));
      const when = `Same as the ${b.date.split('-').reverse().join('.')} posting${b.via ? ` (corrected to ${b.via.substring(0, 30)})` : ''} "${b.description.substring(0, 40)}"`;
      out.set(m.idx, { documentNo, source: 'History', note: [when, applied.note].filter(Boolean).join(' · '), lines: applied.lines });
      continue;
    }

    // Cliente o proveedor con ese nombre
    const party = matchParty(m, parties);
    if (party) {
      const applied = withApply({ ...line(party.side, party.no, party.name), accountName: party.name });
      out.set(m.idx, { documentNo, source: 'Name', note: applied.note, lines: applied.lines });
      continue;
    }
    out.set(m.idx, { documentNo, source: '', note: 'No suggestion: enter the account', lines: [line('', '', `${m.name} ${m.purpose}`.trim())] });
  }
  // En las líneas de cliente o proveedor la descripción es el nombre de la cuenta (una vez, el de BC) y detrás la factura
  // que liquida o el concepto del banco: "REWE - Zentral GmbH /Avis 0007571543 vom 14.12.2026". En los movimientos de
  // banco solo se ve la descripción y sin el nombre no se encontraba buscando por cliente (feedback de Jordi Osorio,
  // 21.12.2026; deshace el cambio del 04.11.2026 que lo quitaba)
  for (const [idx, sug] of out) {
    const m = movements.find(x => x.idx === idx)!;
    // Un pago que liquida varias facturas de la misma cuenta: una sola línea (petición del usuario, 28.12.2026)
    sug.lines = mergeApplied(sug.lines, m.purpose);
    for (const l of sug.lines) {
      if (l.accountType !== 'Customer' && l.accountType !== 'Vendor') continue;
      const own = partyName.get(`${l.accountType}|${l.accountNo}`) || '';
      const rest = withoutName(l.description, [l.accountName, own, m.name]) || l.appliesToDocNo || m.purpose || '';
      const name = (own || l.accountName).trim();
      l.description = (name ? `${name} ${withoutName(rest, [name])}` : rest || l.description).trim().substring(0, 100);
    }
  }
  return out;
}

// La descripción sin el nombre de la cuenta delante (comparando sin mayúsculas, acentos ni puntuación)
function withoutName(description: string, names: string[]) {
  for (const name of names.filter(n => n && n.trim().length >= 3).sort((a, b) => b.length - a.length)) {
    const target = normName(name);
    // El prefijo más largo de la descripción que, normalizado, es el nombre ("ALDI TURNHOUT N.V." entero, con su N.V.)
    let end = 0;
    for (let i = 1; i <= description.length; i++) {
      if (!/[A-Za-z0-9]/.test(description[i] || ' ') && normName(description.slice(0, i)) === target) end = i;
    }
    if (end) return description.slice(end).replace(/^[\s,.;:\-–]+/, '').trim();
  }
  return description.trim();
}

// ---------- Envío al lote ----------

export type SendMovement = { date: string; documentNo: string; lines: SuggestedLine[] };

export async function templateName(ctx: BcContext, journalId: string) {
  const rows = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/workflowGenJournalBatches`, { $filter: `id eq ${journalId}`, $select: 'journalTemplateName' }), ctx.token).catch(() => []);
  return String(rows[0]?.journalTemplateName || 'ALLGEMEIN');
}

// Crea las líneas (sin registrar) con el banco como contrapartida. Las de un mismo movimiento comparten nº de documento;
// sin nº, BC pone el siguiente de la serie del lote. Tipo de documento y liquidación (no están en la API v2) se ponen
// después en la página General_Journals_Excel.
// Siguiente nº de la serie del lote para los movimientos sin nº (feedback Jordi Osorio 22.12.2026): sin nº, BC incrementa
// el de la línea anterior del lote, y tras un cobro de Amazon (nº de pago 100000…, FCS…) o de Markant seguía esa
// numeración. El siguiente es el posterior al mayor entre el Last No. Used de la serie (No_Series_Excel) y los nº del
// lote con la forma de la serie (CRZ-GJ26-03584 → CRZ-GJ26-03585). null = sin serie: lo pone BC
export const incDocNo = (no: string) => no.replace(/(\d+)(?!.*\d)/, d => String(Number(d) + 1).padStart(d.length, '0'));
async function seriesNumbers(ctx: BcContext, journal: { id: string; code: string }) {
  try {
    const batch = (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/workflowGenJournalBatches`, { $filter: `id eq ${journal.id}`, $select: 'journalTemplateName,numberSeries' }), ctx.token))[0];
    const code = String(batch?.numberSeries || '');
    if (!code) return null;
    const series = (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/No_Series_Excel`, { $filter: `Code eq '${q(code)}'`, $select: 'Code,StartNo,LastNoUsed' }), ctx.token))[0];
    const ref = String(series?.LastNoUsed || series?.StartNo || '');
    const m = ref.match(/^(.*?)(\d+)$/);
    if (!m) return null;
    const shape = new RegExp(`^${m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\d{${m[2].length}}$`);
    const lines = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/General_Journals_Excel`, {
      $filter: `Journal_Template_Name eq '${q(String(batch.journalTemplateName || ''))}' and Journal_Batch_Name eq '${q(journal.code)}'`, $select: 'Line_No,Document_No',
    }), ctx.token).catch(() => [] as any[]);
    let last = series?.LastNoUsed ? ref : '';
    for (const l of lines) { const d = String(l.Document_No || ''); if (shape.test(d) && d > last) last = d; }
    let next = last ? incDocNo(last) : ref;
    return () => { const v = next; next = incDocNo(next); return v; };
  } catch {
    return null;
  }
}

export async function sendToBatch(ctx: BcContext, journal: { id: string; code: string }, bankNo: string, movements: SendMovement[], bankType: AccountType = 'Bank Account') {
  const base = `${ctx.apiBase}/journals(${journal.id})/journalLines`;
  const created: { id: string; lineNumber: number; documentNumber: string; docType: string; applies?: { type: string; no: string }; multi?: { line: SuggestedLine; entries: EntryToApply[] } }[] = [];
  const warnings: string[] = [];
  // Líneas que liquidan varios documentos: se comprueban antes de crear nada
  const { entries: toApply, taken } = await entriesToApply(ctx, movements.flatMap(mv => mv.lines));
  const firstCustomer = [...toApply].find(([l]) => l.accountType === 'Customer')?.[1][0];
  if (firstCustomer && !(await customerApplyAllowed(ctx, firstCustomer.entryNo))) {
    // Un cobro de un cliente es SIEMPRE una sola línea (petición del usuario, 29.12.2026; antes se partía en una por factura):
    // mientras BC no deje marcar sus movimientos, va sin liquidar y se dice qué facturas marcar en Apply Entries
    for (const [l, entries] of [...toApply]) {
      if (l.accountType !== 'Customer') continue;
      toApply.delete(l);
      warnings.push(`${l.accountName || l.accountNo} ${r2(l.amount).toFixed(2)}: sent as one line, but NOT applied, because BC does not let the app mark customer entries yet. Before posting, open Apply Entries on that line and mark: ${entries.map(e => e.docNo).join(', ')}`);
    }
  }
  const nextNo = movements.some(mv => !mv.documentNo.trim()) ? await seriesNumbers(ctx, journal) : null;
  try {
    for (const mv of movements) {
      let docNo = mv.documentNo.trim() || (nextNo ? nextNo() : '');
      for (const l of mv.lines) {
        const r = await bcRequest('POST', base, ctx.token, {
          accountType: l.accountType, accountNumber: l.accountNo, postingDate: mv.date, ...(docNo ? { documentNumber: docNo } : {}),
          amount: -r2(l.amount), description: l.description.substring(0, 100), balanceAccountType: bankType, balancingAccountNumber: bankNo,
        });
        docNo = docNo || String(r.documentNumber || '');
        const party = l.accountType === 'Customer' || l.accountType === 'Vendor';
        // Cobro de cliente o pago a proveedor: Payment; devolución: Refund
        const refund = (l.accountType === 'Customer' && l.amount < 0) || (l.accountType === 'Vendor' && l.amount > 0);
        created.push({
          id: r.id, lineNumber: r.lineNumber, documentNumber: String(r.documentNumber || ''), docType: party && refund ? 'Refund' : 'Payment',
          applies: party && l.appliesToDocNo ? { type: l.appliesToDocType || 'Invoice', no: l.appliesToDocNo } : undefined,
          multi: toApply.has(l) ? { line: l, entries: toApply.get(l)! } : undefined,
        });
      }
    }
  } catch (e) {
    // No dejar el envío a medias
    for (const c of created) await bcRequest('DELETE', `${base}(${c.id})`, ctx.token).catch(() => {});
    throw e;
  }

  const template = await templateName(ctx, journal.id);
  const key = (n: number) => `${ctx.odataCompanyBase}/General_Journals_Excel(Journal_Template_Name='${encodeURIComponent(q(template))}',Journal_Batch_Name='${encodeURIComponent(q(journal.code))}',Line_No=${n})`;
  for (const c of created) {
    try {
      await bcRequest('PATCH', key(c.lineNumber), ctx.token, {
        Document_Type: c.docType,
        ...(c.applies ? { Applies_to_Doc_Type: c.applies.type, Applies_to_Doc_No: c.applies.no } : {}),
      });
    } catch (e: any) {
      // Que BC rechace una línea no deja sin liquidar las siguientes (feedback 28.12.2026: un Applies-to a una devolución
      // con fecha posterior dejó sin aplicar las 15 líneas de detrás). Esa se queda con su tipo de documento y se avisa
      const msg = String(e?.message || e).replace(/^BC PATCH [^:]*: /, '').substring(0, 240);
      if (c.applies) {
        await bcRequest('PATCH', key(c.lineNumber), ctx.token, { Document_Type: c.docType }).catch(() => {});
        warnings.push(`${c.documentNumber || c.lineNumber}: the line was created but not applied to ${c.applies.type} ${c.applies.no} (${msg}). Apply it in BC before posting.`);
      } else warnings.push(`${c.documentNumber || c.lineNumber}: could not set the document type (${msg}): check it in BC.`);
    }
  }
  // Una línea que liquida varios documentos: el Applies-to ID es el nº de documento de la línea, como en BC (con sufijo si
  // otra línea de la misma cuenta ya lo usa). Si no se puede, la línea queda sin liquidar y se avisa
  const ids = taken;
  for (const c of created) {
    if (!c.multi) continue;
    const { line, entries } = c.multi;
    const base = c.documentNumber || `BANCO-${c.lineNumber}`;
    let id = base;
    for (let n = 2; ids.has(`${line.accountType}|${line.accountNo}|${id}`); n++) id = `${base}-${n}`;
    ids.add(`${line.accountType}|${line.accountNo}|${id}`);
    try {
      await bcRequest('PATCH', key(c.lineNumber), ctx.token, { Applies_to_ID: id });
      await markEntries(ctx, line.accountType as 'Customer' | 'Vendor', entries, id);
    } catch (e: any) {
      await bcRequest('PATCH', key(c.lineNumber), ctx.token, { Applies_to_ID: '' }).catch(() => {});
      warnings.push(`${c.documentNumber || line.accountNo}: the line was created but its ${entries.length} documents could not be marked (${String(e?.message || e).substring(0, 240)}). Apply them in BC (Apply Entries) before posting.`);
    }
  }
  if (created.some(c => !c.documentNumber)) warnings.push('Some lines have no document no.: set it in BC before posting.');
  return { lines: created.length, documentNumbers: Array.from(new Set(created.map(c => c.documentNumber).filter(Boolean))), warnings };
}

// ---------- Cierre cruzado (Open Entries) ----------

// Dos (o más) movimientos abiertos de distinto cliente / proveedor que se compensan: una línea por movimiento con el
// importe pendiente cambiado de signo y liquidándolo, misma fecha y mismo nº de documento, SIN cuenta de contrapartida
// (las líneas suman 0). El nº de documento lo pone BC (serie del lote) en la primera línea.
export type ClearingLine = {
  accountType: 'Customer' | 'Vendor'; accountNo: string; amount: number; description: string;
  appliesToDocType: string; appliesToDocNo: string; currencyCode: string;
};
export async function sendClearing(ctx: BcContext, journal: { id: string; code: string }, date: string, lines: ClearingLine[]) {
  const base = `${ctx.apiBase}/journals(${journal.id})/journalLines`;
  const created: { id: string; lineNumber: number; documentNumber: string; line: ClearingLine }[] = [];
  let docNo = '';
  try {
    for (const l of lines) {
      const r = await bcRequest('POST', base, ctx.token, {
        accountType: l.accountType, accountNumber: l.accountNo, postingDate: date, ...(docNo ? { documentNumber: docNo } : {}),
        amount: r2(l.amount), description: l.description.substring(0, 100),
      });
      docNo = docNo || String(r.documentNumber || '');
      created.push({ id: r.id, lineNumber: r.lineNumber, documentNumber: String(r.documentNumber || ''), line: l });
    }
  } catch (e) {
    for (const c of created) await bcRequest('DELETE', `${base}(${c.id})`, ctx.token).catch(() => {});
    throw e;
  }

  // Si algo falla (BC no deja liquidar, divisa…) se borran las líneas: o quedan las dos bien o ninguna
  const template = await templateName(ctx, journal.id);
  const key = (n: number) => `${ctx.odataCompanyBase}/General_Journals_Excel(Journal_Template_Name='${encodeURIComponent(q(template))}',Journal_Batch_Name='${encodeURIComponent(q(journal.code))}',Line_No=${n})`;
  for (const c of created) {
    try {
      // Sin contrapartida (el lote puede traer una por defecto) y en la divisa del movimiento; después, la liquidación
      await bcRequest('PATCH', key(c.lineNumber), ctx.token, {
        Bal_Account_Type: 'G/L Account', Bal_Account_No: '', ...(c.line.currencyCode ? { Currency_Code: c.line.currencyCode } : {}),
      });
      await bcRequest('PATCH', key(c.lineNumber), ctx.token, {
        Applies_to_Doc_Type: c.line.appliesToDocType && c.line.appliesToDocType !== 'Empty' ? c.line.appliesToDocType : ' ',
        Applies_to_Doc_No: c.line.appliesToDocNo,
      });
    } catch (e: any) {
      for (const d of created) await bcRequest('DELETE', `${base}(${d.id})`, ctx.token).catch(() => {});
      const msg = String(e?.message || e).replace(/^BC PATCH [^:]*: /, '');
      throw new Error(`BC does not allow applying ${c.line.appliesToDocType} ${c.line.appliesToDocNo} (${c.line.accountType} ${c.line.accountNo}): ${msg.substring(0, 300)}. Nothing has been left in the batch.`);
    }
  }
  const warnings: string[] = [];
  if (!docNo) warnings.push('The lines have no document no.: give them all the same one in BC before posting.');
  return { lines: created.length, documentNumber: docNo, warnings };
}
