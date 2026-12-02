'use client';

import { useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useT } from '@/contexts/LanguageContext';
import { useCompany, companyLabel } from '@/contexts/CompanyContext';
import { useSortable } from '@/components/useSortable';

// Acierto de las propuestas: qué parte se envía a BC sin cambiar (OCR por proveedor y campo; Banco por cuenta y por
// origen de la propuesta). Datos de /api/learning/stats, que se guardan al enviar facturas y lotes.
type Pair = [number, number];
type MonthStats = {
  ocr: { vendors: Record<string, { name: string; n: number; unchanged: number; fields: Record<string, Pair> }> };
  bank: { accounts: Record<string, { n: number; accepted: number; noProposal: number; sources: Record<string, Pair> }> };
};
const FIELDS: [string, string][] = [['vendor', 'Vendor'], ['invoiceNo', 'Invoice no.'], ['invoiceDate', 'Invoice date'], ['documentType', 'Document type'], ['items', 'Item / account'], ['vatGroups', 'VAT group'], ['amounts', 'Amounts'], ['dueDate', 'Due date'], ['currency', 'Currency']];
const pct = (p?: Pair) => (p && p[1] ? Math.round((p[0] / p[1]) * 100) : null);
const add = (a: Pair | undefined, b: Pair): Pair => [(a?.[0] || 0) + b[0], (a?.[1] || 0) + b[1]];

function Bar({ p }: { p: number | null }) {
  if (p == null) return <span className="text-gray-300">—</span>;
  const cls = p >= 90 ? 'bg-emerald-500' : p >= 70 ? 'bg-amber-400' : 'bg-red-500';
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-block w-16 h-1.5 rounded bg-gray-200 overflow-hidden"><span className={`block h-full ${cls}`} style={{ width: `${p}%` }} /></span>
      <span className="tabular-nums text-xs">{p} %</span>
    </span>
  );
}

export default function AccuracyView() {
  const { t } = useT();
  const { selectedCompany } = useCompany();
  const [months, setMonths] = useState(3);
  const [data, setData] = useState<{ month: string; stats: MonthStats }[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (selectedCompany === 'ALL') return;
    setData(null); setError('');
    fetch(`/api/learning/stats?months=${months}`).then(r => r.json()).then(d => { if (d.error) throw new Error(d.error); setData(d.months); }).catch(e => setError(e.message));
  }, [months, selectedCompany]);

  // Suma de los meses elegidos
  const agg = useMemo(() => {
    const vendors: Record<string, { name: string; n: number; unchanged: number; fields: Record<string, Pair> }> = {};
    const accounts: Record<string, { n: number; accepted: number; noProposal: number; sources: Record<string, Pair> }> = {};
    for (const { stats } of data || []) {
      for (const [no, v] of Object.entries(stats.ocr.vendors)) {
        const x = vendors[no] || { name: v.name, n: 0, unchanged: 0, fields: {} };
        x.n += v.n; x.unchanged += v.unchanged;
        for (const [f, p] of Object.entries(v.fields)) x.fields[f] = add(x.fields[f], p);
        vendors[no] = x;
      }
      for (const [no, a] of Object.entries(stats.bank.accounts)) {
        const x = accounts[no] || { n: 0, accepted: 0, noProposal: 0, sources: {} };
        x.n += a.n; x.accepted += a.accepted; x.noProposal += a.noProposal;
        for (const [s, p] of Object.entries(a.sources)) x.sources[s] = add(x.sources[s], p);
        accounts[no] = x;
      }
    }
    const fieldTotals: Record<string, Pair> = {};
    for (const v of Object.values(vendors)) for (const [f, p] of Object.entries(v.fields)) fieldTotals[f] = add(fieldTotals[f], p);
    const sources: Record<string, Pair> = {};
    for (const a of Object.values(accounts)) for (const [s, p] of Object.entries(a.sources)) sources[s] = add(sources[s], p);
    return { vendors, accounts, fieldTotals, sources };
  }, [data]);

  const vendorRows = useMemo(() => Object.entries(agg.vendors).map(([no, v]) => ({ no, ...v, ok: pct([v.unchanged, v.n]) })), [agg]);
  const getters = useMemo(() => Object.fromEntries([['vendor', (r: any) => r.name], ['n', (r: any) => r.n], ['ok', (r: any) => r.ok], ...FIELDS.map(([f]) => [f, (r: any) => pct(r.fields[f])])]), []);
  const { sorted, SortTh } = useSortable(vendorRows, getters as Record<string, (r: any) => any>);
  const totalInv = vendorRows.reduce((a, v) => a + v.n, 0), totalOk = vendorRows.reduce((a, v) => a + v.unchanged, 0);
  const bankRows = Object.entries(agg.accounts);
  const bankN = bankRows.reduce((a, [, x]) => a + x.n, 0), bankOk = bankRows.reduce((a, [, x]) => a + x.accepted, 0), bankNone = bankRows.reduce((a, [, x]) => a + x.noProposal, 0);

  if (selectedCompany === 'ALL') return <p className="text-sm text-gray-600">{t('Select a specific company in the side menu.')}</p>;
  const card = 'bg-white border border-gray-200 rounded-xl shadow-sm';
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-gray-600 mr-auto">{t('Share of the proposals sent to BC without changes, {company}. It is recorded every time an invoice (OCR) or a batch (Bank) is sent.', { company: companyLabel(selectedCompany) })}</p>
        <select value={months} onChange={e => setMonths(Number(e.target.value))} className="border border-gray-200 rounded-md px-2 py-1 text-sm">
          {[1, 3, 6, 12].map(m => <option key={m} value={m}>{m === 1 ? t('This month') : t('Last {n} months', { n: m })}</option>)}
        </select>
      </div>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {!data && !error && <p className="text-sm text-gray-500 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> {t('Loading…')}</p>}
      {data && (<>
        <section className={`${card} p-4 space-y-3`}>
          <p className="font-bold text-gray-900">OCR · {t('{n} invoices', { n: totalInv })} · {t('sent without changes')} <Bar p={pct([totalOk, totalInv])} /></p>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
            {FIELDS.filter(([f]) => agg.fieldTotals[f]).map(([f, label]) => (
              <div key={f} className="border border-gray-100 rounded-lg px-3 py-2"><p className="text-xs text-gray-500">{t(label)}</p><Bar p={pct(agg.fieldTotals[f])} /></div>
            ))}
          </div>
          {vendorRows.length > 0 ? (
            <div className="table-scroll [--table-offset:330px]">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-500">
                  <tr>
                    <SortTh k="vendor" className="px-2 py-2 text-left">{t('Vendor')}</SortTh>
                    <SortTh k="n" className="px-2 py-2 text-right">{t('Invoices')}</SortTh>
                    <SortTh k="ok" className="px-2 py-2 text-left">{t('Unchanged')}</SortTh>
                    {FIELDS.map(([f, label]) => <SortTh key={f} k={f} className="px-2 py-2 text-left">{t(label)}</SortTh>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {sorted.map(v => (
                    <tr key={v.no}>
                      <td className="px-2 py-1.5"><span className="font-mono text-xs text-gray-500">{v.no}</span> {v.name}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{v.n}</td>
                      <td className="px-2 py-1.5"><Bar p={v.ok} /></td>
                      {FIELDS.map(([f]) => <td key={f} className="px-2 py-1.5"><Bar p={pct(v.fields[f])} /></td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="text-sm text-gray-500">{t('No invoices sent from OCR in this period yet.')}</p>}
        </section>

        <section className={`${card} p-4 space-y-3`}>
          <p className="font-bold text-gray-900">{t('Bank')} · {t('{n} transactions', { n: bankN })} · {t('proposal accepted')} <Bar p={pct([bankOk, bankN - bankNone])} /> · {t('without proposal')} <Bar p={pct([bankNone, bankN])} /></p>
          {bankRows.length > 0 ? (
            <div className="grid md:grid-cols-2 gap-4">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-500"><tr><th className="px-2 py-2 text-left">{t('Account')}</th><th className="px-2 py-2 text-right">{t('Transactions')}</th><th className="px-2 py-2 text-left">{t('Accepted')}</th><th className="px-2 py-2 text-left">{t('Without proposal')}</th></tr></thead>
                <tbody className="divide-y divide-gray-100">
                  {bankRows.map(([no, a]) => <tr key={no}><td className="px-2 py-1.5 font-mono text-xs">{no}</td><td className="px-2 py-1.5 text-right tabular-nums">{a.n}</td><td className="px-2 py-1.5"><Bar p={pct([a.accepted, a.n - a.noProposal])} /></td><td className="px-2 py-1.5"><Bar p={pct([a.noProposal, a.n])} /></td></tr>)}
                </tbody>
              </table>
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-500"><tr><th className="px-2 py-2 text-left">{t('Proposal source')}</th><th className="px-2 py-2 text-right">{t('Transactions')}</th><th className="px-2 py-2 text-left">{t('Accepted')}</th></tr></thead>
                <tbody className="divide-y divide-gray-100">
                  {Object.entries(agg.sources).sort((a, b) => b[1][1] - a[1][1]).map(([src, p]) => <tr key={src}><td className="px-2 py-1.5">{src}</td><td className="px-2 py-1.5 text-right tabular-nums">{p[1]}</td><td className="px-2 py-1.5"><Bar p={pct(p)} /></td></tr>)}
                </tbody>
              </table>
            </div>
          ) : <p className="text-sm text-gray-500">{t('No bank batches sent in this period yet.')}</p>}
        </section>
      </>)}
    </div>
  );
}
