import { bcFetchAll, getBcContext, odataUrl } from '@/lib/bcClient';
import { cached, HOUR } from '@/lib/reporting/cache';
import { today } from '@/lib/reporting/period';
import { royaltyCodesByItem } from '@/lib/royalties';

// Intrastat (/intrastat, CRAZE GmbH): recreación del Power BI "Intrastat Report" (declaración de Versendung).
// Ventas = custom documentsLMComponents de CRAZE (LM_GmbH del Power BI) con los filtros del informe: sin componentes
// (component = false), VAT Bus. Posting Group <> 'NO UE' y USt-IdNr. (billToVATRegistrationNo) que no empiece por DE;
// además, solo entregas fuera de Alemania (país de envío distinto de DE y no vacío).
// Facturas y abonos (los abonos restan; decidido con finanzas el 30/11/2026, aunque el Power BI solo sumaba facturas).
// Artículo (Item_Card_Excel del Power BI, aquí custom items de CRAZE): descripción (las líneas sin ficha no salen, filtro
// "Description no está en blanco"), Warennummer = 8 primeros dígitos del Tariff No. (en los BOM, el del componente que más
// aporta al coste), Ursprungsland, Product Line,
// Royalty Code (de la ficha, como Royalties). Eigenmasse = cantidad × Gross Weight; Rechnungsbetrag = lineAmountEUR
// (la declaración los lleva en enteros, redondeados por fila).
// Se agrega por mes × país de envío × USt-IdNr. × artículo; la página agrupa por las columnas visibles.

const s = (v: any) => (v == null ? '' : String(v).trim());
const n = (v: any) => (typeof v === 'number' ? v : parseFloat(v) || 0);

export const FIRST_YEAR = 2023;

// USt-IdNr. del Handelspartner tal como la pide Destatis: sin espacios, puntos ni guiones; si no es un NIF de la UE
// (p. ej. un cliente suizo CHE… que recibe la mercancía en Francia, o sin NIF), QV999999999999
const EU_VAT = /^(AT|BE|BG|CY|CZ|DK|EE|EL|ES|FI|FR|HR|HU|IE|IT|LT|LU|LV|MT|NL|PL|PT|RO|SE|SI|SK|XI)[0-9A-Z]{2,13}$/;
export const UNKNOWN_VAT = 'QV999999999999';
export function intrastatVat(v: string) {
  const c = v.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^GR/, 'EL');
  return EU_VAT.test(c) ? c : UNKNOWN_VAT;
}

// Columnas fijas de la tabla "Intrastat" del Power BI (Versendung de CRAZE GmbH, Bayern)
// Valores de las declaraciones que presenta finanzas (05–07/2026)
export const INTRASTAT_CONSTANTS = {
  direction: 'V',          // Verkehrsrichtung: V = Versendung
  transaction: '11',       // Art des Geschäfts: 11 = Kauf / Verkauf
  transport: '3',          // Verkehrszweig: 3 = Straßenverkehr
  dispatchState: '',       // Versendungsmitgliedstaat (vacío en la Versendung)
  originRegion: '03',      // Ursprungsbundesland
  unit: '',                // Bes. Maßeinheit
};

// [descripción, Warennummer (8), Ursprungsland, Gross Weight, Product Line, Royalty Code]
export type IntrastatItem = [string, string, string, number, string, string];
// [mes 1-12, país de envío, USt-IdNr., artículo, cantidad, Eigenmasse kg, Rechnungsbetrag €]
export type IntrastatRow = [number, string, string, string, number, number, number];

async function intrastatItems(force: boolean): Promise<Record<string, [string, string, string, number, string]>> {
  return cached('intrastat:items3', 24 * HOUR, async () => {
    const ctx = await getBcContext('CRAZE');
    const [rows, std, bom] = await Promise.all([
      bcFetchAll(odataUrl(`${ctx.customApiBase}/items`, {
        $select: 'no,description,tariffNo,countryRegionOfOriginCode,grossWeight,line',
      }), ctx.token, 55_000),
      bcFetchAll(odataUrl(`${ctx.apiBase}/items`, { $select: 'number,unitCost' }), ctx.token, 55_000),
      bcFetchAll(odataUrl(`${ctx.customApiBase}/bomComponents`, {
        $filter: "type eq 'Item'", $select: 'parentItemNo,no,quantityPer',
      }), ctx.token, 55_000).catch(() => [] as any[]),
    ]);
    const cost = new Map(std.map((i: any) => [s(i.number), n(i.unitCost)]));
    const tariff = new Map(rows.map((i: any) => [s(i.no), s(i.tariffNo).replace(/\s/g, '').substring(0, 8)]));
    const comps = new Map<string, { no: string; per: number }[]>();
    for (const c of bom) {
      const p = s(c.parentItemNo);
      if (!comps.has(p)) comps.set(p, []);
      comps.get(p)!.push({ no: s(c.no), per: n(c.quantityPer) });
    }
    // Tariff No. que no es un código (p. ej. "BOM" en displays y packs): el del componente que más aporta al coste
    // unitario del BOM (cantidad por × unit cost); si ese componente también es un BOM, se baja un nivel más
    const resolve = (no: string, depth = 0): string => {
      const t = tariff.get(no) || '';
      if (!t || /^\d+$/.test(t) || depth > 3) return t;
      const best = (comps.get(no) || []).map(c => ({ ...c, v: c.per * (cost.get(c.no) || 0) })).sort((a, b) => b.v - a.v)[0];
      return best ? resolve(best.no, depth + 1) : t;
    };
    return Object.fromEntries(rows.map((i: any): [string, [string, string, string, number, string]] => [s(i.no), [
      s(i.description), resolve(s(i.no)), s(i.countryRegionOfOriginCode), n(i.grossWeight), s(i.line),
    ]]));
  }, force, { refreshAfterMs: 24 * HOUR });
}

export async function intrastatReport(year: number, month: number | null, force = false) {
  const mm = month ? String(month).padStart(2, '0') : '';
  const from = month ? `${year}-${mm}-01` : `${year}-01-01`;
  const lastDay = month ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 31;
  const to = month ? `${year}-${mm}-${lastDay}` : `${year}-12-31`;
  // Periodos cerrados hace más de 2 meses: casi no cambian, se renuevan una vez al día
  const old = new Date(`${to}T00:00:00Z`).getTime() < Date.now() - 60 * 24 * HOUR;
  const sales = await cached(`intrastat:lm6:${from}:${to}`, old ? 24 * HOUR : HOUR, async () => {
    const ctx = await getBcContext('CRAZE');
    const lm = await bcFetchAll(odataUrl(`${ctx.customApiBase}/documentsLMComponents`, {
      $filter: `postingDate ge ${from} and postingDate le ${to} and component eq false`,
      $select: 'documentType,postingDate,no,quantity,lineAmountEUR,shipToCountryRegionCode,billToVATRegistrationNo,vatBusPostingGroup',
    }), ctx.token, 55_000);
    const agg = new Map<string, [number, string, string, string, number, number]>();
    for (const l of lm) {
      if (s(l.vatBusPostingGroup) === 'NO UE' || s(l.billToVATRegistrationNo).startsWith('DE')) continue;
      // La Versendung solo recoge mercancía que sale de Alemania: fuera las entregas en DE (país de envío DE o vacío = DE en
      // BC), aunque el cliente tenga NIF de otro país o no tenga NIF (p. ej. Penny). El Power BI las dejaba pasar.
      if (['', 'DE'].includes(s(l.shipToCountryRegionCode))) continue;
      const m = Number(s(l.postingDate).substring(5, 7));
      const vat = intrastatVat(s(l.billToVATRegistrationNo));
      const key = `${m}|${s(l.shipToCountryRegionCode)}|${vat}|${s(l.no)}`;
      let r = agg.get(key);
      if (!r) { r = [m, s(l.shipToCountryRegionCode), vat, s(l.no), 0, 0]; agg.set(key, r); }
      r[4] += n(l.quantity); r[5] += n(l.lineAmountEUR);
    }
    return { rows: [...agg.values()], computedAt: new Date().toISOString() };
  }, force);

  const [items, royalties] = await Promise.all([
    intrastatItems(false),
    royaltyCodesByItem().catch(() => ({} as Record<string, string>)),
  ]);
  const usedItems: Record<string, IntrastatItem> = {};
  const rows: IntrastatRow[] = [];
  const missing = { lines: 0, amount: 0, items: new Set<string>() };
  const services = { amount: 0, items: new Set<string>() };   // sin código arancelario (servicios: B2C Sales, Supplier Charge…)
  for (const [m, ship, vat, no, qty, amount] of sales.rows) {
    const item = items[no];
    // Sin ficha de artículo (o sin descripción) no sale en el Power BI
    if (!item || !item[0]) { missing.lines++; missing.amount += amount; missing.items.add(no); continue; }
    if (!item[1]) { services.amount += amount; services.items.add(`${no} ${item[0]}`); continue; }
    usedItems[no] ??= [...item, royalties[no] || ''] as IntrastatItem;
    rows.push([m, ship, vat, no, qty, qty * item[3], amount]);
  }
  return {
    year, month, from, to: to > today() ? today() : to, computedAt: sales.computedAt,
    constants: INTRASTAT_CONSTANTS, rows, items: usedItems,
    missing: { lines: missing.lines, amount: missing.amount, items: [...missing.items].slice(0, 50) },
    services: { amount: services.amount, items: [...services.items].slice(0, 50) },
  };
}
