import prisma from '@/lib/prisma';
import { bcFetchAll, BcContext, odataUrl } from '@/lib/bcClient';
import { cached, HOUR } from '@/lib/reporting/cache';

// KAM Commissions (/kam-commissions, CRAZE GmbH): venta y provisiones de la página 60000 "Documents LM Components"
// (OData Documents_LM_Components_Excel, sin las filas Main Item) por Salesperson Name → Customer Group Code, como la
// tabla dinámica que se hacía en Excel. Columnas (campo OData → etiqueta en BC):
//   Amount_LCY (Amount LCY) · Provision_Skonto · Provision_Accounting_Partner · Provision_Conditions · Provision_Bonus ·
//   Total_Provision_Sales · Turnover_Sales_Provision (Turnover Net of Provision Sales) · Total_Provision_Bonus
//   (Provision HHRR) · Net_Turnover · Total_Provision_Royalties (Provision Royalties) · Provision_Marketing
// Los % de las provisiones de venta son los de Conditions_CRZ (por grupo y fechas; el código de grupo de cada entrada sale
// de Conditions_Overview_Excel, mismo Entry_No). El % de Provision HHRR no está publicado en BC: se muestra el efectivo
// (Provision HHRR ÷ Turnover Net of Provision Sales).
// Los datos manuales (gasto adicional, % de comisión real, comerciales excluidos) se guardan en ApiConfig
// 'kam:inputs:<empresa>:<año>'.

export const FIRST_YEAR = 2024;
const SERVICE = 'Documents_LM_Components_Excel';
const s = (v: any) => (v == null ? '' : String(v).trim());
const n = (v: any) => Number(v) || 0;
const r2 = (v: number) => Math.round(v * 100) / 100;
const addDays = (d: string, k: number) => new Date(Date.parse(`${d}T00:00:00Z`) + k * 86400000).toISOString().substring(0, 10);

export const KAM_COLS = ['amount', 'skonto', 'partner', 'conditions', 'bonus', 'totalSales', 'turnover', 'hhrr', 'netTurnover', 'royalties', 'marketing'] as const;
const FIELDS: Record<typeof KAM_COLS[number], string> = {
  amount: 'Amount_LCY', skonto: 'Provision_Skonto', partner: 'Provision_Accounting_Partner', conditions: 'Provision_Conditions',
  bonus: 'Provision_Bonus', totalSales: 'Total_Provision_Sales', turnover: 'Turnover_Sales_Provision', hhrr: 'Total_Provision_Bonus',
  netTurnover: 'Net_Turnover', royalties: 'Total_Provision_Royalties', marketing: 'Provision_Marketing',
};

// Una entrada de Conditions_CRZ (en %)
export type Condition = { from: string; to: string; partnerCode: string; skonto: number; partner: number; conditions: number; bonus: number; marketing: number };
export type KamYear = {
  year: number; from: string; to: string; computedAt: string;
  groups: Record<string, string>;                 // código → descripción
  conditions: Record<string, Condition[]>;        // grupo → entradas que tocan el año
  // [comercial, grupo, nº líneas, ...KAM_COLS]
  rows: (string | number)[][];
};
export type KamInputs = {
  rate: Record<string, number>;     // comercial → % comisión real
  rateG: Record<string, number>;    // "comercial|grupo" → % (sustituye al del comercial)
  extra: Record<string, number>;    // "comercial|grupo" → gasto adicional €
  excluded: string[];               // comerciales que no cuentan en el total
  updatedBy?: string; updatedAt?: string;
};

export async function kamYear(ctx: BcContext, company: string, year: number, force = false): Promise<KamYear> {
  const today = new Date().toISOString().substring(0, 10);
  const closed = `${year}-12-31` < today;
  return cached(`kamCommissions1:${company}:${year}`, closed ? 7 * 24 * HOUR : 24 * HOUR, () => compute(ctx, year, today), force,
    { refreshAfterMs: closed ? 7 * 24 * HOUR : HOUR });
}

async function compute(ctx: BcContext, year: number, today: string): Promise<KamYear> {
  const from = `${year}-01-01`;
  const to = `${year}-12-31` < today ? `${year}-12-31` : today;
  const SELECT = ['Document_Type', 'Main_Item_CRZ', 'Salesperson_Name', 'Customer_Group_Code', ...Object.values(FIELDS)].join(',');
  const parts: [string, string][] = [];
  for (let d = from; d <= to;) {
    const [y, m] = d.split('-').map(Number);
    const end = new Date(Date.UTC(y, m, 0)).toISOString().substring(0, 10);
    parts.push([d, end < to ? end : to]);
    d = addDays(end, 1);
  }
  const [chunks, groups, conds, overview] = await Promise.all([
    Promise.all(parts.map(([a, b]) => bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${SERVICE}`, {
      $filter: `Posting_date ge ${a} and Posting_date le ${b}`, $select: SELECT,
    }), ctx.token, 180_000))),
    bcFetchAll(odataUrl(`${ctx.customApiBase}/customerGroups`, { $select: 'code,description' }), ctx.token).catch(() => [] as any[]),
    bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Conditions_CRZ`, {
      $filter: `Starting_Date le ${year}-12-31 and Ending_Date ge ${year}-01-01`,
    }), ctx.token).catch(() => [] as any[]),
    bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Conditions_Overview_Excel`, {
      $filter: `Starting_Date le ${year}-12-31 and Ending_Date ge ${year}-01-01`, $select: 'Entry_No,Customer_Group_Code',
    }), ctx.token).catch(() => [] as any[]),
  ]);

  const agg = new Map<string, (string | number)[]>();
  for (const r of chunks.flat()) {
    if (r.Main_Item_CRZ === true) continue;
    if (!/invoice|credit/i.test(s(r.Document_Type))) continue;
    const sp = s(r.Salesperson_Name), grp = s(r.Customer_Group_Code);
    const k = `${sp}|${grp}`;
    let a = agg.get(k);
    if (!a) { a = [sp, grp, 0, ...KAM_COLS.map(() => 0)]; agg.set(k, a); }
    (a[2] as number)++;
    KAM_COLS.forEach((c, i) => { (a![3 + i] as number) += n(r[FIELDS[c]]); });
  }

  const groupOf = new Map(overview.map((o: any) => [n(o.Entry_No), s(o.Customer_Group_Code)]));
  const conditions: Record<string, Condition[]> = {};
  for (const c of conds) {
    const g = groupOf.get(n(c.Entry_No));
    if (!g) continue;
    (conditions[g] ||= []).push({
      from: s(c.Starting_Date).substring(0, 10), to: s(c.Ending_Date).substring(0, 10), partnerCode: s(c.Accounting_Partner_Code),
      skonto: n(c.Skonto), partner: n(c.Accounting_Partner_Percent), conditions: n(c.Conditions_Out_Of_Invoice_Percent),
      bonus: n(c.Yearly_Bonus_Percent), marketing: n(c.Marketing_Fee_Percent),
    });
  }
  for (const l of Object.values(conditions)) l.sort((a, b) => a.from.localeCompare(b.from));

  return {
    year, from, to, computedAt: new Date().toISOString(),
    groups: Object.fromEntries(groups.map((x: any) => [s(x.code), s(x.description)])),
    conditions,
    rows: [...agg.values()].map(a => a.map((v, i) => (i >= 3 ? r2(v as number) : v))),
  };
}

// --- Datos manuales ---
const inputsKey = (company: string, year: number) => `kam:inputs:${company}:${year}`;
const empty = (): KamInputs => ({ rate: {}, rateG: {}, extra: {}, excluded: [] });

export async function readInputs(company: string, year: number): Promise<KamInputs> {
  const row = await prisma.apiConfig.findUnique({ where: { key: inputsKey(company, year) } });
  if (!row?.config) return empty();
  try { return { ...empty(), ...JSON.parse(row.config) }; } catch { return empty(); }
}

// Cambia un solo valor (para no pisar lo que otro usuario haya tocado a la vez); value null = borrar
export async function setInput(company: string, year: number, kind: 'rate' | 'rateG' | 'extra' | 'excluded', key: string, value: number | boolean | null, user: string) {
  const cur = await readInputs(company, year);
  if (kind === 'excluded') {
    const set = new Set(cur.excluded);
    if (value) set.add(key); else set.delete(key);
    cur.excluded = [...set].sort();
  } else {
    const map = cur[kind];
    if (value === null || value === '' as any || !Number.isFinite(Number(value))) delete map[key];
    else map[key] = Number(value);
  }
  cur.updatedBy = user || undefined;
  cur.updatedAt = new Date().toISOString();
  const config = JSON.stringify(cur);
  await prisma.apiConfig.upsert({ where: { key: inputsKey(company, year) }, update: { config }, create: { key: inputsKey(company, year), url: '', config } });
  return cur;
}
