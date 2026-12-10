import { bcFetchAll, bcFetchByEntryRanges, BcContext, odataUrl } from '@/lib/bcClient';
import { cached, HOUR, readSetting } from '@/lib/reporting/cache';
import { logisticYear, INV_COLS } from '@/lib/logisticCost';
import { intergroupCustomers, isIntercompany } from '@/lib/royalties';

// Costs Increase Revision (/costs-increase, CRAZE GmbH): coste por euro facturado, por Business Unit y año, de
//   1. Envío (logística de salida): cuenta 6740 00 Ausgangsfrachten de cada mes (años cerrados: setting
//      costsIncrease:shippingFixed; resto: BC), repartida entre BU como el Total Charges de Logistic Cost de ese mes
//      (src/lib/logisticCost.ts; cada factura según la venta de cada BU en ella). La tabla no recoge todo el flete
//      (Amazon, REWE Logistics, otras agencias, abonos de M+F…), por eso el total sale de la cuenta.
//   2. Importación: Container + Import + Zoll + Service Log de cada contenedor del Excel COGS (hoja COST OF GOODS, subido
//      en la página; setting costsIncrease:cogs). Sin las filas con contenedor "Reassigned" (sus importes ya están
//      repartidos por contenedor en las columnas "… REASSIGNED", que se suman a Service Log y Container).
//      BU del contenedor: sus facturas de Goods (INVOICE NUMBER = Vendor Invoice No. de la factura de compra registrada)
//      → líneas de artículo → Business Unit del artículo, ponderado por el importe de Goods de cada factura.
//      Contenedor marítimo sin un coste: media de ese coste en los contenedores del mismo mes (si ninguno lo tiene, la
//      de los 3 meses anteriores más cercanos con datos). Mes = CONTAINER DATE.
//      Zoll que falta: arancel teórico de sus artículos (Goods de cada factura × % arancel medio de sus líneas, según el
//      campo tariff de la ficha del artículo) × factor de calibración (Zoll real / arancel teórico de los contenedores con
//      Zoll; recoge que el valor en aduana es CIF y no solo goods). Sin facturas enlazadas, la media del mes.
//      Contenedores sin factura enlazada (y costes sin contenedor): se reparten con el mix de BU del mes.
//      Imputación a la venta (en la página): % = coste de importación / GOODS de los contenedores de la BU en los 12 meses
//      hasta el mes de la venta (si la BU no tiene contenedores, el de todas), × coste del producto vendido.
//      En el futuro el COGS se meterá en la app; solo cambiará cogsRows().
//   3. Almacenaje: cuenta 6740 01 Lagerkosten de cada mes (2024: BWA DATEV; 2025: DATEV ene–nov + cierre JAB en dic;
//      desde 2026: movimientos de la cuenta en BC; los años cerrados en el setting costsIncrease:storageFixed), repartida entre los artículos en stock a fin de ese mes según sus m³
//      (o por huecos de pallet: stock ÷ uds por pallet redondeado hacia arriba, mínimo 1 por artículo y almacén)
//      (stock en las locations M+F y HUETTEMANN, × Cubage / Qty per UoM de su unidad OUTER, INNER o PAL).
//   4. Producto: Total_Product_Cost de cada línea de la LM (Documents_LM_Components_Excel, sin filas Main Item). Líneas de
//      artículo con venta y sin coste: cantidad × coste unitario medio del artículo en sus otras líneas del año; si no
//      tiene, el Unit Cost de la ficha; si no, su precio medio de compra (purchInvLines); si no, venta × % de coste de
//      producto de su BU en el año (artículos sin ningún coste en BC).
// Venta (base): Net_Turnover de las líneas de la LM (facturas − abonos; venta después de bonus, rappels y skonto; si no
// viene, Line_Amount_LCY). Sin intercompañía (misma regla que Royalties: forma de pago INTERGROUP, cliente "CRAZE …",
// dimensión Craze Intercompany o grupo IVA INTERCOMPANY): fuera la venta, el coste y su envío.

export const FIRST_YEAR = 2024;
export const BUS = ['CRAZE TOYS', 'COSMETICS', 'PUBLISHING', 'PASMO TOYS'] as const;   // '' = artículo sin BU / línea sin artículo
const LM = 'Documents_LM_Components_Excel';
const s = (v: any) => (v == null ? '' : String(v).trim());
const n = (v: any) => Number(v) || 0;
const r2 = (v: number) => Math.round(v * 100) / 100;
const addDays = (d: string, k: number) => new Date(Date.parse(`${d}T00:00:00Z`) + k * 86400000).toISOString().substring(0, 10);

function monthParts(from: string, to: string): [string, string][] {
  const parts: [string, string][] = [];
  for (let d = from; d <= to;) {
    const [y, m] = d.split('-').map(Number);
    const end = new Date(Date.UTC(y, m, 0)).toISOString().substring(0, 10);
    parts.push([d, end < to ? end : to]);
    d = addDays(end, 1);
  }
  return parts;
}

// Business Unit de cada artículo (API custom items)
async function itemBus(ctx: BcContext): Promise<Map<string, string>> {
  const items = await bcFetchAll(odataUrl(`${ctx.customApiBase}/items`, { $select: 'no,businessUnit' }), ctx.token, 120_000);
  return new Map(items.map((i: any) => [s(i.no), s(i.businessUnit)]));
}

// ---------- Venta, coste del producto y envío (por año) ----------

export const SALES_COLS = ['sales', 'product', 'logistic'] as const;
export type SalesYear = {
  year: number; from: string; to: string; computedAt: string;
  rows: (string | number)[][];                       // [mes 1-12, BU, ...SALES_COLS]
  logisticUnassigned: number;                        // Total Charges de facturas que no están en la LM
  logisticTotal: number[];                           // por mes: Total Charges de todas las facturas (también intercompañía)
  intercompany: { sales: number; product: number; logistic: number };   // lo excluido
  // Por Shipment Method de la LM: [mes, BU, método, venta, coste Logistic Cost enlazado, Logistic_Cost de la LM,
  //   facturas (repartidas por la venta de cada BU en la factura), pallets enviados, envíos, facturas sin coste, venta de ellas]
  byShipment: (string | number)[][];
  items: Record<string, number>;                     // artículo → venta del año (para el almacenaje por producto)
  // Año en curso: último mes con el Logistic Cost cargado (los meses finales en los que menos de la mitad de la venta
  // facturada desde M+F tiene coste de envío se excluyen de todo el informe); 12 en años cerrados
  lastMonth: number;
  coverage: number[];                                // por mes: % de la venta facturada desde M+F con coste de envío
  productEstimated: { amount: number; sales: number; lines: number; noCost: number; byRatio: number; byRatioSales: number };   // coste estimado de líneas sin coste
  shippingGl: number[];                              // por mes: cuenta 6740 00 Ausgangsfrachten
  shippingSource: string;
};
export const SHIPPING_ACCOUNT = '6740 00';
export const SHIPPING_FIXED_SETTING = 'costsIncrease:shippingFixed';
const MIN_COVERAGE = 0.5;

export async function salesYear(ctx: BcContext, company: string, year: number, force = false): Promise<SalesYear> {
  const today = new Date().toISOString().substring(0, 10);
  const closed = `${year}-12-31` < today;
  const fixed = (await readSetting<StorageFixed>(SHIPPING_FIXED_SETTING, {}))[String(year)];
  return cached(`costsIncrease12:${company}:${year}:${fixed ? 'f' : 'bc'}`, closed ? 7 * 24 * HOUR : 24 * HOUR, () => computeSales(ctx, company, year, today, fixed), force,
    { refreshAfterMs: closed ? 7 * 24 * HOUR : HOUR });
}

async function computeSales(ctx: BcContext, company: string, year: number, today: string, fixed?: { source: string; months: number[] }): Promise<SalesYear> {
  const from = `${year}-01-01`;
  const to = `${year}-12-31` < today ? `${year}-12-31` : today;
  const SELECT = 'Document_Type,Document_No,Document_Line_No,Posting_date,Type,No,Main_Item_CRZ,Component,Line_Amount_LCY,Net_Turnover,Total_Product_Cost,Quantity,Location_Code,Bill_to_Customer_No,Bill_to_Customer_Name,Customer_Dimension_Name,VAT_Bus_Posting_Group,Shipment_Method_Code,Logistic_Cost';
  const [chunks, bus, logistic, cards, icSet] = await Promise.all([
    Promise.all(monthParts(from, to).map(([a, b]) => bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${LM}`, {
      $filter: `Posting_date ge ${a} and Posting_date le ${b}`, $select: SELECT,
    }), ctx.token, 180_000))),
    itemBus(ctx),
    logisticYear(ctx, company, year),
    bcFetchAll(odataUrl(`${ctx.apiBase}/items`, { $select: 'number,unitCost' }), ctx.token, 120_000)
      .then(rows => new Map(rows.map((i: any) => [s(i.number), n(i.unitCost)] as [string, number]))).catch(() => new Map<string, number>()),
    intergroupCustomers(company).catch(() => new Set<string>()),
  ]);
  // Venta neta de la línea e intercompañía
  const val = (r: any) => (r.Net_Turnover == null ? n(r.Line_Amount_LCY) : n(r.Net_Turnover));
  const isIc = (r: any) => isIntercompany({ custNo: s(r.Bill_to_Customer_No), custName: s(r.Bill_to_Customer_Name), dim: s(r.Customer_Dimension_Name), vatBus: s(r.VAT_Bus_Posting_Group) } as any, icSet);
  const ic = { sales: 0, product: 0, logistic: 0 };
  const icDocs = new Set<string>();
  // Coste unitario medio de cada artículo en las líneas del año que sí tienen coste
  const unitAcc = new Map<string, { cost: number; qty: number }>();
  for (const r of chunks.flat()) {
    if (r.Main_Item_CRZ === true || !/item/i.test(s(r.Type)) || !n(r.Total_Product_Cost) || !n(r.Quantity)) continue;
    const u = unitAcc.get(s(r.No)) || { cost: 0, qty: 0 };
    u.cost += Math.abs(n(r.Total_Product_Cost)); u.qty += Math.abs(n(r.Quantity));
    unitAcc.set(s(r.No), u);
  }
  const est = { amount: 0, sales: 0, lines: 0, noCost: 0, byRatio: 0, byRatioSales: 0 };
  // Artículos sin coste en la LM ni en la ficha: precio medio de compra
  const needsCost = (r: any) => r.Main_Item_CRZ !== true && /item/i.test(s(r.Type)) && /invoice|credit/i.test(s(r.Document_Type))
    && !n(r.Total_Product_Cost) && val(r) && n(r.Quantity) && !isIc(r);
  const noUnit = [...new Set(chunks.flat().filter(r => needsCost(r) && !unitAcc.get(s(r.No))?.qty && !cards.get(s(r.No))).map(r => s(r.No)))];
  const purchUnit = new Map<string, number>();
  for (let i = 0; i < noUnit.length; i += 15) {
    const part = noUnit.slice(i, i + 15);
    const rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/purchInvLines`, {
      $filter: part.map(no => `no eq '${no.replace(/'/g, "''")}'`).join(' or '), $select: 'no,type,quantity,amount',
    }), ctx.token, 120_000).catch(() => [] as any[]);
    const acc = new Map<string, { a: number; q: number }>();
    for (const l of rows) { if (!/item/i.test(s(l.type)) || !n(l.quantity)) continue; const x = acc.get(s(l.no)) || { a: 0, q: 0 }; x.a += n(l.amount); x.q += n(l.quantity); acc.set(s(l.no), x); }
    for (const [no, x] of acc) if (x.q > 0 && x.a > 0) purchUnit.set(no, x.a / x.q);
  }
  // % de coste de producto de cada BU en el año (líneas con coste)
  const buAcc = new Map<string, { cost: number; sales: number }>();
  for (const r of chunks.flat()) {
    if (r.Main_Item_CRZ === true || !/item/i.test(s(r.Type)) || !/invoice|credit/i.test(s(r.Document_Type)) || !n(r.Total_Product_Cost) || isIc(r)) continue;
    const bu = bus.get(s(r.No)) || '';
    const x = buAcc.get(bu) || { cost: 0, sales: 0 };
    x.cost += n(r.Total_Product_Cost); x.sales += val(r);
    buAcc.set(bu, x);
  }
  const all = [...buAcc.values()].reduce((t, x) => ({ cost: t.cost + x.cost, sales: t.sales + x.sales }), { cost: 0, sales: 0 });
  // Solo con una base suficiente (si no, p. ej. "sin BU", sale un % absurdo): si no, el % de toda la empresa
  const buRatio = (bu: string) => { const x = buAcc.get(bu); return x && x.sales >= 500_000 ? x.cost / x.sales : all.sales ? all.cost / all.sales : 0; };
  // Cuenta 6740 00 por mes
  let shippingGl: number[] = Array(12).fill(0), shippingSource = 'BC';
  if (fixed) { shippingGl = fixed.months.slice(0, 12); shippingSource = fixed.source; }
  else {
    const gl = await bcFetchAll(odataUrl(`${ctx.apiBase}/generalLedgerEntries`, {
      $filter: `accountNumber eq '${SHIPPING_ACCOUNT}' and postingDate ge ${from} and postingDate le ${year}-12-31`, $select: 'postingDate,debitAmount,creditAmount',
    }), ctx.token, 120_000);
    for (const e of gl) shippingGl[Number(s(e.postingDate).substring(5, 7)) - 1] += n(e.debitAmount) - n(e.creditAmount);
    shippingGl = shippingGl.map(r2);
  }

  const cells = new Map<string, number[]>();   // `${mes}|${bu}` → SALES_COLS
  const cell = (m: number, bu: string) => {
    const k = `${m}|${bu}`;
    if (!cells.has(k)) cells.set(k, SALES_COLS.map(() => 0));
    return cells.get(k)!;
  };
  const docBu = new Map<string, Map<string, number>>();   // documento → BU → |venta|
  const ship = new Map<string, number[]>();   // `${mes}|${BU}|${método}` → [venta, coste tabla, coste LM, facturas, pallets, envíos,
  //   facturas sin coste logístico, venta de las facturas sin coste]
  const shipCell = (m: number, bu: string, method: string) => { const k = `${m}|${bu}|${method}`; if (!ship.has(k)) ship.set(k, [0, 0, 0, 0, 0, 0, 0, 0]); return ship.get(k)!; };
  const docMethod = new Map<string, string>();
  const docMonth = new Map<string, number>();   // facturas (no abonos) → mes
  const docSales = new Map<string, Map<string, number>>();   // factura → BU → venta neta
  const itemSales: Record<string, number> = {};
  const mfInv = new Map<string, { m: number; sales: number }>();   // factura → venta de líneas con location M+F
  // Display/BOM (Main Item) desglosado en componentes: se usan los componentes (con la BU de cada uno), pero su venta se
  // escala para que sume lo facturado en la línea del Main Item (a veces los componentes suman más o menos)
  const lineKey = (r: any) => `${s(r.Document_Type)}|${s(r.Document_No)}|${s(r.Document_Line_No)}`;
  const bom = new Map<string, { main: number; comp: number }>();
  for (const r of chunks.flat()) {
    if (r.Main_Item_CRZ !== true && r.Component !== true) continue;
    const g = bom.get(lineKey(r)) || { main: 0, comp: 0 };
    if (r.Main_Item_CRZ === true) g.main += val(r); else g.comp += val(r);
    bom.set(lineKey(r), g);
  }
  for (const r of chunks.flat()) {
    if (r.Main_Item_CRZ === true) continue;
    if (!/invoice|credit/i.test(s(r.Document_Type))) continue;
    const m = Number(s(r.Posting_date).substring(5, 7));
    const bu = /item/i.test(s(r.Type)) ? bus.get(s(r.No)) || '' : '';
    const g = r.Component === true ? bom.get(lineKey(r)) : undefined;
    const amount = g && g.comp && g.main ? val(r) * (g.main / g.comp) : val(r);
    if (isIc(r)) { ic.sales += amount; ic.product += n(r.Total_Product_Cost); icDocs.add(s(r.Document_No)); continue; }
    const c = cell(m, bu);
    c[0] += amount;
    let cost = n(r.Total_Product_Cost);
    if (!cost && amount && /item/i.test(s(r.Type)) && n(r.Quantity)) {
      const u = unitAcc.get(s(r.No));
      const unit = u?.qty ? u.cost / u.qty : cards.get(s(r.No)) || purchUnit.get(s(r.No)) || 0;
      // Mismo signo que la venta (factura +, abono −), como el Total_Product_Cost de la LM
      cost = Math.sign(amount) * Math.abs(n(r.Quantity)) * unit;
      if (!cost) { cost = amount * buRatio(bu); est.byRatio += cost; est.byRatioSales += amount; }
      if (cost) { est.amount += cost; est.sales += amount; est.lines++; } else est.noCost += amount;
    }
    c[1] += cost;
    const method = s(r.Shipment_Method_Code) || '(blank)';
    const sc = shipCell(m, bu, method);
    sc[0] += amount; sc[2] += n(r.Logistic_Cost);
    if (!docMethod.has(s(r.Document_No))) docMethod.set(s(r.Document_No), method);
    if (/invoice/i.test(s(r.Document_Type))) {
      docMonth.set(s(r.Document_No), m);
      const ds = docSales.get(s(r.Document_No)) || new Map<string, number>();
      ds.set(bu, (ds.get(bu) || 0) + amount);
      docSales.set(s(r.Document_No), ds);
    }
    if (/item/i.test(s(r.Type)) && s(r.No)) itemSales[s(r.No)] = (itemSales[s(r.No)] || 0) + amount;
    const no = s(r.Document_No);
    if (/invoice/i.test(s(r.Document_Type)) && s(r.Location_Code) === 'M+F') {
      const x = mfInv.get(no) || { m, sales: 0 };
      x.sales += amount;
      mfInv.set(no, x);
    }
    if (!docBu.has(no)) docBu.set(no, new Map());
    const d = docBu.get(no)!;
    d.set(bu, (d.get(bu) || 0) + Math.abs(amount));
  }

  // Envío: Total Charges de cada factura, repartido por la venta de cada BU en la factura
  const tc = 3 + INV_COLS.indexOf('totalCharges');
  let logisticUnassigned = 0;
  const logisticTotal: number[] = Array(12).fill(0);
  for (const inv of logistic.invoices) {
    const charges = Number(inv[tc]) || 0;
    if (!charges) continue;
    const m = Number(String(inv[1]).substring(5, 7));
    logisticTotal[m - 1] += charges;
    // Envío de facturas intercompañía: fuera (cuenta en el total del mes para escalar la cuenta 6740 00)
    if (icDocs.has(String(inv[0])) && !docBu.has(String(inv[0]))) { ic.logistic += charges; continue; }
    const shares = docBu.get(String(inv[0]));
    const tot = shares ? [...shares.values()].reduce((a, b) => a + b, 0) : 0;
    if (!shares || !tot) { cell(m, '')[2] += charges; logisticUnassigned += charges; shipCell(m, '', '(not linked)')[1] += charges; continue; }
    const method = docMethod.get(String(inv[0])) || '(blank)';
    const pallets = Number(inv[3 + INV_COLS.indexOf('pallets')]) || 0, shipments = Number(inv[3 + INV_COLS.indexOf('shipments')]) || 0;
    for (const [bu, v] of shares) {
      cell(m, bu)[2] += charges * (v / tot);
      const sc = shipCell(m, bu, method);
      sc[1] += charges * (v / tot); sc[4] += pallets * (v / tot); sc[5] += shipments * (v / tot);
    }
  }

  const rows = [...cells.entries()].map(([k, v]) => {
    const [m, bu] = k.split('|');
    return [Number(m), bu, ...v.map(r2)];
  }).sort((a, b) => (a[0] as number) - (b[0] as number) || String(a[1]).localeCompare(String(b[1])));
  for (const k of Object.keys(itemSales)) itemSales[k] = r2(itemSales[k]);

  // Cobertura del Logistic Cost por mes y último mes utilizable del año en curso
  const charged = new Set(logistic.invoices.filter(i => Number(i[tc]) > 0).map(i => String(i[0])));
  const cov = Array.from({ length: 12 }, () => ({ all: 0, with: 0 }));
  for (const [no, x] of mfInv) { if (x.sales <= 0) continue; cov[x.m - 1].all += x.sales; if (charged.has(no)) cov[x.m - 1].with += x.sales; }
  const coverage = cov.map(c => (c.all ? Math.round((c.with / c.all) * 1000) / 1000 : 0));
  let lastMonth = 12;
  if (to < `${year}-12-31`) {
    lastMonth = Number(to.substring(5, 7));
    while (lastMonth > 1 && coverage[lastMonth - 1] < MIN_COVERAGE) lastMonth--;
  }
  return { year, from, to, computedAt: new Date().toISOString(), rows, logisticUnassigned: r2(logisticUnassigned), items: itemSales,
    byShipment: (() => {
      // Facturas por método: cada factura cuenta 1, repartida entre sus BU según su venta
      for (const [no, m] of docMonth) {
        const shares = docBu.get(no);
        const tot = shares ? [...shares.values()].reduce((a, b) => a + b, 0) : 0;
        if (!shares || !tot) continue;
        const noCost = !charged.has(no);
        for (const [bu, v] of shares) {
          const sc = shipCell(m, bu, docMethod.get(no) || '(blank)');
          sc[3] += v / tot;
          if (noCost) { sc[6] += v / tot; sc[7] += docSales.get(no)?.get(bu) || 0; }
        }
      }
      return [...ship.entries()].map(([k, v]) => { const [m, bu, method] = k.split('|'); return [Number(m), bu, method, r2(v[0]), r2(v[1]), r2(v[2]), Math.round(v[3] * 1000) / 1000, Math.round(v[4] * 100) / 100, Math.round(v[5] * 100) / 100, Math.round(v[6] * 1000) / 1000, r2(v[7])]; });
    })(),
    logisticTotal: logisticTotal.map(r2), intercompany: { sales: r2(ic.sales), product: r2(ic.product), logistic: r2(ic.logistic) }, lastMonth, coverage, shippingGl, shippingSource,
    productEstimated: { amount: r2(est.amount), sales: r2(est.sales), lines: est.lines, noCost: r2(est.noCost), byRatio: r2(est.byRatio), byRatioSales: r2(est.byRatioSales) } };
}

// ---------- Importación (Excel COGS) ----------

// Fila del Excel COGS ya leída en el navegador (importes en positivo = coste):
// [invoiceDate, type, supplier, invoiceNo, btInvoiceNo, container, containerDate, goods, serviceLog, container, import, zoll]
export type CogsRow = [string, string, string, string, string, string, string, number, number, number, number, number];
export type CogsFile = { name: string; uploadedAt: string; by: string; rows: CogsRow[] };
export const COGS_SETTING = 'costsIncrease:cogs';

// Origen de los costes de importación. Hoy: el Excel subido; en el futuro, los datos de COGS de la app.
export async function cogsRows(): Promise<CogsFile | null> {
  return readSetting<CogsFile | null>(COGS_SETTING, null);
}

export const IMPORT_COMPS = ['container', 'import', 'zoll', 'serviceLog'] as const;
type Comp = typeof IMPORT_COMPS[number];
export type ImportContainer = {
  id: string; month: string; goods: number;
  costs: Record<Comp, number>;
  // Coste estimado: 'month' = media del mes; 'YYYY-MM' = media de ese mes anterior
  // 'tariff' = Zoll calculado con el arancel de sus artículos
  est: Partial<Record<Comp, string>>;
  dutyCalc?: number | null;                  // arancel teórico (goods × % de la ficha), sin calibrar
  bu: Record<string, number>;              // BU → parte (suma 1)
  alloc: 'items' | 'mix';                   // por los artículos de sus facturas, o con el mix de BU del mes
  invoices: number; matched: number;        // facturas de Goods y cuántas se han encontrado en BC
  // Valor a HAP (UVP): BU → [Σ cantidad × UVP de la ficha, goods que cubre] (líneas de artículo con UVP de sus facturas)
  uvp?: Record<string, [number, number]>;
};
export type ImportData = {
  computedAt: string; file: { name: string; uploadedAt: string; by: string } | null;
  containers: ImportContainer[];
  unmatchedInvoices: string[];              // nº de factura de Goods sin factura de compra en BC
  zollFactor: number | null;                // Zoll real / arancel teórico de los contenedores con Zoll
};

const OCEAN = /^[A-Z]{4}\d{7}$/;
const norm = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, '');
// Mismo número con las partes en otro orden (SML-163-1955 = 1955-SML-163, como en Aduanas)
const tok = (v: string) => (v.toUpperCase().match(/[A-Z]+|\d+/g) || []).sort().join('-');

export async function importData(ctx: BcContext, company: string, force = false): Promise<ImportData> {
  const file = await cogsRows();
  if (!file) return { computedAt: new Date().toISOString(), file: null, containers: [], unmatchedInvoices: [], zollFactor: null };
  return cached(`costsIncreaseImport7:${company}:${file.uploadedAt}`, 24 * HOUR, () => computeImport(ctx, file), force, { refreshAfterMs: 12 * HOUR });
}

async function computeImport(ctx: BcContext, file: CogsFile): Promise<ImportData> {
  // Desde el año anterior al primero: el % de importación de cada venta usa los contenedores de los 12 meses previos
  const fromMonth = `${FIRST_YEAR - 1}-01`;
  type C = { id: string; months: Map<string, number>; goods: number; costs: Record<Comp, number>; invs: Map<string, { goods: number; supplier: string }> };
  const cs = new Map<string, C>();
  for (const r of file.rows) {
    const [invDate, , supplier, invNo, btNo, contRaw, contDate, goods, sl, ct, im, z] = r;
    const cont = s(contRaw);
    if (/^reassigned$/i.test(cont)) continue;
    const month = (contDate || invDate).substring(0, 7);
    if (!month) continue;
    // Sin contenedor ("", "-"): un grupo por mes, siempre con el mix de BU
    const id = !cont || /^[-–]+$/.test(cont) ? `—|${month}` : cont;
    if (!cs.has(id)) cs.set(id, { id, months: new Map(), goods: 0, costs: { container: 0, import: 0, zoll: 0, serviceLog: 0 }, invs: new Map() });
    const c = cs.get(id)!;
    c.goods += goods;
    c.months.set(month, (c.months.get(month) || 0) + Math.abs(goods) + 1e-9);
    c.costs.serviceLog += sl; c.costs.container += ct; c.costs.import += im; c.costs.zoll += z;
    if (goods && (invNo || btNo)) {
      const k = invNo || btNo;
      const prev = c.invs.get(k);
      c.invs.set(k, { goods: (prev?.goods || 0) + goods, supplier });
      if (btNo && btNo !== invNo) c.invs.get(k)!.supplier = supplier;
    }
  }
  // Mes del contenedor: el de más Goods (o el primero)
  const list = [...cs.values()].map(c => {
    const month = [...c.months.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    return { ...c, month: c.id.startsWith('—|') ? c.id.substring(2) : month };
  }).filter(c => c.month >= fromMonth);

  // Facturas de compra registradas por Vendor Invoice No. y sus líneas de artículo
  // Claves de búsqueda, de la más exacta a la más laxa; las laxas exigen el mismo proveedor (primera palabra):
  // número tal cual, partes en otro orden, letras + número principal (SML-163-1955 escrito por SML-162-1955 en BC)
  // y solo el número principal (GT1628 = 1628 de GT International)
  const keysOf = (v: string): [string, boolean][] => {
    const main = (v.match(/\d+/g) || []).sort((x, y) => y.length - x.length)[0] || '';
    const letters = (v.toUpperCase().match(/[A-Z]+/g) || []).join('');
    return [[norm(v), false], [tok(v), false], ...(main.length >= 3 ? [[`L:${letters}|${main}`, true], [`D:${main}`, true]] as [string, boolean][] : [])];
  };
  const allInvNos = new Set<string>();
  for (const c of list) for (const k of c.invs.keys()) for (const [x] of keysOf(k)) allInvNos.add(x);
  const [headers, bus, cardsT] = await Promise.all([
    bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Posted_Purchase_Invoice_Excel`, {
      $filter: `Posting_Date ge ${addDays(`${FIRST_YEAR - 1}-01-01`, -150)}`, $select: 'No,Vendor_Invoice_No,Buy_from_Vendor_Name',
    }), ctx.token, 180_000),
    itemBus(ctx),
    // % de arancel de la ficha del artículo (algún valor viene como fracción: 0.065 = 6,5 %)
    // y UVP (HAP) de la ficha, para valorar la mercancía a precio de venta recomendado
    bcFetchAll(odataUrl(`${ctx.customApiBase}/items`, { $select: 'no,tariff,uvp' }), ctx.token, 120_000),
  ]);
  const tariffs = new Map(cardsT.map((i: any) => { const t = n(i.tariff); return [s(i.no), t > 0 && t < 0.3 ? t * 100 : t] as [string, number]; }));
  const uvpOf = new Map(cardsT.map((i: any) => [s(i.no), n(i.uvp)] as [string, number]));
  const byVendorInv = new Map<string, { no: string; vendor: string }[]>();
  for (const h of headers) {
    for (const [k] of keysOf(s(h.Vendor_Invoice_No))) {
      if (!k || !allInvNos.has(k)) continue;
      if (!byVendorInv.has(k)) byVendorInv.set(k, []);
      byVendorInv.get(k)!.push({ no: s(h.No), vendor: s(h.Buy_from_Vendor_Name) });
    }
  }
  const firstWord = (v: string) => (v.toUpperCase().match(/[A-Z0-9]+/g) || [''])[0];
  // Facturas candidatas (las del mismo proveedor primero)
  const candidates = (invNo: string, supplier: string): string[] => {
    for (const [k, strict] of keysOf(invNo)) {
      let list = byVendorInv.get(k) || [];
      if (strict) list = list.filter(c => firstWord(c.vendor) === firstWord(supplier));
      if (!list.length) continue;
      return [...list].sort((x, y) => Number(firstWord(y.vendor) === firstWord(supplier)) - Number(firstWord(x.vendor) === firstWord(supplier))).map(c => c.no);
    }
    return [];
  };
  const docs = new Set<string>();
  for (const c of list) for (const [k, v] of c.invs) for (const no of candidates(k, v.supplier)) docs.add(no);
  const docList = [...docs];
  const batches: string[][] = [];
  for (let i = 0; i < docList.length; i += 15) batches.push(docList.slice(i, i + 15));
  const lines: any[] = [];
  for (let i = 0; i < batches.length; i += 8) {
    const res = await Promise.all(batches.slice(i, i + 8).map(b => bcFetchAll(odataUrl(`${ctx.customApiBase}/purchInvLines`, {
      $filter: b.map(no => `documentNo eq '${no.replace(/'/g, "''")}'`).join(' or '), $select: 'documentNo,type,no,amount,quantityBase',
    }), ctx.token, 120_000)));
    lines.push(...res.flat());
  }
  const docShares = new Map<string, Map<string, number>>();   // factura de compra → BU → importe
  const docDuty = new Map<string, { amount: number; duty: number }>();   // factura → importe y arancel teórico
  const docUvp = new Map<string, Map<string, [number, number]>>();     // factura → BU → [importe con UVP, cantidad × UVP]
  for (const l of lines) {
    if (!/item/i.test(s(l.type)) || !n(l.amount)) continue;
    const no = s(l.documentNo);
    const dd = docDuty.get(no) || { amount: 0, duty: 0 };
    dd.amount += Math.abs(n(l.amount)); dd.duty += Math.abs(n(l.amount)) * (tariffs.get(s(l.no)) || 0) / 100;
    docDuty.set(no, dd);
    if (!docShares.has(no)) docShares.set(no, new Map());
    const d = docShares.get(no)!;
    const bu = bus.get(s(l.no)) || '';
    d.set(bu, (d.get(bu) || 0) + Math.abs(n(l.amount)));
    const uvp = uvpOf.get(s(l.no)) || 0;
    // UVP en otra unidad (precio de compra < 5 % o > 60 % del UVP, p. ej. 51702 a 0,68 € con UVP 95,76 €): sin UVP
    const ratio = uvp > 0 && n(l.quantityBase) ? Math.abs(n(l.amount)) / Math.abs(n(l.quantityBase)) / uvp : 0;
    if (uvp > 0 && n(l.quantityBase) && ratio >= 0.05 && ratio <= 0.6) {
      if (!docUvp.has(no)) docUvp.set(no, new Map());
      const u = docUvp.get(no)!; const x = u.get(bu) || [0, 0];
      x[0] += Math.abs(n(l.amount)); x[1] += Math.abs(n(l.quantityBase)) * uvp;
      u.set(bu, x);
    }
  }

  // Reparto por BU de cada contenedor
  const unmatched: string[] = [];
  const out: ImportContainer[] = list.map(c => {
    const acc = new Map<string, number>();
    const uv = new Map<string, [number, number]>();
    let matched = 0, duty = 0, dutyGoods = 0;
    for (const [k, v] of c.invs) {
      // La primera candidata con líneas de artículo (p. ej. una factura repetida con punto al final sin líneas)
      const sum = (m?: Map<string, number>) => (m ? [...m.values()].reduce((a, b) => a + b, 0) : 0);
      const no = candidates(k, v.supplier).find(x => sum(docShares.get(x)) > 0);
      const d = no ? docShares.get(no) : undefined;
      const tot = sum(d);
      if (!d || !tot) { unmatched.push(k); continue; }
      matched++;
      for (const [bu, x] of d) {
        const g = Math.abs(v.goods) * (x / tot);
        acc.set(bu, (acc.get(bu) || 0) + g);
        // Parte de esos goods con UVP (por el importe de las líneas con UVP) y su valor a UVP (misma proporción)
        const u = docUvp.get(no!)?.get(bu);
        if (u && u[0] > 0 && x > 0) { const cov = g * Math.min(1, u[0] / x); const w = uv.get(bu) || [0, 0]; w[0] += cov * (u[1] / u[0]); w[1] += cov; uv.set(bu, w); }
      }
      const dd = docDuty.get(no!);
      if (dd?.amount) { duty += Math.abs(v.goods) * (dd.duty / dd.amount); dutyGoods += Math.abs(v.goods); }
    }
    // Arancel teórico de todo el contenedor (las facturas sin enlazar, con el % medio de las enlazadas)
    const goodsAll = [...c.invs.values()].reduce((t, v) => t + Math.abs(v.goods), 0);
    const dutyCalc = dutyGoods ? duty * (goodsAll / dutyGoods) : null;
    const tot = [...acc.values()].reduce((a, b) => a + b, 0);
    return {
      id: c.id, month: c.month, goods: r2(c.goods), costs: c.costs, est: {}, dutyCalc: dutyCalc === null ? null : r2(dutyCalc),
      bu: tot ? Object.fromEntries([...acc.entries()].map(([bu, x]) => [bu, x / tot])) : {},
      alloc: tot ? 'items' : 'mix', invoices: c.invs.size, matched,
      uvp: Object.fromEntries([...uv.entries()].map(([bu, [a, b]]) => [bu, [r2(a), r2(b)]])),
    } as ImportContainer;
  });

  // Costes que faltan en contenedores marítimos: media del mismo mes (o del mes anterior más cercano con datos)
  const ocean = out.filter(c => OCEAN.test(c.id) && c.goods > 0);
  const avg = new Map<string, number>();   // `${comp}|${mes}` → media
  for (const comp of IMPORT_COMPS) {
    const byMonth = new Map<string, number[]>();
    for (const c of ocean) if (c.costs[comp] > 0) { if (!byMonth.has(c.month)) byMonth.set(c.month, []); byMonth.get(c.month)!.push(c.costs[comp]); }
    for (const [m, v] of byMonth) avg.set(`${comp}|${m}`, v.reduce((a, b) => a + b, 0) / v.length);
  }
  const prevMonth = (ym: string) => { const [y, m] = ym.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };
  // Factor de calibración del Zoll: Zoll real / arancel teórico de los contenedores que tienen los dos
  let zReal = 0, zCalc = 0;
  for (const c of ocean) if (c.costs.zoll > 0 && c.dutyCalc && c.matched === c.invoices) { zReal += c.costs.zoll; zCalc += c.dutyCalc; }
  const zollFactor = zCalc ? zReal / zCalc : null;
  for (const c of ocean) {
    for (const comp of IMPORT_COMPS) {
      if (c.costs[comp] > 0) continue;
      if (comp === 'zoll' && zollFactor && c.dutyCalc != null) { c.costs.zoll = c.dutyCalc * zollFactor; c.est.zoll = 'tariff'; continue; }
      // Media del mismo mes; si no hay, la de los 3 meses anteriores más cercanos con datos (hasta 12 meses atrás)
      const own = avg.get(`${comp}|${c.month}`);
      if (own) { c.costs[comp] = own; c.est[comp] = 'month'; continue; }
      const vals: number[] = [];
      let first = '';
      for (let m = prevMonth(c.month), k = 0; k < 12 && vals.length < 3; k++, m = prevMonth(m)) {
        const a = avg.get(`${comp}|${m}`);
        if (a) { vals.push(a); first = first || m; }
      }
      if (vals.length) { c.costs[comp] = vals.reduce((a, b) => a + b, 0) / vals.length; c.est[comp] = first; }
    }
  }

  // Sin artículos: mix de BU de los contenedores del mes (si no hay, del año)
  const mix = (filter: (c: ImportContainer) => boolean) => {
    const acc = new Map<string, number>();
    for (const c of out) if (c.alloc === 'items' && filter(c)) {
      const cost = IMPORT_COMPS.reduce((t, k) => t + c.costs[k], 0);
      for (const [bu, x] of Object.entries(c.bu)) acc.set(bu, (acc.get(bu) || 0) + cost * x);
    }
    const tot = [...acc.values()].reduce((a, b) => a + b, 0);
    return tot ? Object.fromEntries([...acc.entries()].map(([bu, x]) => [bu, x / tot])) : null;
  };
  for (const c of out) {
    if (c.alloc !== 'mix') continue;
    c.bu = mix(x => x.month === c.month) || mix(x => x.month.substring(0, 4) === c.month.substring(0, 4)) || { '': 1 };
  }
  for (const c of out) {
    for (const k of IMPORT_COMPS) c.costs[k] = r2(c.costs[k]);
    c.bu = Object.fromEntries(Object.entries(c.bu).map(([bu, x]) => [bu, Math.round(x * 1e6) / 1e6]));
  }
  out.sort((a, b) => a.month.localeCompare(b.month) || a.id.localeCompare(b.id));
  return {
    computedAt: new Date().toISOString(), file: { name: file.name, uploadedAt: file.uploadedAt, by: file.by },
    containers: out, unmatchedInvoices: [...new Set(unmatched)].sort(),
    zollFactor: zollFactor === null ? null : Math.round(zollFactor * 1000) / 1000,
  };
}

// ---------- Almacenaje (cuenta 6740 01 Lagerkosten) ----------

export const STORAGE_ACCOUNT = '6740 01';
// Años cerrados con el coste mensual fuera de BC (cierre del asesor): setting costsIncrease:storageFixed
// { año: { source, months[12] } }, guardado con POST /api/costs-increase {storageFixed}. Los demás años salen de BC.
export type StorageFixed = Record<string, { source: string; months: number[] }>;
export const STORAGE_FIXED_SETTING = 'costsIncrease:storageFixed';
// Lagerkosten = almacenes de M+F y Hüttemann (este sobre todo en 2024): solo cuenta el stock de esas locations
export const STORAGE_LOCATIONS = ['M+F', 'HUETTEMANN'];
const UOM_ORDER = ['OUTER', 'INNER', 'PAL'];

export type StorageMonth = {
  month: string; cost: number; source: string;
  m3: number;                // m³ en almacén a fin de mes (artículos con volumen)
  units: number; unitsNoVol: number; skus: number; skusNoVol: number;
  // cobertura del UVP (diagnóstico): valor HAP del stock y lo que queda sin UVP (ninguno en la ficha / descartado por 5–60 %)
  hap?: number; noUvp?: { units: number; pallets: number; m3: number; skus: number }; badUvp?: { units: number; pallets: number; m3: number; skus: number };
  pallets: number;           // huecos de pallet: por artículo y almacén, stock ÷ uds por pallet redondeado hacia arriba
  palletsEst: number;        // de ellos, de artículos sin unidad PAL (m³ ÷ m³ medio de un pallet)
};
export type StorageData = {
  computedAt: string;
  months: StorageMonth[];
  // [YYYY-MM, BU, coste por m³, coste por pallets, coste por valor HAP (UVP), valor HAP (UVP) del stock a fin de mes]
  rows: (string | number)[][];
  items: (string | number)[][];                    // [artículo, año, coste por m³, m³ medio, coste por pallets, pallets medios]
  palletM3: number;                                // m³ medio de un pallet (para los artículos sin unidad PAL)
  info: Record<string, [string, string]>;          // artículo → [descripción, BU]
  noVolume: [string, number][];                    // artículos sin volumen en stock a fin del último mes: [artículo, uds]
};

export async function storageData(ctx: BcContext, company: string, force = false): Promise<StorageData> {
  const fixed = await readSetting<StorageFixed>(STORAGE_FIXED_SETTING, {});
  const ver = Object.keys(fixed).sort().join('-') || 'bc';
  return cached(`costsIncreaseStorage7:${company}:${ver}`, 24 * HOUR, () => computeStorage(ctx), force, { refreshAfterMs: 12 * HOUR });
}

async function computeStorage(ctx: BcContext): Promise<StorageData> {
  const today = new Date().toISOString().substring(0, 10);
  const thisYear = Number(today.substring(0, 4));
  const fixed = await readSetting<StorageFixed>(STORAGE_FIXED_SETTING, {});
  const bcFrom = `${Math.max(FIRST_YEAR - 1, ...Object.keys(fixed).map(Number)) + 1}-01-01`;
  const [gl, uoms, bus, names, cardsU] = await Promise.all([
    bcFetchAll(odataUrl(`${ctx.apiBase}/generalLedgerEntries`, {
      $filter: `accountNumber eq '${STORAGE_ACCOUNT}' and postingDate ge ${bcFrom}`, $select: 'postingDate,debitAmount,creditAmount',
    }), ctx.token, 120_000),
    Promise.all(UOM_ORDER.map(code => bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Item_Units_of_Measure_Excel`, {
      $filter: `Code eq '${code}'`, $select: 'Item_No,Code,Qty_per_Unit_of_Measure,Cubage',
    }), ctx.token, 120_000).catch(() => [] as any[]))),
    itemBus(ctx),
    bcFetchAll(odataUrl(`${ctx.apiBase}/items`, { $select: 'number,displayName' }), ctx.token, 120_000),
    // UVP (HAP) de la ficha, para valorar el stock; Unit Cost para descartar UVP en otra unidad
    bcFetchAll(odataUrl(`${ctx.customApiBase}/items`, { $select: 'no,uvp,unitCost' }), ctx.token, 120_000).catch(() => [] as any[]),
  ]);
  // UVP por unidad base; fuera si el Unit Cost es < 5 % o > 60 % del UVP (UVP de otra unidad, p. ej. 51702: UVP del display
  // de 24 con stock en unidades sueltas)
  const uvpOf = new Map<string, number>();
  const uvpBad = new Set<string>();
  for (const i of cardsU) {
    const u = n(i.uvp), c = n(i.unitCost);
    if (u > 0 && c && (c / u < 0.05 || c / u > 0.6)) uvpBad.add(s(i.no));
    if (u > 0 && (!c || (c / u >= 0.05 && c / u <= 0.6))) uvpOf.set(s(i.no), u);
  }

  // Coste por mes
  const cost = new Map<string, { cost: number; source: string }>();
  for (const [y, f] of Object.entries(fixed)) f.months.forEach((v, i) => cost.set(`${y}-${String(i + 1).padStart(2, '0')}`, { cost: v, source: f.source }));
  for (const e of gl) {
    const m = s(e.postingDate).substring(0, 7);
    const c = cost.get(m) || { cost: 0, source: 'BC' };
    c.cost += n(e.debitAmount) - n(e.creditAmount);
    cost.set(m, c);
  }
  // Meses desde FIRST_YEAR hasta el último con coste (como mucho el mes en curso)
  const months: string[] = [];
  for (let y = FIRST_YEAR; y <= thisYear; y++) for (let m = 1; m <= 12; m++) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    if (ym <= today.substring(0, 7)) months.push(ym);
  }
  while (months.length && !cost.get(months[months.length - 1])?.cost) months.pop();
  if (!months.length) return { computedAt: new Date().toISOString(), months: [], rows: [], items: [], info: {}, noVolume: [], palletM3: 0 };
  const lastEnd = (() => { const [y, m] = months[months.length - 1].split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().substring(0, 10); })();

  // m³ por unidad base: la primera unidad con volumen en el orden OUTER, INNER, PAL
  const vol = new Map<string, number>();
  for (const list of uoms) for (const u of list) {
    const no = s(u.Item_No);
    if (vol.has(no) || !(n(u.Cubage) > 0) || !(n(u.Qty_per_Unit_of_Measure) > 0)) continue;
    vol.set(no, n(u.Cubage) / n(u.Qty_per_Unit_of_Measure));
  }

  // Unidades por pallet (unidad PAL) y m³ medio de un pallet
  const perPal = new Map<string, number>();
  const palM3: number[] = [];
  for (const u of uoms[UOM_ORDER.indexOf('PAL')] || []) {
    if (!(n(u.Qty_per_Unit_of_Measure) > 0)) continue;
    perPal.set(s(u.Item_No), n(u.Qty_per_Unit_of_Measure));
    if (n(u.Cubage) > 0.2 && n(u.Cubage) < 4) palM3.push(n(u.Cubage));
  }
  palM3.sort((a, b) => a - b);
  const palletM3 = palM3.length ? palM3[Math.floor(palM3.length / 2)] : 1.5;
  // Huecos de pallet de un artículo en un almacén: mínimo 1 si hay stock
  const palletsOf = (no: string, q: number): [number, boolean] => {
    if (q <= 0.0001) return [0, false];
    const per = perPal.get(no);
    const v = vol.get(no);
    // Unidad PAL fiable: más de 1 ud (1 = valor de relleno en BC) y, si hay volumen, un pallet lleno al menos al 20 %
    if (per && per > 1 && (!v || per * v >= 0.2 * palletM3)) return [Math.max(1, Math.ceil(q / per - 1e-9)), false];
    return [v ? Math.max(1, Math.ceil((q * v) / palletM3 - 1e-9)) : 1, true];
  };

  // Stock por artículo y almacén a fin de cada mes (Item Ledger Entries de las locations de almacén)
  const ile = await bcFetchByEntryRanges(`${ctx.odataCompanyBase}/Item_Ledger_Entries_Excel`, ctx.token, 'Entry_No',
    'Entry_No,Posting_Date,Item_No,Location_Code,Quantity', `Posting_Date le ${lastEnd} and (${STORAGE_LOCATIONS.map(l => `Location_Code eq '${l}'`).join(' or ')})`, 12, 180_000);
  const idxOf = (d: string) => Math.max(0, (Number(d.substring(0, 4)) - FIRST_YEAR) * 12 + Number(d.substring(5, 7)) - 1);
  const stock = new Map<string, Float64Array>();   // `${artículo}|${almacén}`
  for (const e of ile) {
    const q = n(e.Quantity);
    if (!q || !STORAGE_LOCATIONS.includes(s(e.Location_Code))) continue;
    const k = `${s(e.Item_No)}|${s(e.Location_Code)}`;
    if (!stock.has(k)) stock.set(k, new Float64Array(months.length));
    const i = idxOf(s(e.Posting_Date));
    if (i < months.length) stock.get(k)![i] += q;
  }
  for (const a of stock.values()) for (let i = 1; i < a.length; i++) a[i] += a[i - 1];
  const itemOf = (k: string) => k.substring(0, k.lastIndexOf('|'));

  // Reparto del coste de cada mes: por m³ y por huecos de pallet
  const outMonths: StorageMonth[] = [];
  const cells = new Map<string, [number, number, number, number]>();      // `${mes}|${BU}` → [por m³, por pallets, por HAP, valor HAP]
  const perItem = new Map<string, { cost: number; m3: number; costP: number; pal: number }>();   // `${artículo}|${año}`
  months.forEach((ym, i) => {
    let m3 = 0, units = 0, unitsNoVol = 0, skus = 0, skusNoVol = 0, pallets = 0, palletsEst = 0, hap = 0;
    const noUvp = { units: 0, pallets: 0, m3: 0, skus: 0 }, badUvp = { units: 0, pallets: 0, m3: 0, skus: 0 };
    const pal = new Map<string, number>();
    for (const [k, a] of stock) {
      if (a[i] <= 0.0001) continue;
      const no = itemOf(k);
      units += a[i]; skus++;
      const v = vol.get(no);
      if (v) m3 += a[i] * v; else { unitsNoVol += a[i]; skusNoVol++; }
      const [p, est] = palletsOf(no, a[i]);
      pal.set(k, p); pallets += p; if (est) palletsEst += p;
      hap += a[i] * (uvpOf.get(no) || 0);
      if (!uvpOf.has(no)) {
        const g = uvpBad.has(no) ? badUvp : noUvp;
        g.units += a[i]; g.pallets += p; g.m3 += v ? a[i] * v : 0; g.skus++;
      }
    }
    for (const g of [noUvp, badUvp]) { g.units = Math.round(g.units); g.m3 = Math.round(g.m3 * 10) / 10; }
    const c = cost.get(ym) || { cost: 0, source: 'BC' };
    outMonths.push({ month: ym, cost: r2(c.cost), source: c.source, m3: Math.round(m3 * 10) / 10, units: Math.round(units), unitsNoVol: Math.round(unitsNoVol), skus, skusNoVol, pallets, palletsEst, hap: Math.round(hap), noUvp, badUvp });
    for (const [k, a] of stock) {
      if (a[i] <= 0.0001) continue;
      const no = itemOf(k);
      const v = vol.get(no);
      const itemM3 = v ? a[i] * v : 0;
      const x = m3 ? c.cost * (itemM3 / m3) : 0;
      const p = pal.get(k) || 0;
      const xp = pallets ? c.cost * (p / pallets) : 0;
      const itemHap = a[i] * (uvpOf.get(no) || 0);
      const xh = hap ? c.cost * (itemHap / hap) : 0;
      const ck = `${ym}|${bus.get(no) || ''}`;
      const cell = cells.get(ck) || [0, 0, 0, 0];
      cell[0] += x; cell[1] += xp; cell[2] += xh; cell[3] += itemHap;
      cells.set(ck, cell);
      const ik = `${no}|${ym.substring(0, 4)}`;
      const it = perItem.get(ik) || { cost: 0, m3: 0, costP: 0, pal: 0 };
      it.cost += x; it.m3 += itemM3; it.costP += xp; it.pal += p;
      perItem.set(ik, it);
    }
  });
  // Meses del año con coste, para las medias
  const monthsInYear = (y: string) => outMonths.filter(m => m.month.startsWith(y) && (m.m3 || m.pallets)).length || 1;

  const nameOf = new Map(names.map((i: any) => [s(i.number), s(i.displayName)]));
  const info: Record<string, [string, string]> = {};
  const items = [...perItem.entries()].map(([k, v]) => {
    const [no, y] = k.split('|');
    info[no] = [nameOf.get(no) || '', bus.get(no) || ''];
    const nm = monthsInYear(y);
    return [no, Number(y), r2(v.cost), Math.round((v.m3 / nm) * 1000) / 1000, r2(v.costP), Math.round((v.pal / nm) * 10) / 10];
  });
  const last = months.length - 1;
  const lastQty = new Map<string, number>();
  for (const [k, a] of stock) if (a[last] > 0.0001) lastQty.set(itemOf(k), (lastQty.get(itemOf(k)) || 0) + a[last]);
  const noVolume = [...lastQty.entries()].filter(([no]) => !vol.has(no))
    .map(([no, q]) => [no, Math.round(q)] as [string, number]).sort((a, b) => b[1] - a[1]);
  for (const [no] of noVolume) info[no] = info[no] || [nameOf.get(no) || '', bus.get(no) || ''];
  return {
    computedAt: new Date().toISOString(), months: outMonths,
    rows: [...cells.entries()].map(([k, v]) => { const [m, bu] = k.split('|'); return [m, bu, r2(v[0]), r2(v[1]), r2(v[2]), r2(v[3])]; }),
    items, info, noVolume, palletM3: Math.round(palletM3 * 1000) / 1000,
  };
}


// ---------- Precio de compra (independiente de la venta) ----------
// Entradas de compra de cada año (Item Ledger Entries tipo Purchase; coste en EUR = Cost Amount Actual, con los cargos de
// artículo asignados y el tipo de cambio). La página compara el precio medio por unidad de cada artículo con el del año
// anterior (mismos artículos), ponderado por las unidades del año.
export type PurchaseData = {
  computedAt: string;
  rows: (string | number)[][];                     // [YYYY-MM, artículo, unidades, coste]
  info: Record<string, [string, string, number]>;   // artículo → [descripción, BU, UVP] (HAP; ficha de hoy)
};

export async function purchaseData(ctx: BcContext, company: string, force = false): Promise<PurchaseData> {
  return cached(`costsIncreasePurch2:${company}`, 24 * HOUR, async () => {
    const [ile, bus, names, cards] = await Promise.all([
      bcFetchByEntryRanges(`${ctx.odataCompanyBase}/Item_Ledger_Entries_Excel`, ctx.token, 'Entry_No',
        'Entry_No,Posting_Date,Item_No,Quantity,Cost_Amount_Actual', `Entry_Type eq 'Purchase' and Posting_Date ge ${FIRST_YEAR - 1}-01-01`, 12, 180_000),
      itemBus(ctx),
      bcFetchAll(odataUrl(`${ctx.apiBase}/items`, { $select: 'number,displayName' }), ctx.token, 120_000),
      // UVP (precio de venta recomendado, HAP; campo UVP de la ficha; sin histórico en BC: el de hoy)
      bcFetchAll(odataUrl(`${ctx.customApiBase}/items`, { $select: 'no,uvp' }), ctx.token, 120_000),
    ]);
    const uvpOf = new Map(cards.map((i: any) => [s(i.no), n(i.uvp)] as [string, number]));
    const acc = new Map<string, { q: number; c: number }>();
    for (const e of ile) {
      const k = `${s(e.Posting_Date).substring(0, 7)}|${s(e.Item_No)}`;
      const x = acc.get(k) || { q: 0, c: 0 };
      x.q += n(e.Quantity); x.c += n(e.Cost_Amount_Actual);
      acc.set(k, x);
    }
    const nameOf = new Map(names.map((i: any) => [s(i.number), s(i.displayName)]));
    const info: Record<string, [string, string, number]> = {};
    const rows = [...acc.entries()].filter(([, x]) => x.q || x.c).map(([k, x]) => {
      const [ym, no] = k.split('|');
      info[no] = info[no] || [nameOf.get(no) || '', bus.get(no) || '', uvpOf.get(no) || 0];
      return [ym, no, Math.round(x.q * 1000) / 1000, r2(x.c)];
    });
    return { computedAt: new Date().toISOString(), rows, info };
  }, force, { refreshAfterMs: 12 * HOUR });
}

// ---------- Valor del inventario a fin de mes (base del % de almacenaje) ----------
// Value Entries (como Inventory Value): valor (Cost Amount Actual) y cantidad por artículo a cada fin de mes desde
// FIRST_YEAR; el valor en los almacenes (STORAGE_LOCATIONS) = valor del artículo × su parte de cantidad en ellos.
export type InventoryMonths = {
  computedAt: string;
  rows: (string | number)[][];                     // [YYYY-MM, BU, valor total, valor en M+F/HUETTEMANN]
};

export async function inventoryMonths(ctx: BcContext, company: string, force = false): Promise<InventoryMonths> {
  return cached(`costsIncreaseInv1:${company}`, 24 * HOUR, async () => {
    const today = new Date().toISOString().substring(0, 10);
    const months: string[] = [];
    for (let y = FIRST_YEAR; y <= Number(today.substring(0, 4)); y++) for (let m = 1; m <= 12; m++) {
      const ym = `${y}-${String(m).padStart(2, '0')}`;
      if (ym <= today.substring(0, 7)) months.push(ym);
    }
    const [entries, bus] = await Promise.all([
      bcFetchByEntryRanges(`${ctx.odataCompanyBase}/ValueEntries`, ctx.token, 'Entry_No',
        'Entry_No,Item_No,Location_Code,Posting_Date,Cost_Amount_Actual,Item_Ledger_Entry_Quantity', `Posting_Date le ${today}`, 12, 180_000),
      itemBus(ctx),
    ]);
    const idxOf = (d: string) => Math.max(0, (Number(d.substring(0, 4)) - FIRST_YEAR) * 12 + Number(d.substring(5, 7)) - 1);
    const N = months.length;
    const items = new Map<string, { v: Float64Array; q: Float64Array; qs: Float64Array }>();
    for (const e of entries) {
      const no = s(e.Item_No);
      if (!no) continue;
      const i = idxOf(s(e.Posting_Date));
      if (i >= N) continue;
      let it = items.get(no);
      if (!it) { it = { v: new Float64Array(N), q: new Float64Array(N), qs: new Float64Array(N) }; items.set(no, it); }
      it.v[i] += n(e.Cost_Amount_Actual);
      const q = n(e.Item_Ledger_Entry_Quantity);
      it.q[i] += q;
      if (STORAGE_LOCATIONS.includes(s(e.Location_Code))) it.qs[i] += q;
    }
    const acc = new Map<string, [number, number]>();   // `${mes}|${BU}` → [valor total, valor en almacén]
    for (const [no, it] of items) {
      let v = 0, q = 0, qs = 0;
      const bu = bus.get(no) || '';
      for (let i = 0; i < N; i++) {
        v += it.v[i]; q += it.q[i]; qs += it.qs[i];
        if (Math.abs(v) < 0.01) continue;
        const stored = q > 0.0001 && qs > 0 ? v * Math.min(1, qs / q) : 0;
        const k = `${months[i]}|${bu}`;
        const a = acc.get(k) || [0, 0];
        a[0] += v; a[1] += stored;
        acc.set(k, a);
      }
    }
    return {
      computedAt: new Date().toISOString(),
      rows: [...acc.entries()].map(([k, [v, st]]) => { const [m, bu] = k.split('|'); return [m, bu, r2(v), r2(st)]; }),
    };
  }, force, { refreshAfterMs: 12 * HOUR });
}
