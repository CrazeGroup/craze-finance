import { readSetting, writeSetting } from '@/lib/reporting/cache';

// Acierto de las propuestas (OCR y Banco): al enviar a BC se guarda, por campo, si la propuesta se dejó igual o se
// cambió. Por empresa y mes en ApiConfig learning:stats:<empresa>:<YYYY-MM>. Lo muestra /feedback › Accuracy.
export type OcrFields = Partial<Record<'vendor' | 'documentType' | 'invoiceNo' | 'invoiceDate' | 'dueDate' | 'vatBusPostingGroup' | 'currency' | 'items' | 'vatGroups' | 'amounts', boolean>>;
type Pair = [number, number]; // [sin cambios, total]
export type MonthStats = {
  ocr: { vendors: Record<string, { name: string; n: number; unchanged: number; fields: Record<string, Pair> }> };
  bank: { accounts: Record<string, { n: number; accepted: number; noProposal: number; sources: Record<string, Pair> }> };
};
const key = (company: string, month: string) => `learning:stats:${company}:${month}`;
const month = (d = new Date()) => d.toISOString().slice(0, 7);
const empty = (): MonthStats => ({ ocr: { vendors: {} }, bank: { accounts: {} } });

export async function recordOcr(company: string, vendor: { no: string; name: string }, fields: OcrFields) {
  const k = key(company, month());
  const s = await readSetting<MonthStats>(k, empty());
  const v = s.ocr.vendors[vendor.no] || { name: vendor.name, n: 0, unchanged: 0, fields: {} };
  v.n++; v.name = vendor.name || v.name;
  const vals = Object.entries(fields).filter(([, x]) => typeof x === 'boolean') as [string, boolean][];
  if (vals.every(([, x]) => x)) v.unchanged++;
  for (const [f, ok] of vals) { const p = v.fields[f] || [0, 0]; v.fields[f] = [p[0] + (ok ? 1 : 0), p[1] + 1]; }
  s.ocr.vendors[vendor.no] = v;
  await writeSetting(k, s);
}

export async function recordBank(company: string, bank: string, rows: { source: string; accepted: boolean; proposal: boolean }[]) {
  if (!rows.length) return;
  const k = key(company, month());
  const s = await readSetting<MonthStats>(k, empty());
  const a = s.bank.accounts[bank] || { n: 0, accepted: 0, noProposal: 0, sources: {} };
  for (const r of rows) {
    a.n++;
    if (!r.proposal) { a.noProposal++; continue; }
    if (r.accepted) a.accepted++;
    const p = a.sources[r.source || '—'] || [0, 0];
    a.sources[r.source || '—'] = [p[0] + (r.accepted ? 1 : 0), p[1] + 1];
  }
  s.bank.accounts[bank] = a;
  await writeSetting(k, s);
}

// Los últimos meses de una empresa (del más reciente al más antiguo)
export async function readStats(company: string, months = 3) {
  const out: { month: string; stats: MonthStats }[] = [];
  const d = new Date();
  for (let i = 0; i < months; i++) {
    const m = month(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)));
    out.push({ month: m, stats: await readSetting<MonthStats>(key(company, m), empty()) });
  }
  return out;
}
