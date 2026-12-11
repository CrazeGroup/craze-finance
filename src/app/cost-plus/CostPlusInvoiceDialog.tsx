'use client';

import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, X } from 'lucide-react';
import { useT } from '@/contexts/LanguageContext';

// "Create invoice" del cálculo cost plus: elegir el mes y crear en BC (Craze Iberia SL) las facturas sin registrar a
// CRAZE GmbH (890988) y CRAZE Group AG (300369) con las líneas del bloque 3 de ese mes (/api/cost-plus/invoice).
// Si ya hay una factura cost plus de ese mes para una empresa, se avisa y solo se crea marcando "Create anyway".

type Line = { description: string; amount: number };
type Entity = 'gmbh' | 'ag';
type Existing = { number: string; status: string; date: string; amount: number };
type Result = { number?: string; amount?: number; error?: string; skipped?: boolean; existing?: Existing[] };
const NAMES: Record<Entity, string> = { gmbh: 'CRAZE GmbH', ag: 'CRAZE Group AG' };
const CUSTOMERS: Record<Entity, string> = { gmbh: '890988', ag: '300369' };

export default function CostPlusInvoiceDialog({ year, months, defaultMonth, linesOf, eur, onClose }: {
  year: number;
  months: { m: number; label: string; ok: boolean }[];
  defaultMonth: number;
  linesOf: (m: number) => Record<Entity, Line[]> | null;
  eur: (v: number) => string;
  onClose: () => void;
}) {
  const { t, tx } = useT();
  const [month, setMonth] = useState(defaultMonth);
  const [existing, setExisting] = useState<{ data: Record<Entity, Existing[]> | null; loading: boolean; error: string | null }>({ data: null, loading: true, error: null });
  const [force, setForce] = useState<Record<Entity, boolean>>({ gmbh: false, ag: false });
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, Result> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const lines = linesOf(month);
  const label = months.find(x => x.m === month)?.label || '';

  useEffect(() => {
    let cancelled = false;
    setExisting({ data: null, loading: true, error: null });
    setForce({ gmbh: false, ag: false });
    setResults(null);
    setError(null);
    fetch(`/api/cost-plus/invoice?year=${year}&month=${month + 1}`, { cache: 'no-store' })
      .then(async r => { const d = await r.json(); if (cancelled) return; if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`); setExisting({ data: d.existing, loading: false, error: null }); })
      .catch(e => !cancelled && setExisting({ data: null, loading: false, error: e.message }));
    return () => { cancelled = true; };
  }, [year, month]);

  const blocked = (e: Entity) => !!existing.data?.[e]?.length && !force[e];
  const toCreate = (['gmbh', 'ag'] as Entity[]).filter(e => lines && lines[e].length && !blocked(e));

  const create = async () => {
    if (!lines || !toCreate.length) return;
    if (!confirm(t('Create {n} unposted sales invoice(s) in BC (Craze Iberia SL) for {month}: {list}?', { n: toCreate.length, month: label, list: toCreate.map(e => NAMES[e]).join(', ') }))) return;
    setBusy(true);
    setError(null);
    try {
      const invoices = Object.fromEntries(toCreate.map(e => [e, lines[e]]));
      const r = await fetch('/api/cost-plus/invoice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year, month: month + 1, invoices, force }) });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`);
      setResults(d.results);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !busy && onClose()}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-3xl max-h-[90vh] overflow-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200">
          <h3 className="font-bold text-gray-900">{t('Create cost plus invoices in BC')}</h3>
          <button onClick={onClose} disabled={busy} className="text-gray-400 hover:text-gray-900"><X size={18} /></button>
        </div>
        <div className="p-5 space-y-4 text-sm">
          <label className="inline-flex items-center gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">{t('Month')}</span>
            <select value={month} onChange={e => setMonth(Number(e.target.value))} disabled={busy} className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-semibold bg-white">
              {months.map(x => <option key={x.m} value={x.m}>{x.label}{x.ok ? '' : ` (${t('no split %')})`}</option>)}
            </select>
          </label>
          <p className="text-xs text-gray-500">{t('Unposted sales invoices in Craze Iberia SL, dated the last day of the month; one line of item SE-00001 Service Cost Plus per concept, the markup on its own line, and the two art. 69 LIVA text lines of the previous cost plus invoices.')}</p>

          {!lines ? <p className="text-[#C0392B] font-semibold">{t('Enter the payroll split % (default or own) for: {months}', { months: label })}</p> : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {(['gmbh', 'ag'] as Entity[]).map(e => {
                const ex = existing.data?.[e] || [];
                const res = results?.[e];
                const total = lines[e].reduce((s, l) => s + l.amount, 0);
                return (
                  <div key={e} className="border border-gray-200 rounded-lg p-3 space-y-2">
                    <p className="font-semibold text-gray-900">{NAMES[e]} <span className="text-xs font-normal text-gray-500">· {t('customer')} {CUSTOMERS[e]}</span></p>
                    <table className="w-full text-xs">
                      <tbody>
                        {lines[e].map(l => (
                          <tr key={l.description} className="border-t border-gray-100">
                            <td className="py-1 pr-2 text-gray-700">{l.description}</td>
                            <td className="py-1 text-right font-mono tabular-nums whitespace-nowrap">{eur(l.amount)}</td>
                          </tr>
                        ))}
                        <tr className="border-t-2 border-gray-900 font-bold">
                          <td className="py-1">{t('Total (excl. VAT)')}</td>
                          <td className="py-1 text-right font-mono tabular-nums">{eur(total)}</td>
                        </tr>
                      </tbody>
                    </table>
                    {existing.loading ? <p className="text-xs text-gray-500 inline-flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> {t('Checking BC for cost plus invoices of this month…')}</p>
                      : ex.length > 0 && (
                        <div className="rounded bg-amber-50 border border-amber-200 p-2 text-xs space-y-1">
                          <p className="font-semibold text-amber-800 inline-flex items-center gap-1"><AlertTriangle size={12} /> {t('There is already a cost plus invoice of this month:')}</p>
                          {ex.map(x => <p key={x.number} className="font-mono">{x.number} · {tx(x.status)} · {x.date} · {eur(x.amount)}</p>)}
                          <label className="inline-flex items-center gap-1 font-semibold text-amber-900">
                            <input type="checkbox" checked={force[e]} disabled={busy || !!res?.number} onChange={ev => setForce(f => ({ ...f, [e]: ev.target.checked }))} /> {t('Create anyway')}
                          </label>
                        </div>
                      )}
                    {res?.number && <p className="text-xs font-semibold text-[#2E7D4F] inline-flex items-center gap-1"><CheckCircle2 size={14} /> {t('Created in BC: {no}', { no: res.number })} · {eur(res.amount || 0)}</p>}
                    {res?.error && <p className="text-xs font-semibold text-[#C0392B]">{t('Not created: {msg}', { msg: tx(res.error) })}</p>}
                    {res?.skipped && <p className="text-xs text-amber-800">{t('Not created: there is already a cost plus invoice of this month.')}</p>}
                  </div>
                );
              })}
            </div>
          )}
          {existing.error && <p className="text-xs text-[#C0392B]">{t('Could not check the existing invoices: {msg}', { msg: tx(existing.error) })}</p>}
          {error && <p className="text-xs text-[#C0392B] font-semibold">{tx(error)}</p>}
        </div>
        <div className="flex justify-end gap-2 px-5 py-3 border-t border-gray-200">
          <button onClick={onClose} disabled={busy} className="px-3 py-1.5 rounded-lg border border-gray-300 text-sm">{results ? t('Close') : t('Cancel')}</button>
          {!results && (
            <button onClick={create} disabled={busy || existing.loading || !!existing.error || !toCreate.length}
              className="px-3 py-1.5 rounded-lg bg-[#C8186C] text-white text-sm font-semibold disabled:opacity-40 inline-flex items-center gap-1">
              {busy && <Loader2 size={14} className="animate-spin" />} {t('Create in BC')} ({toCreate.length})
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
