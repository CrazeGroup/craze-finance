'use client';

import { useEffect, useRef, useState } from 'react';
import { Link2, Loader2 } from 'lucide-react';
import { discAt, discLate, takenDiscounts } from '@/lib/pmtDisc';
import { useT } from '@/contexts/LanguageContext';

// Movimientos abiertos del cliente / proveedor de una línea de BANCO para liquidarlos (Applies-to): uno o varios; con
// varios sigue siendo una sola línea de pago que los liquida todos (28.12.2026). Se abre con los ya elegidos marcados
export type OpenDoc = { entryNo: number; docType: string; docNo: string; extDocNo: string; postingDate: string; dueDate: string; description: string; currency: string; remaining: number; pmtDisc?: number; pmtDiscDate?: string; appliesToId?: string };

const fmtNum = (v: number, locale = 'es-ES') => v.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fdate = (d: string) => (d && !d.startsWith('0001') ? d.split('-').reverse().join('.') : '');

export default function ApplyPicker({ side, no, amount, date, applied, onApply }: {
  side: 'Customer' | 'Vendor'; no: string; amount: number; date: string; applied?: string[]; onApply: (docs: OpenDoc[], discounts: number[]) => void;
}) {
  const { t, tx, locale } = useT();
  const [open, setOpen] = useState(false);
  const [docs, setDocs] = useState<OpenDoc[] | null>(null);
  const [error, setError] = useState('');
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [q, setQ] = useState('');
  const [pos, setPos] = useState({ left: 0, top: 0, up: false });
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const loadedFor = useRef('');
  const current = (list: OpenDoc[]) => new Set(list.filter(d => applied?.includes(d.docNo)).map(d => d.entryNo));

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!pop.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const show = async () => {
    const r = btn.current!.getBoundingClientRect();
    const up = r.bottom + 380 > window.innerHeight && r.top > 380;
    setPos({ left: Math.max(8, Math.min(r.left - 300, window.innerWidth - 720)), top: up ? r.top - 4 : r.bottom + 4, up });
    setSel(current(docs || [])); setQ(''); setOpen(true);
    const key = `${side}|${no}`;
    if (loadedFor.current === key && docs) return;
    setDocs(null); setSel(new Set()); setError('');
    try {
      const res = await fetch(`/api/banco/open?side=${side}&no=${encodeURIComponent(no)}`);
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || 'Error');
      setDocs(d.entries); setSel(current(d.entries)); loadedFor.current = key;
    } catch (e: any) { setError(e.message); }
  };

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (docs || []).filter(d => words.every(w => `${d.docNo} ${d.extDocNo} ${d.description} ${d.docType} ${d.remaining}`.toLowerCase().includes(w)));
  // Pendiente menos el descuento por pronto pago que se toma a la fecha del movimiento
  const chosen = (docs || []).filter(d => sel.has(d.entryNo));
  const discounts = takenDiscounts(date, chosen, amount);
  const disc = discounts.reduce((s, v) => s + v, 0);
  const late = chosen.filter((d, i) => discounts[i] && discLate(date, d));
  const total = chosen.reduce((s, d) => s + d.remaining, 0) - disc;
  const fmt = (v: number) => fmtNum(v, locale);
  const toggle = (n: number) => setSel(s => { const x = new Set(s); if (x.has(n)) x.delete(n); else x.add(n); return x; });

  return (
    <>
      <button ref={btn} type="button" onClick={() => (open ? setOpen(false) : show())} title={t('Apply open entries of this customer / vendor')}
        className="flex items-center gap-1 text-[11px] font-semibold text-sky-700 hover:text-sky-900 whitespace-nowrap">
        <Link2 size={12} /> {applied?.length ? t('Change') : t('Apply…')}
      </button>
      {open && (
        <div ref={pop} style={{ left: pos.left, top: pos.top, transform: pos.up ? 'translateY(-100%)' : undefined }}
          className="fixed z-50 w-[700px] bg-white border border-gray-200 rounded-lg shadow-xl p-3 text-xs">
          <div className="flex items-center justify-between gap-2 mb-2">
            <span className="font-semibold text-gray-800">{t('Open entries of {party}', { party: `${tx(side)} ${no}` })}</span>
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={t('Search document, reference, amount…')}
              className="border border-gray-300 rounded-md px-2 py-1 w-60 focus:outline-none focus:border-gray-900" />
          </div>
          {!docs && !error && <p className="flex items-center gap-2 text-gray-500 py-4"><Loader2 size={14} className="animate-spin" /> {t('Loading open entries…')}</p>}
          {error && <p className="text-red-700 py-2">{tx(error)}</p>}
          {docs && !docs.length && <p className="text-gray-500 py-4">{t('This customer / vendor has no open entries.')}</p>}
          {docs && docs.length > 0 && (
            <div className="max-h-72 overflow-y-auto border border-gray-100 rounded">
              <table className="w-full">
                <thead className="sticky top-0 bg-gray-50 text-gray-500">
                  <tr>
                    <th className="w-6" /><th className="text-left px-1.5 py-1">{t('Document')}</th><th className="text-left px-1.5">{t('External doc.')}</th>
                    <th className="text-left px-1.5">{t('Posting')}</th><th className="text-left px-1.5">{t('Due')}</th><th className="text-right px-1.5">{t('Remaining')}</th><th className="text-right px-1.5">{t('Cash discount')}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map(d => (
                    <tr key={d.entryNo} onClick={() => toggle(d.entryNo)}
                      className={`cursor-pointer border-t border-gray-100 ${sel.has(d.entryNo) ? 'bg-sky-50' : 'hover:bg-gray-50'} ${[d.remaining, d.remaining - discAt(date, d)].some(v => Math.round(v * 100) === Math.round(amount * 100)) ? 'font-semibold' : ''}`}>
                      <td className="px-1.5 py-1"><input type="checkbox" readOnly checked={sel.has(d.entryNo)} /></td>
                      <td className="px-1.5" title={d.description}>{d.docNo}<span className="text-gray-400"> · {tx(d.docType)}</span>
                        {d.appliesToId && <span title={t('Already being applied by another journal line in BC')} className="ml-1 text-[10px] bg-amber-50 text-amber-700 rounded px-1">{d.appliesToId}</span>}</td>
                      <td className="px-1.5 truncate max-w-[120px]" title={d.extDocNo}>{d.extDocNo}</td>
                      <td className="px-1.5">{fdate(d.postingDate)}</td>
                      <td className="px-1.5">{fdate(d.dueDate)}</td>
                      <td className="px-1.5 text-right whitespace-nowrap">{fmt(d.remaining)}{d.currency ? ` ${d.currency}` : ''}</td>
                      <td className={`px-1.5 text-right whitespace-nowrap ${!discAt(date, d) ? 'text-gray-400 line-through' : discLate(date, d) ? 'text-amber-700' : 'text-emerald-700'}`}
                        title={!d.pmtDisc ? undefined : !discAt(date, d) ? t('Cash discount expired') : discLate(date, d) ? t('After its date: BC will not grant it on its own') : t('BC grants it when posting')}>
                        {d.pmtDisc ? `${fmt(d.pmtDisc)} · ${fdate(d.pmtDiscDate || '').slice(0, 5)}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex items-center justify-between gap-2 mt-2">
            <span className="text-gray-600">
              {t('Selected {n}: {total} · movement {amount}', { n: sel.size, total: fmt(total), amount: fmt(amount) })}
              {Math.round(disc * 100) !== 0 && <span className="text-emerald-700"> · {t('cash discount {d} deducted', { d: fmt(disc) })}</span>}
              {late.length > 0 && <span className="text-amber-700"> · {t('after its date: BC will not grant it on its own')}</span>}
              {sel.size > 0 && Math.round(total * 100) !== Math.round(amount * 100) && <span className="text-amber-700 font-semibold"> · {t('difference {d}', { d: fmt(amount - total) })}</span>}
            </span>
            <div className="flex gap-2">
              <button type="button" onClick={() => setOpen(false)} className="px-2.5 py-1 rounded border border-gray-300 text-gray-700">{t('Cancel')}</button>
              <button type="button" disabled={!sel.size} onClick={() => { onApply(chosen, discounts); setOpen(false); }}
                className="px-2.5 py-1 rounded bg-gray-900 text-white font-semibold disabled:opacity-40">{t('Apply')}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
