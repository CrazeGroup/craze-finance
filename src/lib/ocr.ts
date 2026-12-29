import { AsyncLocalStorage } from 'node:async_hooks';
import { getDocumentProxy, extractText } from 'unpdf';
import { bcFetchAll, BcContext, odataUrl } from '@/lib/bcClient';
import { wolffstoreRules } from '@/lib/ocrWolffstore';
import { expenseReportRules, expenseZone, isExpenseReport } from '@/lib/ocrExpenses';
import { AMAZON_RETAIL_VENDOR, amazonRetail, amazonRetailRules } from '@/lib/ocrAmazonRetail';
import { attachFile, bcRequest } from '@/lib/bcWrite';
import { cached, readSetting, writeSetting, HOUR } from '@/lib/reporting/cache';
import { companyCurrency } from '@/lib/royalties';
import { embeddedEInvoice, eInvoiceIds, eInvoiceSummary, eInvoiceText, looksXml, parseEInvoice, xmlText, type EInvoice, type EInvoiceSummary } from '@/lib/einvoice';

// OCR de facturas de compra: del PDF de un proveedor a una Purchase Invoice sin registrar en BC.
// Sin IA: reglas sobre el texto y las facturas ya registradas del proveedor.
// 1. Texto del PDF con unpdf. Un escaneo o una captura sin texto lo lee la página con Tesseract en el navegador y lo
//    manda como "text" (ocrText).
// 2. Proveedor: identificadores del PDF (NIF/VAT, IBAN, dominio de correo/web) aprendidos de las facturas ya creadas
//    desde aquí (setting ocr:hints:<empresa>), el VAT y el correo de la ficha del proveedor, las palabras de su nombre,
//    la divisa y cuántas facturas suyas hay en el último año (los habituales primero).
// 3. Sus facturas registradas más recientes (líneas y el texto del PDF adjunto) son el modelo: ver propose().

export type OcrLine = {
  lineType: string; number: string; description: string; description2: string;
  quantity: number; unitCost: number; taxCode: string;
};
export type VendorCandidate = { number: string; name: string; currency: string; score: number; reasons: string[]; invoices: number };
export type HistoryInvoice = {
  number: string; vendorInvoiceNumber: string; invoiceDate: string; postingDate: string; dueDate: string;
  currency: string; net: number; total: number; postingDescription: string; lines: OcrLine[];
};
export type OcrSuggestion = {
  documentType: 'invoice' | 'credit_note'; invoiceNo: string; invoiceDate: string; postingDate: string; dueDate: string; postingDescription: string;
  currency: string; net: number | null; vat: number | null; total: number | null; lines: OcrLine[]; comment: string;
  itemFromPdf?: { number: string; model: string; modelDescription: string }; vatBusPostingGroup?: string;
  // De dónde sale el nº / la fecha: rule (regla o e-factura), model (sitio del PDF modelo), learned (etiqueta confirmada
  // antes para el proveedor), label (etiqueta genérica concreta), guess (adivinado o vacío)
  source?: { invoiceNo: FieldSource; invoiceDate: FieldSource };
  // Parecido del PDF con el de la factura modelo (0–1); 'generic' = sin modelo (línea con el neto y artículo sugerido)
  modelSimilarity?: number; generic?: boolean;
};
// Confianza de cada parte de la propuesta, para que se revise solo lo dudoso (verde / ámbar / rojo en la página)
export type Confidence = { level: 'high' | 'medium' | 'low'; why: string };
export type FieldSource = 'rule' | 'model' | 'learned' | 'label' | 'guess';
// Opciones leídas en el PDF para un campo dudoso: el valor y la etiqueta que lo precede
export type FieldOption = { value: string; context: string };
export type FieldHelp = { invoiceNo?: FieldOption[]; invoiceDate?: FieldOption[] };
export type OcrResult = {
  file: string; scanned: boolean; ocr: boolean; currency: string; ids: string[]; vatRates: Record<string, number>;
  candidates: VendorCandidate[]; vendor: VendorCandidate | null; history: HistoryInvoice[];
  suggestion: OcrSuggestion | null; existing: { no: string; status: string }[]; warnings: string[];
  // Nº / fecha dudosos: valor propuesto y opciones para elegir (solo los campos con dudas)
  fieldHelp?: FieldHelp; fieldValues?: { invoiceNo: string; invoiceDate: string };
  einvoice?: EInvoiceSummary | null;
  // Artículos sugeridos sin historial del proveedor (aprendidos de todos los proveedores)
  itemOptions?: ItemOption[];
  // NIF del PDF que no tiene ningún proveedor: se ofrece crear el proveedor nuevo
  unknownVat?: string;
  confidence?: Partial<Record<'vendor' | 'invoiceNo' | 'invoiceDate' | 'lines' | 'amounts', Confidence>>;
};

const q = (s: string) => s.replace(/'/g, "''");
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/ß/g, 'ss');
const squash = (s: string) => s.replace(/[\s.\-/]/g, '').toUpperCase();

// Factura en Excel / CSV: el texto de todas las hojas, una fila por línea (valores como se ven en Excel)
export const isSpreadsheet = (file: string, data: Uint8Array) => /\.(xlsx|xlsm|xls|csv)$/i.test(file) || (data[0] === 0x50 && data[1] === 0x4b && !/\.(pdf|xml)$/i.test(file)) || (data[0] === 0xd0 && data[1] === 0xcf);
export async function spreadsheetText(data: Uint8Array) {
  const XLSX = await import('xlsx');
  const wb = XLSX.read(data, { type: 'array', cellDates: true });
  return wb.SheetNames.map(n => XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[n], { header: 1, raw: false, defval: '' })
    .map(r => (r as unknown[]).map(c => String(c ?? '').trim()).filter(Boolean).join('  ')).filter(Boolean).join('\n')).join('\n');
}
// Texto de una factura subida: Excel / CSV o PDF
export async function docText(file: string, data: Uint8Array) {
  return isSpreadsheet(file, data) ? spreadsheetText(data) : pdfText(data);
}

export async function pdfText(data: Uint8Array) {
  const { text } = await extractText(await getDocumentProxy(data), { mergePages: true });
  // Caracteres de control (Klaviyo escribe "55D9E2C7\u00000037": el guion sin glifo) → espacio
  return despace(String(text).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').replace(/[ \t]+/g, ' ').trim())
    // Referencias EN 16931 de la vista de una e-factura ("Rechnungsnummer (BT-1): 2736799762", EDEKA, feedback
    // 21.12.2026): fuera, para que la etiqueta quede pegada al valor
    .replace(/ ?\((?:BT|BG)-[0-9BTG\-\/]+\)/g, '');
}
// Texto espaciado letra a letra ("S t a d t K a r l s r u h e", "A k t e n z e i c h e n : 5 0 5 . 8 4 …", cartas de la
// Bußgeldstelle de Karlsruhe): se juntan las letras de cada tramo (≥ 5 caracteres sueltos, ≥ 3 letras) y se separan las
// palabras donde empieza una mayúscula seguida de minúscula y entre cifras y letras (feedback 10.12.2026)
export const despace = (t: string) => t.replace(/(?<![^\s])(?:[^\s] ){4,}[^\s](?![^\s])/g, run => {
  const toks = run.split(' ');
  if (toks.filter(c => /\p{L}/u.test(c)).length < 3) return run;
  return toks.join('').replace(/(\p{Ll})(?=\p{Lu}\p{Ll})/gu, '$1 ').replace(/(\d)(?=\p{L})|(\p{L})(?=\d)/gu, '$1$2 ').replace(/([;,])(?=\S)/g, '$1 ');
});

// ---------- Identificadores del PDF ----------
const VAT_RE = /\b(ATU ?\d{8}|BE ?0?\d{9}|CHE[- ]?\d{3}\.?\d{3}\.?\d{3}|CZ ?\d{8,10}|DE ?\d{3} ?\d{3} ?\d{3}|DK ?\d{8}|ES ?[A-Z0-9]\d{7}[A-Z0-9]|FR ?[A-Z0-9]{2} ?\d{9}|GB ?\d{3} ?\d{4} ?\d{2}(?:\d{3})?|IE ?\d[A-Z0-9]\d{5}[A-Z]{1,2}|IT ?\d{11}|LU ?\d{8}|NL ?\d{9}B\d{2}|PL ?\d{10}|PT ?\d{9}|SE ?\d{12})\b/g;
const IBAN_RE = /\b([A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?)\b/g;
const MAIL_RE = /[\w.+-]+@((?:[\w-]+\.)+[a-z]{2,})/gi;
const WEB_RE = /\bwww\.((?:[\w-]+\.)+[a-z]{2,})/gi;
// Dominios que no identifican a un proveedor
const GENERIC_DOMAINS = /^(gmail|googlemail|outlook|hotmail|yahoo|gmx|web|icloud|live|t-online|craze-group|craze)\./i;

// VAT, IBAN y dominios (correo/web) que aparecen en el texto, normalizados: "vat:DE814584193", "iban:…", "dom:fms-logistics.com"
export function identifiers(text: string) {
  const ids = new Set<string>();
  for (const m of text.matchAll(VAT_RE)) ids.add(`vat:${squash(m[1])}`);
  // NIF/CIF español sin prefijo tras su etiqueta ("N.I.F. A-28017895", "NIF: A08874489": tickets de El Corte Inglés y
  // Viena; en BC los proveedores españoles lo tienen sin ES, feedback 17.12.2026)
  for (const m of text.matchAll(/\b(?:N\.?\s?I\.?\s?F|C\.?\s?I\.?\s?F)\.?(?:\s*\/\s*(?:N\.?\s?I\.?\s?F|C\.?\s?I\.?\s?F)\.?)?\s*[:.]?\s*(?:ES)?[\s-]?([A-HJ-NP-SUVW][\s-]?\d{7}[\s-]?[A-J0-9]|\d{8}[\s-]?[A-Z]|[XYZ][\s-]?\d{7}[\s-]?[A-Z])(?![A-Za-z\d])/g)) ids.add(`vat:ES${squash(m[1]).replace(/-/g, '')}`);
  // CIF con guion sin la etiqueta legible (escaneo: "11.1.F. A-28017895", El Corte Inglés, feedback 17.12.2026)
  for (const m of text.matchAll(/(?<![A-Za-z\d-])([ABCDEFGHJNPQRSUVW])-(\d{8})(?![A-Za-z\d-])/g)) ids.add(`vat:ES${m[1]}${m[2]}`);
  for (const m of text.matchAll(IBAN_RE)) {
    const iban = squash(m[1]);
    if (iban.length >= 15 && iban.length <= 34) ids.add(`iban:${iban}`);
  }
  for (const re of [MAIL_RE, WEB_RE]) {
    for (const m of text.matchAll(re)) {
      const dom = m[1].toLowerCase().split('.').slice(-2).join('.');
      if (!GENERIC_DOMAINS.test(dom)) ids.add(`dom:${dom}`);
    }
  }
  return [...ids];
}

const ISO_CURRENCIES = ['AED', 'AUD', 'BGN', 'BRL', 'CAD', 'CLP', 'COP', 'CZK', 'DKK', 'EGP', 'HKD', 'HRK', 'HUF', 'IDR', 'ILS', 'INR', 'ISK',
  'JPY', 'KRW', 'KWD', 'MAD', 'MOP', 'MXN', 'MYR', 'NOK', 'NZD', 'PEN', 'PHP', 'PKR', 'PLN', 'QAR', 'RON', 'RSD', 'SAR', 'SEK', 'SGD', 'THB',
  'TND', 'TRY', 'TWD', 'UAH', 'VND', 'ZAR'];

// Divisa del documento: la que más aparece
export function detectCurrency(text: string) {
  const count = (re: RegExp) => (text.match(re) || []).length;
  const scores: [string, number][] = [
    // "$8.22" también es USD (3CG Dimetyd: importes solo con $, y "EUR 50.48" en el texto de la línea); no C$/A$/HK$/S$
    ['EUR', count(/\bEUR\b|€/g)], ['USD', count(/\bUSD\b|US\$|(?<![A-Za-z])\$\s?\d/g)], ['GBP', count(/\bGBP\b|£/g)],
    ['CHF', count(/\bCHF\b/g)], ['CNY', count(/\bCNY\b|\bRMB\b/g)],
    // Las demás (MOP, AED, HKD…): solo junto a un importe ("71,00 MOP", "MOP 71.00"), para no confundir palabras
    ...ISO_CURRENCIES.map(c => [c, count(new RegExp(`\\d[.,]\\d{2}\\s?${c}\\b|\\b${c}\\s?\\d[\\d.,]*[.,]\\d{2}`, 'g'))] as [string, number]),
  ];
  // El código junto a un importe pesa más que en un rótulo ("95,33 GBP" frente a "Warenwert (EUR)", M+F a Craze UK,
  // feedback 17.12.2026)
  for (const sc of scores.slice(0, 5)) sc[1] += 2 * count(new RegExp(`\\d[.,]\\d{2}\\s?${sc[0]}\\b|\\b${sc[0]}\\s?\\d[\\d.,]*[.,]\\d{2}`, 'g'));
  scores.sort((a, b) => b[1] - a[1]);
  return scores[0][1] ? scores[0][0] : '';
}
// Texto leído con Tesseract: el "€" de los tickets sale como "£", "¢" o "f" (SUSHI21 Sabadell: GBP; Gasthof zum
// Falken: USD, feedback 10.12.2026). Ahí los símbolos no dicen nada: solo cuentan los códigos (EUR, CHF…) y el "€"
const ocrCurrencyText = (text: string) => text.replace(/[£¢$]/g, ' ');

// ---------- Proveedores ----------
type VendorRow = { number: string; name: string; email: string; website: string; vat: string; currency: string; blocked: boolean; invoices: number };

// Proveedores de la empresa con su nº de facturas del último año y nuestro propio VAT (caché 6 h)
async function vendorIndex(ctx: BcContext, force = false): Promise<{ vendors: VendorRow[]; ownVat: string }> {
  return cached(`ocr:vendors2:${ctx.companyName}`, 6 * HOUR, async () => {
    const since = new Date(Date.now() - 365 * 24 * HOUR).toISOString().substring(0, 10);
    const [vendors, invoices, info] = await Promise.all([
      bcFetchAll(odataUrl(`${ctx.apiBase}/vendors`, { $select: 'number,displayName,email,website,taxRegistrationNumber,currencyCode,blocked' }), ctx.token),
      bcFetchAll(odataUrl(`${ctx.apiBase}/purchaseInvoices`, { $filter: `postingDate ge ${since}`, $select: 'vendorNumber' }), ctx.token).catch(() => []),
      bcFetchAll(odataUrl(`${ctx.apiBase}/companyInformation`, { $select: 'taxRegistrationNumber' }), ctx.token).catch(() => []),
    ]);
    const count = new Map<string, number>();
    for (const i of invoices) count.set(i.vendorNumber, (count.get(i.vendorNumber) || 0) + 1);
    const rows = vendors.map((v: any) => ({
      number: v.number, name: v.displayName || '', email: v.email || '', website: v.website || '', vat: squash(v.taxRegistrationNumber || ''),
      currency: v.currencyCode || '', blocked: !!v.blocked && v.blocked.trim?.() !== '' && v.blocked !== '_x0020_', invoices: count.get(v.number) || 0,
    }));
    return { vendors: rows, ownVat: squash(info[0]?.taxRegistrationNumber || '') };
  }, force);
}
// Tras crear un proveedor (proveedor nuevo desde el OCR): la lista de proveedores se vuelve a leer
export const refreshVendorIndex = (ctx: BcContext) => vendorIndex(ctx, true);
// Proveedores que cumplen `pick`; si la lista cacheada (6 h) no tiene ninguno, se vuelve a leer de BC una vez y se
// reintenta: un proveedor recién creado en BC (VE-00453, creado a mano en BC) no salía al buscarlo ni al elegirlo.
// Como mucho una relectura por minuto y empresa, para que buscar nombres que no existen no machaque BC
const lastRefresh: Record<string, number> = {};
async function freshVendors<T>(ctx: BcContext, pick: (vendors: VendorRow[]) => T[]): Promise<T[]> {
  const hit = pick((await vendorIndex(ctx)).vendors);
  if (hit.length || Date.now() - (lastRefresh[ctx.companyName] || 0) < 60_000) return hit;
  lastRefresh[ctx.companyName] = Date.now();
  return pick((await vendorIndex(ctx, true)).vendors);
}

// Palabras que no distinguen a un proveedor
const STOP = new Set(['gmbh', 'aktiengesellschaft', 'co', 'kg', 'ltd', 'limited', 'llc', 'inc', 'sl', 'slu', 'sa', 'sas', 'sarl', 'srl', 'ag', 'se', 'bv', 'nv', 'ab', 'oy', 'as',
  'the', 'and', 'und', 'de', 'del', 'la', 'el', 'les', 'der', 'die', 'das', 'en', 'et', 'of', 'for', 'mbh', 'ohg', 'ug', 'plc', 'spa',
  'eur', 'usd', 'gbp', 'chf', 'cny', 'rmb', 'sepa', 'lastschrift', 'credit', 'card', 'paypal', 'kreditkarte', 'craze', 'eg', 'ev', 'ek']);
// Palabras de nombre que solas no identifican: "deutsche Umsatzsteuer" en la factura de Spielwarenmesse eG daba Deutsche
// Lufthansa AG (feedback 22.12.2026)
const WEAK_NAME = new Set(['deutsche', 'deutscher', 'deutschland', 'international', 'group', 'holding', 'services', 'service', 'europe', 'management']);
const OUR_CITIES = new Set(['karlsruhe', 'sabadell', 'barcelona']);
const nameWords = (name: string) => norm(name.replace(/\([^)]*\)/g, ' ')).split(/[^a-z0-9]+/).filter(w => w.length >= 2 && !STOP.has(w));
const vendorCurrency = (v: VendorRow) => v.currency || v.name.match(/\((USD|EUR|GBP|CHF|CNY|AED)\)/i)?.[1]?.toUpperCase() || '';

const BANK_NAME = /\b(sparkasse|bank|banco|banque|volksbank|raiffeisen|commerzbank|santander|sabadell|caixa|bbva|hsbc|barclays|abn amro|postbank)\b/i;
// Huésped de hotel ("Gast Name Herr Michael Aschenbrenner", Vienna Marriott, feedback 21.12.2026: salía el proveedor
// VE-00105 del empleado) y la persona de atención encima de la sociedad del grupo destinataria
const PASSENGER = /\b(travel data for|reisedaten f[üu]r|passenger name|name of passenger|passagier|pasajero|gast ?name|guest ?name|nombre del hu[ée]sped|hu[ée]sped)\b/i;
const ATTENTION = /^\s*(herr|frau|mr\.?|mrs\.?|ms\.?|sr\.|sra\.|attn\.?|z\.? ?hd\.?)\s/i;
// Emisor con forma jurídica en la cabecera (la primera línea que la lleva y no es del grupo)
const ISSUER_LINE = /^\s*([^\n]{2,60}?\s(?:GmbH|AG|KG|S\.?L\.?U?|S\.?A\.?|Ltd\.?|Limited|LLC|SARL|S\.?r\.?l\.?|B\.?V\.?|Inc\.?))\s*$/gm;
const headIssuer = (text: string) => [...text.slice(0, 1500).matchAll(ISSUER_LINE)].map(m => m[1].trim()).find(n => !/craze/i.test(n)) || '';
// Persona de contacto bajo la sociedad del grupo en la dirección del destinatario ("CRAZE GROUP AG / Nombre Apellido /
// calle"): no es el emisor si hay otro con forma jurídica (salía el empleado-proveedor en vez de la LLC emisora, feedback
// 23.12.2026). Se quita en todo el texto
function withoutContact(t: string) {
  if (!headIssuer(t)) return t;
  const m = t.slice(0, 3000).match(/^[ \t]*(?:CRAZE|Craze)\b[^\n]{0,30}\n[ \t]*(\p{Lu}\p{Ll}+(?:[ -]\p{Lu}\p{Ll}+){1,2})[ \t]*\n/mu);
  return m ? t.split(m[1]).join(' ') : t;
}
function withoutPassenger(t: string) {
  t = withoutContact(t);
  const lines = t.split('\n');
  // La línea con la etiqueta y, si la etiqueta va al principio sin valor detrás (el valor va delante), la anterior
  return lines.filter((l, i) => !PASSENGER.test(l) && !(ATTENTION.test(l) && /^\s*craze\b/i.test(lines[i + 1] || '')) && !(i + 1 < lines.length && /^\s*(travel data for|reisedaten)/i.test(lines[i + 1]) && !/[:]\s*\S/.test(lines[i + 1]))).join('\n');
}
const PAY_LINE = /\bBank ?:|\b(IBAN|BIC|SWIFT|BLZ|Bankverbindung|Kontonummer|Konto-?Nr)\b/i;
type Hints = Record<string, string | null>;
const hintsKey = (company: string) => `ocr:hints:${company}`;
// NIF de las sociedades del grupo (companyInformation de cada una, 15.12.2026): salen en los PDF como destinatario y nunca
// identifican al proveedor (Vueling en Iberia quedó "reconocido" por DE281461152 de CRAZE GmbH y ESB10737070 de Iberia)
const GROUP_VATS = new Set(['DE281461152', 'B10737070', 'ESB10737070', 'GB447605971', 'CHE219645588', 'DE356726180']);
// NIF sin el prefijo del país (ESC28328508 = C28328508, DE281461152 = 281461152)
const vatKey = (v: string) => v.replace(/^[A-Z]{2}(?=[A-Z0-9]\d)/, '');
const notOurs = (ownVat: string) => (id: string) => {
  if (!id.startsWith('vat:')) return true;
  const v = id.slice(4);
  return !GROUP_VATS.has(v) && v !== ownVat && v.replace(/^[A-Z]{2}(?=[A-Z0-9]\d)/, '') !== ownVat.replace(/^[A-Z]{2}(?=[A-Z0-9]\d)/, '');
};

export async function matchVendors(ctx: BcContext, text: string, ids: string[], currency: string): Promise<VendorCandidate[]> {
  const [{ vendors, ownVat }, hints] = await Promise.all([vendorIndex(ctx), readSetting<Hints>(hintsKey(ctx.companyName), {})]);
  // Nuestro VAT sale en todas las facturas: no identifica al proveedor
  ids = ids.filter(notOurs(ownVat));
  // El nombre del emisor está en la cabecera / el pie de la primera página, no en las líneas: en un PDF de 209 páginas
  // de Kaufland Marketplace "Magic", "Rainbow" y "Stadt" salían en títulos de producto (Magic Rainbow, Stadt Karlsruhe)
  // El pasajero de un billete ("HILGER, STEFANIE / Travel data for / Reisedaten für") no es el emisor: daba como
  // dudoso al empleado-proveedor 7300025 Hilger Stefanie frente a Lufthansa (feedback 10.12.2026)
  // Spesenabrechnung: solo la cabecera y el pie del resumen; las filas son comercios (DIOR, LOUIS VUITTON…) y los
  // tickets de las páginas siguientes también (feedback 22.12.2026: salía Louis Vuitton en vez del empleado)
  const zone = withoutPassenger(expenseZone(text) ?? (text.length > 5000 ? `${text.slice(0, 3000)}\n${text.slice(-1500)}` : text));
  const words = new Set(norm(zone).split(/[^a-z0-9]+/));
  const flat = norm(zone).replace(/[^a-z0-9]+/g, ' ');
  // Un banco nombrado en los datos de pago ("Zahlungen an Stadt Karlsruhe, Sparkasse Karlsruhe, IBAN: …") es el banco
  // del emisor, no el emisor: para los proveedores que son bancos no cuentan las líneas con IBAN/BIC (feedback 10.12.2026)
  const payZone = norm(zone.split('\n').filter(l => !PAY_LINE.test(l)).join('\n'));
  const payWords = new Set(payZone.split(/[^a-z0-9]+/)), payFlat = payZone.replace(/[^a-z0-9]+/g, ' ');
  const pdfVats = ids.filter(id => id.startsWith('vat:')).map(id => id.slice(4));
  const lcy = companyCurrency(ctx.companyName);
  const out: VendorCandidate[] = [];
  for (const v of vendors) {
    let score = 0;
    const reasons: string[] = [];
    // Identificadores ya asociados a este proveedor al crear facturas desde el OCR
    const learnt = ids.filter(id => hints[id] === v.number);
    if (learnt.length) { score += 5; reasons.push(`recognised by ${learnt.map(i => i.split(':')[1]).join(', ')} (previous invoices)`); }
    // (con o sin el prefijo del país: UPS España tiene "C28328508" en BC y el PDF "ESC28328508", feedback 17.12.2026)
    if (v.vat.length >= 8 && (ids.includes(`vat:${v.vat}`) || pdfVats.some(x => vatKey(x) === vatKey(v.vat)))) { score += 4; reasons.push(`VAT ${v.vat}`); }
    // Un NIF de BC con una sola cifra cambiada es un error de tecleo en la ficha (VE-00192 M+F en Craze UK: DE171913981,
    // el PDF DE171913081): cuenta casi como el NIF, con aviso
    else if (v.vat.length >= 8 && pdfVats.some(x => oneDigitOff(vatKey(x), vatKey(v.vat)))) { score += 3; reasons.push(`VAT in BC ${v.vat} differs by one digit from the PDF: check the vendor card`); }
    // El proveedor tiene otro NIF en BC que no está en el PDF: es otra sociedad (Kaufland Dienstleistung ≠ Kaufland Marketplace)
    // (no si lo de BC no es un NIF: VIENNA MARRIOTT VE-00290 tiene "VIEATDT13G3QV", feedback 21.12.2026)
    else if (v.vat.length >= 8 && (v.vat.match(/\d/g) || []).length >= 6 && pdfVats.length && !learnt.length && !pdfVats.some(x => digitsOff(vatKey(x), vatKey(v.vat)) <= 2)) { score -= 2; reasons.push(`VAT in BC ${v.vat} is not in the PDF`); }
    const doms = [v.email.split('@')[1], v.website.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]]
      .filter(Boolean).map(d => d!.toLowerCase().split('.').slice(-2).join('.'));
    const dom = doms.find(d => !GENERIC_DOMAINS.test(d) && ids.includes(`dom:${d}`));
    if (dom) { score += 3; reasons.push(`domain ${dom}`); }
    const nw = nameWords(v.name);
    const bank = BANK_NAME.test(v.name);
    const hit = nw.filter(w => (bank ? payWords : words).has(w));
    // Solo la ciudad del destinatario (feedback 29.12.2026) no es el nombre del emisor
    if (hit.length < nw.length && hit.every(w => OUR_CITIES.has(w))) hit.length = 0;
    if (hit.length && hit.some(w => w.length >= 4 && !WEAK_NAME.has(w))) {
      // Más palabras coincidentes = nombre más concreto ("Amazon EU SARL, Niederlassung Deutschland" frente a "Amazon EU SARL")
      score += 3 * hit.length / nw.length + 0.5 * (hit.length - 1);
      const full = norm(v.name.replace(/\([^)]*\)/g, ' ')).replace(/\baktiengesellschaft\b/g, 'ag').replace(/[^a-z0-9]+/g, ' ').trim();
      if (full.split(' ').length > 1 && (bank ? payFlat : flat).includes(full)) score += 1;
      reasons.push(`name (${hit.length}/${nw.length} words)`);
    }
    if (score < 1) continue;
    // Craze como proveedor (intercompañía) solo si lo identifican VAT/IBAN/dominio: el PDF siempre lleva nuestro nombre
    if (/^craze/i.test(v.name) && !learnt.length && !dom && !reasons.some(r => r.startsWith('VAT'))) continue;
    const cur = vendorCurrency(v) || lcy;
    if (currency) {
      if (cur === currency) { score += 0.5; } else { score -= 1; reasons.push(`currency ${cur} ≠ PDF currency ${currency}`); }
    }
    if (v.blocked) { score -= 2; reasons.push('blocked'); }
    score += Math.min(0.6, Math.log10(1 + v.invoices) / 4);
    out.push({ number: v.number, name: v.name, currency: cur, score: Math.round(score * 100) / 100, reasons, invoices: v.invoices });
  }
  // Dos proveedores con el mismo nombre: el que casi no tiene facturas en el último año cede ante el que se usa (M+F Spedition en
  // Craze UK: 7300325, replicado de CRAZE GmbH y sin uso desde 2025, frente a VE-00192, el de todas las facturas de 2026)
  for (const c of out) {
    const twin = out.find(o => o !== c && o.invoices >= 5 && c.invoices * 5 < o.invoices && (nameKey(o.name) === nameKey(c.name)
      // (la misma razón social con otra forma jurídica escrita: "Deutsche Lufthansa AG" sin facturas en Iberia y "Deutsche
      // Lufthansa Aktiengesellschaft", la que se usa; feedback 24.12.2026. No si el PDF lleva el NIF de este)
      || (nameWords(o.name).join(' ') === nameWords(c.name).join(' ') && nameWords(c.name).length > 1 && !c.reasons.some(r => /^(VAT \w|recognised)/.test(r) && !r.startsWith('VAT in BC')))));
    if (twin) { c.score = Math.round((c.score - 3) * 100) / 100; c.reasons.push(`${c.invoices} invoices in the last year; ${twin.number} has the same name and is the one in use (${twin.invoices})`); }
  }
  return out.sort((a, b) => b.score - a.score || b.invoices - a.invoices).slice(0, 8);
}
const nameKey = (n: string) => norm(n.replace(/\([^)]*\)/g, ' ')).replace(/[^a-z0-9]+/g, '');
// (dos cifras distintas: un escaneo mal leído, "A-20017095" por A-28017895 de El Corte Inglés: sin penalizar)
const digitsOff = (a: string, b: string) => (a.length === b.length ? [...a].filter((ch, i) => ch !== b[i]).length : 99);
const oneDigitOff = (a: string, b: string) => a.length === b.length && [...a].filter((ch, i) => ch !== b[i]).length === 1 && /^[A-Z]?\d/.test(a);

// NIF del PDF (no el nuestro) que no está en ningún proveedor ni aprendido con uno: '' si todos son conocidos
async function unknownVendorVat(ctx: BcContext, ids: string[]) {
  const [{ vendors, ownVat }, hints] = await Promise.all([vendorIndex(ctx), readSetting<Hints>(hintsKey(ctx.companyName), {})]);
  const known = new Set(vendors.map(v => v.vat).filter(Boolean).map(vatKey));
  const vats = ids.filter(id => id.startsWith('vat:') && notOurs(ownVat)(id));
  if (vats.some(id => known.has(vatKey(id.slice(4))) || hints[id])) return '';
  return vats[0]?.slice(4) || '';
}

// Guarda los identificadores del PDF con el proveedor elegido. Uno que ya apunte a otro proveedor (p. ej. nuestro
// propio VAT, que sale en todas las facturas) deja de servir (null)
export async function learnVendor(company: string, ids: string[], vendor: string) {
  if (!ids.length || !vendor) return;
  const hints = await readSetting<Hints>(hintsKey(company), {});
  for (const id of ids.filter(notOurs(''))) hints[id] = id in hints && hints[id] !== vendor ? null : vendor;
  await writeSetting(hintsKey(company), hints);
}

export async function vendorByNumber(ctx: BcContext, number: string): Promise<VendorCandidate | null> {
  const [v] = await freshVendors(ctx, vs => vs.filter(x => x.number.toLowerCase() === number.trim().toLowerCase()));
  return v ? { number: v.number, name: v.name, currency: vendorCurrency(v) || companyCurrency(ctx.companyName), score: 0, reasons: ['chosen manually'], invoices: v.invoices } : null;
}

// Búsqueda por nº o nombre para elegir el proveedor a mano
export async function searchVendors(ctx: BcContext, term: string) {
  const t = norm(term.trim());
  if (t.length < 2) return [];
  return (await freshVendors(ctx, vs => vs.filter(v => v.number.toLowerCase().includes(t) || norm(v.name).includes(t))))
    .sort((a, b) => b.invoices - a.invoices)
    .slice(0, 20)
    .map(v => ({ number: v.number, name: v.name, currency: vendorCurrency(v) || companyCurrency(ctx.companyName), invoices: v.invoices }));
}

// ---------- Facturas anteriores del proveedor ----------
// Línea registrada (custom purchInvLines = Posted Purchase Invoice Lines) en el formato de la API v2 para crearla:
// tipo v2 y taxCode = VAT Prod. Posting Group
const LINE_TYPE: Record<string, string> = { Item: 'Item', G_x002F_L_x0020_Account: 'Account', 'G/L Account': 'Account', Resource: 'Resource', Fixed_x0020_Asset: 'Fixed Asset', 'Fixed Asset': 'Fixed Asset', Charge_x0020__x0028_Item_x0029_: 'Charge', 'Charge (Item)': 'Charge', _x0020_: 'Comment', '': 'Comment' };
const toLine = (l: any): OcrLine => ({
  lineType: LINE_TYPE[l.type] ?? String(l.type), number: l.no || '', description: l.description || '', description2: l.description2 || '',
  quantity: l.quantity, unitCost: l.directUnitCost ?? 0, taxCode: l.vatProdPostingGroup || '',
});

async function bcGet(ctx: BcContext, url: string) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`BC ${res.status}: ${(await res.text()).substring(0, 200)}`);
  return res.json();
}

// Últimas facturas registradas del proveedor con sus líneas, y el texto del PDF adjunto de hasta 8 de tipos distintos.
// credit = sus abonos registrados (Purchase Credit Memos, sin los Corrective, que son anulaciones de BC con las líneas
// de la factura): un abono se propone como los abonos del proveedor, no como sus facturas (RaumSystem: facturas de
// almacenaje en AA-00080, sus Gutschriften en AA-00126, feedback 09.12.2026)
export async function vendorHistory(ctx: BcContext, vendor: string, credit = false) {
  const data = await bcGet(ctx, odataUrl(`${ctx.apiBase}/${credit ? 'purchaseCreditMemos' : 'purchaseInvoices'}`, {
    $filter: `vendorNumber eq '${q(vendor)}' and status ne 'Draft' and status ne 'Canceled'${credit ? " and status ne 'Corrective'" : ''}`,
    $orderby: 'postingDate desc', $top: '30',
  }));
  // La más reciente primero por nº de documento (BC lo numera al registrar; la fecha de registro puede ser anterior):
  // la forma de registrarlas va mejorando y la última es el modelo
  const raw: any[] = (data.value || []).map((i: any) => credit ? { ...i, vendorInvoiceNumber: i.vendorCreditMemoNumber, invoiceDate: i.creditMemoDate } : i)
    .sort((a: any, b: any) => b.number.localeCompare(a.number, undefined, { numeric: true })).slice(0, 30);
  if (!raw.length) return { history: [] as HistoryInvoice[], examples: [] as { number: string; text: string }[] };
  // Líneas de Posted Purchase Invoice Lines y Posting Description = descripción del movimiento de proveedor
  // (la cabecera registrada no la publica)
  const oldest = raw.map(i => i.postingDate as string).sort()[0];
  const [lines, entries] = await Promise.all([
    bcFetchAll(odataUrl(`${ctx.customApiBase}/${credit ? 'purchCrMemoLines' : 'purchInvLines'}`, {
      $filter: raw.map(i => `documentNo eq '${q(i.number)}'`).join(' or '),
      $select: 'documentNo,lineNo,type,no,description,description2,quantity,directUnitCost,vatProdPostingGroup',
    }), ctx.token),
    bcFetchAll(odataUrl(`${ctx.customApiBase}/vendorLedgerEntries`, {
      $filter: `vendorNo eq '${q(vendor)}' and documentType eq '${credit ? 'Credit Memo' : 'Invoice'}' and postingDate ge ${oldest}`, $select: 'documentNo,description',
    }), ctx.token).catch(() => []),
  ]);
  const linesBy = new Map<string, any[]>();
  for (const l of lines.sort((a: any, b: any) => a.lineNo - b.lineNo)) linesBy.set(l.documentNo, [...(linesBy.get(l.documentNo) || []), l]);
  const descBy = new Map<string, string>(entries.map((e: any) => [e.documentNo, String(e.description || '').replace(/[\x00-\x1f]/g, '')]));
  const history: HistoryInvoice[] = raw.map(i => ({
    number: i.number, vendorInvoiceNumber: i.vendorInvoiceNumber, invoiceDate: i.invoiceDate, postingDate: i.postingDate, dueDate: i.dueDate,
    currency: i.currencyCode, net: i.totalAmountExcludingTax, total: i.totalAmountIncludingTax, postingDescription: descBy.get(i.number) || '',
    lines: (linesBy.get(i.number) || []).map(toLine).filter((l: OcrLine) => l.lineType !== 'Comment' || l.description),
  }));
  // Ejemplos con PDF: uno por cada combinación distinta de artículos/cuentas, de las más recientes
  // Tipo de factura = artículos/cuentas + orden de magnitud del neto: M+F factura con AA-00006 tanto portes de 400 € como
  // la semanal "Freight and Handling" de 100.000 €, cuyo PDF tiene que estar entre los ejemplos para que sea el modelo
  // (feedback 09.12.2026: salía la administrativa AA-00114 de 495 €, con la misma maqueta). Hasta 8 tipos de las 30 últimas
  const seen = new Set<string>();
  const picks = raw.filter(i => {
    const band = Math.floor(Math.log10(Math.abs(+i.totalAmountExcludingTax || 0) + 1));
    const sig = `${(linesBy.get(i.number) || []).map((l: any) => l.no).sort().join('|')}#${band}`;
    if (seen.has(sig)) return false;
    seen.add(sig);
    return true;
  }).slice(0, 8);
  const examples = (await Promise.all(picks.map(async i => {
    try {
      const atts = (await bcGet(ctx, odataUrl(`${ctx.apiBase}/documentAttachments`, {
        $filter: `parentType eq '${credit ? 'Purchase Credit Memo' : 'Purchase Invoice'}' and parentId eq ${i.id}`, $select: 'id,fileName',
      }))).value || [];
      const pdf = atts.find((a: any) => /\.pdf$/i.test(a.fileName));
      if (!pdf) return null;
      const res = await fetch(`${ctx.apiBase}/documentAttachments(${pdf.id})/attachmentContent`, { headers: { Authorization: `Bearer ${ctx.token}` } });
      if (!res.ok) return null;
      const text = await pdfText(new Uint8Array(await res.arrayBuffer()));
      return text ? { number: i.number as string, text: text.substring(0, 20000) } : null;
    } catch {
      return null;
    }
  }))).filter((e): e is { number: string; text: string } => !!e);
  return { history, examples };
}

// Facturas del proveedor con ese Vendor Invoice No. (registradas o pendientes), también con un punto al final
export async function existingFor(ctx: BcContext, vendor: string, invoiceNo: string, credit = false) {
  if (!vendor || !invoiceNo) return [];
  const field = credit ? 'vendorCreditMemoNumber' : 'vendorInvoiceNumber';
  const variants = [invoiceNo, `${invoiceNo}.`].map(v => `${field} eq '${q(v)}'`).join(' or ');
  const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/${credit ? 'purchaseCreditMemos' : 'purchaseInvoices'}`, {
    $filter: `vendorNumber eq '${q(vendor)}' and (${variants})`, $select: `number,status,${credit ? 'creditMemoDate' : 'invoiceDate'},${field}`,
  }), ctx.token).catch(() => []);
  return rows.filter((r: any) => r.status !== 'Canceled').map((r: any) => ({ no: r.number as string, status: r.status as string, date: (credit ? r.creditMemoDate : r.invoiceDate) as string, vendorNo: r[field] as string }));
}

// Abono (Purchase Credit Memo) y no factura: el documento se llama así (Gutschrift, Storno-Rechnung, Rechnungskorrektur,
// Credit Note/Memo, Nota de crédito, Factura rectificativa, Avoir, Abono) o su total es negativo. Las palabras que también
// aparecen en facturas normales (Gutschrift de un pago, "abono" de una cuenta) solo cuentan si el documento no se
// presenta antes como factura.
// ("Storno zu" es una columna de los albaranes de M+F Spedition, vacía en las facturas: no es un abono)
// "Factura rectificativa sustitutiva" / "por sustitución" (Vueling) sustituye a la original con el importe completo y en
// positivo: es una factura (la original se anula aparte), no un abono, aunque el pie diga solo "factura rectificativa"
// (feedback 11.12.2026)
const SUBSTITUTE = /rectificativa[\s-]*(sustitutiva|por sustituci|de sustituci)|sustituye a la (factura )?original/i;
const STRONG_CREDIT = /\b(storno[\s-]*rechnung|stornorechnung|rechnungskorrektur|korrekturrechnung|credit[\s-]*memo|factura rectificativa|nota de cr[eé]dito)\b/i;
// "Storno" suelto solo cuenta si sale antes de que el documento se presente como factura (Kaufland Marketplace: líneas
// "Storno Provision zu Bestell-Nr." dentro de una Rechnung, feedback 03.12.2026)
const BARE_STORNO = /\bstorno(?![\s:]*zu\b)/i;
const INVOICE_WORD = /\b(rechnung|invoice|factura|facture|fattura)/i;
const stornoTitle = (head: string) => {
  const s = head.search(BARE_STORNO);
  if (s < 0) return false;
  const inv = head.search(INVOICE_WORD);
  return inv < 0 || s < inv;
};
const WEAK_CREDIT = /\b(credit note|gutschrift|avoir|abono)\b/i;
// Total negativo: una línea de total (no de descuento) con el importe en negativo
const TOTAL_LINE = /(rechnungsbetrag|gesamtbetrag|endbetrag|brutto|grand total|total amount|amount due|invoice total|importe total|total factura)[^\n\d-]{0,40}-\s?\d/i;
const negativeTotal = (text: string) => text.split(/\n/).some(l => TOTAL_LINE.test(l) && !/rabatt|discount|skonto|nachlass|descuento|remise/i.test(l));
// Factura que anula lo facturado antes y suma 0 (DB Fernverkehr "Rechnung … Version 2": Fahrkarte + Stornierung, total
// 0,00 y la Erstattung a la tarjeta): es el abono de la versión 1, ya registrada como factura (feedback 09.12.2026)
const CANCEL_LINE = /\b(stornierung|cancellation|anulaci[oó]n)\b/i;
const REFUND = /\b(erstattung|refund|reembolso|remboursement)\b/i;
const ZERO_TOTAL = /\b(summe|total|gesamtbetrag)[^\n\d]{0,30}\b0[,.]00\b/i;
const cancelledDoc = (text: string) => CANCEL_LINE.test(text) && REFUND.test(text) && ZERO_TOTAL.test(text);
export function isCreditNote(text: string) {
  // Cabecera de una tabla de movimientos "Text Belastung Gutschrift Datum" (Zinsabrechnung de Kanton Zürich): es la columna
  // del haber, no un abono (feedback 23.12.2026)
  text = text.replace(/\b(belastung(?:en)?|lastschrift(?:en)?|soll)[ \t|/]+gutschrift(?:en)?\b/gi, '$1');
  const head = text.slice(0, 3000);
  const strong = STRONG_CREDIT.exec(head);
  if (strong && !(/rectificativa/i.test(strong[0]) && SUBSTITUTE.test(text))) return true;
  if (stornoTitle(head) || negativeTotal(text) || cancelledDoc(text)) return true;
  return WEAK_CREDIT.test(text.slice(0, 1500)) && !/\b(invoice|rechnung|factura|facture)\b/i.test(text.slice(0, 300));
}

// ---------- Propuesta sin IA ----------
// Modelo = la factura anterior cuyo PDF más se parece al nuevo (entre las más recientes con líneas distintas; la más
// reciente si no hay PDFs). De ella salen las líneas, y los datos variables (nº de factura, fecha, vencimiento,
// referencias de Description 2 / Posting Description) se leen en el PDF nuevo en el mismo sitio que en el suyo.
// Importes: solo los totales (sin IVA y con IVA), por coherencia neto + IVA = total.

export type Example = { number: string; text: string };
const flat = (t: string) => t.replace(/\s+/g, ' ');

const MONTHS: Record<string, string> = {
  jan: '01', ene: '01', feb: '02', mar: '03', mär: '03', mae: '03', apr: '04', abr: '04', may: '05', mai: '05', jun: '06', jul: '07',
  aug: '08', ago: '08', sep: '09', oct: '10', okt: '10', nov: '11', dec: '12', dez: '12', dic: '12',
  // catalán: gener, setembre, desembre (març, abril, maig, juny, juliol, agost, octubre, novembre ya están)
  gen: '01', set: '09', des: '12',
};
// Fechas: 2026-10-24, 24.10.2026, 14. Dezember 2026, 24/10/26, 24-OCT-26, 24 Aug 2026, Aug 24, 2026, 24 de nov. 2026 / 03 de des, 2026
// (tickets en castellano y catalán, SUSHI21 Sabadell, feedback 10.12.2026)
// Billetes de avión: "15OCT26" / "19NOV26" (Date of issue de Lufthansa, feedback 10.12.2026)
const DATE_RE = /(?<![A-Za-z\d])\d{2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{2}(?![A-Za-z\d])|\d{4}-\d{2}-\d{2}|(?<!\d)\d{1,2}[./]\d{1,2}[./]\d{2,4}|(?<!\d)\d{1,2}-\d{1,2}-\d{4}|(?<=(?:Data|Fecha|Datum|Date)\s?:?\s?)\d{1,2}-\d{1,2}-\d{2}(?![\d-])|\d{1,2} de [A-Za-zç]{3,10}\.?,? (?:de )?\d{4}|\d{1,2}\. ?[A-Za-zÄä]{3,9} \d{4}|\d{1,2}[ \-\/][A-Za-zä]{3,9}\.?[ \-\/]\d{2,4}|[A-Za-z]{3,9}\.? \d{1,2},? \d{4}|(?<![\d.,])\d{1,2} \d{1,2} 20\d{2}(?![\d.,])/g;
// Fechas americanas M/D/A (3CG Dimetyd LLC: "Invoice Date: 11/30/2026", feedback 09.12.2026): el documento entero se
// lee como M/D/A cuando alguna fecha con barras solo cabe así (segundo número > 12) y ninguna es D/M/A sin duda. Se
// decide una vez por documento (setDocDates en processPdf / learnFields) porque dates() lee trozos del texto
const usDates = new AsyncLocalStorage<boolean>();
export function isMdyText(text: string) {
  let mdy = false, dmy = false;
  for (const m of text.matchAll(/(?<![\d./])(\d{1,2})\/(\d{1,2})\/(?:\d{4}|\d{2})(?![\d/])/g)) {
    if (+m[1] <= 12 && +m[2] > 12 && +m[2] <= 31) mdy = true;
    if (+m[1] > 12 && +m[1] <= 31 && +m[2] <= 12) dmy = true;
  }
  return mdy && !dmy;
}
export const setDocDates = (text: string) => usDates.enterWith(isMdyText(text));
function parseDate(s: string) {
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // "11 12 2026" (Markant, feedback 21.12.2026)
  m = s.match(/^(\d{1,2}) (\d{1,2}) (\d{4})$/);
  if (m) return +m[2] >= 1 && +m[2] <= 12 && +m[1] >= 1 && +m[1] <= 31 ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
  // "28-11-2026" (Amazon Ads UK): con guiones solo con el año de 4 cifras
  // ("15-12-26" solo llega aquí tras una etiqueta de fecha: "Data: 15-12-26", DATE_RE)
  m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{2,4})$/) || s.match(/^(\d{1,2})-(\d{1,2})-(\d{4}|\d{2})$/);
  if (m && s.includes('-') && (+m[2] > 12 || +m[1] > 31)) m = null;
  if (m) {
    let [d, mo] = [+m[1], +m[2]];
    // Con barras: M/D/A en un documento americano, o cuando solo cabe así ("11/30/2026")
    if (s.includes('/') && (usDates.getStore() || (mo > 12 && d <= 12))) [d, mo] = [mo, d];
    // Nunca una fecha imposible: BC rechaza '2026-30-11'
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return '';
    return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  m = s.match(/^(\d{1,2}) de ([A-Za-zç]{3})[A-Za-zç]*\.?,? (?:de )?(\d{4})$/) || s.match(/^(\d{1,2})[ \-\/]([A-Za-zä]{3})[A-Za-zä]*\.?[ \-\/](\d{2,4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}`;
  // Alemán con el mes escrito: "14. Dezember 2026" (Klaviyo, feedback 17.12.2026)
  m = s.match(/^(\d{1,2})\. ?([A-Za-zÄä]{3})[A-Za-zÄä]*\.? (\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return `${m[3]}-${MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}`;
  m = s.match(/^(\d{2})([A-Z]{3})(\d{2})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return `20${m[3]}-${MONTHS[m[2].toLowerCase()]}-${m[1]}`;
  m = s.match(/^([A-Za-z]{3})[A-Za-z]*\.? (\d{1,2}),? (\d{4})$/);
  if (m && MONTHS[m[1].toLowerCase()]) return `${m[3]}-${MONTHS[m[1].toLowerCase()]}-${m[2].padStart(2, '0')}`;
  return '';
}
// Lo que parece una fecha y no lo es ("105,97 AED 25.09.26": "97 AED 25") no se come la fecha de detrás
function dates(t: string) {
  const out: { index: number; raw: string; iso: string }[] = [];
  const re = new RegExp(DATE_RE.source, 'g');
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const iso = parseDate(m[0]);
    if (iso) out.push({ index: m.index, raw: m[0], iso });
    else re.lastIndex = m.index + 1;
  }
  return out;
}

// Vencimiento rotulado: la primera fecha (no anterior a la de factura) tras una etiqueta de vencimiento (también en una
// frase: "Bitte begleiche den offenen Betrag bis zum 28.12.2026", feedback 23.12.2026)
export function dueDateLabel(t: string, invoiceDate = '') {
  const re = /(?:Vencimientos?|Fecha (?:de )?vencimiento|Due date|Payment due(?: date)?|Date d'[ée]ch[ée]ance|F[äa]llig(?:keit)?(?: am)?|zahlbar bis|Zahlung erbeten bis|Scadenza|recibo[\s\S]{0,90}?a partir del?|(?:begleiche\w*|[üu]berweise\w*|zahle\w*)\s[^.:]{0,60}?\bbis (?:zum|sp[äa]testens(?: zum| am)?))\s*:?\s*/gi;
  for (const m of t.matchAll(re)) {
    const d = dates(t.slice(m.index! + m[0].length, m.index! + m[0].length + 30))[0];
    if (d && d.index <= 3 && (!invoiceDate || d.iso >= invoiceDate)) return d.iso;
  }
  return '';
}
// Texto que precede a la posición i (la etiqueta: "Invoice Number:", "Your reference:"…)
const before = (t: string, i: number) => t.slice(Math.max(0, i - 30), i).replace(/^\S*\s/, '');
// Valor con la misma etiqueta en el texto nuevo: prueba la etiqueta entera y luego sus finales (≥ 6 caracteres)
function sameSpot(text: string, label: string, read: (rest: string) => string | null) {
  for (let n = label.length; n >= 4; n--) {
    const l = label.slice(-n);
    if (!/[A-Za-z]{3}/.test(l)) break;
    for (let i = text.indexOf(l); i >= 0; i = text.indexOf(l, i + 1)) {
      const v = read(text.slice(i + l.length).replace(/^\s+/, ''));
      if (v) return v;
    }
  }
  return null;
}
// Sin etiqueta con letras delante (EDEKA: las etiquetas van en un bloque aparte y los valores salen
// "4313515000004 2000030008 14.12.2026 1533190289 Rechnung"): el valor está a los mismos tokens de la primera palabra
// que lo sigue, con los tokens de en medio de la misma forma (feedback 17.12.2026)
function spotByNext(oldText: string, i: number, value: string, t: string) {
  const m = oldText.slice(i + value.length, i + value.length + 80).match(/^((?:\s+[^\s\p{L}]+){0,5}?)\s+(\p{L}{4,})(?![\p{L}\d])/u);
  if (!m) return '';
  const mid = m[1].trim() ? m[1].trim().split(/\s+/) : [];
  const shape = shapeOf(value, true);
  for (const a of t.matchAll(new RegExp(`(?<![\\p{L}\\d])${m[2]}(?![\\p{L}\\d])`, 'gu'))) {
    const toks = t.slice(Math.max(0, a.index! - 120), a.index!).trim().split(/\s+/);
    const cand = toks[toks.length - 1 - mid.length];
    if (cand && shape.test(cand) && mid.every((x, k) => shapeOf(x, true).test(toks[toks.length - mid.length + k]))) return cand;
  }
  return '';
}
// Lo mismo para una fecha sin etiqueta delante (Markant: "502957227 2678902495 11 12 2026 Bürgschaftsvermittlungsgebühr")
function dateByNext(oldText: string, d: { index: number; raw: string }, t: string) {
  const m = oldText.slice(d.index + d.raw.length, d.index + d.raw.length + 80).match(/^((?:\s+[^\s\p{L}]+){0,5}?)\s+(\p{L}{4,})(?![\p{L}\d])/u);
  if (!m) return '';
  const k = m[1].trim() ? m[1].trim().split(/\s+/).length : 0;
  for (const a of t.matchAll(new RegExp(`(?<![\\p{L}\\d])${m[2]}(?![\\p{L}\\d])`, 'gu'))) {
    let head = t.slice(Math.max(0, a.index! - 120), a.index!).trimEnd();
    for (let j = 0; j < k; j++) head = head.replace(/\s*\S+$/, '');
    const last = dates(head).pop();
    if (last && last.index + last.raw.length === head.length) return last.iso;
  }
  return '';
}
// Patrón con la forma de un valor: letras → letras, dígitos → dígitos, separadores tal cual
const shapeOf = (v: string, exact = false) => new RegExp('^' + v.replace(/[A-Za-z]+|\d+|[^A-Za-z\d]/g, p =>
  /^[A-Za-z]/.test(p) ? (exact ? `[A-Za-z]{${p.length}}` : '[A-Za-z]+') : /^\d/.test(p) ? (exact ? `\\d{${p.length}}` : '\\d+') : `\\${p}`) +
  // pegado a una palabra de la otra clase vale ("Rechnungs Nr. 909133Seite 1 / 1", Vienna Marriott, feedback 21.12.2026)
  (/\d$/.test(v) ? '(?![\\d])' : /[A-Za-z]$/.test(v) ? '(?![A-Za-z])' : '(?![A-Za-z\\d])'));

// Tablas que el PDF saca por columnas (WIRmachenDRUCK: "Bestelldatum: Rechnungsdatum: Referenz: 400209-1023 …
// 28.10.2026 02.11.2026"): la fecha de la etiqueta es la que ocupa entre las fechas de los valores el mismo puesto que
// ella entre las etiquetas de fecha
// (de hasta 3 palabras: "Ihre UStID:" entre "Rechnungsdatum:" y "Referenz:" descuadraba los valores)
const LABELS = '(?:[A-Za-zÄÖÜäöüß][\\wÄÖÜäöüß.\\-]*(?: [A-Za-zÄÖÜäöüß][\\wÄÖÜäöüß.\\-]*){0,2}:\\s+)';
function columnDate(t: string, start: number, end: number) {
  const next = t.slice(end).match(new RegExp(`^${LABELS}+`))?.[0];
  if (!next) return '';
  const prev = t.slice(Math.max(0, start - 300), start).match(new RegExp(`${LABELS}*$`))![0];
  const j = (prev.match(/(?:datum|date|fecha)[^:\s]*:/gi) || []).length;
  return dates(t.slice(end + next.length, end + next.length + 200))[j]?.iso || '';
}

// El valor como palabra entera del texto
const token = (v: string) => new RegExp(`(?<![A-Za-z\\d])${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z\\d])`);

// Nº pegado a la palabra que sigue en el texto del PDF ("88327852Craze GmbH" → 88327852)
// (también nuestro nombre en mayúsculas: "88327823CRAZE Toys Limited", M+F a Craze UK)
const UNGLUE = /^(\d{4,})(CRAZE\w*|[A-Z][a-z]{2,})$/;
// Etiquetas genéricas, si no hay PDF modelo o no se encuentra su etiqueta
export function guessHeader(t: string) {
  // (el nº lleva alguna cifra: "Bitte Rechnungsnummer angeben:" no es un nº)
  // ("Invoice #  006": "#" como etiqueta y nº de 3 cifras, Cox Consultancy, feedback 21.12.2026)
  // ("RECHNUNG / DEBIT-NOTE Nr./No. 20260116": etiqueta bilingüe, Patentanwalt Mederle-Hoffmeister, feedback 14.12.2026)
  // ("Belegnummer" solo si no hay "Rechnungsnummer": SEVEROTISK lleva "Belegnummer 663005" antes del "Rechnungsnummer:
  // 312663005" que se registra, feedback 17.12.2026)
  const headNo = (kinds: string) => t.match(new RegExp(`(?<!Original )(?:${kinds})[ -]?(?:Number|No\\.?|Nr\\.?|nummer|n[º°o]\\.?|\\s?#)(?:\\s*\\/\\s*(?:Number|No|Nr|n[º°o])\\.?)?\\s*:?\\s*((?=[A-Z\\-\\/.]*\\d)[A-Z0-9][A-Z0-9\\-\\/.]{2,})`, 'i'));
  const invoiceNo = (headNo('Invoice|Rechnungs?|Debit[ -]Note|Credit[ -]Note|Credit[ -]Memo|Gutschrift|Factura|Facture') || headNo('Beleg')
    // Notas de débito de Amazon: "Numéro Note de Débit:", "Número de Nota de Débito:", "Numero Nota di Debito:"
    || t.match(/N[uú]m[eé]ro (?:de (?:la )?)?Not[ae] (?:de |di )D[eéè]bit[oa]?\s*:?\s*((?=[A-Z\-\/.]*\d)[A-Z0-9][A-Z0-9\-\/.]{3,})/i)
    // Italiano: "Numero Fattura: 2222652428" (Amazon EU SARL, Succursale Italiana), "Fattura n. 123"
    || t.match(/(?:Numero (?:della )?Fattura|N\. ?Fattura|Fattura (?:n\.?|nr\.?|numero))\s*:?\s*((?=[A-Z\-\/.]*\d)[A-Z0-9][A-Z0-9\-\/.]{3,})/i)
    // Tickets en España: "FRA. SIMPLIFICADA 1626/3676469", "Factura simplificada nº T-123" (Viena, feedback 17.12.2026)
    || t.match(/(?:FRA\.?|Factura)\s*SIMPLIFICADA\s*(?:n[º°o]\.?|n[uú]m(?:ero|\.)?)?\s*:?\s*((?=[A-Z\-\/.]*\d)[A-Z0-9][A-Z0-9\-\/.]{3,})/i)
    // Serie y nº con barra tras "Nº:" ("FACTURA A CLIENTS … Nº: A/ 5163", se registra tal cual; feedback 17.12.2026)
    || t.match(/(?<![\p{L}])N[º°]\s*:\s*([A-Z]{1,3}\s?\/\s?\d{3,})(?![\d\/])/u)
    // Multas / cartas de la administración: "Aktenzeichen: 505.84.089657.3" (Stadt Karlsruhe, como se registran)
    || t.match(/(?:Aktenzeichen|Kassenzeichen)\s*:?\s*((?=[A-Z\-\/.]*\d)[A-Z0-9][A-Z0-9\-\/.]{3,})/i))?.[1]?.replace(/[.\-\/]+$/, '')
    // Nº pegado al nombre que sigue en el texto del PDF (M+F Spedition: "Rechnung-Nr: 88327852Craze GmbH")
    .replace(UNGLUE, '$1') || '';
  let invoiceDate = '', dateSpecific = false;
  // Las etiquetas concretas, en todas sus apariciones (la primera puede ser texto: "der Monat des Rechnungsdatums");
  // la genérica, solo la primera
  const specific = /(?<!Original )(?:Invoice Date|Debit Note Date|Credit Memo Date|Credit Note Date|Rechnungsdatum|Belegdatum|Fecha(?: de)? (?:la )?factura|Date de (?:la )?facture|Date (?:de la )?Note de D[ée]bit|Fecha (?:de (?:la )?)?Nota de D[ée]bito|Data (?:della )?Nota di Debito|Data (?:della )?fattura)(?![A-Za-zäöü])\s*[:;]?\s*/gi;
  for (const m of [...t.matchAll(specific), ...[t.match(/(?:Datum|Date|Fecha)\s*:?\s*/i)].filter(x => x)]) {
    const end = m!.index! + m![0].length;
    invoiceDate = columnDate(t, m!.index!, end) || dates(t.slice(end, end + 25))[0]?.iso || '';
    if (invoiceDate) { dateSpecific = !/^(?:Datum|Date|Fecha)\s*:?\s*$/i.test(m![0]); break; }
  }
  return { invoiceNo, invoiceDate, dateSpecific };
}

// Miles con espacio ("3 713,00(EUR) :Celková částka", MailFinish, feedback 17.12.2026): solo cuando ese importe sale
// junto a una divisa en algún sitio; entonces todas sus apariciones se juntan ("3 713,00" → "3713,00")
function joinSpacedThousands(t: string) {
  // (también con el rótulo del total en medio: "16 659,06Gesamtpreis EUR", SEVEROTISK)
  const re = /(?<![\d.,])\d{1,3}(?: \d{3})+[.,]\d{2}(?![\d])(?=\s?(?:(?:Gesamt\p{L}*|Total|Summe|Endbetrag)\s?)?\(?(?:EUR|CZK|USD|GBP|CHF|PLN|€|Kč)(?![\p{L}])|\s?€)/gu;
  const found = new Set([...t.matchAll(re)].map(m => m[0]));
  for (const f of found) t = t.split(f).join(f.replace(/ /g, ''));
  return t;
}
// Importes con 2 decimales ("1,454.67", "1.454,67", "4150.00"); los separadores de miles no pueden ser espacios
// (en las tablas "1 108.80" es cantidad + precio)
// Miles suizos con apóstrofo tipográfico ("Gesamt (netto): 3’200.00 CHF", 4PAWS, feedback 22.12.2026): como "'"
const swissQuotes = (t: string) => t.replace(/(\d)[’ʼ´](?=\d{3}(?!\d))/g, "$1'");
function amounts(t: string) {
  t = joinSpacedThousands(swissQuotes(t));
  const out: number[] = [];
  for (const m of t.matchAll(/(?<![\d.,])\d{1,3}(?:([.,'])\d{3})*[.,]\d{2}(?![\d.,]?\d)|(?<![\d.,])\d+[.,]\d{2}(?![\d.,]?\d)/g)) {
    const s = m[0], dec = s.length - 3;
    const v = parseFloat(s.slice(0, dec).replace(/[.,']/g, '') + '.' + s.slice(dec + 1));
    if (isFinite(v)) out.push(Math.round(v * 100) / 100);
  }
  return out;
}
const RATES = [0.19, 0.07, 0.21, 0.2, 0.22, 0.1, 0.081, 0.077, 0.05, 0.16];
const r2 = (v: number) => Math.round(v * 100) / 100;

// Líneas con IVA del modelo y su tipo: el subconjunto de líneas cuyo importe × tipo = IVA de la factura (p. ej.
// Meyer's Sohn GmbH: 1.816,80 con IVA (KZ. 66.2) + 45,00 OHNE MWST). Sin IVA: ninguna línea con IVA
function modelSplit(model: HistoryInvoice) {
  const priced = model.lines.map((l, i) => ({ i, amount: l.quantity * l.unitCost, comment: l.lineType === 'Comment' })).filter(l => !l.comment);
  const vat = r2(model.total - model.net);
  if (Math.abs(vat) < 0.01) return { rate: 0, taxed: new Set<number>() };
  if (priced.length <= 8) {
    for (const rate of RATES) {
      for (let mask = (1 << priced.length) - 1; mask > 0; mask--) {
        const sum = priced.filter((_, k) => mask & (1 << k)).reduce((x, l) => x + l.amount, 0);
        if (Math.abs(sum * rate - vat) <= 0.02) return { rate, taxed: new Set(priced.filter((_, k) => mask & (1 << k)).map(l => l.i)) };
      }
    }
  }
  return { rate: model.net ? Math.round((vat / model.net) * 1000) / 1000 : 0, taxed: new Set(priced.map(l => l.i)) };
}

// Totales: base con IVA + IVA (+ parte exenta) = total, y los tres (o cuatro) importes aparecen en el texto; el tipo
// del modelo primero. Si el modelo no lleva IVA (o el PDF dice que está exento), neto = total = el importe que más se
// repite entre los mayores
// rate: el % de IVA de los grupos de IVA de las líneas (VAT Posting Setup), si se sabe: solo ese (0 = sin IVA)
// Total final rotulado ("Summe 5.234,63 995,69 6.230,32", "Gesamtbetrag …", "Total …"): neto + IVA = total en la misma
// línea, la última del documento (no las "Zwischensumme" de cada página). El IVA puede venir redondeado línea a línea
// (Kaufland Marketplace: 995,69 frente a 994,58 = 19 % del neto), por eso manda sobre la búsqueda base × tipo
export function finalTotals(t: string) {
  // "EURGesamt : 9.580,94 0,00 9.580,94" (Markant, feedback 21.12.2026): la divisa pegada a la etiqueta
  t = t.replace(/\b([A-Z]{3})(Gesamt|Total|Summe)/g, '$1 $2');
  t = swissQuotes(t);
  const AMT = "-?\\d{1,3}(?:[.,'\\u2009 ]?\\d{3})*[.,]\\d{2}";
  const re = new RegExp(`(?<![A-Za-zÄÖÜäöü])(?:Gesamtsumme|Summe|Gesamtbetrag|Gesamt|Rechnungsbetrag|Endbetrag|Total(?: amount| invoice| factura)?|Importe total|Invoice total|Grand total)(?:\\s*\\(?[A-Z]{3}\\)?)?(?:\\s*\\d{1,2}(?:[.,]\\d)?\\s?%)?\\s*:?\\s*(?:EUR|€)?\\s*(${AMT})\\s*(?:EUR|€)?\\s+(${AMT})\\s*(?:EUR|€)?\\s+(${AMT})`, 'gi');
  let last: { net: number; vat: number; total: number } | null = null;
  for (const m of t.matchAll(re)) {
    if (/zwischen|sub/i.test(t.slice(Math.max(0, m.index! - 8), m.index!))) continue;
    const [a, b, c] = [m[1], m[2], m[3]].map(x => amounts(x.replace(/^-/, ''))[0]);
    if (a == null || b == null || c == null || !a) continue;
    if (Math.abs(r2(a + b) - c) <= 0.02 && b < a) last = { net: a, vat: b, total: c };
  }
  return last;
}

// Total rotulado del documento (el último): "Total factura: 235,21", "TOTAL COMPRA € 5.32", "Endbetrag / grand total
// 440,40 EURO", "Total 91.30". No "Zwischensumme" / "Subtotal" ni "Summe Netto" / "Total net"
export function labelledTotal(t: string) {
  t = swissQuotes(t);
  const re = /(?<![A-Za-zÄÖÜäöü])(total factura|total compra|total amount due|amount due|grand total|invoice total|rechnungsbetrag|endbetrag|gesamtbetrag|gesamtsumme|importe total|total a pagar|import per abonar|total)(?!\s*(?:netto|net|neto|exkl|excl|sin iva|ohne))\s*:?\s*(?:EUR|€|GBP|£|CHF|USD|\$)?\s*(-?\s?\d{1,3}(?:[.,']\d{3})*[.,]\d{2})(?![\d.,]?\d)/gi;
  let last: number | null = null;
  for (const m of t.matchAll(re)) {
    if (/zwischen|sub/i.test(t.slice(Math.max(0, m.index! - 8), m.index!))) continue;
    // (abono con el signo separado: "Total EUR - 1.472,80", Stegemann G-GU05170, feedback 21.12.2026)
    const v = amounts(m[2].replace(/^-\s?/, ''))[0];
    if (v) last = v;
  }
  return last;
}

// Importes con coma decimal pegados unos a otros ("589,05[94,0519,00495,000,00495,00 EUR", pie de M+F Spedition):
// se separa tras cada ",dd" seguido de otra cifra. Solo como segundo intento (en "1,234.56" partiría el número)
const unglue = (t: string) => t.replace(/(\d,\d{2})(?=\d)/g, '$1 ');
// prefer: neto ya hallado (con el modelo) que se mantiene si es un candidato sin IVA (applyVatRates no tiene el modelo)
export function totals(t: string, model: HistoryInvoice | undefined, rate?: number, prefer?: number | null): ReturnType<typeof totalsOf> {
  const res = totalsOf(t, model, rate, prefer);
  if (res.net != null) return res;
  const u = unglue(t);
  return u === t ? res : totalsOf(u, model, rate, prefer);
}
function totalsOf(t: string, model: HistoryInvoice | undefined, rate?: number, prefer?: number | null) {
  t = joinSpacedThousands(t);
  // Total final rotulado con neto + IVA = total: manda (si el tipo pedido cuadra con él, con el redondeo por líneas)
  const fin = finalTotals(t);
  if (fin && (rate == null ? true : rate === 0 ? !fin.vat : Math.abs(fin.vat - fin.net * rate) <= Math.max(0.05, fin.vat * 0.01))) {
    return { net: fin.net, vat: fin.vat, total: fin.total, taxable: fin.net, free: 0 };
  }
  // Factura española con retención de IRPF: el total rotulado es base + IVA − retención (feedback
  // 29.12.2026). La factura se registra por base + IVA
  if (/\bI\.?R\.?P\.?F\b/i.test(t) && rate !== 0) {
    const all = new Set(amounts(t)), has = (v: number) => [...all].some(a => Math.abs(a - v) <= 0.011);
    for (const base of [...all].sort((a, b) => b - a)) for (const r of rate ? [rate] : [0.21, 0.1, 0.04]) for (const w of [0.15, 0.07, 0.19]) {
      const vat = r2(base * r), ret = r2(base * w);
      if (base > 0 && has(vat) && has(ret) && has(r2(base + vat - ret))) return { net: base, vat, total: r2(base + vat), taxable: base, free: 0 };
    }
  }
  const list = amounts(t);
  const set = [...new Set(list)].filter(v => v > 0).sort((a, b) => b - a);
  const near = (v: number) => set.find(x => Math.abs(x - v) <= Math.max(0.02, v * 0.0002));
  const split = model ? modelSplit(model) : null;
  // ("MwSt. (0,000%) Steuerschuldumkehr", Microsoft Azure: salía 0,11 + 0,01 de los importes de la tabla de consumo,
  // feedback 22.12.2026)
  const zeroInPdf = /tax ?free|steuerfrei|exent[oa]|reverse charge|steuerschuldumkehr|nicht steuerbar|(?<![\d.,])0[.,]00+ ?%|\b(?:VAT|MwSt|USt|IVA|TVA)\.?\s*:?\s*\(?0(?:[.,]0+)? ?%/i.test(t);
  const taxFree = rate != null ? rate === 0 : split?.rate === 0 || zeroInPdf;
  // Modelo sin IVA y el PDF dice IVA 0 % ("Tax Rate - VAT 0%", Amazon Ads UK): no se prueban otros tipos (con 19 %
  // salían 0,41 + 0,08 = 0,48 de los importes de las campañas)
  const rates = rate != null ? (rate ? [rate] : []) : split?.rate === 0 && zeroInPdf ? [] : [...new Set([...(split?.rate ? [split.rate] : []), ...RATES])];
  // Sin parte exenta primero; luego con una parte exenta que también aparezca ("MwSt frei"). Si el modelo tiene líneas
  // exentas, con parte exenta primero: el Patentanwalt pone "Zwischensumme 190,40" (honorarios + IVA) antes de las tasas
  // "durchlaufender Posten" 250,00 y el total 440,40 (feedback 14.12.2026)
  const pricedModel = model ? model.lines.filter(l => l.lineType !== 'Comment').length : 0;
  const modelFree = !!split && split.rate > 0 && split.taxed.size > 0 && split.taxed.size < pricedModel;
  // Un total muy por debajo del total rotulado es casualidad entre importes pequeños (ticket de Consum de 235,21: salía
  // 0,69 + 0,15 = 0,85 de las líneas, feedback 15.12.2026)
  const lab = labelledTotal(t);
  const tooSmall = (total: number) => lab != null && total < lab * 0.5;
  for (const withFree of modelFree ? [true, false] : [false, true]) {
    for (const r of rates) {
      for (const taxable of set) {
        // (o redondeado a 5 céntimos, como en Suiza: 715,85 × 8,1 % = 57,98 → "MWST 8.10% von 715.85 58.00", Thouvenin)
        const vat = near(r2(taxable * r)) ?? near(r2(Math.round(taxable * r * 20) / 20));
        if (vat == null || vat === taxable) continue;
        if (!withFree) {
          const total = near(r2(taxable + vat));
          if (total != null && total !== vat && !tooSmall(total)) return { net: taxable, vat, total, taxable, free: 0 };
          continue;
        }
        for (const free of set) {
          if (free === taxable || free === vat) continue;
          const total = near(r2(taxable + vat + free));
          if (total != null && total !== taxable && total !== free && !tooSmall(total)) return { net: r2(taxable + free), vat, total, taxable, free };
        }
      }
    }
  }
  if (taxFree && set.length) {
    // Con importes rotulados con € / EUR, solo esos ("in Höhe von 20,00 €"; en la carta de Stadt Karlsruhe el
    // Aktenzeichen "505.51 .374445.0" daba 505,51; feedback 10.12.2026)
    // Con la divisa del documento (Amazon Online UK: importes en GBP y su contravalor en EUR; se tomaba el subtotal en
    // EUR, feedback 14.12.2026)
    const AMT = '(?:\\d{1,3}(?:[.,\']\\d{3})+|\\d+)[.,]\\d{2}';
    const code = detectCurrency(t) || 'EUR';
    const sym = ({ EUR: '€|EUR', GBP: '£|GBP', USD: '\\$|USD', CHF: 'CHF' } as Record<string, string>)[code] || code;
    // (también con el rótulo en medio: "16659,06Gesamtpreis EUR", SEVEROTISK)
    // (también con los importes pegados del pie de M+F: "100,60[0,000,000,00100,60100,60 EUR ]", feedback 15.12.2026)
    const cur = new Set(amounts([...`${t} ${unglue(t)}`.matchAll(new RegExp(`(?:${sym})\\s?-?(${AMT})(?![\\d.,]?\\d)|(?<![\\d.,])(${AMT})\\s?(?:(?:Gesamt\\p{L}*|Total|Summe|Endbetrag)\\s?)?(?:${sym})`, 'gu'))].map(m => m[1] || m[2]).join(' ')));
    const top = (set.some(v => cur.has(v)) ? set.filter(v => cur.has(v)) : set).slice(0, 5);
    // Total rotulado ("Total Amount Due -598.89 GBP", "Endbetrag 440,40"): el último que sea candidato, antes que el que
    // más se repite (Amazon UK: el ajuste 503,27 sale 3 veces)
    const labelled = [...t.matchAll(new RegExp(`(?:total amount due|amount due|grand total|invoice total|total amount|rechnungsbetrag|endbetrag|gesamtbetrag|gesamtsumme|total factura|importe total)\\s*:?\\s*(?:[A-Z]{3}|€|£|\\$)?\\s*-?(${AMT})`, 'gi'))]
      .map(m => amounts(m[1])[0]).filter(v => v != null && top.includes(v)).pop()
      // o con el rótulo detrás ("16659,06Gesamtpreis EUR" antes que el tipo de cambio "24,41 EURCZK", SEVEROTISK)
      ?? [...t.matchAll(new RegExp(`(?<![\\d.,])(${AMT})\\s?(?:Gesamt\\p{L}*|Total|Summe|Endbetrag)\\s?(?:${sym})`, 'gu'))]
        .map(m => amounts(m[1])[0]).filter(v => v != null && top.includes(v)).pop();
    const count = (v: number) => list.filter(x => x === v).length;
    // El importe igual al neto del modelo manda (Transus B.V.: cada mes 205,60; las líneas de 2,55 se repiten 6 veces,
    // precio + importe de 3 fuentes de datos, feedback 10.12.2026)
    // (no en un extracto que trae el saldo de la factura anterior: Swisscard "Saldo letzte Rechnung 10'061.95", feedback
    // 11.12.2026: salía el importe del mes pasado)
    const statement = /saldo letzte rechnung|letzte rechnung|vorsaldo|previous balance|saldo anterior|solde pr[ée]c[ée]dent/i.test(t);
    const want = statement ? 0 : model && model.net > 0 ? model.net : prefer && prefer > 0 ? prefer : 0;
    const same = want ? top.find(v => Math.abs(v - want) <= Math.max(0.02, want * 0.005)) : undefined;
    const best = same ?? labelled ?? top.reduce((a, b) => (count(b) > count(a) ? b : a), top[0]);
    return { net: best, vat: 0, total: best, taxable: 0, free: best };
  }
  // Sin IVA en el PDF y un total rotulado ("Total EUR 1.472,80", Stegemann VG-RG161631, feedback 15.12.2026): ese total
  // como neto (el modelo pone el grupo de IVA)
  if (lab != null && rate == null && !/\d{1,2}(?:[.,]\d+)?\s?%\s*(?:mwst|ust|vat|iva|tva)|(?:mwst|ust|vat|iva|tva)[.:\s-]*(?:\(?\d{1,2}(?:[.,]\d+)?\s?%|betrag|amount|importe)/i.test(t)) return { net: lab, vat: 0, total: lab, taxable: 0, free: lab };
  return { net: null, vat: null, total: null, taxable: null, free: null };
}

// Parecido entre dos textos: palabras en común (Jaccard)
function similarity(a: string, b: string) {
  const words = (t: string) => new Set(norm(t).split(/[^a-z]+/).filter(w => w.length >= 3));
  const A = words(a), B = words(b);
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common / (A.size + B.size - common || 1);
}

// Adapta un texto del modelo (Description 2, Posting Description…) al PDF nuevo: cada referencia del modelo que salía
// en su PDF se busca en el PDF nuevo junto a la misma etiqueta, o con exactamente la misma forma si solo hay una.
// Lo que no estaba en su PDF (textos fijos) se deja igual. ok = false si alguna referencia no se ha encontrado
function adapt(value: string, oldText: string, newText: string) {
  let ok = true;
  const out = value.replace(/[A-Za-z0-9][A-Za-z0-9\-\/.]*\d[A-Za-z0-9\-\/.]*/g, token => {
    const t = token.replace(/[.\/-]+$/, '');
    if (t.length < 5) return token;
    const i = oldText.indexOf(t);
    if (i < 0) return token;
    const found = sameSpot(newText, before(oldText, i), rest => rest.match(shapeOf(t))?.[0] ?? null);
    if (found) return token.replace(t, found);
    const exact = shapeOf(t, true);
    const same = [...new Set(newText.split(/\s+/).map(w => w.replace(/[,;:]+$/, '')).filter(w => exact.test(w)))];
    if (same.length === 1) return token.replace(t, same[0]);
    ok = false;
    return token;
  });
  return { value: out, ok };
}
// La referencia entera del modelo seguida en su PDF tras una etiqueta ("Your reference: MRM-351-2414 /CN2672646"): en
// el PDF nuevo, las mismas palabras tras la misma etiqueta, aunque su forma cambie ("2417-GWM-408 /DC8126110147", un
// aéreo de Fr. Meyer's Sohn Shenzhen; pieza a pieza salía la del modelo, feedback 09.12.2026)
function adaptWhole(value: string, oldText: string, newText: string) {
  const v = value.trim();
  if (!/\d/.test(v) || v.replace(/\s/g, '').length < 8 || !/\s/.test(v)) return null;
  // La "/" entre pedido y contenedor la pone quien registra: en el PDF puede no estar ("GWM-2402-400 CN2670734")
  const pattern = new RegExp(v.replace(/\s+/g, '').split('').map(c => c === '/' ? '\\/?' : c.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join('\\s*'));
  const m = pattern.exec(oldText);
  if (!m || !/:\s*$/.test(oldText.slice(Math.max(0, m.index - 3), m.index))) return null;
  // Nº de piezas con cifras ("/" suelto entre ellas no cuenta); en el PDF nuevo, las piezas seguidas tras la etiqueta
  const refs = (ws: string[]) => ws.filter(w => /\d/.test(w)).length;
  const want = refs(m[0].split(/\s+/));
  const found = sameSpot(newText, before(oldText, m.index), rest => {
    const out: string[] = [];
    for (const w of rest.split(/\s+/)) {
      if (refs(out) === want) break;
      if (/^[\/\-]$/.test(w)) { out.push(w); continue; }
      if (!/\d/.test(w) || !/^[\/\-]?[A-Za-z0-9][A-Za-z0-9\-\/.]*$/.test(w)) break;
      out.push(w);
    }
    while (out.length && /^[\/\-]$/.test(out[out.length - 1])) out.pop();
    return refs(out) === want ? out.join(' ') : null;
  });
  if (!found) return null;
  // Las piezas nuevas en el formato del modelo ("GWM-2402-400 / CN2670734" → "2417-GWM-408 / DC8126110147")
  const pieces = found.split(/[\s\/]+/).filter(w => /\d/.test(w));
  let k = 0;
  const out = v.replace(/[^\s\/]*\d[^\s\/]*/g, () => pieces[k++] ?? '');
  return k === pieces.length && out !== v ? out : null;
}

// Factura de acuerdo: su único artículo está escrito en su PDF (Amazon: "MDF# 99009045")
const ownItem = (h: HistoryInvoice | undefined, text: string) => {
  const ls = (h?.lines || []).filter(l => l.lineType !== 'Comment');
  return ls.length === 1 && ls[0].lineType === 'Item' && /\d{5}/.test(ls[0].number) && token(ls[0].number).test(text) ? ls[0].number : '';
};

// Nº de cuenta + mes (Ausgleichskasse Zug: el PDF solo dice "10.063.179" y se registra "10.063.179_12/26", feedback
// 21.12.2026): si la última factura del proveedor con un sufijo MM/YY de su propio mes (o del anterior) empieza por el
// nº propuesto, se le pone el mismo sufijo con el mes de la factura nueva
export function monthSuffixRule(s: Pick<OcrSuggestion, 'invoiceNo' | 'invoiceDate' | 'source'>, history: Pick<HistoryInvoice, 'vendorInvoiceNumber' | 'invoiceDate'>[], h?: { help: FieldHelp; values: { invoiceNo: string; invoiceDate: string } }) {
  if (!s.invoiceNo || !/^\d{4}-\d\d/.test(s.invoiceDate || '')) return false;
  for (const x of history.slice(0, 3)) {
    const m = /^(.+?)([_ \-])(\d{2})\/(\d{2})$/.exec(x.vendorInvoiceNumber || '');
    if (!m || !/^\d{4}-\d\d/.test(x.invoiceDate || '')) continue;
    const own = +x.invoiceDate.slice(0, 4) * 12 + +x.invoiceDate.slice(5, 7) - 1, suf = (2000 + +m[4]) * 12 + +m[3] - 1;
    const offset = suf - own;
    if (offset !== 0 && offset !== -1) continue;
    if (squash(m[1]) !== squash(s.invoiceNo)) return false;
    const t = +s.invoiceDate.slice(0, 4) * 12 + +s.invoiceDate.slice(5, 7) - 1 + offset;
    s.invoiceNo = `${m[1]}${m[2]}${String(t % 12 + 1).padStart(2, '0')}/${String(Math.floor(t / 12)).slice(2)}`;
    s.source = { ...(s.source || { invoiceDate: 'guess' }), invoiceNo: 'rule' };
    if (h) { h.values.invoiceNo = s.invoiceNo; delete h.help.invoiceNo; }
    return true;
  }
  return false;
}

// Proveedor sin nº de factura en sus documentos, numerado con un texto del PDF y la fecha (Kanton Zürich Steueramt:
// "QVO I_15/07/26", "QVO I_20/08/2026"; salía el Register-Nr., feedback 23.12.2026): si el nº es dudoso y al menos
// 2 de los 10 últimos llevan su propia fecha tras el mismo texto, y ese texto está en el PDF, se hace igual
export function dateNumberRule(s: Pick<OcrSuggestion, 'invoiceNo' | 'invoiceDate' | 'source'>, history: HistoryInvoice[], text: string, h: { help: FieldHelp; values: { invoiceNo: string; invoiceDate: string } }) {
  if (!h.help.invoiceNo || !/^\d{4}-\d\d-\d\d$/.test(s.invoiceDate || '')) return false;
  const prefixOf = (no: string) => no.match(/^(\p{Lu}[\p{L} ]{2,}?)[_ ]\d{2}[/.]\d{2}[/.]\d{2,4}$/u)?.[1].trim() || '';
  const made = history.slice(0, 10).filter(x => prefixOf(x.vendorInvoiceNumber) && numberFromDate(x, s.invoiceDate));
  const x = made.find(a => made.filter(b => prefixOf(b.vendorInvoiceNumber) === prefixOf(a.vendorInvoiceNumber)).length >= 2);
  if (!x || !flat(text).toUpperCase().includes(prefixOf(x.vendorInvoiceNumber).toUpperCase())) return false;
  s.invoiceNo = h.values.invoiceNo = numberFromDate(x, s.invoiceDate);
  s.source = { ...(s.source || { invoiceDate: 'guess' }), invoiceNo: 'rule' };
  delete h.help.invoiceNo;
  return true;
}

// Nº de factura hecho con la fecha (Uber: "UBER_30/10/26", "28092026/6"): la fecha del modelo en su mismo formato,
// cambiada por la nueva; lo que va detrás (el contador del día) no se copia
function numberFromDate(model: HistoryInvoice, iso: string) {
  const [y, m, d] = model.invoiceDate.split('-'), [ny, nm, nd] = iso.split('-');
  if (!y || !ny) return '';
  const formats = [(Y: string, M: string, D: string) => `${D}${M}${Y}`, (Y: string, M: string, D: string) => `${D}/${M}/${Y.slice(2)}`,
    (Y: string, M: string, D: string) => `${D}/${M}/${Y}`, (Y: string, M: string, D: string) => `${D}.${M}.${Y}`,
    (Y: string, M: string, D: string) => `${D}.${M}.${Y.slice(2)}`, (Y: string, M: string, D: string) => `${Y}-${M}-${D}`,
    (Y: string, M: string, D: string) => `${Y}${M}${D}`];
  for (const f of formats) {
    const i = model.vendorInvoiceNumber.indexOf(f(y, m, d));
    if (i >= 0) return model.vendorInvoiceNumber.slice(0, i) + f(ny, nm, nd);
  }
  return '';
}

// noAgreements: sin facturas de acuerdo como modelo (el nº del sitio de su artículo no es un artículo de BC)
// currency: divisa del PDF, si el proveedor tiene facturas en ella (Uber: AED, CHF, EUR): el modelo, de esas
// ocr: texto leído de una imagen con Tesseract; sin fecha con etiqueta, la última del texto (Uber: la del pago)
type ProposeOptions = { noAgreements?: boolean; currency?: string; ocr?: boolean };
export function propose(text: string, history: HistoryInvoice[], examples: Example[], opts: ProposeOptions = {}): OcrSuggestion | null {
  const { noAgreements = false, currency = '', ocr = false } = opts;
  const sameCurrency = history.filter(h => h.currency === currency);
  if (currency && sameCurrency.length) {
    history = sameCurrency;
    examples = examples.filter(e => history.some(h => h.number === e.number));
  }
  if (!history.length) return null;
  const t = flat(text);
  const warnings: string[] = [];
  // Modelo: el PDF anterior más parecido; a igualdad, el más reciente (examples va de más reciente a más antiguo)
  // Antes que eso, la factura cuyo único artículo aparece en el PDF nuevo (Amazon: un artículo por acuerdo, "MDF# 99009045")
  const byItem = history.find(h => ownItem(h, t));
  const scored = examples
    .filter(e => !noAgreements || !ownItem(history.find(h => h.number === e.number), flat(e.text)))
    .map(e => ({ e, s: similarity(t, e.text) }));
  // Un PDF casi sin palabras en común (< 10 %) no es modelo: la más reciente (tickets de Iberia: con 0–2 % salía una
  // factura con IVA 21 SERVICIOS en vez de las de IVA TICKET, feedback 15.12.2026)
  const closest = byItem ? scored.find(x => x.e.number === byItem.number) ?? null
    : scored.reduce<{ e: Example; s: number } | null>((a, b) => (!a || b.s > a.s + 0.02 ? b : a), null);
  // Escaneo: si la última factura del proveedor tampoco tiene texto (otra captura, sin PDF que comparar), un PDF antiguo poco
  // parecido no le gana (Canva: 34 % con una de octubre en AA-00044, y las últimas van en AA-00058; feedback 24.12.2026)
  const newestUnread = ocr && !byItem && !examples.some(e => e.number === history[0].number) && !!closest && closest.s < 0.5;
  const best = closest && !newestUnread && (byItem || closest.s >= 0.1) ? closest : null;
  // Sin PDF parecido, la más reciente (sin facturas de acuerdo si noAgreements: las de un artículo de los ejemplos de acuerdo)
  const agreementItems = new Set(examples.map(e => ownItem(history.find(h => h.number === e.number), flat(e.text))).filter(Boolean));
  const newest = noAgreements ? history.find(h => !h.lines.some(l => agreementItems.has(l.number))) : history[0];
  const model = byItem || (best && history.find(h => h.number === best.e.number)) || newest || history[0];
  const oldText = best && model.number === best.e.number ? flat(best.e.text) : '';

  // Nº de factura y fechas: en el mismo sitio que en el PDF del modelo, si no por las etiquetas habituales
  const generic = guessHeader(t);
  let invoiceNo = '';
  if (oldText && model.vendorInvoiceNumber) {
    const i = oldText.indexOf(model.vendorInvoiceNumber);
    // (no si en su PDF iba tras una etiqueta que no es de nº de factura: "Postfach 102932" se registró como nº)
    if (i >= 0 && !NO_BAD.test(before(oldText, i))) invoiceNo = sameSpot(t, before(oldText, i), rest => rest.match(shapeOf(model.vendorInvoiceNumber))?.[0] ?? null) || '';
    if (i >= 0 && !invoiceNo) invoiceNo = spotByNext(oldText, i, model.vendorInvoiceNumber, t);
  }
  // Estimada o real es la misma fecha de transporte: ETS = ATS, ETD = ATD, ETA = ATA
  const transport = (x: string) => x.replace(/\b[EA]T([SDA])\b/g, 'ET$1');
  const tDates = transport(t), oldDates = transport(oldText);
  const dateAt = (iso: string) => {
    if (!oldText || !iso) return '';
    const d = dates(oldDates).find(x => x.iso === iso);
    return d ? sameSpot(tDates, before(oldDates, d.index), rest => { const m = dates(rest.slice(0, 30))[0]; return m && m.index === 0 ? m.iso : null; }) || dateByNext(oldDates, d, tDates) : '';
  };
  const modelDate = dateAt(model.invoiceDate);
  const invoiceDate = modelDate || generic.invoiceDate || (ocr ? dates(t).pop()?.iso || '' : '');
  const dateSource: FieldSource = modelDate ? 'model' : generic.invoiceDate && generic.dateSpecific ? 'label' : 'guess';
  // Vencimiento solo si el PDF del modelo lo traía; si no, BC lo calcula con los términos de pago
  // Si en el modelo el vencimiento era la fecha de factura (M+F a Craze UK, siempre), igual en la nueva
  // Sin sitio en el modelo: un vencimiento rotulado en el PDF ("Vencimientos: 02/12/26", Telefónica "Mandaremos el
  // recibo … a partir del 13 de Diciembre de 2026", feedback 11.12.2026) antes que la regla vencimiento = fecha factura
  const labelledDue = dueDateLabel(t, invoiceDate);
  const dueDate = dateAt(model.dueDate) || labelledDue || (model.dueDate && model.dueDate === model.invoiceDate ? invoiceDate : '');
  // Fecha de registro: la del sitio del PDF donde estaba la del modelo (p. ej. Meyer's Sohn GmbH: ETS/ATS), si no la
  // fecha de factura
  const postingDate = (model.postingDate !== model.invoiceDate && dateAt(model.postingDate)) || invoiceDate;

  const { net, vat, total, taxable, free } = totals(t, model);
  if (net == null) warnings.push('No totals found in the PDF: enter the amounts.');
  // Líneas del modelo: la base con IVA se reparte entre sus líneas con IVA y la parte exenta entre las exentas, en la
  // misma proporción que en el modelo; si el modelo no las distingue, el neto entre todas
  const lines = model.lines.map(l => ({ ...l }));
  const idx = lines.map((l, i) => i).filter(i => lines[i].lineType !== 'Comment');
  const share = (group: number[], amount: number) => {
    const sum = group.reduce((a, i) => a + lines[i].quantity * lines[i].unitCost, 0);
    let rest = amount;
    group.forEach((i, k) => {
      const l = lines[i];
      const part = k === group.length - 1 ? r2(rest) : r2(sum ? amount * (l.quantity * l.unitCost) / sum : amount / group.length);
      rest -= part;
      l.unitCost = r2(part / (l.quantity || 1));
    });
  };
  if (net == null) idx.forEach(i => { lines[i].unitCost = 0; });
  else {
    const { taxed } = modelSplit(model);
    const withVat = idx.filter(i => taxed.has(i)), noVat = idx.filter(i => !taxed.has(i));
    if (withVat.length && noVat.length && taxable != null && free != null) {
      share(withVat, taxable);
      share(noVat, free);
      // Sin parte exenta en el PDF: las líneas exentas del modelo quedarían a 0 y se quitan (ETL, Patentanwalt sin tasas;
      // el usuario las borraba, feedback 15.12.2026)
      if (free === 0) {
        const drop = new Set(noVat);
        lines.splice(0, lines.length, ...lines.filter((_, i) => !drop.has(i)));
        warnings.push('The model has a line without VAT that this PDF does not have: left out.');
      }
    } else {
      share(idx, net);
      if (free && !noVat.length && vat) warnings.push(`The PDF has a part without VAT (${free}) that the model does not have: check the lines.`);
    }
  }

  // Artículo que estaba en el PDF del modelo (Amazon: el artículo es el nº de acuerdo, "MDF# 99009045: … Accrual
  // (Damage Allowance)"): el del mismo sitio en el PDF nuevo; processPdf comprueba que exista en BC. Solo con una
  // línea, para no cruzar artículos
  let itemFromPdf: OcrSuggestion['itemFromPdf'];
  if (oldText && idx.length === 1 && lines[idx[0]].lineType === 'Item') {
    const l = lines[idx[0]];
    const m = token(l.number).exec(oldText);
    const found = m && sameSpot(t, before(oldText, m.index), rest => rest.match(shapeOf(l.number))?.[0] ?? null);
    if (found && found !== l.number) {
      itemFromPdf = { number: found, model: l.number, modelDescription: l.description };
      l.number = found;
    } else if (m && !found && !byItem && !noAgreements) {
      // Factura de acuerdo como modelo, pero el PDF nuevo no trae ni su acuerdo ni otro en su sitio: no es de acuerdo
      return propose(text, history, examples, { ...opts, noAgreements: true });
    }
  }

  // Referencias de las descripciones; la Posting Description por defecto de BC ("Invoice 10044") no se copia
  let refsOk = true;
  const fix = (v: string) => {
    if (!oldText) return v;
    const whole = adaptWhole(v, oldText, t);
    if (whole) return whole;
    const r = adapt(v, oldText, t); refsOk &&= r.ok; return r.value;
  };
  for (const l of lines) { l.description = fix(l.description); l.description2 = fix(l.description2); }
  const postingDescription = /^(Invoice|Rechnung|Factura|Facture|Credit Memo|Gutschrift)\s+\S+$/i.test(model.postingDescription) ? '' : fix(model.postingDescription);
  if (!refsOk) warnings.push('Some Description 2 / Posting Description references are not in the PDF: check them.');
  if (!oldText && model.lines.some(l => /\d{3,}/.test(l.description2)) ) warnings.push('The model invoice has no PDF attached: check the Description 2 / Posting Description references.');

  const creditNote = isCreditNote(t);
  const fromDate = !invoiceNo && !generic.invoiceNo && invoiceDate ? numberFromDate(model, invoiceDate) : '';
  let docNo = invoiceNo || generic.invoiceNo || fromDate;
  const noSource: FieldSource = invoiceNo ? 'model' : generic.invoiceNo ? 'label' : fromDate ? 'rule' : 'guess';
  // Abono: el nº lleva a menudo un sufijo que la forma del nº de las facturas no recoge ("400209-1020.S")
  if (creditNote && docNo) {
    const m = t.match(new RegExp(`${docNo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([.\\-/][A-Z0-9]{1,4})(?![A-Z0-9])`, 'i'));
    if (m) docNo += m[1];
  }
  return {
    documentType: creditNote ? 'credit_note' : 'invoice',
    invoiceNo: docNo, invoiceDate, postingDate, dueDate, postingDescription,
    currency: model.currency, net, vat, total, lines, itemFromPdf, source: { invoiceNo: noSource, invoiceDate: dateSource },
    ...(best && oldText ? { modelSimilarity: best.s } : {}),
    comment: [`Model: invoice ${model.number} (${model.postingDate})${best && oldText ? `, the closest to the PDF (${Math.round(best.s * 100)} %)` : ', the most recent'}.`, ...warnings].join(' · '),
  };
}

// ---------- Tickets (Craze Iberia: VE-00078 Expenses Credit Card (Tickets)) ----------
// Proveedor común de los tickets de cada empresa: se propone cuando el emisor no se reconoce (feedback 10.12.2026,
// Ramon: casi todos los tickets de Iberia van ahí salvo los de proveedores propios: Viena, El Corte Inglés, Sushi21…)
const TICKETS_VENDOR: Record<string, string> = { 'Craze Iberia SL': 'VE-00078' };
const TICKETS_MIN_INVOICES = 3;
const LEGAL_END = /\s(?:S\.?L\.?U?|S\.?A\.?U?|S\.?C\.?P\.?|GmbH|AG|KG|Ltd\.?|SARL|S\.?r\.?l\.?|B\.?V\.?|Inc\.?)\.?$/i;
const STREET = /\b(carrer|calle|c\/|avda|avinguda|avenida|plaza|pla[çc]a|passeig|paseo|ronda|strasse|straße|str\.|gasse|weg|platz|rue|road|street|via|cam[ií])\b/i;
// (también el adquirente del datáfono, "COMERCIA GLOBAL PAYMENT" encabeza el recibo de la tarjeta, feedback 17.12.2026)
const NOT_MERCHANT = /(factura|ticket|rechnung|receipt|cardholder|buchung|simplificada|original|recibo|quittung|beleg|invoice|gracias|danke|thank|www\.|@|craze|global\s*pa|comercia\b|redsys|getnet|worldline|paycomet)/i;
// Comercio del ticket: la primera línea de las de arriba que parece un nombre (sin cifras, ni calle, ni "Factura"), sin
// NIF ni forma jurídica ("MEGAMI CREU ALTA SL NIF.B93806446" → "MEGAMI CREU ALTA"; "Gasthof zum Falken")
export function ticketMerchant(text: string) {
  for (const raw of text.split('\n').slice(0, 25)) {
    let l = raw.replace(/\b(?:N\.?I\.?F|C\.?I\.?F|UID|MWST|VAT|USt-?IdNr)[\s.:-]*[A-Z0-9][A-Z0-9.\- ]{5,}/gi, ' ')
      .replace(/[*‘’'"“”|_<>»«=~;]+/g, ' ').replace(/\s+/g, ' ').trim();
    // Sucursal o franquiciado detrás de un guion: "ENRIQUE TOMAS - E TAHIR" → ENRIQUE TOMAS (feedback 23.12.2026)
    l = l.replace(/^(\p{L}[^-–]{4,}?)\s+[-–]\s.*$/u, '$1');
    l = l.replace(LEGAL_END, '').replace(/[,.\s-]+$/, '').replace(/^[^\p{L}\d]+|[^\p{L}\d.)]+$/gu, '').trim();
    if (!l || /\d/.test(l) || STREET.test(l) || NOT_MERCHANT.test(l)) continue;
    // Ruido de Tesseract en logotipos ("<~ONKOTg," sobre MEGAMI): palabras con mayúsculas y minúsculas mezcladas sin forma
    // de palabra (ni MAYÚSCULAS, ni Capitalizada, ni minúsculas)
    if (l.split(/[\s\-‐’']+/).some(w => { const x = w.replace(/[^\p{L}]/gu, ''); return x.length >= 2 && !/^(\p{Lu}+|\p{Lu}\p{Ll}+|\p{Ll}+)$/u.test(x); })) continue;
    const letters = (l.match(/\p{L}/gu) || []).length;
    if (letters < l.replace(/\s/g, '').length * 0.85 || !l.split(' ').some(w => /^\p{L}{4,}$/u.test(w))) continue;
    return l;
  }
  return '';
}
// Código postal: 4–5 cifras al principio de una línea (tras "CH -", "D-"…) seguidas del nombre de la ciudad
const isPostcode = (no: string, text: string) => /^\d{4,5}$/.test(no)
  && new RegExp(`(?:^|\\n)[^\\n\\d]{0,6}${no}\\s+\\p{Lu}`, 'u').test(text);
// Abonos de DB Fernverkehr ("Rechnung … Version 2" con la Stornierung): Vendor Credit Memo No. = la Auftragsnummer, no
// el Rechnungsnummer de la factura que anula (regla del usuario 10.12.2026, como CRZ-PC26-00784)
function dbCreditRules(s: OcrSuggestion, text: string, vendorName: string, h: { help: FieldHelp; values: { invoiceNo: string; invoiceDate: string } }) {
  if (!/\bDB\b.*fernverkehr|deutsche bahn/i.test(vendorName) || s.documentType !== 'credit_note') return;
  const m = text.match(/Auftragsnummer\s*:?\s*(\d{6,})/i);
  if (!m) return;
  s.invoiceNo = h.values.invoiceNo = m[1];
  s.source = { ...(s.source || { invoiceDate: 'guess' }), invoiceNo: 'rule' };
  delete h.help.invoiceNo;
}
// Tickets en el proveedor común: Posting Description "<COMERCIO>_dd/mm/aa", como se registran; nº = el del ticket, o
// ese mismo texto si no tiene (el del modelo hecho con su fecha, "LA CABRERA_30/11/26", o uno dudoso que no es un nº:
// "2.5d1"). Una Trx. Seq-Cnt o un nº de ticket solo de cifras se deja (dos recibos del mismo comercio y día)
function ticketRules(s: OcrSuggestion, text: string, vendorName: string, h: { help: FieldHelp; values: { invoiceNo: string; invoiceDate: string } }) {
  if (!/\(tickets\)/i.test(vendorName) || !s.invoiceDate) return;
  const merchant = ticketMerchant(text);
  if (!merchant) return;
  const [y, m, d] = s.invoiceDate.split('-');
  const label = `${merchant}_${d}/${m}/${y.slice(2)}`;
  s.postingDescription = label;
  const fromModel = /_\d{2}\/\d{2}\/\d{2}\.?$/.test(s.invoiceNo);
  // Dudoso = la app no está segura, no tiene forma de nº ("2.5d1", ruido de Tesseract) o es un código postal ("08208
  // SABADELL", "CH - 8500 Frauenfeld"): entonces <COMERCIO>_dd/mm/aa (feedback 10.12.2026, regla del usuario)
  const doubtful = !!h.help.invoiceNo || !/^[A-Z]{0,4}(?:[-\/ ]|\/ )?\d[\d\-\/]*$/i.test(s.invoiceNo) || isPostcode(s.invoiceNo, text);
  if (!s.invoiceNo || fromModel || doubtful) {
    s.invoiceNo = h.values.invoiceNo = label;
    s.source = { ...(s.source || { invoiceDate: 'guess' }), invoiceNo: 'rule' };
    delete h.help.invoiceNo;
  }
}

// Ticket sin desglose de IVA legible (Consum: el pie con Base / IVA / Quota cortado en el escaneo): el total rotulado
// ("Total factura: 235,21") en una línea con el grupo de IVA sin IVA más usado del proveedor (IVA TICKET), como se
// registran (feedback 15.12.2026)
function ticketTotalRule(s: OcrSuggestion, text: string, vendorName: string, history: HistoryInvoice[], rates: Record<string, number>, warnings: string[]) {
  if (!/\(tickets\)/i.test(vendorName)) return;
  const lab = labelledTotal(flat(text));
  const first = s.lines.find(l => l.lineType !== 'Comment');
  // (también si la línea lleva un grupo con IVA y el PDF no da IVA: BC sumaría el 21 % al total)
  const vatless = !!first && (rates[first.taxCode] || 0) > 0 && !s.vat;
  if (!lab || (s.total != null && s.total >= lab * 0.5 && !vatless)) return;
  const count = new Map<string, number>();
  for (const h of history) for (const l of h.lines) if (l.taxCode && rates[l.taxCode] === 0) count.set(l.taxCode, (count.get(l.taxCode) || 0) + 1);
  const code = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const line = s.lines.find(l => l.lineType !== 'Comment');
  if (!code || !line) return;
  s.lines = [{ ...line, quantity: 1, unitCost: lab, taxCode: code }];
  s.net = lab; s.vat = 0; s.total = lab;
  warnings.push(`No VAT breakdown read in the ticket: proposed its total (${lab}) with ${code}.`);
}

// OCR (Tesseract) confunde letras y cifras: "1626/3676469" es "1G2G/3676469" en los tickets de Viena, cuyos nº son
// siempre "1G2G/3668060". Si cambiando solo esas confusiones el nº toma la forma exacta (letra/cifra en cada puesto)
// de al menos 2 nº anteriores del proveedor, se corrige (feedback 17.12.2026)
const TO_LETTER: Record<string, string> = { '0': 'O', '1': 'I', '2': 'Z', '5': 'S', '6': 'G', '8': 'B' };
const TO_DIGIT: Record<string, string> = { O: '0', D: '0', Q: '0', I: '1', L: '1', Z: '2', S: '5', G: '6', B: '8' };
export function ocrFitShape(no: string, previous: string[]) {
  const cls = (c: string) => /\d/.test(c) ? 'd' : /[A-Za-z]/.test(c) ? 'L' : c;
  const shapes = new Map<string, string[]>();
  for (const p of previous.filter(Boolean)) { const k = [...p].map(cls).join(''); shapes.set(k, [...(shapes.get(k) || []), p]); }
  if ((shapes.get([...no].map(cls).join(''))?.length || 0) >= 2) return no;
  for (const [shape, list] of shapes) {
    if (list.length < 2 || shape.length !== no.length) continue;
    let out = '', ok = true;
    for (let i = 0; i < no.length && ok; i++) {
      const c = no[i], want = shape[i];
      if (cls(c) === want) { out += c; continue; }
      const fix = want === 'L' ? TO_LETTER[c] : want === 'd' ? TO_DIGIT[c.toUpperCase()] : undefined;
      if (fix) out += fix; else ok = false;
    }
    // Y lo corregido coincide con las letras que usa el proveedor en ese puesto ("1G2G": G y no otra)
    if (ok && [...out].every((c, i) => shape[i] !== 'L' || list.some(p => p[i].toUpperCase() === c.toUpperCase()))) return out;
  }
  return no;
}

// Grupo IVA TICKET (Iberia, 0 %): el IVA del ticket no se deduce y va dentro del importe, así que la línea lleva el total
// con IVA, no la base (Viena: "10 % 85,55 8,55 94,10" se registra por 94,10; feedback 17.12.2026)
// (el total rotulado si es mayor: con varios tipos de IVA el par base × tipo hallado es solo uno de ellos, El Corte Inglés
// "(B) IMP 10,00% 8,25 0,82 9,07" de un "TOTAL COMPRA € 13,67")
function ticketVatRule(s: OcrSuggestion, text: string) {
  const lines = s.lines.filter(l => l.lineType !== 'Comment');
  if (!lines.length || !lines.every(l => /ticket/i.test(l.taxCode || '')) || s.total == null || s.net == null || !(s.total > s.net) || s.net <= 0) return;
  const lab = labelledTotal(flat(text));
  if (lab && lab > s.total) s.total = lab;
  const k = s.total / s.net;
  let left = s.total;
  lines.forEach((l, i) => {
    const amount = i === lines.length - 1 ? Math.round(left * 100) / 100 : Math.round(l.quantity * l.unitCost * k * 100) / 100;
    left -= amount;
    l.unitCost = Math.round(amount / (l.quantity || 1) * 100) / 100;
  });
  s.net = s.total; s.vat = 0;
}

// METRO International AG (MIAG): el aviso "Remittance advice" es la factura de su comisión, no del cobro. El importe es el de
// su propia línea del resumen ("METRO International AG -15.87"), no el de los clientes ("SPAR-ZENTRALEN 1,587.27", que se
// proponía; feedback 24.12.2026). Comprobado en 13 facturas registradas; sin esa línea (06987) sigue el modelo
export function metroRules(s: OcrSuggestion, text: string, vendorName: string) {
  if (!/metro international/i.test(vendorName)) return;
  const m = text.match(/^\s*METRO International AG\s+(-?)([\d,]+\.\d{2})\s*$/m);
  const line = s.lines.find(l => l.lineType !== 'Comment');
  if (!m || !line) return;
  const fee = parseFloat(m[2].replace(/,/g, ''));
  s.lines = [{ ...line, quantity: 1, unitCost: fee }];
  s.net = s.total = fee; s.vat = 0;
}

// Billetes de Lufthansa / Swiss: fecha de registro = la del último vuelo (la fecha justo antes de "Date / Datum"; la del modelo cogía
// el primero), como en todos los registrados; y el transporte internacional exento (§ 26 (3) UStG) va en EXENTO donde
// existe ese grupo (Iberia), no en IVA 21 SERVICIOS (feedback 23–24.12.2026)
const AIR_MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
export function airTicketRules(s: OcrSuggestion, text: string, vendorName: string, rates: Record<string, number>) {
  if (!/lufthansa|swiss inter/i.test(vendorName)) return;
  const flights = [...text.matchAll(/\b(\d{2})([A-Z]{3})(\d{2})\s+Date ?\/ ?Datum\b/g)].filter(m => AIR_MONTHS.includes(m[2]))
    .map(m => `20${m[3]}-${String(AIR_MONTHS.indexOf(m[2]) + 1).padStart(2, '0')}-${m[1]}`).sort();
  if (flights.length) s.postingDate = flights[flights.length - 1];
  if (rates.EXENTO === 0 && /GRENZUEBERSCHREITENDE BEFOERDERUNG[\s\S]{0,80}26 ?\(3\)/i.test(text)) {
    for (const l of s.lines) if (l.lineType !== 'Comment') l.taxCode = 'EXENTO';
  }
}

// Fecha de una Spesenabrechnung: la de su entrega, como se registran las del empleado (fecha de factura = registro =
// vencimiento = el día que llega, no la del último gasto; feedback de Ramon 22.12.2026, "DEZEMBER 2026" enviada el
// 22.12 con gastos hasta el 18.12): la fecha del nombre del archivo ("22122026_… Spesenabrechnung.pdf"), si no hoy; nunca
// antes de la última fila. La fecha de aprobación no cuenta (una aprobada el 21.12 se registró el 24.12)
export function expenseReportDate(fileName: string, lastDate: string, today = new Date().toISOString().slice(0, 10)) {
  const valid = (y: number, m: number, d: number) => {
    if (y < 100) y += 2000;
    const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const t = Date.parse(iso);
    return m >= 1 && m <= 12 && d >= 1 && d <= 31 && !isNaN(t) && new Date(t).getUTCDate() === d
      && Math.abs(t - Date.parse(today)) <= 120 * 86400000 ? iso : '';
  };
  const base = fileName.replace(/^.*[\/]/, '');
  const dmy = base.match(/(?<!\d)(\d{2})(\d{2})(20\d{2})(?!\d)/);
  const ymd = base.match(/(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/);
  const date = (dmy && valid(+dmy[3], +dmy[2], +dmy[1])) || (ymd && valid(+ymd[1], +ymd[2], +ymd[3])) || today;
  return lastDate && date < lastDate ? lastDate : date;
}

function expenseRuleFields(s: OcrSuggestion, h: { help: FieldHelp; values: { invoiceNo: string; invoiceDate: string } }, fileName: string) {
  // (los valores de la regla se guardaron antes de que fieldHelpFor los sustituyera)
  const r = s as OcrSuggestion & { expense?: { invoiceNo: string; invoiceDate: string } };
  if (!r.expense) return;
  if (r.expense.invoiceNo) { s.invoiceNo = h.values.invoiceNo = r.expense.invoiceNo; delete h.help.invoiceNo; }
  r.expense.invoiceDate = expenseReportDate(fileName, r.expense.invoiceDate);
  s.invoiceDate = s.postingDate = s.dueDate = h.values.invoiceDate = r.expense.invoiceDate; delete h.help.invoiceDate;
  s.source = { invoiceNo: r.expense.invoiceNo ? 'rule' : s.source?.invoiceNo || 'guess', invoiceDate: r.expense.invoiceDate ? 'rule' : s.source?.invoiceDate || 'guess' };
  delete r.expense;
}

// Recibos de Uber (capturas sin nº de factura): la fecha y hora del pago ("Zahlungen … 20.10.26 18:29") es la fecha
// de documento, de registro y de vencimiento, y también el Vendor Invoice No. (lo único que identifica el recibo); sin
// IVA (OHNE MWST)
function uberRules(s: OcrSuggestion, text: string, vendorName: string) {
  if (!/\buber\b/i.test(vendorName)) return;
  const pay = Math.max(0, text.search(/Zahlungen|Payments|Pagos/i));
  const m = text.slice(pay).match(/(?<![\d.\/])(\d{1,2}[./]\d{1,2}[./]\d{2,4})\s+(\d{1,2}:\d{2})/);
  const iso = m ? parseDate(m[1]) : '';
  if (iso) {
    s.invoiceDate = s.postingDate = s.dueDate = iso;
    s.invoiceNo = `${m![1]} ${m![2]}`;
    s.source = { invoiceNo: 'rule', invoiceDate: 'rule' };
  }
  for (const l of s.lines) if (l.lineType !== 'Comment') l.taxCode = 'OHNE MWST';
}

// Recibos de préstamo de Sparkasse ("Rechnung Darl.-Leistung 6138949455 Für 01.11.2026 - 30.11.2026 … Tilgung 2.066,30
// Zinsen 460,37 … UST: 87,47"): el PDF se parece al de cualquier otro préstamo, así que no se copia el modelo:
// - Vendor Invoice No. = "<nº préstamo>_<MM>/<AA>" del final del periodo (6138949455_11/26)
// - Tilgung → cuenta del préstamo (la de sus recibos anteriores: 3150 06 para 6138949455), OHNE MWST; sin Tilgung, sin línea
// - Zinsen → artículo de intereses del historial (AA-00104 FINANCIAL - Bank Loan Interest) con su grupo de IVA
const LOAN_PRINCIPAL = /^(spk\s+)?darlehen\b/i;
async function sparkasseLoanRules(ctx: BcContext, s: OcrSuggestion, text: string, vendorName: string, history: HistoryInvoice[], warnings: string[]) {
  if (!/sparkasse/i.test(vendorName)) return;
  const t = text.replace(/\s+/g, ' ');
  const loan = t.match(/Darl\.?\s*-?\s*Leistung\s+(\d{8,12})/i)?.[1];
  if (!loan) return;
  const amountAfter = (label: string) => {
    const m = t.match(new RegExp(`\\b${label}\\b:?\\s*(-?[\\d.]+,\\d{2})`, 'i'));
    return m ? r2(parseFloat(m[1].replace(/\./g, '').replace(',', '.'))) : 0;
  };
  const principal = amountAfter('Tilgung'), interest = amountAfter('Zinsen'), vat = amountAfter('UST');
  const end = t.match(/F\s*ü\s*r\s+\d{1,2}\.\d{1,2}\.\d{4}\s*-\s*(\d{1,2})\.(\d{1,2})\.(\d{4})/i);
  const [mm, yy] = end ? [end[2].padStart(2, '0'), end[3].slice(2)] : [s.invoiceDate.slice(5, 7), s.invoiceDate.slice(2, 4)];
  if (mm && yy) { s.invoiceNo = `${loan}_${mm}/${yy}`; s.source = { invoiceNo: 'rule', invoiceDate: s.source?.invoiceDate || 'guess' }; }

  const all = history.flatMap(h => h.lines);
  const interestLine = all.find(l => l.lineType === 'Item' && /loan interest|zins/i.test(l.description))
    || s.lines.find(l => l.lineType === 'Item' && /interest|zins/i.test(l.description));
  // Cuenta del préstamo: líneas de cuenta con su nº en la descripción, en el historial o en todas las facturas registradas
  let account = all.find(l => l.lineType === 'Account' && l.description.includes(loan));
  if (!account && principal) {
    const found = await bcFetchAll(odataUrl(`${ctx.customApiBase}/purchInvLines`, {
      $filter: `contains(description,'${loan}')`, $select: 'documentNo,lineNo,type,no,description,description2,quantity,directUnitCost,vatProdPostingGroup',
    }), ctx.token).catch(() => [] as any[]);
    account = found.map(toLine).filter((l: OcrLine) => l.lineType === 'Account').pop();
  }
  const lines: OcrLine[] = [];
  if (principal) {
    const tpl = account || all.find(l => l.lineType === 'Account' && LOAN_PRINCIPAL.test(l.description));
    lines.push({ lineType: 'Account', number: account?.number || '', description: `Spk Darlehen Nr. ${loan}`, description2: '', quantity: 1, unitCost: principal, taxCode: tpl?.taxCode || 'OHNE MWST' });
    if (!account) warnings.push(`Loan ${loan}: no earlier repayment (Tilgung) booked for this loan, choose its G/L account (3150 xx).`);
  }
  if (interest) {
    lines.push({ lineType: 'Item', number: interestLine?.number || 'AA-00104', description: interestLine?.description || 'FINANCIAL - Bank Loan Interest', description2: '', quantity: 1, unitCost: interest, taxCode: interestLine?.taxCode || '19% SERVICES' });
  }
  if (!lines.length) return;
  s.lines = lines;
  s.net = r2(principal + interest); s.vat = vat; s.total = r2(principal + interest + vat);
  s.comment = `Sparkasse loan ${loan}: ${principal ? `repayment ${principal.toFixed(2)} + ` : 'no repayment, '}interest ${interest.toFixed(2)} (rule for "Darl.-Leistung" statements).`;
}

// % de IVA de cada VAT Prod. Posting Group con el VAT Bus. Posting Group de la factura (VAT Posting Setup): el IVA que
// cobra el proveedor; inversión del sujeto pasivo = 0. Sin la combinación (o Full VAT…), no se sabe
async function vatRates(ctx: BcContext, vendorNo: string, busGroup?: string) {
  const [setup, bus] = await Promise.all([
    cached(`ocr:vatsetup:${ctx.companyName}`, 6 * HOUR, async () =>
      (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/VAT_Posting_Setup_Excel`, {
        $select: 'VAT_Bus_Posting_Group,VAT_Prod_Posting_Group,VAT_Percent,VAT_Calculation_Type',
      }), ctx.token)).map((r: any) => {
        const calc = String(r.VAT_Calculation_Type || '').replace(/_x0020_/g, ' ');
        return { bus: String(r.VAT_Bus_Posting_Group || ''), prod: String(r.VAT_Prod_Posting_Group || ''), pct: calc === 'Normal VAT' ? Number(r.VAT_Percent) || 0 : calc === 'Reverse Charge VAT' ? 0 : null };
      })),
    busGroup?.trim() ? Promise.resolve(busGroup.trim()) : bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Vendor_Card_Excel`, {
      $filter: `No eq '${q(vendorNo)}'`, $select: 'No,VAT_Bus_Posting_Group',
    }), ctx.token).then(r => String(r[0]?.VAT_Bus_Posting_Group || '')).catch(() => ''),
  ]);
  const rates: Record<string, number> = {};
  for (const r of setup) if (r.bus === bus && r.pct != null) rates[r.prod] = r.pct;
  return rates;
}

// Importes con el % de IVA de los grupos de las líneas (OHNE MWST = 0 %: el total del PDF es el neto). Solo si todas las
// líneas tienen el mismo %; las líneas se reparten el neto nuevo en su proporción
function applyVatRates(s: OcrSuggestion, text: string, rates: Record<string, number>) {
  const ls = s.lines.filter(l => l.lineType !== 'Comment');
  const pcts = [...new Set(ls.map(l => rates[l.taxCode]))];
  if (!ls.length || pcts.length !== 1 || pcts[0] == null) return;
  if (ls.every(l => /ticket/i.test(l.taxCode || ''))) {
    // "Base: 52,73 € Cuota: 5,27 €" con el total mal leído por el OCR (restaurante Bocagrande: "Total: 57,13 €" y "Total:
    // 5,27€"): el total es base + cuota cuando la cuota cuadra con un tipo de IVA (feedback 17.12.2026)
    const pairs = [...flat(text).matchAll(/Base\s*:?\s*\|?\s*(\d{1,3}(?:[.,]\d{3})*[.,]\d{2})\s*€?[^\d]{0,20}?(?:[CcFfQq]uota|Cuo?ta|IVA)\s*:?\s*(\d{1,3}(?:[.,]\d{3})*[.,]\d{2})/gi)]
      .map(m => [amounts(m[1])[0], amounts(m[2])[0]]).filter(([b, q]) => b > 0 && RATES.some(r => Math.abs(b * r - q) <= 0.02));
    if (pairs.length) {
      const base = r2(pairs.reduce((a, [b]) => a + b, 0)), tot = r2(pairs.reduce((a, [b, q]) => a + b + q, 0));
      if (s.total == null || tot > s.total) { s.net = base; s.total = tot; }
    }
    if (s.total != null && s.net != null && s.total > s.net) return ticketVatRule(s, text);
  }
  // Inversión del sujeto pasivo (19% SERVICES con UE = 0 % en BC) y el PDF cobra IVA (Mailchimp: 55,51 + 19 % OSS =
  // 66,06; "Cambio de 71,40" en USD): se queda la base del PDF, no el importe más alto
  if (pcts[0] === 0 && s.vat && ls.every(l => /^[1-9]\d*(?:[.,]\d+)?\s?%/.test(l.taxCode))) return;
  // (el neto ya hallado solo se mantiene si el PDF no lleva IVA; con IVA y OHNE MWST el importe es el bruto: la
  // Belastungsanzeige de EDEKA 350,23 + 66,54 se registra por 416,77, feedback 23.12.2026. En I81 de Group AG, inversión
  // del sujeto pasivo, sigue el neto)
  let r = totals(flat(text), undefined, pcts[0] / 100, s.vat && ls.every(l => /^ohne mwst$/i.test(l.taxCode)) ? s.total : s.net);
  // El PDF no lleva IVA (solo un total rotulado) y el grupo del modelo sí: las líneas van al grupo al 0 % (Stegemann
  // G-GU05170, abono sin IVA con el modelo en 19% SERVICES; se envió OHNE MWST, feedback 21.12.2026)
  if (r.net == null && pcts[0] > 0) {
    const zero = rates['OHNE MWST'] === 0 ? 'OHNE MWST' : Object.keys(rates).find(k => rates[k] === 0);
    const z = totals(flat(text), undefined);
    if (zero && z.net != null && !z.vat && z.net === z.total) {
      ls.forEach(l => { l.taxCode = zero; });
      s.comment = `${s.comment ? `${s.comment} · ` : ''}No VAT in the PDF: VAT group ${zero}.`;
      r = z;
    }
  }
  if (r.net == null || (r.net === s.net && r.vat === s.vat)) return;
  const sum = ls.reduce((a, l) => a + l.quantity * l.unitCost, 0);
  let rest = r.net;
  ls.forEach((l, k) => {
    const part = k === ls.length - 1 ? r2(rest) : r2(sum ? r.net! * (l.quantity * l.unitCost) / sum : r.net! / ls.length);
    rest -= part;
    l.unitCost = r2(part / (l.quantity || 1));
  });
  s.net = r.net; s.vat = r.vat; s.total = r.total;
}

// IVA extranjero (empresa alemana, con OHNE MWST): el PDF cobra un % que no es alemán (WIRmachenDRUCK con entrega en
// Praga: "zzgl. 21 % MwSt.") → no se deduce: una sola línea por el bruto con OHNE MWST, como se registran
function foreignVatRules(s: OcrSuggestion, text: string, rates: Record<string, number>, warnings: string[]) {
  if (!('OHNE MWST' in rates)) return;
  const t = flat(text);
  // Los % alemanes, aunque el grupo del proveedor los tenga a 0 (UE: inversión del sujeto pasivo, Mailchimp OSS 19 %)
  const domestic = new Set([19, 7, ...Object.values(rates).filter(r => r > 0)]);
  for (const r of RATES) {
    const pct = Math.round(r * 1000) / 10;
    if (domestic.has(pct) || !new RegExp(`(?<![\\d.,])${String(pct).replace('.', '[.,]')}\\s?%`).test(t)) continue;
    const x = totals(t, undefined, r);
    if (x.net == null || !x.vat || !x.total) continue;
    // Solo si ningún % alemán cuadra con los importes
    if ([...domestic].some(d => { const y = totals(t, undefined, d / 100); return y.net != null && !!y.vat; })) return;
    const ls = s.lines.filter(l => l.lineType !== 'Comment');
    if (!ls.length) return;
    // Parte sin IVA aparte (Motel One Wien: "Ortstaxe 0% 2.30" + Logis 89,00 = "Total 91.30"): el total rotulado si la
    // diferencia es otro importe del PDF (feedback 11.12.2026)
    const all = amounts(t);
    const lab = [...t.matchAll(/(?<![A-Za-z])(?:Total|Gesamtbetrag|Rechnungsbetrag|Endbetrag|Summe|Importe total)\s*:?\s*(?:EUR|€)?\s*(\d{1,3}(?:[.,']\d{3})*[.,]\d{2})/gi)]
      .filter(m => !/zwischen|sub/i.test(t.slice(Math.max(0, m.index! - 8), m.index!))).map(m => amounts(m[1])[0]).filter(v => v != null).pop();
    if (lab && lab > x.total && all.some(a => Math.abs(r2(lab - x.total!) - a) <= 0.01)) x.total = lab;
    // Total rotulado menor: el IVA extranjero encontrado es de otra cosa (Motel One Wien, Nichtanreisegebühr 0 % 224,14 =
    // "Total 224.14"; el 10 % era el depósito descontado "-226,40 -22,64 -249,04", feedback 22.12.2026)
    // (no si es el neto, de la fila "Total" de la tabla de impuestos, feedback 29.12.2026)
    else if (lab && lab < x.total - 0.01 && Math.abs(lab - x.net) > 0.01) x.total = lab;
    const sum = ls.reduce((a, l) => a + l.quantity * l.unitCost, 0);
    let rest = x.total;
    ls.forEach((l, k) => {
      const part = k === ls.length - 1 ? r2(rest) : r2(sum ? x.total! * (l.quantity * l.unitCost) / sum : x.total! / ls.length);
      rest -= part;
      l.unitCost = r2(part / (l.quantity || 1));
      l.taxCode = 'OHNE MWST';
    });
    s.net = x.total; s.vat = 0; s.total = x.total;
    warnings.push(`Foreign VAT (${pct} %) in the PDF: not deductible, proposed for the gross amount (${x.total}) with OHNE MWST.`);
    return;
  }
}

// VAT Product Posting Groups de la empresa (v2 taxGroups), para elegir el Grupo IVA de cada línea en la página
export async function vatGroups(ctx: BcContext) {
  return cached(`ocr:vatgroups:${ctx.companyName}`, 6 * HOUR, async () => {
    const data = await bcGet(ctx, odataUrl(`${ctx.apiBase}/taxGroups`, { $select: 'code,displayName' }));
    return ((data.value || []) as any[]).map(g => ({ code: String(g.code), name: String(g.displayName || '') }))
      .sort((a, b) => a.code.localeCompare(b.code));
  });
}

// Reglas de Amazon que no salen de la factura modelo (los PDFs se parecen demasiado entre sí):
// - promociones con "Rebate" o "Flexible" → AA-00069 FLEXIBLE ASIN BASED (las demás siguen al modelo: AA-00108…)
// - Amazon Ads (AA-00015): inversión del sujeto pasivo, 19% SERVICES con VAT Bus. Posting Group UE
const AMZ_FLEXIBLE = { number: 'AA-00069', description: 'AMZ AGREEMENT - FLEXIBLE ASIN BASED (Rebate Per Unit)', taxCode: '19% DEBIT NOTE' };
// - devoluciones de distribuidor (nota de débito con RMA / Return ID, en cualquier idioma): una línea AA-00132 por el
//   total, 19% DEBIT NOTE y el VAT Bus. Posting Group del proveedor (UE las sucursales, NAC la alemana), como
//   CRZ-PI26-06221 (Amazon France, "Ship To: CRAZE GMBH(CS5A9)"). Sin IVA: "No VAT Applied"
const AMZ_RETURN = { number: 'AA-00132', description: 'AMZ AGREEMENT - Distributor Returns', taxCode: '19% DEBIT NOTE' };
export function amazonReturn(text: string) {
  const t = flat(text);
  const rma = t.match(/(?:RMA[- ]?(?:Number|Nummer|Nr\.?)|Num[eé]ro (?:de )?RMA|N[uú]mero (?:de )?RMA|Numero RMA)\s*[:;]?\s*([A-Z0-9]{6,})/i);
  if (!rma && !/(?:Return|Retour|Rücksende|Rückgabe|Devoluci[oó]n|Reso)[- ]?ID|ID (?:de )?(?:devoluci[oó]n|reso|retour)/i.test(t)) return null;
  const total = Math.max(0, ...amounts(t));
  return { rma: rma?.[1] || '', total };
}
function amazonRules(s: OcrSuggestion, text: string, vendorName: string, warnings: string[], company = '') {
  if (!/amazon/i.test(vendorName)) return false;
  const ret = amazonReturn(text);
  if (ret && ret.total > 0) {
    s.documentType = 'invoice';
    s.lines = [{ lineType: 'Item', ...AMZ_RETURN, description2: '', quantity: 1, unitCost: ret.total }];
    s.net = ret.total; s.vat = 0; s.total = ret.total;
    s.comment = s.comment.replace(/ · No totals found in the PDF: enter the amounts\./, '');
    s.comment += ` · Amazon: distributor return${ret.rma ? ` (RMA ${ret.rma})` : ''} → AA-00132 for the total, like CRZ-PI26-06221.`;
    return true;
  }
  const items = s.lines.filter(l => l.lineType !== 'Comment');
  if (items.length === 1 && /rebate|flexible/i.test(text) && items[0].number !== AMZ_FLEXIBLE.number) {
    Object.assign(items[0], { lineType: 'Item', ...AMZ_FLEXIBLE });
    s.comment += ' · Amazon: the PDF mentions Rebate/Flexible → AA-00069.';
  }
  // (solo en las empresas de la UE: en Craze UK, Amazon Online UK Limited factura Ads con VAT0, como el modelo)
  if (companyCurrency(company) !== 'GBP' && items.some(l => l.number === 'AA-00015')) {
    for (const l of items) if (l.number === 'AA-00015') l.taxCode = '19% SERVICES';
    s.vatBusPostingGroup = 'UE';
  }
  return false;
}

// Otros proveedores Amazon de la empresa (sucursales), primero los "Amazon EU SARL" (mismo formato de factura), sin los
// de tarjeta, Business, Web Services ni Seller Central
async function amazonSiblings(ctx: BcContext, exclude: string) {
  return cached(`ocr:amazon-siblings2:${ctx.companyName}`, 6 * HOUR, async () => {
    const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/vendors`, {
      $filter: `contains(displayName,'mazon') or contains(displayName,'MAZON')`, $select: 'number,displayName,blocked',
    }), ctx.token);
    return (rows as any[]).filter(v => !String(v.blocked || '').replace(/_x0020_/g, '').trim() && !/credit card|business|web services|seller|provisions|arvato/i.test(v.displayName))
      .map(v => ({ number: String(v.number), name: String(v.displayName) }))
      .sort((a, b) => Number(!/eu s\.?(?:a|à)\.? ?r/i.test(a.name)) - Number(!/eu s\.?(?:a|à)\.? ?r/i.test(b.name)));
  }).then(list => list.filter(v => v.number !== exclude));
}

// Motel One Alemania: las líneas salen de la tabla "Umsatzsteuer Detail" (neto, IVA y bruto por tipo), sin las filas
// "Deposit MwSt." que descuentan el anticipo ya pagado; "MwSt. 0%" (Übernachtungssteuer) va en OHNE MWST. El modelo
// daba el total sin IVA o repartía en las líneas de otra estancia (feedback 29.12.2026)
export function motelOneRules(s: OcrSuggestion, text: string, vendorName: string, rates: Record<string, number>) {
  if (!/motel one/i.test(vendorName) || s.documentType === 'credit_note') return;
  const code: Record<string, string> = { '0': 'OHNE MWST', '7': '7% SERVICE', '19': '19% SERVICES' };
  const rows = [...text.matchAll(/^\s*MwSt\.?\s+(\d{1,2})\s?%\s+([\d.,]+)\s+([\d.,]+)\s+([\d.,]+)\s*$/gm)]
    .map(m => ({ pct: m[1], net: amounts(m[2])[0], vat: amounts(m[3])[0], gross: amounts(m[4])[0] })).filter(r => r.gross > 0);
  if (!rows.length || rows.some(r => rates[code[r.pct]] !== +r.pct || Math.abs(r.net + r.vat - r.gross) > 0.011)) return;
  const total = r2(rows.reduce((a, r) => a + r.gross, 0));
  if (!amounts(text).some(a => Math.abs(a - total) <= 0.01)) return;
  const item = s.lines.find(l => l.lineType !== 'Comment');
  if (!item) return;
  s.lines = rows.map(r => ({ ...item, quantity: 1, unitCost: r.net, taxCode: code[r.pct] }));
  s.net = r2(rows.reduce((a, r) => a + r.net, 0)); s.total = total; s.vat = r2(total - s.net);
  s.comment += ' · Motel One: one line per VAT rate of its VAT table.';
}

// Nº corto correlativo ("Factura nº 41" tras la 40): los nº de 1–3 cifras no se buscan en general, solo si el
// proveedor ya los usa y el nuevo es mayor (feedback 29.12.2026). Tesseract lee "nº" como "n*"
export function shortNumberRule(s: Pick<OcrSuggestion, 'invoiceNo' | 'invoiceDate' | 'source'>, history: Pick<HistoryInvoice, 'vendorInvoiceNumber'>[], text: string, h: { help: FieldHelp; values: { invoiceNo: string; invoiceDate: string } }) {
  const last = Math.max(0, ...history.slice(0, 5).map(x => x.vendorInvoiceNumber).filter(n => /^\d{1,3}$/.test(n)).map(Number));
  if (!last || s.source?.invoiceNo === 'rule') return;
  const no = flat(text).match(/\b(?:factura|rechnung|invoice|facture)\s*(?:n[º°o*."']{0,2}|nr\.?|no\.?|#)\s*:?\s*(\d{1,3})(?![\d.,\/-])/i)?.[1];
  if (!no || +no <= last) return;
  s.invoiceNo = h.values.invoiceNo = no;
  s.source = { ...(s.source || { invoiceDate: 'guess' }), invoiceNo: 'rule' };
  delete h.help.invoiceNo;
}

// Todo el proceso para un PDF. vendorNo: proveedor elegido a mano (si no, el mejor candidato)
// ocrText: el texto de la imagen leído con Tesseract en la página, si el PDF no trae texto
// ---------- Artículo sugerido sin historial del proveedor (aprendido de todos los proveedores) ----------
// Para un proveedor nuevo o sin facturas: el artículo se propone por lo que dice el PDF, comparado con
// 1) lo aprendido al enviar facturas de CUALQUIER proveedor (palabras del PDF → artículo de su línea principal,
//    ApiConfig ocr:item-words:<empresa>), y 2) el nombre de los artículos Service, también a través de conceptos en
//    varios idiomas ("Provision zu Bestell-Nr." → commission → AA-00005 Sales comissions). Se dan opciones para elegir
//    con un clic; lo enviado se aprende.
export type ItemOption = { no: string; name: string; why: string; score: number; taxCode?: string; lineType?: string };
// Clave = "<tipo>|<nº>" (Item|AA-00005, Account|6800 00); las antiguas solo con el nº son artículos. tax = grupos de IVA enviados
type ItemWords = Record<string, { name: string; n: number; words: Record<string, number>; tax?: Record<string, number>; type?: string }>;
const itemWordsKey = (company: string) => `ocr:item-words:${company}`;
const DOC_STOP = new Set(('rechnung invoice factura facture fattura datum date fecha seite page pagina página summe total gesamt netto brutto ' +
  'mwst ust iva vat steuer tax betrag amount importe euro eur bitte please gmbh limited craze karlsruhe moltkestrasse moltkestraße ' +
  'kunde customer cliente nummer number numero número bestell order pedido artikel article articulo menge quantity cantidad preis price precio ' +
  'zahlung payment pago bank iban konto account cuenta zwischensumme subtotal sehr geehrte damen herren dear regards gracias danke vielen ' +
  'straße strasse calle street road allee platz deutschland germany españa spain uhr adresse address dirección telefon phone telefono email mail ' +
  'info firma moltkestr oberallmendstr geschaftsfuhrer rechnungsbetrag rate this that with from paid payments must subject ' +
  'zeitraum period periodo leistung service servicio beschreibung description descripción kontakt contact handelsregister amtsgericht ' +
  'group alle europe schweiz switzerland zurich oberallmendstrasse ' +
  'geschäftsführer director registro mercantil verwendungszweck bankverbindung swift kinder einhorn spielzeug adventskalender figuren').split(' '));
const CONCEPTS: [RegExp, RegExp][] = [
  // (en alemán Provision = comisión; en los nombres de artículo "provision" es una provisión contable: no cuenta)
  [/\b(provision\w*|kommission\w*|comisi[oó]n\w*|commission\w*|courtage|vermittlung\w*)\b/i, /comm?iss?i?on/i],
  [/\b(fracht\w*|spedition\w*|transport\w*|freight|porte|env[ií]o|versand\w*|shipping|logist\w*)\b/i, /freight|transport|logistic|shipping/i],
  [/\b(miete\w*|alquiler|rent|leasing)\b/i, /rent|lease|leasing|alquiler/i],
  [/\b(versicherung\w*|seguro\w*|insurance)\b/i, /insurance|versicher|seguro/i],
  [/\b(werbung|anzeige\w*|publicidad|advertis\w*|marketing|kampagne\w*|campaign\w*)\b/i, /advertis|marketing|werbung/i],
  [/\b(beratung\w*|consult\w*|asesor\w*|steuerberat\w*|anwalt\w*|abogad\w*|legal|rechtsanw\w*)\b/i, /consult|advis|legal|tax advis|lawyer/i],
  [/\b(lizenz\w*|license|licencia|abonnement|subscription|suscripci[oó]n|software|saas)\b/i, /licen|software|subscription|it services/i],
  [/\b(strom|energie|electricidad|electricity|gas|wasser|agua)\b/i, /electric|energy|utilities|strom/i],
  [/\b(telefon\w*|mobilfunk|telecom\w*|internet|tel[eé]fono)\b/i, /telecom|phone|internet/i],
  [/\b(hotel\w*|flug|flight|vuelo|reise\w*|travel|viaje\w*|taxi|bahn)\b/i, /travel|hotel|flight|reise/i],
  [/\b(geb[uü]hr\w*|fee|fees|tarifa|cuota)\b/i, /fee/i],
  [/\b(lager\w*|storage|almac[eé]n\w*|warehous\w*|einlagerung)\b/i, /storage|warehous|lager/i],
  [/\b(druck\w*|printing|impresi[oó]n|imprenta)\b/i, /print/i],
  // (garantía mínima de licencia, "Garantie 3. Rate"; reparaciones del edificio. Feedback 29.12.2026)
  [/\b(minimum guarantee|minimumgarantie|mindestgarantie|garantie \d\. rate|royalt\w*)\b/i, /minimum guarantee/i],
  [/\b(dachdecker\w*|dachrinne\w*|reparatur\w*|instandhaltung\w*|handwerkskammer|sanit[aä]r\w*|reparaci[oó]n\w*)\b/i, /building repair/i],
];
const FALSE_FRIENDS = new Set(['provision', 'provisions', 'conditions', 'services', 'external', 'expenses', 'costs']);
const docWords = (text: string) => {
  const t = norm(text.slice(0, 6000) + ' ' + text.slice(-1500));
  return new Set(t.split(/[^a-z]+/).filter(w => w.length >= 4 && !DOC_STOP.has(w)));
};
async function serviceItems(ctx: BcContext) {
  return cached(`ocr:lookup:items:${ctx.companyName}`, 6 * HOUR, async () => {
    const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/items`, { $filter: `type eq 'Service'`, $select: 'number,displayName,blocked' }), ctx.token);
    return rows.filter((r: any) => !r.blocked).map((r: any) => ({ no: String(r.number), name: String(r.displayName || '') }));
  });
}
export async function itemSuggestions(ctx: BcContext, text: string): Promise<ItemOption[]> {
  const [learned, items] = await Promise.all([readSetting<ItemWords>(itemWordsKey(ctx.companyName), {}).catch(() => ({} as ItemWords)), serviceItems(ctx).catch(() => [] as { no: string; name: string }[])]);
  // (sin la persona de contacto del destinatario: su nombre se aprendía como palabra del artículo)
  const words = docWords(withoutContact(text));
  const scores = new Map<string, { score: number; why: string[]; name: string }>();
  const add = (no: string, name: string, pts: number, why: string) => {
    const x = scores.get(no) || { score: 0, why: [], name };
    x.score += pts; if (why && !x.why.includes(why)) x.why.push(why); scores.set(no, x);
  };
  // 1) Aprendido: palabras del PDF que salían en facturas enviadas con ese artículo (ponderadas por lo raras que son)
  const df = new Map<string, number>();
  for (const it of Object.values(learned)) for (const w of Object.keys(it.words)) df.set(w, (df.get(w) || 0) + 1);
  const nItems = Object.keys(learned).length || 1;
  const learnedTax = new Map<string, string>(), learnedType = new Map<string, string>();
  for (const [key, it] of Object.entries(learned)) {
    const hits = [...words].filter(w => it.words[w] && it.words[w] / it.n >= 0.5);
    if (!hits.length) continue;
    // (aprendido de una sola factura: medio peso; Siro One Zaabeel, hotel, salía AA-00001 Office Rental por "group, name,
    // code, information" de una factura frente al concepto hotel → viajes, feedback 22.12.2026)
    const pts = hits.reduce((a, w) => a + Math.log(1 + nItems / (df.get(w) || 1)), 0) * (it.n === 1 ? 0.5 : 1);
    const no = key.includes('|') ? key.split('|')[1] : key;
    if (pts >= 1.5) {
      add(no, it.name, pts, `learned from ${it.n} invoice(s) sent with it: ${hits.slice(0, 4).join(', ')}`);
      const tax = Object.entries(it.tax || {}).sort((a, b) => b[1] - a[1])[0]?.[0];
      if (tax) learnedTax.set(no, tax);
      learnedType.set(no, it.type || (key.includes('|') ? key.split('|')[0] : 'Item'));
    }
  }
  // 2) Conceptos del PDF que coinciden con el nombre del artículo (en otro idioma)
  const head = text.slice(0, 6000);
  for (const [inPdf, inName] of CONCEPTS) {
    const m = head.match(inPdf);
    if (!m) continue;
    for (const it of items) if (inName.test(it.name)) add(it.no, it.name, 3, `the PDF says "${m[0]}"`);
  }
  // 3) Palabras del nombre del artículo que están en el PDF
  for (const it of items) {
    // Falsos amigos entre idiomas: "provision" (comisión en alemán, provisión contable en los artículos)
    const nw = norm(it.name).split(/[^a-z]+/).filter(w => w.length >= 5 && !DOC_STOP.has(w) && !FALSE_FRIENDS.has(w));
    const hit = nw.filter(w => words.has(w));
    if (hit.length) add(it.no, it.name, hit.length, `the PDF has ${hit.join(', ')}`);
  }
  return [...scores.entries()].map(([no, x]) => ({ no, name: x.name, why: x.why.join(' · '), score: Math.round(x.score * 10) / 10, lineType: learnedType.get(no) || 'Item', ...(learnedTax.get(no) ? { taxCode: learnedTax.get(no) } : {}) }))
    .sort((a, b) => b.score - a.score)
    // Sin ruido: fuera las de poca puntuación (una palabra suelta del nombre, p. ej. INKEE en los títulos de producto)
    .filter((x, i, all) => i === 0 || x.score >= Math.max(2, all[0].score * 0.5)).slice(0, 4);
}
// Al enviar una factura: las palabras de su PDF quedan asociadas al artículo de la línea principal (la de más importe)
export async function learnItemWords(company: string, text: string, lines: { lineType: string; number: string; description: string; quantity: number; unitCost: number; taxCode?: string }[]) {
  const main = lines.filter(l => (l.lineType === 'Item' || l.lineType === 'Account') && l.number).sort((a, b) => Math.abs(b.quantity * b.unitCost) - Math.abs(a.quantity * a.unitCost))[0];
  if (!main || !text) return;
  const all = await readSetting<ItemWords>(itemWordsKey(company), {});
  const key = main.lineType === 'Item' && all[main.number] ? main.number : `${main.lineType}|${main.number}`;
  const it = all[key] || { name: main.description, n: 0, words: {}, type: main.lineType };
  it.n++; it.name = main.description || it.name; it.type = main.lineType;
  // Grupo de IVA con que se envió (se propone igual con cualquier proveedor)
  if (main.taxCode) it.tax = { ...(it.tax || {}), [main.taxCode]: ((it.tax || {})[main.taxCode] || 0) + 1 };
  for (const w of docWords(text)) it.words[w] = (it.words[w] || 0) + 1;
  // Se quedan las 300 palabras más repetidas del artículo
  it.words = Object.fromEntries(Object.entries(it.words).sort((a, b) => b[1] - a[1]).slice(0, 300));
  all[key] = it;
  await writeSetting(itemWordsKey(company), all);
}
// Grupo de IVA habitual de un artículo en las facturas registradas
async function usualTaxCode(ctx: BcContext, item: string) {
  const rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/purchInvLines`, { $filter: `no eq '${q(item)}'`, $select: 'documentNo,vatProdPostingGroup' }), ctx.token).catch(() => [] as any[]);
  const n = new Map<string, number>();
  for (const r of rows.sort((a: any, b: any) => String(b.documentNo).localeCompare(String(a.documentNo))).slice(0, 50)) if (r.vatProdPostingGroup) n.set(r.vatProdPostingGroup, (n.get(r.vatProdPostingGroup) || 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}
// Propuesta sin facturas del proveedor: una línea con el neto del PDF y el artículo sugerido
async function genericSuggestion(ctx: BcContext, text: string, currency: string, options: ItemOption[]): Promise<OcrSuggestion> {
  const t = flat(text);
  const tot = totals(t, undefined);
  const g = guessHeader(t);
  const top = options[0];
  // Grupo de IVA: el aprendido con ese artículo / cuenta, si no el habitual en sus facturas registradas
  const taxCode = top ? top.taxCode || await usualTaxCode(ctx, top.no) : '';
  if (top) top.taxCode = taxCode;
  return {
    documentType: isCreditNote(t) ? 'credit_note' : 'invoice', invoiceNo: g.invoiceNo, invoiceDate: g.invoiceDate, postingDate: g.invoiceDate, dueDate: dueDateLabel(t, g.invoiceDate),
    postingDescription: '', currency, net: tot.net, vat: tot.vat, total: tot.total,
    lines: [{ lineType: top?.lineType || 'Item', number: top?.no || '', description: top?.name || '', description2: '', quantity: 1, unitCost: tot.net ?? 0, taxCode }],
    source: { invoiceNo: g.invoiceNo ? 'label' : 'guess', invoiceDate: g.invoiceDate && g.dateSpecific ? 'label' : 'guess' },
    generic: true,
    comment: `No previous invoices of this vendor: one line with the PDF net${top ? ` and the suggested item ${top.no} (${top.why})` : ''}. Check it.`,
  };
}

// Año mal leído por Tesseract ("05/12/2006" en un ticket de FGC del 05/12/2026, feedback 11.12.2026): un año 20x6 de una
// fecha que con la década actual cae en el último año (o hasta 45 días adelante) es ese año
const OCR_DIGIT_LOOKALIKE: Record<string, string> = { '0': '68', '1': '7', '3': '8', '5': '6', '6': '058', '7': '1', '8': '036', '9': '' };
export function fixOcrYears(t: string, now = new Date()) {
  return t.replace(/(?<![\d])(\d{1,2})([./-])(\d{1,2})\2(20\d\d)(?!\d)/g, (all, d, sep, m, y) => {
    const yr = +y, cur = now.getFullYear();
    if (Math.abs(yr - cur) <= 1) return all;
    for (const fixed of [cur, cur - 1]) {
      // (también la última cifra mal leída: "25/11/2020" por 2026, el 6 se lee 0; feedback 17.12.2026)
      const last = String(fixed).slice(3);
      if (last !== y.slice(3) && !(OCR_DIGIT_LOOKALIKE[last] || '').includes(y.slice(3))) continue;
      const ms = Date.UTC(fixed, +m - 1, +d), diff = (ms - now.getTime()) / 86400000;
      if (+m >= 1 && +m <= 12 && diff >= -365 && diff <= 45) return `${d}${sep}${m}${sep}${fixed}`;
    }
    return all;
  });
}
// Año imposible escrito en el propio documento (Cox Consultancy, feedback 21.12.2026: el Excel dice "12/17/06" =
// 17/12/2006 en factura y vencimiento, y se envió así a BC): una fecha a más de un año de hoy toma el año más cercano
// en que cae entre un año atrás y 60 días adelante (el vencimiento, cerca de la fecha de factura), con aviso
export function fixImplausibleYears(s: Pick<OcrSuggestion, 'invoiceDate' | 'postingDate' | 'dueDate'>, warnings: string[], now = new Date()) {
  const DAY = 86400000, today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const parse = (iso: string) => { const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(iso || ''); return m ? { y: +m[1], m: +m[2], d: +m[3] } : null; };
  const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const fix = (value: string, anchor: number, min: number, max: number) => {
    const p = parse(value); if (!p) return null;
    const ms = Date.UTC(p.y, p.m - 1, p.d);
    if (ms >= today - 400 * DAY && ms <= today + 365 * DAY) return null;
    const ay = new Date(anchor).getUTCFullYear();
    for (const y of [ay, ay - 1, ay + 1]) {
      const t = Date.UTC(y, p.m - 1, p.d);
      if (new Date(t).getUTCDate() === p.d && t >= anchor + min * DAY && t <= anchor + max * DAY) return iso(y, p.m, p.d);
    }
    return null;
  };
  const show = (v: string) => v.split('-').reverse().join('/');
  let fixed = false;
  const inv = fix(s.invoiceDate, today, -365, 60);
  if (inv) {
    warnings.push(`The document says ${show(s.invoiceDate)} as invoice date: year corrected to ${show(inv)}. Check it.`);
    if (s.postingDate === s.invoiceDate) s.postingDate = inv;
    s.invoiceDate = inv; fixed = true;
  }
  const post = fix(s.postingDate, today, -365, 60);
  if (post) s.postingDate = post;
  const base = parse(s.invoiceDate) ? Date.UTC(+s.invoiceDate.slice(0, 4), +s.invoiceDate.slice(5, 7) - 1, +s.invoiceDate.slice(8, 10)) : today;
  // (solo si también estaba mal la fecha de factura o vence antes que ella: los plazos de una garantía mínima de licencia vencen de
  // verdad a 2–3 años, feedback 29.12.2026)
  const due = inv || s.dueDate < s.invoiceDate ? fix(s.dueDate, base, 0, 365) : null;
  if (due) { warnings.push(`The document says ${show(s.dueDate)} as due date: year corrected to ${show(due)}.`); s.dueDate = due; }
  return fixed;
}
export async function processPdf(ctx: BcContext, file: string, data: Uint8Array, vendorNo?: string, ocrText?: string): Promise<OcrResult> {
  const warnings: string[] = [];
  let text = '';
  // Factura electrónica: XRechnung (fichero XML) o ZUGFeRD / Factur-X (el XML dentro del PDF). Sus datos son exactos:
  // el texto del PDF solo sirve para el modelo; sin PDF, el texto se hace con el XML
  let einv: { file: string; invoice: EInvoice } | null = null;
  const isXml = looksXml(file, data);
  if (isXml) {
    const invoice = parseEInvoice(xmlText(data));
    if (!invoice) throw new Error('The XML file is not an e-invoice (XRechnung / ZUGFeRD: CII or UBL).');
    einv = { file, invoice };
    text = eInvoiceText(invoice);
  } else {
    const sheet = isSpreadsheet(file, data);
    try { text = await docText(file, data); } catch (e: any) { warnings.push(sheet ? `Could not read the Excel (${e.message}).` : `Could not read the text of the PDF (${e.message}).`); }
    einv = sheet ? null : await embeddedEInvoice(data).catch(() => null);
    if (einv && text.replace(/\s/g, '').length < 40) text = eInvoiceText(einv.invoice);
  }
  const scanned = !einv && text.replace(/\s/g, '').length < 40;
  const ocr = scanned && !!ocrText && ocrText.replace(/\s/g, '').length >= 20;
  if (ocr) { text = fixOcrYears(ocrText!.replace(/[ \t]+/g, ' ').trim()); warnings.push('PDF without text: read from the image with OCR (Tesseract). Check the date, invoice no. and amounts.'); }
  else if (scanned) { text = ''; warnings.push(ocrText == null ? 'Scanned PDF (no text): it cannot be read. Choose the vendor and enter the data manually.' : 'Scanned PDF: OCR (Tesseract) did not extract readable text. Choose the vendor and enter the data manually.'); }
  setDocDates(text);
  const ids = [...new Set([...identifiers(text), ...(einv ? eInvoiceIds(einv.invoice) : [])])];
  const currency = einv?.invoice.currency || detectCurrency(ocr ? ocrCurrencyText(text) : text);
  const candidates = text ? await matchVendors(ctx, text, ids, currency) : [];
  // NIF del PDF que no tiene ningún proveedor (ni aprendido): el emisor no está dado de alta. Si el candidato solo
  // coincide por parte del nombre, no se propone (Kaufland Marketplace GmbH DE340451093 salía como Magic Rainbow)
  const unknownVat = text && !vendorNo ? await unknownVendorVat(ctx, ids) : '';
  const nameOnly = (c?: VendorCandidate) => !!c && c.reasons.every(r => r.startsWith('name') || r.startsWith('VAT in BC') || r.startsWith('currency'));
  const partialName = (c?: VendorCandidate) => !!c && c.reasons.some(r => { const m = r.match(/^name \((\d+)\/(\d+)/); return !!m && m[1] !== m[2]; });
  // Emisor sin NIF (factura suiza de STALUX GmbH) cuyo nombre no está en ningún proveedor: un candidato que solo
  // coincide por una palabra suelta ("Hamburg", el apellido del contacto) no se propone (feedback 03.12.2026)
  const issuerName = headIssuer(text);
  const issuerWord = norm(issuerName.replace(/\s(?:GmbH|AG|KG|S\.?L\.?U?|S\.?A\.?|Ltd\.?|Limited|LLC|SARL|S\.?r\.?l\.?|B\.?V\.?|Inc\.?)$/, '')).split(/[^a-z0-9]+/).filter(w => w.length >= 4 && w !== 'craze')[0] || '';
  const unknownIssuer = !vendorNo && !unknownVat && !!issuerWord && !/craze/i.test(issuerName)
    && !(await vendorIndex(ctx)).vendors.some(v => norm(v.name).split(/[^a-z0-9]+/).includes(issuerWord)) ? issuerName : '';
  const dropTop = (!!unknownVat || !!unknownIssuer) && nameOnly(candidates[0]) && (partialName(candidates[0]) || candidates[0].reasons.some(r => r.startsWith('VAT in BC')));
  let vendor = vendorNo ? await vendorByNumber(ctx, vendorNo) : dropTop ? null : candidates[0] || null;
  // Compra en amazon.de / amazon.es: siempre el mismo proveedor, sea quien sea el vendedor o el destinatario del envío
  // (feedback 29.12.2026)
  const retail = text && !einv ? amazonRetail(text, dates) : null;
  const retailVendor = retail && AMAZON_RETAIL_VENDOR[ctx.companyName];
  let retailFound = false;
  if (retailVendor && !vendorNo) {
    const v = await vendorByNumber(ctx, retailVendor);
    if (v) { vendor = { ...v, reasons: ['rule: Amazon purchases'] }; retailFound = true; }
  }
  // Empresas cuyos tickets van a un proveedor común (Craze Iberia: VE-00078 Expenses Credit Card (Tickets)): si el
  // emisor no se reconoce (ningún candidato, o uno que solo comparte parte del nombre: "Creu Alta" → Neteges Creu Alta,
  // "Auth. Code" → QR-Code_Generator), se propone ese (feedback 10.12.2026). No si el PDF trae un NIF de proveedor
  // desconocido: eso es una factura de un proveedor por dar de alta
  // (un NIF desconocido en un ticket no lo impide: todos los tickets españoles llevan el NIF del comercio, Correos)
  const ticketDoc = /simplificada|\bticket\b|\btiquet\b|total compra/i.test(text);
  // (ni en una nota de gastos: el proveedor es el empleado, aunque no tenga facturas; feedback 24.12.2026)
  const ticketsVendor = !vendorNo && text && !isExpenseReport(text) && (!unknownVat || ticketDoc) ? TICKETS_VENDOR[ctx.companyName] : undefined;
  let ticketFallback = false;
  // También cuando el nombre coincide entero pero sin ningún identificador y el proveedor casi no factura (< 3 facturas en
  // el último año): solo van a su propio proveedor los emisores claros o que se repiten (regla del usuario 10.12.2026)
  const rareName = (c: VendorCandidate) => nameOnly(c) && (c.invoices || 0) < TICKETS_MIN_INVOICES;
  if (!retailFound && ticketsVendor && ticketsVendor !== vendor?.number && (!vendor || (nameOnly(vendor as VendorCandidate) && partialName(vendor as VendorCandidate)) || rareName(vendor as VendorCandidate))) {
    const tv = await vendorByNumber(ctx, ticketsVendor);
    if (tv) {
      const partial = !vendor ? '' : partialName(vendor as VendorCandidate) ? `; ${vendor.number} ${vendor.name} only shares part of the name`
        : `; ${vendor.number} ${vendor.name} matches only by name and has few invoices (${(vendor as VendorCandidate).invoices || 0} in the last year)`;
      warnings.push(`Issuer not recognised as a vendor: proposed ${tv.number} ${tv.name}, the vendor for tickets in ${ctx.companyName}${partial}. Change it if the issuer is a vendor in BC.`);
      vendor = { ...tv, reasons: ['default vendor for tickets'] };
      ticketFallback = true;
    }
  }
  if (unknownIssuer && dropTop && !ticketFallback && !retailFound) warnings.push(`The issuer ${unknownIssuer} is not a vendor in BC: if it is a new vendor, create it; ${candidates[0].number} ${candidates[0].name} only shares a word of the name.`);
  if (unknownVat && !retailFound && (!vendor || nameOnly(vendor as VendorCandidate))) {
    const issuer = (text.match(/^\s*([^\n]{3,60}?(?:GmbH|AG|KG|S\.?L\.?U?|S\.?A\.?|Ltd\.?|Limited|SARL|S\.?r\.?l\.?|B\.?V\.?|Inc\.?)[^\n]{0,20})$/m)?.[1] || '').trim();
    warnings.push(`The PDF's VAT ID ${unknownVat}${issuer ? ` (${issuer})` : ''} is not on any vendor in BC: if it is a new vendor, create it with that VAT ID${vendor ? '; the proposed vendor only matches by name, check it' : ' and choose it here'}.`);
  }
  if (vendorNo && !vendor) warnings.push(`Vendor ${vendorNo} does not exist in ${ctx.companyName}.`);
  if (!vendor && text) warnings.push('The vendor was not recognised: choose it manually.');
  else if (vendor && !vendorNo && !ticketFallback && !retailFound && candidates[1] && candidates[1].score >= candidates[0].score - 0.5) {
    warnings.push(`Uncertain vendor: ${candidates[1].number} ${candidates[1].name} also fits. Check it.`);
  }

  // Un abono toma como modelo los abonos registrados del proveedor; sin ninguno, sus facturas
  const creditDoc = einv ? einv.invoice.creditNote : !!text && isCreditNote(text);
  const creditHistory = vendor && creditDoc ? await vendorHistory(ctx, vendor.number, true).catch(() => null) : null;
  let { history, examples } = creditHistory?.history.length ? creditHistory
    : vendor ? await vendorHistory(ctx, vendor.number) : { history: [] as HistoryInvoice[], examples: [] as { number: string; text: string }[] };
  // Amazon sin facturas propias (una sucursal nueva: Amazon EU SARL (PL)): las de otras sucursales de Amazon como
  // modelo, porque sus facturas y debit notes son iguales. El VAT Bus. Posting Group sigue siendo el del proveedor
  const borrowed: string[] = [];
  if (vendor && !history.length && /amazon/i.test(vendor.name)) {
    const siblings = await amazonSiblings(ctx, vendor.number).catch(() => [] as { number: string; name: string }[]);
    for (const sib of siblings) {
      const h = await vendorHistory(ctx, sib.number).catch(() => null);
      if (!h?.history.length) continue;
      history = [...history, ...h.history]; examples = [...examples, ...h.examples]; borrowed.push(`${sib.number} ${sib.name}`);
      if (borrowed.length >= 2) break;
    }
    if (borrowed.length) warnings.push(`${vendor.number} has no posted invoices: proposal based on those of ${borrowed.join(' and ')}, which are identical. Check item and VAT.`);
  }
  if (vendor && !history.length) warnings.push('This vendor has no posted invoices: fill in item/account and VAT group manually.');

  // Proveedor con facturas en varias divisas (Uber: AED, CHF, EUR): la del PDF
  const known = !!currency && history.some(h => h.currency === currency);
  const opts: ProposeOptions = { currency: known ? currency : '', ocr };
  let suggestion = propose(text, history, examples, opts);
  // Artículo leído en el PDF, con su descripción de BC. Si no es un artículo (Amazon: el MDF# de una promoción o de un
  // Born To Run), el documento no es de acuerdo: se propone otra vez sin facturas de acuerdo como modelo
  const pdfItem = suggestion?.itemFromPdf;
  if (suggestion && pdfItem) {
    const item = ((await bcGet(ctx, odataUrl(`${ctx.apiBase}/items`, {
      $filter: `number eq '${q(pdfItem.number)}'`, $select: 'number,displayName',
    })).catch(() => ({ value: [] }))).value || [])[0];
    if (item) {
      const line = suggestion.lines.find(l => l.number === pdfItem.number)!;
      line.description = item.displayName || line.description;
    } else {
      suggestion = propose(text, history, examples, { ...opts, noAgreements: true });
      if (suggestion) suggestion.comment += ` · The PDF shows ${pdfItem.number} where the agreement invoices show their item (${pdfItem.model}), and it is not a BC item: if it is a new agreement, create item ${pdfItem.number}.`;
    }
  }
  // Sin facturas del proveedor (o proveedor por crear): línea con el neto del PDF y el artículo sugerido
  let itemOptions: ItemOption[] | undefined;
  if (!suggestion && text && !einv) {
    itemOptions = await itemSuggestions(ctx, text).catch(() => []);
    suggestion = await genericSuggestion(ctx, text, currency || '', itemOptions);
    if (suggestion.net == null) warnings.push('No totals found in the PDF: enter the amounts.');
  }
  const retailDoc = !!suggestion && !!retail && vendor?.number === retailVendor
    && amazonRetailRules(suggestion, retail, ctx.companyName, history, await serviceItems(ctx).catch(() => []), warnings);
  const amazonReturnDoc = !retailDoc && !!suggestion && !!vendor && amazonRules(suggestion, text, vendor.name, warnings, ctx.companyName);
  if (suggestion && vendor) uberRules(suggestion, text, vendor.name);
  // Importes con el % de IVA de los grupos de IVA propuestos (y los % para recalcular en la página al cambiar de grupo)
  const rates = vendor ? await vatRates(ctx, vendor.number, suggestion?.vatBusPostingGroup).catch(() => ({} as Record<string, number>)) : {};
  // (devolución de Amazon: el importe es el total, sin IVA)
  if (einv && vendor) {
    // Sin facturas del proveedor: las líneas de la factura electrónica, sin cuenta (se elige en la página)
    if (!suggestion) suggestion = fromEInvoiceLines(einv.invoice);
    applyEInvoice(suggestion, einv.invoice, rates, warnings);
  } else if (suggestion && text && !amazonReturnDoc && !retailDoc) { applyVatRates(suggestion, text, rates); foreignVatRules(suggestion, text, rates, warnings); }
  if (suggestion && vendor && text) ticketTotalRule(suggestion, text, vendor.name, history, rates, warnings);
  if (suggestion && vendor && text) await sparkasseLoanRules(ctx, suggestion, text, vendor.name, history, warnings);
  if (suggestion && vendor && text) wolffstoreRules(suggestion, text, vendor.name, warnings);
  if (suggestion && vendor && text) motelOneRules(suggestion, text, vendor.name, rates);
  if (suggestion && vendor && text) { metroRules(suggestion, text, vendor.name); airTicketRules(suggestion, text, vendor.name, rates); }
  const isExpense = !!suggestion && !!vendor && !!text && isExpenseReport(text);
  const expenseDoc = isExpense && expenseReportRules(suggestion!, text, history, warnings, {
    services: await serviceItems(ctx).catch(() => []),
    zeroTax: ['IVA TICKET', 'OHNE MWST'].find(k => rates[k] === 0) || Object.keys(rates).find(k => rates[k] === 0),
    exempt: rates.EXENTO === 0,
  });
  if (expenseDoc) {
    // (lo que avisó la propuesta genérica ya no vale: los importes salen de las filas)
    for (const w of ['No totals found in the PDF', 'This vendor has no posted invoices']) {
      const i = warnings.findIndex(x => x.startsWith(w));
      if (i >= 0) warnings.splice(i, 1);
    }
    suggestion!.generic = undefined;
  } else if (isExpense) warnings.push('Expense report whose summary table could not be read: the lines below are not reliable, enter one line per row of the summary.');
  if (suggestion?.documentType === 'credit_note') warnings.push('This is a credit note: it will be created as a Purchase Credit Memo (change the document type if it is an invoice).');
  // La divisa del PDF manda aunque el proveedor no tenga facturas en ella (Uber en Macao: MOP; el modelo puede estar en
  // CHF); la local va vacía al crearla. Se avisa si no existe en BC
  if (suggestion && currency && suggestion.currency !== currency) {
    const lcy = companyCurrency(ctx.companyName);
    const found = currency === lcy ? null : await bcGet(ctx, odataUrl(`${ctx.apiBase}/currencies`, { $filter: `code eq '${q(currency)}'`, $select: 'code' })).catch(() => null);
    const exists = currency === lcy || !!found?.value?.length;
    warnings.push(`Currency ${currency} (from the PDF): this vendor has no previous invoices in ${currency} (the model is in ${suggestion.currency || lcy}).${exists ? '' : ` ${currency} does not exist in BC: create it in Currencies or change the currency.`}`);
    suggestion.currency = currency;
  } else if (vendor && currency && currency !== vendor.currency && !known) {
    warnings.push(`The invoice is in ${currency} and vendor ${vendor.number} in ${vendor.currency}: is it another vendor (e.g. the card in ${currency})?`);
  }
  // Nº y fecha: nunca vacíos; si hay dudas, opciones leídas en el PDF para elegir (y lo elegido se aprende al enviar)
  let fieldHelp: FieldHelp | undefined, fieldValues: OcrResult['fieldValues'];
  if (text) {
    const learned = vendor ? (await readSetting<LearnedFields>(fieldsKey(ctx.companyName), {}).catch(() => ({} as LearnedFields)))[vendor.number] : undefined;
    const h = fieldHelpFor(suggestion, text, history, ids, learned, file);
    fieldValues = h.values;
    if (suggestion) {
      if (suggestion.postingDate === suggestion.invoiceDate || !suggestion.postingDate) suggestion.postingDate = h.values.invoiceDate;
      suggestion.invoiceNo = h.values.invoiceNo; suggestion.invoiceDate = h.values.invoiceDate;
      if (ocr && suggestion.invoiceNo) suggestion.invoiceNo = ocrFitShape(suggestion.invoiceNo, history.map(x => x.vendorInvoiceNumber));
      if (vendor) { ticketRules(suggestion, text, vendor.name, h); dbCreditRules(suggestion, text, vendor.name, h); }
      // Spesenabrechnung: nº = "<MES> <AÑO>" de la cabecera y fecha = la de entrega (expenseReportDate), sin dudas
      if (expenseDoc) expenseRuleFields(suggestion, h, file);
      shortNumberRule(suggestion, history, text, h);
      monthSuffixRule(suggestion, history, h);
      dateNumberRule(suggestion, history, text, h);
      // Proveedores de tarjeta ("… (Credit Card)"): se paga al momento, vence el día de la factura
      if (!suggestion.dueDate && vendor && /credit card|kreditkarte|tarjeta/i.test(vendor.name)) suggestion.dueDate = suggestion.invoiceDate;
      // Abono sin vencimiento en el modelo: vence el día del documento (feedback 03.12.2026, Stegemann G-GU05159)
      if (!suggestion.dueDate && suggestion.documentType === 'credit_note') suggestion.dueDate = suggestion.invoiceDate;
    }
    if (h.help.invoiceNo || h.help.invoiceDate) fieldHelp = h.help;
    if (h.help.invoiceNo) warnings.push(h.values.invoiceNo ? 'Unsure of the invoice no.: check it or pick one of the options read in the PDF.' : 'No invoice no. found in the PDF: enter it.');
    if (h.help.invoiceDate) warnings.push(h.values.invoiceDate ? 'Unsure of the invoice date: check it or pick one of the options read in the PDF.' : 'No invoice date found in the PDF: enter it.');
  }
  const yearFixed = suggestion ? fixImplausibleYears(suggestion, warnings) : false;
  if (yearFixed && fieldValues) fieldValues.invoiceDate = suggestion!.invoiceDate;
  const checkNo = suggestion?.invoiceNo || fieldValues?.invoiceNo || '';
  const existing = vendor && checkNo ? await existingFor(ctx, vendor.number, checkNo, suggestion?.documentType === 'credit_note') : [];
  const einvoice = einv ? eInvoiceSummary(einv.invoice, einv.file) : null;
  // Confianza por campo
  const conf: OcrResult['confidence'] = {};
  if (ticketFallback) conf.vendor = { level: 'medium', why: 'issuer not recognised: default vendor for tickets' };
  else if (vendor) {
    const strong = vendor.reasons.some(r => /^(recognised|VAT |domain|chosen manually|rule)/.test(r));
    const uncertain = warnings.some(w => w.startsWith('Uncertain vendor'));
    conf.vendor = strong && !uncertain ? { level: 'high', why: vendor.reasons.filter(r => /^(recognised|VAT |domain|chosen|rule)/.test(r)).join(', ') }
      : { level: uncertain ? 'low' : 'medium', why: uncertain ? 'another vendor also fits' : 'only by name' };
  } else conf.vendor = { level: 'low', why: 'not recognised' };
  const fieldConf = (k: 'invoiceNo' | 'invoiceDate'): Confidence => {
    const src = suggestion?.source?.[k];
    if (fieldHelp?.[k]) return { level: 'low', why: 'doubt between several values of the PDF' };
    if (k === 'invoiceDate' && yearFixed) return { level: 'medium', why: 'year of the document corrected' };
    if (!(fieldValues?.[k] || suggestion?.[k])) return { level: 'low', why: 'not found in the PDF' };
    if (einv || src === 'rule' || src === 'learned') return { level: 'high', why: einv ? 'e-invoice' : src === 'rule' ? 'rule' : 'label learned for this vendor' };
    if (src === 'model') return { level: 'high', why: 'same spot as in the model invoice' };
    // Sin dudas en el PDF (fieldHelpFor no dio opciones): una etiqueta concreta es segura; adivinado, revisar
    return src === 'label' ? { level: 'high', why: 'clear label in the PDF' } : { level: 'medium', why: 'guessed' };
  };
  if (suggestion) {
    conf.invoiceNo = fieldConf('invoiceNo'); conf.invoiceDate = fieldConf('invoiceDate');
    const sim = suggestion.modelSimilarity;
    conf.lines = einv ? { level: 'high', why: 'e-invoice' }
      : expenseDoc ? { level: 'medium', why: 'one line per row of the expense report: check the items' }
      : retailDoc ? { level: 'medium', why: 'Amazon purchase: item by the product' }
      : suggestion.generic ? { level: 'low', why: 'no previous invoices of this vendor: suggested item' }
      : sim != null && sim >= 0.6 ? { level: 'high', why: `model invoice ${Math.round(sim * 100)} % similar` }
      : { level: 'medium', why: sim != null ? `model invoice only ${Math.round(sim * 100)} % similar` : 'most recent invoice as model' };
    const sum = suggestion.lines.filter(l => l.lineType !== 'Comment').reduce((a, l) => a + l.quantity * l.unitCost, 0);
    conf.amounts = suggestion.net == null ? { level: 'low', why: 'no totals found in the PDF' }
      : Math.abs(sum - suggestion.net) > 0.02 ? { level: 'medium', why: 'lines differ from the PDF net' }
      : { level: 'high', why: expenseDoc ? 'rows of the expense report = its total' : 'net + VAT = total found in the PDF' };
  }
  return { file, scanned, ocr, currency, ids, vatRates: rates, confidence: conf, candidates, vendor, history, suggestion, existing, warnings, einvoice, fieldHelp, fieldValues, unknownVat: unknownVat || undefined, itemOptions };
}

// ---------- Nº y fecha de factura: opciones cuando hay dudas y etiquetas aprendidas ----------
// Al enviar a BC se busca en el PDF dónde estaban el nº y la fecha enviados y se guarda la etiqueta que los precede
// ("Invoice Number:", "Belegnr.") para el proveedor (ApiConfig ocr:fields:<empresa>, las 3 últimas por campo). La
// siguiente factura del proveedor lee primero ahí. Si nada es seguro, se proponen las opciones más probables del PDF
type LearnedFields = Record<string, { invoiceNo?: string[]; invoiceDate?: string[] }>;
const fieldsKey = (company: string) => `ocr:fields:${company}`;
const SEP = '[\\s:.#º°ª\\-]*';
const NO_TOKEN = /(?<![\p{L}\d])[A-Z0-9][A-Z0-9\-\/._]{2,30}(?![\p{L}\d])/giu;
const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Etiqueta pegada delante de la posición i: hasta 3 palabras seguidas (sin cifras) justo antes del valor
function labelAt(t: string, i: number) {
  const m = t.slice(Math.max(0, i - 50), i).match(/((?:\p{L}[\p{L}'’]*\.?[\s:.#º°ª\-]*){1,3})$/u);
  const label = (m?.[1] || '').replace(/[\s:.#º°ª\-]+$/, '').trim();
  return (label.match(/\p{L}/gu) || []).length >= 2 ? label : '';
}
const contextAt = (t: string, i: number, len: number) => `${t.slice(Math.max(0, i - 35), i).replace(/^\S*\s/, '')}[${t.slice(i, i + len)}]${t.slice(i + len, i + len + 15).replace(/\s\S*$/, '')}`.trim();
function labelRe(label: string) {
  return new RegExp(`(?<![\\p{L}])${label.split(/[\s:.#º°ª\-]+/).filter(Boolean).map(escapeRe).join(SEP)}${SEP}`, 'giu');
}
function readLearned(t: string, labels: string[] | undefined, kind: 'no' | 'date') {
  for (const label of labels || []) {
    // Una etiqueta aprendida que no es de nº / fecha de factura no vale (Stadt Karlsruhe: se aprendió "Postfach" porque
    // se envió el 102932 del apartado de correos como nº; feedback 10.12.2026)
    if ((kind === 'no' ? NO_BAD : DATE_BAD).test(label.replace(/^col:/, ''))) continue;
    if (label.startsWith('col:')) {
      const c = columnPairs(t).find(p => p.label.toLowerCase() === label.slice(4).toLowerCase());
      const v = c && (kind === 'date' ? dates(c.value)[0]?.iso : /\d/.test(c.value) ? c.value.replace(/[._\-\/]+$/, '') : '');
      if (v) return v;
      continue;
    }
    for (const m of t.matchAll(labelRe(label))) {
      const rest = t.slice(m.index! + m[0].length, m.index! + m[0].length + 40);
      if (kind === 'date') { const d = dates(rest)[0]; if (d && d.index <= 2) return d.iso; continue; }
      const v = rest.match(/^(?:n[º°o.]\s*)?([A-Z0-9][A-Z0-9\-\/._]{2,30})(?![\p{L}\d])/iu)?.[1]?.replace(/[._\-\/]+$/, '').replace(UNGLUE, '$1');
      if (v && /\d/.test(v)) return v;
    }
  }
  return '';
}
const NO_GOOD = /(variabiln|simplificada|aktenzeichen|kassenzeichen|invoice|rechnung|factura|facture|fattura|beleg|document|dokument|nota|note|gutschrift|credit|bill|receipt|recibo|quittung|ticket|abono|avoir|n[º°o]\.?$|nr\.?$|number|nummer|numero|número|#)/i;
const NO_AFTER = /^\W{0,3}(ticket ?number|ticketnummer|document number|dokumentennummer|invoice number|rechnungsnummer)\b/i;
const NO_INVOICE_WORD = /(invoice|rechnung|factura|facture|fattura|beleg|gutschrift|credit note|debit note|nota)/i;
const NO_BAD = /\b(original|eori|p\.?\s?iva|fisc|cif|nif|capital|r\.?c\.?s|rea\b|id-nr|steuernr|steuernummer|st\.-nr|handelsreg|order|bestell|auftrag|pedido|ordine|commande|customer|kunde|cliente|client|vat|ust|mwst|tax|steuer|iban|bic|swift|tel|phone|fax|mobil|konto|account|cuenta|lieferschein|delivery|albar|asin|ean|plz|zip|hrb|registr|amtsgericht|blz|contract|vertrag|mandat|sepa|gläubiger|creditor id|sort code|page|seite|página|booking ref|buchungscode|postfach|p\.?\s?o\.?\s?box|apartado|tvr\b|tran\b|aut\b|resp\b|tpv\b|comer\b|terminal|id ap|i[čc]o\b|di[čc]\b)/i;
// (tvr/tran/aut/resp/tpv/comer: datos del datáfono en los tickets, "TVR: 00000460", feedback 17.12.2026)
const DATE_GOOD = /(invoice ?date|rechnungsdatum|belegdatum|fecha(?: de)?(?: la)? factura|date de (?:la )?facture|data (?:della )?fattura|debit note date|credit note date|credit memo date|gutschriftsdatum|issue date|date of issue|ausstellungsdatum|zdaniteln)/i;
const DATE_WEAK = /(datum|date|fecha|data|vom|del|du|dated)\s*:?\s*$/i;
const DATE_BAD = /(original|f\s?[üu]\s?r$|\bfor$|\bpara$|\bper$|due|fällig|faellig|zahlbar|vencim|payable|period|zeitraum|leistung|liefer|delivery|lieferdatum|order|bestell|pedido|auftrag|from|bis|von|desde|hasta|print|druck|erstellt|valid|gültig|birth|seit|since|to$|al$|until|bezahlt|paid|payment)/i;

// Etiquetas en columna seguidas de sus valores en el mismo orden (WIRmachenDRUCK: "Rechnungsnummer: Bestellnummer:
// Kundennummer: Bestelldatum: Rechnungsdatum: Referenz: 400209-1028.S 400209.2026.84 400209 28.10.2026 27.11.2026 …").
// Las "etiquetas" en minúscula del principio son texto ("bitte Rechnungsnummer angeben:")
function columnPairs(t: string) {
  const out: { label: string; value: string; index: number }[] = [];
  for (const m of t.matchAll(new RegExp(`${LABELS}{3,}`, 'g'))) {
    const labels = m[0].split(/:\s+/).map(x => x.trim()).filter(Boolean);
    while (labels.length && /^[a-zäöü]/.test(labels[0])) labels.shift();
    if (labels.length < 3) continue;
    const start = m.index! + m[0].length;
    const vals = [...t.slice(start, start + 400).matchAll(/\S+/g)].slice(0, labels.length);
    labels.forEach((label, k) => { if (vals[k]) out.push({ label, value: vals[k][0].replace(/[,;]+$/, ''), index: start + vals[k].index! }); });
  }
  return out;
}
const sameShape = (x: string, v: string, exact = false) => shapeOf(x, exact).exec(v)?.[0] === v && Math.abs(x.length - v.length) <= 2;

function noOptions(t: string, history: HistoryInvoice[], ids: string[]) {
  const idSet = new Set(ids.map(squash));
  const shapes = [...new Set(history.slice(0, 10).map(h => h.vendorInvoiceNumber).filter(Boolean))];
  const best = new Map<string, { value: string; score: number; context: string }>();
  for (const m of t.matchAll(NO_TOKEN)) {
    const v = m[0].replace(/[._\-\/]+$/, '').replace(UNGLUE, '$1');
    if (v.length < 4 || !/\d/.test(v) || idSet.has(squash(v))) continue;
    // Un teléfono ("+34…") no es un nº de factura (feedback 29.12.2026)
    if (t[m.index! - 1] === '+') continue;
    // Principio de un IBAN escrito en grupos ("ES16 2100 0812 …", Estudio Fenix, feedback 17.12.2026)
    if (/^[A-Z]{2}\d{2}$/.test(v) && /^\s\d{4}\s/.test(t.slice(m.index! + m[0].length))) continue;
    // Código postal británico ("SO15 1GA", "RH20 3EW": dirección de Cox Consultancy, feedback 21.12.2026)
    if (/^[A-Z]{1,2}\d[A-Z\d]?$/.test(v) && /^\s\d[A-Z]{2}(?![A-Za-z\d])/.test(t.slice(m.index! + m[0].length))) continue;
    // Importes ("1.234,50" → "1.234") y miles sueltos no son nº
    if (/^\d+[.,]\d{1,2}$/.test(v) || new RegExp(`^(?:${DATE_RE.source})`).test(v) || /^\d{1,3}(?:[.,]\d{3})+$/.test(v) || /^[.,]\d{2}(?!\d)/.test(t.slice(m.index! + m[0].length))) continue;
    if (new RegExp(`^(?:${DATE_RE.source})$`).test(v) || /^\d{1,3}(?:[.,]\d{3})*[.,]\d{2}$/.test(v) || /^\d{4,5}$/.test(v) && !shapes.some(x => sameShape(x, v, true))) continue;
    const label = labelAt(t, m.index!);
    let score = 0;
    if (NO_GOOD.test(label)) score += 3;
    if (NO_INVOICE_WORD.test(label)) score += 2;
    if (NO_BAD.test(label)) score -= 5;
    // Etiqueta detrás del valor (itinerario de Lufthansa: "2202257372092 Ticket number / Ticketnummer")
    if (!/:\s*$/.test(t.slice(Math.max(0, m.index! - 3), m.index!)) && NO_AFTER.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 30))) score += 5;
    if (shapes.some(x => sameShape(x, v, true))) score += 4;
    else if (shapes.some(x => sameShape(x, v))) score += 2;
    if (/(?:^|\s)(doc|ref|referen|referencia|riferimento|beleg)/i.test(label)) score += 1;
    if (shapes.includes(v)) score -= 2;
    // Sin etiqueta mala, también los neutros (0): mejor una opción que el campo vacío
    if (score < 0 || score === 0 && NO_BAD.test(label)) continue;
    const prev = best.get(v);
    if (!prev || score > prev.score) best.set(v, { value: v, score, context: contextAt(t, m.index!, m[0].length) });
  }
  // Ticket de El Corte Inglés: cabecera "Vendedor T.T EmpCent Operac. Fecha Hora EdPlZn T" y debajo los valores
  // "72143910 9 0010021 03159242 15/dic/26": el nº es el de Operac. (salía EmpCent 0010021, el centro; feedback 17.12.2026)
  const eci = t.match(/Operac\.?\s+Fecha\b.{0,40}?\s(\d{6,10})\s+\d\s+(\d{5,8})\s+(\d{6,10})(?!\d)/);
  if (eci) best.set(eci[3], { value: eci[3], score: 10, context: `Operac. [${eci[3]}]` });
  for (const c of columnPairs(t)) {
    const v = c.value.replace(/[._\-\/]+$/, '');
    if (!/\d/.test(v) || dates(v).length || !NO_INVOICE_WORD.test(c.label) || !/(nummer|nr\.?$|no\.?$|n[º°]|number|numero|número|#)/i.test(c.label) || NO_BAD.test(c.label)) continue;
    const score = 8 + (shapes.some(x => sameShape(x, v)) ? 2 : 0);
    const prev = best.get(v);
    if (!prev || score > prev.score) best.set(v, { value: v, score, context: `${c.label}: [${v}]` });
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}
function dateOptions(t: string) {
  const today = Date.now(), best = new Map<string, { value: string; score: number; context: string }>();
  dates(t).forEach((d, k) => {
    const ms = Date.parse(d.iso);
    if (!isFinite(ms) || ms < today - 450 * 86400000 || ms > today + 45 * 86400000) return;
    // La etiqueta pegada a la fecha manda; las palabras de antes solo suman un poco
    const adj = labelAt(t, d.index), win = t.slice(Math.max(0, d.index - 40), d.index);
    let score = 1 + (k < 3 ? 1 : 0);
    // La etiqueta detrás del valor (itinerario de Lufthansa: "19NOV26 Date of issue / Ausstellungsdatum"; el pie
    // repite la fecha de impresión "Köln 10.12.2026" en cada página, feedback 10.12.2026)
    const next = t.slice(d.index + d.raw.length, d.index + d.raw.length + 30);
    const after = !DATE_GOOD.test(adj) && !DATE_WEAK.test(adj) && new RegExp(`^\\s*${DATE_GOOD.source}`, 'i').test(next);
    if (DATE_GOOD.test(adj)) score += 6;
    else if (after) score += 6;
    else if (DATE_WEAK.test(adj)) score += 2;
    else if (DATE_GOOD.test(win)) score += 2;
    // (con la etiqueta detrás, la de delante es del valor anterior: "Original Ticket 2202… 15DEC26 Date of issue",
    // Lufthansa, feedback 15.12.2026)
    if (DATE_BAD.test(adj) && !after) score -= 4;
    // "Fecha:" de un pedido o albarán ("Ref. Pedido: 1050044824 Fecha: 03/12/2026", Technogym, feedback 21.12.2026)
    else if (/(pedido|albar[aá]n|order|bestell|auftrag|lieferschein|delivery note)\W+\S+\W+(fecha|datum|date|data)\W*$/i.test(win)) score -= 4;
    // Justo detrás del nº de factura ("FACTURA <nº> <fecha>", feedback 29.12.2026)
    if (/(?:^|\s)(factura|rechnung|invoice|facture|fattura)\s+(?=\S*\d{4})[\w\-\/.]+\s+$/i.test(win)) score += 7;
    const prev = best.get(d.iso);
    if (!prev || score > prev.score) best.set(d.iso, { value: d.iso, score, context: contextAt(t, d.index, d.raw.length) });
  });
  for (const c of columnPairs(t)) {
    const d = dates(c.value)[0];
    if (!d || !best.has(d.iso)) continue;
    const prev = best.get(d.iso)!;
    if (DATE_GOOD.test(c.label)) best.set(d.iso, { value: d.iso, score: Math.max(prev.score, 8), context: `${c.label}: [${c.value}]` });
    else if (DATE_BAD.test(c.label) && prev.score < 5) prev.score -= 4;
  }
  return [...best.values()].filter(o => o.score > -2).sort((a, b) => b.score - a.score);
}

// Valor final de cada campo y opciones si hay dudas. Seguro: regla / e-factura, el sitio del modelo o una etiqueta
// aprendida (si las dos coinciden o solo hay una), o una etiqueta concreta con la forma de los nº anteriores. Dudoso:
// lo demás, también cuando el modelo y lo aprendido no coinciden
// Nº de factura en el nombre del fichero que también está en el PDF ("2026-12-03_R2026-0008_CRAZE_GROUP_AG.pdf" →
// R2026-0008): un trozo con letra y cifra (o con guion), que no sea una fecha (feedback 03.12.2026, STALUX)
export function fileNameNo(fileName: string, text: string) {
  const t = flat(text);
  const parts = fileName.replace(/\.[a-z0-9]{2,5}$/i, '').split(/[_\s]+/).filter(p => p.length >= 5 && /\d/.test(p) && (/[a-z]/i.test(p) || /\d-\d/.test(p)) && !/^\d{2,4}[-.]\d{2}[-.]\d{2,4}$/.test(p) && !/craze/i.test(p));
  // (no si en el PDF va tras una etiqueta que no es de nº de factura: Amazon UK nombra el abono con el "Original Invoice
  // Number", feedback 14.12.2026)
  // También sin la palabra delante ("Invoice-55D9E2C7-0037") y con el guion como espacio en el PDF ("Rechnungsnummer
  // 55D9E2C7 0037", Klaviyo, feedback 17.12.2026): se devuelve con guion, como se registran
  const variants = parts.flatMap(p => {
    const bare = p.replace(/^(?:invoice|inv|rechnung|re|rg|factura|fra|fattura|facture|bill|receipt|beleg)[-.]+(?=[^-.]*\d)/i, '');
    return bare !== p && bare.length >= 5 ? [p, bare] : [p];
  });
  // Letras y número separados por el texto del PDF ("F26220 CRAZE.pdf"; Estudio Fenix: "Factura n.º: F 15/12/2026" con el
  // 26220 en la línea de antes, feedback 17.12.2026): el número entero como palabra y las letras sueltas cerca
  const split = (p: string) => {
    const m = p.match(/^([A-Z]{1,4})[-.]?(\d{4,})$/i);
    if (!m) return false;
    for (const d of t.matchAll(new RegExp(`(?<![\\p{L}\\d.,])${m[2]}(?![\\p{L}\\d]|[.,]\\d)`, 'gu'))) {
      const near = t.slice(Math.max(0, d.index! - 100), d.index! + 100);
      if (new RegExp(`(?<![\\p{L}\\d])${m[1]}(?![\\p{L}\\d])`, 'u').test(near) && !NO_BAD.test(labelAt(t, d.index!))) return true;
    }
    return false;
  };
  // Año + nº ("Rechnung 2026_75 vom 22.12.2026 Mandant 70341.pdf"; el PDF de Dr. Vaih pone "Rechnung 2026" y "- 75" en
  // otra línea, feedback 22.12.2026): "2026-75" si el PDF trae el año y "-75" / "- 75"
  const yearNo = () => {
    const m = fileName.match(/(?<![\d.])(20\d{2})[_-](\d{1,6})(?![\d]|[_.-]\d)/);
    if (!m || !new RegExp(`(?<!\\d)${m[1]}(?!\\d)`).test(t) || !new RegExp(`(?<![\\d.,])(?:${m[1]}\\s*)?[-/]\\s?${m[2]}(?![\\d.,]?\\d)`).test(t)) return '';
    return `${m[1]}-${m[2]}`;
  };
  // (ni el nombre del emisor: "11_26_RECHNUG 4PAWS GmbH P1.pdf" daba "4PAWS" de "4PAWS GmbH" en vez del nº del sitio del
  // modelo "11-Q4-2026 P1", feedback 22.12.2026)
  return variants.find(p => [...t.matchAll(new RegExp(`(?<![\\p{L}\\d])${escapeRe(p).replace(/-/g, '[-\\s]')}(?![\\p{L}\\d])`, 'giu'))]
    .some(m => !NO_BAD.test(labelAt(t, m.index!)) && !LEGAL_FORM_AFTER.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 12)))) || variants.find(split) || yearNo();
}
const LEGAL_FORM_AFTER = /^\s*(GmbH|AG|SA|SAS|SL|SLU|S\.L\.|S\.A\.|Ltd|Limited|LLC|Inc|KG|SE|BV|B\.V\.|Srl|S\.r\.l\.|SpA|Sarl)\b/i;
// Referencia de acreedor ISO 11649 de la QR-Rechnung suiza ("Referenz RF49 R202 6000 …"): nunca es el nº de factura
const CREDITOR_REF = /^RF\d{2}/i;
export function fieldHelpFor(s: OcrSuggestion | null, text: string, history: HistoryInvoice[], ids: string[], learned?: { invoiceNo?: string[]; invoiceDate?: string[] }, fileName = '') {
  const t = flat(text);
  const help: FieldHelp = {};
  const values = { invoiceNo: s?.invoiceNo || '', invoiceDate: s?.invoiceDate || '' };
  const src = s?.source || { invoiceNo: (values.invoiceNo ? 'label' : 'guess') as FieldSource, invoiceDate: (values.invoiceDate ? 'label' : 'guess') as FieldSource };
  const shapes = history.slice(0, 10).map(h => h.vendorInvoiceNumber).filter(Boolean);

  const field = (key: 'invoiceNo' | 'invoiceDate', opts: { value: string; score: number; context: string }[], learnedValue: string, fits: (v: string) => boolean) => {
    let value = values[key], source = src[key];
    if (source === 'rule') return;
    let sure = false;
    if (learnedValue) {
      if (source === 'model' && value && value !== learnedValue) sure = false;
      else { value = learnedValue; sure = true; }
    } else if (source === 'model' && value) sure = true;
    // Una etiqueta concreta ("Rechnungsdatum:", también en columna) manda sobre el sitio del modelo y las etiquetas
    // genéricas: WIRmachenDRUCK con "Ihre UStID:" de más en la columna daba el Bestelldatum
    // (también el nº en un bloque de etiquetas en columna: "Rechnungsnummer: … 400209-1016.1", el modelo daba "400209-1016")
    const explicit = opts[0]?.score >= 8 && opts[0].value !== value && (opts[1]?.score ?? -9) <= opts[0].score - 4 ? opts[0] : null;
    if (explicit && (!learnedValue || learnedValue === explicit.value)) { value = explicit.value; sure = true; }
    else if (source === 'label' && value) sure = fits(value);
    if (!value && opts.length) value = opts[0].value;
    // Un candidato claro también es seguro: el único (una sola fecha posible en el PDF) o muy por delante del segundo
    const top = opts[0];
    if (!sure && value && top?.value === value && (opts.length === 1 ? top.score >= (key === 'invoiceDate' ? 1 : 5) : top.score >= 7 && opts[1].score <= top.score - 4)) sure = true;
    values[key] = value;
    if (sure) return;
    const list: FieldOption[] = [];
    const add = (v: string, context: string) => { if (v && !list.some(o => o.value === v) && list.length < 4) list.push({ value: v, context }); };
    if (value) add(value, opts.find(o => o.value === value)?.context || '');
    if (learnedValue) add(learnedValue, opts.find(o => o.value === learnedValue)?.context || '');
    for (const o of opts) add(o.value, o.context);
    help[key] = list;
  };
  if (values.invoiceNo && CREDITOR_REF.test(values.invoiceNo) && src.invoiceNo !== 'model') values.invoiceNo = '';
  const fromFile = fileName ? fileNameNo(fileName, text) : '';
  const noOpts = noOptions(t, history, ids).filter(o => !CREDITOR_REF.test(o.value) && o.value !== fromFile);
  if (fromFile) {
    // Con un nº tras una etiqueta de factura, el del fichero es solo una opción ("MH140_20260116.pdf": MH140 es "Unser
    // Zeichen", el nº es "Nr./No. 20260116", feedback 14.12.2026)
    // (y el sitio del modelo también manda sobre el fichero)
    noOpts.unshift({ value: fromFile, score: (src.invoiceNo === 'label' || src.invoiceNo === 'model') && values.invoiceNo ? 3 : 9, context: `file name ${fileName}` });
    // El nº de la etiqueta cortado en el espacio ("55D9E2C7" de "55D9E2C7 0037") lo completa el del fichero
    const cut = !!values.invoiceNo && fromFile.length > values.invoiceNo.length && fromFile.replace(/[-\s]/g, '').toUpperCase().startsWith(values.invoiceNo.replace(/[-\s]/g, '').toUpperCase());
    if (cut) noOpts[0].score = 9;
    if (!values.invoiceNo || src.invoiceNo === 'guess' || cut) values.invoiceNo = fromFile;
  }
  field('invoiceNo', noOpts, readLearned(t, learned?.invoiceNo, 'no'),
    v => !shapes.length || shapes.some(x => shapeOf(x).test(v)));
  field('invoiceDate', dateOptions(t), readLearned(t, learned?.invoiceDate, 'date'), () => true);
  return { values, help };
}

// Aprende del envío: la etiqueta delante del nº y de la fecha enviados (si están en el PDF)
export async function learnFields(company: string, vendor: string, text: string, invoiceNo: string, invoiceDate: string) {
  const t = flat(text || '');
  if (!t || !vendor) return;
  setDocDates(t);
  const found: { invoiceNo?: string; invoiceDate?: string } = {};
  // Etiquetas en columna: se aprende la etiqueta del mismo puesto
  const cols = columnPairs(t);
  const colNo = invoiceNo && cols.find(c => c.value.replace(/[._\-\/]+$/, '') === invoiceNo);
  const colDate = invoiceDate && cols.find(c => dates(c.value)[0]?.iso === invoiceDate && !DATE_BAD.test(c.label));
  if (colNo) found.invoiceNo = `col:${colNo.label}`;
  if (colDate) found.invoiceDate = `col:${colDate.label}`;
  if (invoiceNo && !colNo) {
    for (const m of t.matchAll(new RegExp(`(?<![\\p{L}\\d])${escapeRe(invoiceNo)}(?![\\p{L}\\d])`, 'giu'))) {
      const label = labelAt(t, m.index!);
      if (label && !NO_BAD.test(label)) { found.invoiceNo = label; if (NO_GOOD.test(label)) break; }
    }
  }
  if (invoiceDate && !colDate) {
    const hits = dates(t).filter(d => d.iso === invoiceDate).map(d => ({ label: labelAt(t, d.index) })).filter(h => h.label && !DATE_BAD.test(h.label));
    found.invoiceDate = (hits.find(h => DATE_GOOD.test(h.label)) || hits.find(h => DATE_WEAK.test(h.label)) || hits[0])?.label;
  }
  if (!found.invoiceNo && !found.invoiceDate) return;
  const all = await readSetting<LearnedFields>(fieldsKey(company), {});
  const cur = all[vendor] || {};
  for (const k of ['invoiceNo', 'invoiceDate'] as const) {
    const l = found[k];
    if (l) cur[k] = [l, ...(cur[k] || []).filter(x => x.toLowerCase() !== l.toLowerCase())].slice(0, 3);
  }
  all[vendor] = cur;
  await writeSetting(fieldsKey(company), all);
}

// ---------- Factura electrónica (ZUGFeRD / XRechnung) ----------
// Propuesta con las líneas del XML cuando el proveedor no tiene facturas en BC: cuenta y grupo de IVA, a mano
function fromEInvoiceLines(e: EInvoice): OcrSuggestion {
  return {
    documentType: e.creditNote ? 'credit_note' : 'invoice', invoiceNo: e.number, invoiceDate: e.issueDate, postingDate: e.issueDate,
    dueDate: e.dueDate, postingDescription: '', currency: e.currency, net: e.net, vat: e.vat, total: e.total,
    lines: e.lines.map(l => ({ lineType: 'Account', number: '', description: l.name.substring(0, 100), description2: (l.sellerId || '').substring(0, 50), quantity: Math.abs(l.quantity) || 1, unitCost: r2(Math.abs(l.amount) / (Math.abs(l.quantity) || 1)), taxCode: '' })),
    comment: `Lines taken from the e-invoice (${e.format}): choose the account and VAT group of each line.`,
  };
}

// Cabecera e importes exactos del XML sobre la propuesta del modelo: nº, fechas, divisa, tipo de documento y totales.
// Las líneas del modelo se reparten la base de cada % de IVA del XML según el % de su grupo de IVA (VAT Posting Setup);
// si los % no casan, el neto entero en la proporción del modelo
function applyEInvoice(s: OcrSuggestion, e: EInvoice, rates: Record<string, number>, warnings: string[]) {
  const sign = e.creditNote && (e.total ?? 0) < 0 ? -1 : 1;
  if (e.number) s.invoiceNo = e.number;
  // La factura electrónica manda: nº y fecha exactos
  s.source = { invoiceNo: e.number ? 'rule' : s.source?.invoiceNo || 'guess', invoiceDate: e.issueDate ? 'rule' : s.source?.invoiceDate || 'guess' };
  if (e.issueDate) {
    // La fecha de registro solo se queda si el modelo la toma de otro sitio (ETS/ATS…)
    if (!s.postingDate || s.postingDate === s.invoiceDate) s.postingDate = e.issueDate;
    s.invoiceDate = e.issueDate;
  }
  if (e.dueDate) s.dueDate = e.dueDate;
  if (e.currency) s.currency = e.currency;
  s.documentType = e.creditNote ? 'credit_note' : 'invoice';
  const net = e.net != null ? r2(e.net * sign) : null;
  s.net = net; s.vat = e.vat != null ? r2(e.vat * sign) : null; s.total = e.total != null ? r2(e.total * sign) : null;
  const ls = s.lines.filter(l => l.lineType !== 'Comment');
  if (net == null || !ls.length) return;
  const spread = (group: OcrLine[], amount: number) => {
    const sum = group.reduce((a, l) => a + l.quantity * l.unitCost, 0);
    let rest = amount;
    group.forEach((l, k) => {
      const part = k === group.length - 1 ? r2(rest) : r2(sum ? amount * (l.quantity * l.unitCost) / sum : amount / group.length);
      rest -= part;
      l.unitCost = r2(part / (l.quantity || 1));
    });
  };
  // Las líneas que salen del propio XML ya traen su importe
  if (ls.every(l => !l.number)) return;
  const taxes = e.taxes.filter(t => Math.abs(t.basis) >= 0.005);
  const byPct = new Map<number, OcrLine[]>();
  for (const l of ls) { const p = rates[l.taxCode]; if (p != null) byPct.set(p, [...(byPct.get(p) || []), l]); }
  const matched = taxes.length > 0 && taxes.every(t => byPct.has(t.pct)) && byPct.size === new Set(taxes.map(t => t.pct)).size && [...byPct.values()].flat().length === ls.length;
  if (matched) for (const t of taxes) spread(byPct.get(t.pct)!, r2(taxes.filter(x => x.pct === t.pct).reduce((a, x) => a + x.basis, 0) * sign));
  else {
    spread(ls, net);
    const xmlPcts = [...new Set(taxes.map(t => t.pct))].join(' / ');
    const linePcts = [...new Set(ls.map(l => rates[l.taxCode]).filter(p => p != null))].join(' / ');
    if (xmlPcts && linePcts && xmlPcts !== linePcts) warnings.push(`The e-invoice has VAT ${xmlPcts} % and the proposed VAT groups ${linePcts} %: check the VAT group of the lines.`);
  }
}

// ---------- Crear en BC ----------
export type OcrCreateInput = {
  vendor: string; invoiceNo: string; invoiceDate: string; postingDate: string; dueDate: string; postingDescription?: string;
  vatBusPostingGroup?: string; currency?: string; lines: OcrLine[]; ids?: string[]; force?: boolean;
  documentType?: 'invoice' | 'credit_note';
};

// Crea la Purchase Invoice, o el Purchase Credit Memo si es un abono, sin registrar (API v2) con las líneas de la
// página y el PDF adjunto. En el abono las cantidades e importes van en positivo, como en BC.
export async function createOcrInvoice(ctx: BcContext, input: OcrCreateInput, pdf?: { name: string; data: Uint8Array }) {
  const warnings: string[] = [];
  const credit = input.documentType === 'credit_note';
  const entity = credit ? 'purchaseCreditMemos' : 'purchaseInvoices';
  const linesEntity = credit ? 'purchaseCreditMemoLines' : 'purchaseInvoiceLines';
  const head = await bcRequest('POST', `${ctx.apiBase}/${entity}`, ctx.token, {
    vendorNumber: input.vendor, ...(credit ? { vendorCreditMemoNumber: input.invoiceNo } : { vendorInvoiceNumber: input.invoiceNo }),
    ...(input.invoiceDate ? (credit ? { creditMemoDate: input.invoiceDate } : { invoiceDate: input.invoiceDate }) : {}),
    ...(input.postingDate ? { postingDate: input.postingDate } : {}),
  });
  const id: string = head.id, no: string = head.number;
  const headUrl = `${ctx.apiBase}/${entity}(${id})`;
  const desc2: { sequence: number; text: string }[] = [];
  try {
    // Divisa de la factura si no es la del proveedor (Uber: AED); la divisa local va vacía. Antes de las líneas
    const lcy = companyCurrency(ctx.companyName);
    const want = input.currency?.trim().toUpperCase();
    if (want && want !== (head.currencyCode || lcy)) await bcRequest('PATCH', headUrl, ctx.token, { currencyCode: want === lcy ? '' : want });
    // Vencimiento después de la fecha (la fecha de factura lo recalcula con los términos de pago del proveedor)
    if (input.dueDate) await bcRequest('PATCH', headUrl, ctx.token, { dueDate: input.dueDate });
    // Las líneas estándar que BC añade al poner el proveedor no están en las facturas registradas: fuera
    const auto = await bcRequest('GET', `${headUrl}/${linesEntity}?$select=id`, ctx.token);
    for (const l of auto?.value || []) await bcRequest('DELETE', `${headUrl}/${linesEntity}(${l.id})`, ctx.token);
    // VAT Bus. Posting Group (Amazon Ads: UE) antes de las líneas, que lo toman de la cabecera; no está en v2
    if (input.vatBusPostingGroup?.trim()) {
      await bcRequest('PATCH', `${ctx.odataCompanyBase}/purchaseDocuments(${id})`, ctx.token, { vatBusPostingGroup: input.vatBusPostingGroup.trim() });
    }
    for (const l of input.lines) {
      const comment = l.lineType === 'Comment';
      const row = await bcRequest('POST', `${headUrl}/${linesEntity}`, ctx.token, comment
        ? { lineType: 'Comment', description: l.description }
        : {
          lineType: l.lineType, lineObjectNumber: l.number,
          // Abono: en positivo (BC ya lo resta); el PDF puede traerlo en negativo
          quantity: credit ? Math.abs(l.quantity) : l.quantity, unitCost: credit ? Math.abs(l.unitCost) : l.unitCost,
          ...(l.description ? { description: l.description } : {}), ...(l.description2 && !credit ? { description2: l.description2 } : {}),
          ...(l.taxCode ? { taxCode: l.taxCode } : {}),
        });
      // Las líneas de abono de la API v2 no tienen Description 2: se pone después por OData
      if (credit && l.description2 && row?.sequence) desc2.push({ sequence: row.sequence, text: l.description2 });
    }
  } catch (e) {
    // No dejar una factura a medias
    await bcRequest('DELETE', headUrl, ctx.token).catch(() => {});
    throw e;
  }
  if (desc2.length) {
    const w = await setCreditMemoDescription2(ctx, no, desc2).catch((e: any) => `Description 2 could not be set (${String(e.message).substring(0, 120)}), enter it in BC.`);
    if (w) warnings.push(w);
  }
  // La Posting Description no está en v2: por la página OData purchaseDocuments (por SystemId), como en Aduanas
  if (input.postingDescription?.trim()) {
    try {
      await bcRequest('PATCH', `${ctx.odataCompanyBase}/purchaseDocuments(${id})`, ctx.token, { postingDescription: input.postingDescription.trim().substring(0, 100) });
    } catch (e: any) {
      warnings.push(`Could not set the Posting Description (${String(e.message).substring(0, 160)}), enter it in BC.`);
    }
  }
  if (pdf) {
    try {
      await attachFile(ctx, id, pdf, credit ? 'Purchase Credit Memo' : 'Purchase Invoice');
    } catch (e: any) {
      warnings.push(`Could not attach the PDF (${String(e.message).substring(0, 160)}), attach it in BC.`);
    }
  }
  const after = await bcRequest('GET', headUrl, ctx.token).catch(() => null);
  return { id, no, net: after?.totalAmountExcludingTax ?? null, total: after?.totalAmountIncludingTax ?? null, currency: after?.currencyCode || '', warnings };
}

// Description 2 de las líneas de un abono (no está en las líneas de abono de la API v2): por el servicio OData de
// líneas de compra que la tenga (purchaseDocumentLines…), línea a línea por Document No. + Line No. (= sequence de v2)
async function setCreditMemoDescription2(ctx: BcContext, docNo: string, lines: { sequence: number; text: string }[]): Promise<string> {
  const root = ctx.odataCompanyBase.replace(/\/Company\(.*$/, '');
  const res = await fetch(root, { headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json' } });
  const names: string[] = res.ok ? ((await res.json()).value || []).map((s: any) => s.name) : [];
  const late = (n: string) => Number(/excel/i.test(n) && !/editable/i.test(n));
  const services = names.filter(n => /^purch(ase)?.?(document.?)?lines?/i.test(n) && !/posted|archiv|shipment|receipt/i.test(n)).sort((a, b) => late(a) - late(b));
  for (const name of services) {
    for (const [docField, lineField] of [['Document_No', 'Line_No'], ['documentNumber', 'lineNumber'], ['documentNo', 'lineNo']]) {
      const r = await fetch(odataUrl(`${ctx.odataCompanyBase}/${name}`, { $filter: `${docField} eq '${q(docNo)}'` }), {
        headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json;odata.metadata=full' },
      });
      if (!r.ok) continue;
      const rows: any[] = (await r.json()).value || [];
      if (!rows.length) continue;
      const field = Object.keys(rows[0]).find(k => /^description_?2$/i.test(k));
      if (!field) break;
      let done = 0;
      for (const l of lines) {
        const row = rows.find(x => Number(x[lineField]) === l.sequence);
        const link: string | undefined = row?.['@odata.editLink'];
        if (!link) continue;
        const url = /^https?:/.test(link) ? link : /^Company\(/i.test(link) ? `${root}/${link}` : `${ctx.odataCompanyBase}/${link}`;
        try { await bcRequest('PATCH', url, ctx.token, { [field]: l.text.substring(0, 50) }); done++; } catch { /* siguiente servicio */ }
      }
      if (done === lines.length) return '';
    }
  }
  return 'Description 2 could not be set on the credit memo lines, enter it in BC.';
}
