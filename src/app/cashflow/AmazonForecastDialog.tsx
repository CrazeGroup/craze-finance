'use client';
// Ventana "Amazon" del Cashflow (CRAZE GmbH y Craze UK): previsión de cobros de Amazon Vendor por semana a partir de
// las facturas pendientes (Invoices API), como el Excel "Amazon Cashflow": 100 % de lo confirmado (Queued for payment)
// + un % de lo no confirmado (In progress, el último usado), menos la deducción media de Amazon (calculada sobre los
// pagos de los últimos 90 días, modificable). Una línea por semana (lunes–domingo) con fecha del miércoles; lo vencido
// va a la semana actual. Propone crear / actualizar / archivar las líneas manuales "Amazon" de la cuenta.
import React, { useEffect, useMemo, useState } from 'react';
import { X, RefreshCw, ChevronRight, ChevronDown, AlertTriangle, RotateCcw } from 'lucide-react';
import { useT } from '@/contexts/LanguageContext';
import { useSortable } from '@/components/useSortable';

type Invoice = { marketplace: string; number: string; issueDate: string; dueDate: string; currency: string; status: string; amount: number; paid: number; queued: number; inProgress: number };
type Data = {
  readAt: string; from: string; invoices: Invoice[]; errors: string[];
  deduction: { pct: number | null; payments: number; invoicesPaid: number; deducted: number; currency: string; from: string; error?: string };
  settings: { inProgressPct: number };
};
type Line = { id: number; date: string; amount: number; description: string };
type Action = { key: string; kind: 'create' | 'update' | 'archive' | 'same'; id?: number; date?: string; amount?: number; old?: Line; reason?: string };

const DAY = 86400000;
const iso = (d: Date) => d.toISOString().substring(0, 10);
// Lunes (UTC) de la semana de una fecha YYYY-MM-DD
const mondayOf = (s: string) => { const d = new Date(s.substring(0, 10) + 'T00:00:00Z'); return iso(new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY)); };
const addDays = (s: string, n: number) => iso(new Date(new Date(s + 'T00:00:00Z').getTime() + n * DAY));
const isoWeek = (monday: string) => {
  const thu = new Date(new Date(monday + 'T00:00:00Z').getTime() + 3 * DAY);
  return Math.ceil(((thu.getTime() - Date.UTC(thu.getUTCFullYear(), 0, 1)) / DAY + 1) / 7);
};

export default function AmazonForecastDialog({ open, onClose, company, currency, rates, onApplied }: {
  open: boolean; onClose: () => void; company: string; currency: string; rates: Record<string, number>; onApplied: () => void;
}) {
  const { t, tx, locale } = useT();
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [ipPct, setIpPct] = useState(60);
  const [dedPct, setDedPct] = useState<number | null>(null);
  const [includeOverdue, setIncludeOverdue] = useState(true);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [unchecked, setUnchecked] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);

  const load = async (force = false) => {
    setLoading(true); setError('');
    try {
      const [res, cf] = await Promise.all([
        fetch(`/api/cashflow/amazon${force ? '?force=1' : ''}`, { cache: 'no-store' }),
        fetch(`/api/cashflow?currency=${currency}`, { cache: 'no-store' }),
      ]);
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || res.statusText);
      setData(j);
      setIpPct(j.settings?.inProgressPct ?? 60);
      setDedPct(j.deduction?.pct ?? 0);
      const c = cf.ok ? await cf.json() : { entries: [] };
      setLines((c.entries || []).filter((e: any) => e.isManual && !e.isArchived && /^amazon\b/i.test(String(e.description).trim()) && e.amount > 0)
        .map((e: any) => ({ id: e.dbId, date: String(e.date).substring(0, 10), amount: e.amount, description: e.description })));
      setUnchecked({});
    } catch (e: any) {
      setError(tx(e.message));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { if (open) load(); }, [open, company, currency]); // eslint-disable-line react-hooks/exhaustive-deps

  const invCurrency = data?.invoices[0]?.currency || data?.deduction.currency || currency;
  // Tipo para pasar de la divisa de las facturas a la de la cuenta (tipos del día de la página, base EUR)
  const rate = invCurrency === currency ? 1 : (rates[invCurrency] && rates[currency] ? rates[currency] / rates[invCurrency] : null);
  const avgDed = data?.deduction.pct ?? null;
  const ded = dedPct ?? 0;
  const thisMonday = mondayOf(iso(new Date()));

  // Semanas: lo vencido (antes del lunes de esta semana) va a la semana actual
  const weeks = useMemo(() => {
    const map = new Map<string, { monday: string; queued: number; inProgress: number; overdueQueued: number; overdueIp: number; invoices: Invoice[] }>();
    for (const i of data?.invoices || []) {
      let m = mondayOf(i.dueDate);
      const overdue = m < thisMonday;
      if (overdue && !includeOverdue) continue;
      if (overdue) m = thisMonday;
      const w = map.get(m) || { monday: m, queued: 0, inProgress: 0, overdueQueued: 0, overdueIp: 0, invoices: [] };
      w.queued += i.queued; w.inProgress += i.inProgress; w.invoices.push(i);
      if (overdue) { w.overdueQueued += i.queued; w.overdueIp += i.inProgress; }
      map.set(m, w);
    }
    return [...map.values()].sort((a, b) => a.monday.localeCompare(b.monday)).map(w => {
      const gross = w.queued + w.inProgress * ipPct / 100;
      const deduction = gross * ded / 100;
      const net = gross - deduction;
      return { ...w, wednesday: addDays(w.monday, 2), week: isoWeek(w.monday), gross, deduction, net, line: rate ? Math.round(net * rate) : 0 };
    });
  }, [data, includeOverdue, ipPct, ded, rate, thisMonday]);

  // Propuesta: una línea "Amazon" por semana con importe; las que sobran (semanas pasadas o sin importe), archivar
  const actions = useMemo<Action[]>(() => {
    const out: Action[] = [];
    const byWeek = new Map<string, Line[]>();
    for (const l of lines) { const m = mondayOf(l.date); byWeek.set(m, [...(byWeek.get(m) || []), l]); }
    for (const w of weeks) {
      if (w.line <= 0) continue;
      const existing = byWeek.get(w.monday) || [];
      byWeek.delete(w.monday);
      const [first, ...rest] = existing;
      if (!first) out.push({ key: `c-${w.monday}`, kind: 'create', date: w.wednesday, amount: w.line });
      else if (first.date === w.wednesday && Math.abs(first.amount - w.line) < 0.5) out.push({ key: `s-${first.id}`, kind: 'same', id: first.id, date: w.wednesday, amount: w.line, old: first });
      else out.push({ key: `u-${first.id}`, kind: 'update', id: first.id, date: w.wednesday, amount: w.line, old: first });
      rest.forEach(l => out.push({ key: `a-${l.id}`, kind: 'archive', id: l.id, old: l, reason: 'second Amazon line in the same week' }));
    }
    for (const [m, ls] of byWeek) ls.forEach(l => out.push({ key: `a-${l.id}`, kind: 'archive', id: l.id, old: l, reason: m < thisMonday ? 'past week: what is still pending is in this week' : 'no pending Amazon invoices that week' }));
    return out.sort((a, b) => (a.date || a.old?.date || '').localeCompare(b.date || b.old?.date || ''));
  }, [weeks, lines, thisMonday]);
  const actionByWeek = (monday: string) => actions.find(a => a.kind !== 'archive' && a.date && mondayOf(a.date) === monday);
  const toApply = actions.filter(a => a.kind !== 'same' && !unchecked[a.key]);

  const { sorted, SortTh } = useSortable(weeks, {
    week: w => w.monday, queued: w => w.queued, inProgress: w => w.inProgress, gross: w => w.gross, deduction: w => w.deduction, net: w => w.net, line: w => w.line,
  });

  const money = (v: number, c: string, dec = 2) => `${v.toLocaleString(locale, { minimumFractionDigits: dec, maximumFractionDigits: dec })} ${c}`;
  const fmtDate = (s: string) => new Date(s + 'T00:00:00Z').toLocaleDateString(locale, { timeZone: 'UTC' });
  const totals = weeks.reduce((a, w) => ({ q: a.q + w.queued, ip: a.ip + w.inProgress, gross: a.gross + w.gross, ded: a.ded + w.deduction, net: a.net + w.net, line: a.line + w.line }), { q: 0, ip: 0, gross: 0, ded: 0, net: 0, line: 0 });
  const overdue = weeks.find(w => w.monday === thisMonday);
  const dedEdited = avgDed !== null && Math.abs(ded - avgDed) > 0.001;

  const apply = async () => {
    if (!toApply.length) return;
    if (!confirm(t('Apply {n} change(s) to the Amazon lines of the Cashflow ({currency})?', { n: toApply.length, currency }))) return;
    setSaving(true);
    try {
      const res = await fetch('/api/cashflow/amazon', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currency, inProgressPct: ipPct, deductionPct: ded,
          create: toApply.filter(a => a.kind === 'create').map(a => ({ date: a.date, amount: a.amount })),
          update: toApply.filter(a => a.kind === 'update').map(a => ({ id: a.id, date: a.date, amount: a.amount })),
          archive: toApply.filter(a => a.kind === 'archive').map(a => a.id),
        }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || res.statusText);
      onApplied();
      onClose();
    } catch (e: any) {
      alert(tx(e.message));
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;
  const kindLabel: Record<Action['kind'], string> = { create: t('Create'), update: t('Update'), archive: t('Archive'), same: t('No change') };
  const kindClass: Record<Action['kind'], string> = {
    create: 'bg-emerald-500/15 text-emerald-800 border-emerald-500/30', update: 'bg-blue-500/15 text-blue-800 border-blue-500/30',
    archive: 'bg-red-500/10 text-red-700 border-red-500/30', same: 'bg-gray-100 text-gray-600 border-gray-200',
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl max-h-[92vh] flex flex-col">
        <div className="flex items-start justify-between gap-4 p-5 border-b border-gray-200">
          <div>
            <h2 className="text-xl font-black text-gray-900">{t('Amazon receipts forecast')}</h2>
            <p className="text-xs text-gray-500 mt-1 max-w-3xl">
              {t('Pending Amazon Vendor invoices (issued in the last 180 days) by payment due week. Expected = 100% of Queued for payment + the chosen % of In progress, minus the Amazon deduction. One line per week dated on Wednesday; overdue invoices go to this week.')}
            </p>
            {data && <p className="text-[11px] text-gray-500 mt-1">{t('Read from Amazon: {date}', { date: new Date(data.readAt).toLocaleString(locale) })}</p>}
          </div>
          <div className="flex items-center gap-2">
            <button onClick={() => load(true)} disabled={loading} className="flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg border border-gray-200 hover:bg-gray-50 disabled:opacity-50">
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> {loading ? t('Reading Amazon… (up to a minute)') : t('Read again from Amazon')}
            </button>
            <button onClick={onClose} className="p-1.5 text-gray-500 hover:text-black hover:bg-gray-100 rounded"><X size={18} /></button>
          </div>
        </div>

        <div className="p-5 overflow-auto flex-1">
          {error && <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">{error}</div>}
          {!data && loading && <p className="text-sm text-gray-500">{t('Reading Amazon… (up to a minute)')}</p>}
          {data && (<>
            <div className="flex flex-wrap items-end gap-6 mb-4">
              <label className="text-sm">
                <span className="block text-xs font-bold text-gray-600 mb-1">{t('In progress expected (%)')}</span>
                <input type="number" min={0} max={100} step={5} value={ipPct} onChange={e => setIpPct(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
                  className="w-24 border border-gray-300 rounded px-2 py-1" />
                <span className="block text-[11px] text-gray-500 mt-1">{t('Saved when applying (last used)')}</span>
              </label>
              <label className="text-sm">
                <span className="block text-xs font-bold text-gray-600 mb-1">{t('Amazon deduction (%)')}</span>
                <span className="flex items-center gap-2">
                  <input type="number" min={0} max={100} step={0.5} value={dedPct ?? 0} onChange={e => setDedPct(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
                    className={`w-24 border rounded px-2 py-1 ${dedEdited ? 'border-amber-400 bg-amber-50' : 'border-gray-300'}`} />
                  {dedEdited && (
                    <button onClick={() => setDedPct(avgDed)} className="flex items-center gap-1 text-xs text-amber-700 hover:underline"><RotateCcw size={12} /> {t('back to the average')}</button>
                  )}
                </span>
                <span className={`block text-[11px] mt-1 ${dedEdited ? 'text-amber-700 font-semibold' : 'text-gray-500'}`}>
                  {avgDed === null
                    ? t('No average: {error}', { error: data.deduction.error ? tx(data.deduction.error) : t('no payments found') })
                    : t('Average {pct}% of the last 90 days ({n} payments: {deducted} deducted of {paid})', {
                        pct: avgDed.toLocaleString(locale), n: data.deduction.payments,
                        deducted: money(data.deduction.deducted, data.deduction.currency, 0), paid: money(data.deduction.invoicesPaid, data.deduction.currency, 0),
                      })}
                  {dedEdited ? ' · ' + t('edited') : ''}
                </span>
              </label>
              <label className="flex items-center gap-2 text-sm pb-5">
                <input type="checkbox" checked={includeOverdue} onChange={e => setIncludeOverdue(e.target.checked)} />
                {t('Include overdue invoices in this week')}
              </label>
              {invCurrency !== currency && (
                <div className="text-xs text-gray-600 pb-5">
                  {rate ? t('Converted to {to} at {rate} (today\'s rate)', { to: currency, rate: `1 ${invCurrency} = ${rate.toLocaleString(locale, { maximumFractionDigits: 4 })} ${currency}` })
                    : <span className="text-red-600">{t('No {from} → {to} rate', { from: invCurrency, to: currency })}</span>}
                </div>
              )}
            </div>
            {data.errors.length > 0 && <div className="mb-3 p-2 rounded bg-amber-50 border border-amber-200 text-amber-800 text-xs flex gap-2"><AlertTriangle size={14} /> {data.errors.map(e => tx(e)).join(' · ')}</div>}
            {overdue && overdue.overdueQueued + overdue.overdueIp > 0 && (
              <p className="mb-3 text-xs text-gray-600">
                {t('This week includes overdue invoices: {q} queued and {ip} in progress.', { q: money(overdue.overdueQueued, invCurrency), ip: money(overdue.overdueIp, invCurrency) })}
              </p>
            )}

            <div className="border border-gray-200 rounded-xl max-h-[45vh] overflow-auto">
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10 bg-gray-50">
                  <tr className="text-[11px] uppercase tracking-wider text-gray-500 border-b border-gray-200">
                    <SortTh k="week" className="text-left p-2 pl-3">{t('Week')}</SortTh>
                    <SortTh k="queued" className="text-right p-2">{t('Queued for payment')}</SortTh>
                    <SortTh k="inProgress" className="text-right p-2">{t('In progress')}</SortTh>
                    <SortTh k="gross" className="text-right p-2">{t('Expected')}</SortTh>
                    <SortTh k="deduction" className="text-right p-2">{t('Deduction')}</SortTh>
                    <SortTh k="net" className="text-right p-2">{t('Expected net')}</SortTh>
                    {invCurrency !== currency && <SortTh k="line" className="text-right p-2">{t('Line')} ({currency})</SortTh>}
                    <th className="text-left p-2 pr-3">{t('Cashflow line')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {sorted.map(w => {
                    const a = actionByWeek(w.monday);
                    const open = !!expanded[w.monday];
                    return (
                      <React.Fragment key={w.monday}>
                        <tr className="hover:bg-gray-50">
                          <td className="p-2 pl-3 whitespace-nowrap">
                            <button onClick={() => setExpanded(p => ({ ...p, [w.monday]: !p[w.monday] }))} className="inline-flex items-center gap-1 font-bold text-gray-900">
                              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />} {t('W{n}', { n: w.week })} · {fmtDate(w.wednesday)}
                            </button>
                            <span className="text-[11px] text-gray-500 ml-2">{t('{n} invoices', { n: w.invoices.length })}{w.monday === thisMonday ? ' · ' + t('this week') : ''}</span>
                          </td>
                          <td className="p-2 text-right whitespace-nowrap">{money(w.queued, invCurrency)}</td>
                          <td className="p-2 text-right whitespace-nowrap">{money(w.inProgress, invCurrency)}</td>
                          <td className="p-2 text-right whitespace-nowrap">{money(w.gross, invCurrency)}</td>
                          <td className="p-2 text-right whitespace-nowrap text-red-600">−{money(w.deduction, invCurrency)}</td>
                          <td className="p-2 text-right whitespace-nowrap font-bold">{money(w.net, invCurrency)}</td>
                          {invCurrency !== currency && <td className="p-2 text-right whitespace-nowrap font-bold">{money(w.line, currency, 0)}</td>}
                          <td className="p-2 pr-3 whitespace-nowrap text-xs">
                            {a && (<span className="inline-flex items-center gap-2">
                              {a.kind !== 'same' && <input type="checkbox" checked={!unchecked[a.key]} onChange={e => setUnchecked(p => ({ ...p, [a.key]: !e.target.checked }))} />}
                              <span className={`px-1.5 py-0.5 rounded border font-bold uppercase text-[10px] ${kindClass[a.kind]}`}>{kindLabel[a.kind]}</span>
                              {a.kind === 'create' && money(a.amount!, currency, 0)}
                              {a.kind === 'update' && <span>{fmtDate(a.old!.date)} {money(a.old!.amount, currency, 0)} → {fmtDate(a.date!)} {money(a.amount!, currency, 0)}</span>}
                              {a.kind === 'same' && money(a.old!.amount, currency, 0)}
                            </span>)}
                          </td>
                        </tr>
                        {open && (
                          <tr><td colSpan={invCurrency !== currency ? 8 : 7} className="bg-gray-50/60 p-2 pl-8">
                            <table className="text-xs w-full">
                              <thead><tr className="text-gray-500 text-left">
                                <th className="p-1">{t('Invoice')}</th><th className="p-1">{t('Marketplace')}</th><th className="p-1">{t('Issue date')}</th>
                                <th className="p-1">{t('Due date')}</th><th className="p-1 text-right">{t('Amount')}</th><th className="p-1 text-right">{t('Paid')}</th>
                                <th className="p-1 text-right">{t('Queued for payment')}</th><th className="p-1 text-right">{t('In progress')}</th>
                              </tr></thead>
                              <tbody>
                                {w.invoices.map(i => (
                                  <tr key={i.marketplace + i.number} className={i.dueDate < thisMonday ? 'text-red-700' : ''}>
                                    <td className="p-1 font-semibold">{i.number}</td><td className="p-1">{i.marketplace}</td>
                                    <td className="p-1">{fmtDate(i.issueDate)}</td><td className="p-1">{fmtDate(i.dueDate)}</td>
                                    <td className="p-1 text-right">{money(i.amount, i.currency)}</td><td className="p-1 text-right">{i.paid ? money(i.paid, i.currency) : '-'}</td>
                                    <td className="p-1 text-right">{i.queued ? money(i.queued, i.currency) : '-'}</td><td className="p-1 text-right">{i.inProgress ? money(i.inProgress, i.currency) : '-'}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td></tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
                <tfoot className="sticky bottom-0 bg-gray-100 font-bold">
                  <tr>
                    <td className="p-2 pl-3">{t('Total')}</td>
                    <td className="p-2 text-right whitespace-nowrap">{money(totals.q, invCurrency)}</td>
                    <td className="p-2 text-right whitespace-nowrap">{money(totals.ip, invCurrency)}</td>
                    <td className="p-2 text-right whitespace-nowrap">{money(totals.gross, invCurrency)}</td>
                    <td className="p-2 text-right whitespace-nowrap text-red-600">−{money(totals.ded, invCurrency)}</td>
                    <td className="p-2 text-right whitespace-nowrap">{money(totals.net, invCurrency)}</td>
                    {invCurrency !== currency && <td className="p-2 text-right whitespace-nowrap">{money(totals.line, currency, 0)}</td>}
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>

            {actions.some(a => a.kind === 'archive') && (
              <div className="mt-4">
                <h3 className="text-sm font-bold text-gray-900 mb-1">{t('Amazon lines to archive')}</h3>
                <ul className="text-sm space-y-1">
                  {actions.filter(a => a.kind === 'archive').map(a => (
                    <li key={a.key} className="flex items-center gap-2">
                      <input type="checkbox" checked={!unchecked[a.key]} onChange={e => setUnchecked(p => ({ ...p, [a.key]: !e.target.checked }))} />
                      <span className={`px-1.5 py-0.5 rounded border font-bold uppercase text-[10px] ${kindClass.archive}`}>{kindLabel.archive}</span>
                      {fmtDate(a.old!.date)} · {a.old!.description} · {money(a.old!.amount, currency, 0)}
                      <span className="text-xs text-gray-500">({t(a.reason!)})</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>)}
        </div>

        <div className="flex items-center justify-end gap-3 p-4 border-t border-gray-200">
          <span className="text-xs text-gray-500 mr-auto">{t('Only manual lines of this account named "Amazon" are changed.')}</span>
          <button onClick={onClose} className="px-4 py-2 text-sm rounded-lg border border-gray-200 hover:bg-gray-50">{t('Cancel')}</button>
          <button onClick={apply} disabled={saving || !toApply.length || !rate} className="px-4 py-2 text-sm rounded-lg bg-black text-white font-bold hover:bg-gray-800 disabled:opacity-40">
            {saving ? t('Saving...') : t('Apply {n} change(s)', { n: toApply.length })}
          </button>
        </div>
      </div>
    </div>
  );
}
