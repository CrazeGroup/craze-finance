import type { BcContext } from '@/lib/bcClient';
import { bcFetchAll, odataUrl } from '@/lib/bcClient';
import { cached, HOUR, readSetting, writeSetting } from '@/lib/reporting/cache';

// Cálculo cost plus (solo Craze Iberia SL): gastos del grupo 6 por mes, separados en nóminas (640 Sueldos y salarios +
// 642 S.S. cargo empresa) y resto; las nóminas se reparten en 3 conceptos (Core / Servicio recurrente / Ventas) con un %
// por mes que se edita en la página (BC contabiliza la nómina en un solo asiento, sin departamento), y el total + markup
// se reparte entre CRAZE GmbH y CRAZE Group AG por su facturación de grupo (fija, editable por año).
// Datos: General_Ledger_Entries_Excel de las cuentas 6xxxxxx, sin los asientos de cierre (Source Code CLSINCOME y sus
// reversiones, mismo nº de documento) y sin el impuesto sobre beneficios (6300).

export const COST_PLUS_COMPANY = 'Craze Iberia SL';
export const FIRST_YEAR = 2025;
export const PAYROLL_PREFIXES = ['640', '642'];
// Impuesto sobre beneficios: no es un gasto que se refacture, queda fuera de toda la base de costes
export const EXCLUDED_PREFIXES = ['6300'];
export const isPayroll = (account: string) => PAYROLL_PREFIXES.some(p => account.startsWith(p));
export const CONCEPTS = ['core', 'recurring', 'sales'] as const;
export type Concept = typeof CONCEPTS[number];

export type CostPlusData = {
  year: number; from: string; to: string; computedAt: string;
  // [cuenta, nombre, importes de enero a diciembre]
  accounts: [string, string, number[]][];
  excludedClosing: string[];
};

export type CostPlusInputs = {
  // % de cada concepto (core, recurring, sales) por mes 'MM'; el que falte usa defaultPct
  payrollPct: Record<string, [number, number, number]>;
  // % por defecto: solo se guarda desde la página (en la base de datos), nunca en el código; null = aún sin introducir
  defaultPct: [number, number, number] | null;
  billing: { gmbh: number; ag: number };
  markupPct: number;
  updatedBy?: string; updatedAt?: string;
};

// Los importes de nóminas salen siempre de BC y el reparto en conceptos se introduce en la página: aquí no hay datos de
// nóminas. Por defecto solo la facturación de grupo de la factura cost plus (GmbH 28.465.461 €, Group AG 3.365.210 €).
export const DEFAULT_INPUTS: CostPlusInputs = {
  payrollPct: {},
  defaultPct: null,
  billing: { gmbh: 28465461, ag: 3365210 },
  markupPct: 5,
};

const pad = (n: number) => String(n).padStart(2, '0');

export async function costPlusYear(ctx: BcContext, year: number, force = false): Promise<CostPlusData> {
  const today = new Date().toISOString().slice(0, 10);
  const from = `${year}-01-01`;
  const to = `${year}-12-31` < today ? `${year}-12-31` : today;
  const closed = `${year}-12-31` < today;
  return cached(`costPlus2:${ctx.companyName}:${year}`, closed ? 12 * HOUR : HOUR, async () => {
    const rows = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/General_Ledger_Entries_Excel`, {
      $select: 'Posting_Date,Document_No,G_L_Account_No,G_L_Account_Name,Amount,Source_Code',
      $filter: `Posting_Date ge ${from} and Posting_Date le ${year}-12-31 and G_L_Account_No ge '6' and G_L_Account_No lt '7'`,
    }), ctx.token, 120000);
    const closing = new Set(rows.filter(r => r.Source_Code === 'CLSINCOME').map(r => String(r.Document_No)));
    const acc = new Map<string, [string, string, number[]]>();
    for (const r of rows) {
      if (closing.has(String(r.Document_No))) continue;
      const no = String(r.G_L_Account_No);
      if (EXCLUDED_PREFIXES.some(p => no.startsWith(p))) continue;
      const m = Number(String(r.Posting_Date).slice(5, 7)) - 1;
      if (!acc.has(no)) acc.set(no, [no, String(r.G_L_Account_Name || ''), Array(12).fill(0)]);
      acc.get(no)![2][m] += Number(r.Amount) || 0;
    }
    const accounts = [...acc.values()]
      .map(([no, name, months]) => [no, name, months.map(v => Math.round(v * 100) / 100)] as [string, string, number[]])
      .filter(a => a[2].some(v => v !== 0))
      .sort((a, b) => a[0].localeCompare(b[0]));
    return { year, from, to, computedAt: new Date().toISOString(), accounts, excludedClosing: [...closing].sort() };
  }, force);
}

const inputsKey = (company: string, year: number) => `costplus:inputs:${company}:${year}`;

export async function readInputs(company: string, year: number): Promise<CostPlusInputs> {
  const own = await readSetting<Partial<CostPlusInputs> | null>(inputsKey(company, year), null);
  // Un año nuevo parte de la facturación, el % por defecto y el markup del año anterior
  const base = own ? null : await readSetting<Partial<CostPlusInputs> | null>(inputsKey(company, year - 1), null);
  const src = own || (base ? { defaultPct: base.defaultPct, billing: base.billing, markupPct: base.markupPct } : {});
  return { ...DEFAULT_INPUTS, ...src, payrollPct: { ...(src.payrollPct || {}) } };
}

const validPct = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every(x => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100);

// Un cambio cada vez: { kind: 'month', key: 'MM', value: [a,b,c] | null } · { kind: 'default', value: [a,b,c] }
// · { kind: 'billing', key: 'gmbh'|'ag', value } · { kind: 'markup', value }
export async function setInput(company: string, year: number, kind: string, key: string | undefined, value: unknown, by: string): Promise<CostPlusInputs> {
  const cur = await readInputs(company, year);
  if (kind === 'month') {
    if (!key || !/^(0[1-9]|1[0-2])$/.test(key)) throw new Error('Invalid month');
    if (value === null) delete cur.payrollPct[key];
    else if (validPct(value)) cur.payrollPct[key] = value;
    else throw new Error('Invalid percentages');
  } else if (kind === 'default') {
    if (!validPct(value)) throw new Error('Invalid percentages');
    cur.defaultPct = value;
  } else if (kind === 'billing') {
    if (key !== 'gmbh' && key !== 'ag') throw new Error('Invalid input');
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Invalid amount');
    cur.billing = { ...cur.billing, [key]: value };
  } else if (kind === 'markup') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) throw new Error('Invalid markup');
    cur.markupPct = value;
  } else throw new Error('Invalid input');
  const out = { ...cur, updatedBy: by, updatedAt: new Date().toISOString() };
  await writeSetting(inputsKey(company, year), out);
  return out;
}

export const monthKey = (m: number) => pad(m + 1);
