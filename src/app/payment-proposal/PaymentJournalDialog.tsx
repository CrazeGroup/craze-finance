'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Send, X, XCircle } from 'lucide-react';
import { useT } from '@/contexts/LanguageContext';

type Doc = { entryNo: number; vendorNo: string; vendorName: string; docType: string; docNo: string; extDocNo: string; remaining: number; remainingLCY: number | null; currency: string };
type Batch = { code: string; name: string; balAccountNo: string };
type Payment = { documentNo: string; amount: number; currency: string; vendorNo: string; vendorName: string; docs: string[]; entryNos: number[] };
type Result = { batch: string; payments: Payment[]; errors: { vendorNo: string; vendorName: string; currency: string; entryNos: number[]; error: string }[] };

const BATCH_KEY = 'craze_payment_proposal_batch';
const today = () => new Date().toISOString().substring(0, 10);
const money = (v: number, locale: string) => v.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Envío de los documentos aprobados seleccionados al Payment Journal: elegir lote y fecha de registro; se crea una línea
// por proveedor y divisa con los documentos liquidados (Applies-to ID)
export default function PaymentJournalDialog({ company, docs, lcy, onClose, onDone }: {
  company: string; docs: Doc[]; lcy: string; onClose: () => void; onDone: (sent: Map<number, string>) => void;
}) {
  const { t, tx, locale } = useT();
  const [batches, setBatches] = useState<Batch[] | null>(null);
  const [batch, setBatch] = useState('');
  const [date, setDate] = useState(today());
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    fetch('/api/payment-proposal/journal').then(async r => {
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      setBatches(j.batches);
      let saved = '';
      try { saved = localStorage.getItem(`${BATCH_KEY}:${company}`) || ''; } catch { /* sin almacenamiento */ }
      if (saved && j.batches.some((b: Batch) => b.code === saved)) setBatch(saved);
    }).catch(e => setError(e.message));
  }, [company]);

  // Pagos que se van a crear: uno por proveedor y divisa
  const payments = useMemo(() => {
    const m = new Map<string, Doc[]>();
    docs.forEach(d => { const k = `${d.vendorNo}|${d.currency}`; m.set(k, [...(m.get(k) || []), d]); });
    return Array.from(m.values()).map(list => ({
      vendorNo: list[0].vendorNo, vendorName: list[0].vendorName, currency: list[0].currency, docs: list,
      amount: -list.reduce((s, d) => s + d.remaining, 0),
      amountLCY: list.some(d => d.remainingLCY == null) ? null : -list.reduce((s, d) => s + (d.remainingLCY || 0), 0),
    })).sort((a, b) => a.vendorName.localeCompare(b.vendorName));
  }, [docs]);
  const totalLCY = payments.reduce((s, p) => s + (p.amountLCY || 0), 0);
  const notPositive = payments.filter(p => p.amount <= 0);

  const send = async () => {
    if (!batch) return;
    setSending(true);
    setError(null);
    try { localStorage.setItem(`${BATCH_KEY}:${company}`, batch); } catch { /* sin almacenamiento */ }
    try {
      const res = await fetch('/api/payment-proposal/journal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryNos: docs.map(d => d.entryNo), batch, postingDate: date }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error);
      setResult(j);
      const sent = new Map<number, string>();
      (j as Result).payments.forEach(p => p.entryNos.forEach(n => sent.set(n, p.documentNo || batch)));
      onDone(sent);
    } catch (e: any) {
      setError(e.message || String(e));
    } finally { setSending(false); }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !sending && onClose()}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-3 border-b border-gray-200 flex items-center">
          <h3 className="font-bold text-gray-900">{t('Send to Payment Journal')}</h3>
          <button onClick={onClose} disabled={sending} className="ml-auto text-gray-400 hover:text-gray-700"><X size={18} /></button>
        </div>

        <div className="p-5 space-y-4 overflow-auto">
          {result ? (
            <>
              {result.payments.length > 0 && (
                <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3 text-sm text-emerald-900">
                  <p className="font-semibold flex items-center gap-1.5"><CheckCircle2 size={16} />
                    {t('{n} payments created in batch {batch}. Review them and post them in BC.', { n: result.payments.length, batch: result.batch })}</p>
                  <ul className="mt-2 space-y-1 text-xs">
                    {result.payments.map(p => (
                      <li key={p.documentNo + p.vendorNo + p.currency}><span className="font-mono">{p.documentNo}</span> · {p.vendorName} · <span className="tabular-nums">{money(p.amount, locale)} {p.currency || lcy}</span> · {p.docs.join(', ')}</li>
                    ))}
                  </ul>
                </div>
              )}
              {result.errors.length > 0 && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm text-red-800">
                  <p className="font-semibold flex items-center gap-1.5"><XCircle size={16} /> {t('{n} payments could not be created:', { n: result.errors.length })}</p>
                  <ul className="mt-2 space-y-1 text-xs">{result.errors.map(e => <li key={e.vendorNo + e.currency}>{e.vendorName}: {tx(e.error)}</li>)}</ul>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="flex flex-wrap gap-4">
                <label className="text-sm">
                  <span className="block text-[11px] font-semibold uppercase tracking-wider text-gray-500 mb-1">{t('Payment journal batch')}</span>
                  <select value={batch} onChange={e => setBatch(e.target.value)} disabled={!batches}
                    className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm font-semibold bg-white min-w-[220px]">
                    <option value="">{batches ? t('Choose a batch…') : t('Loading…')}</option>
                    {batches?.map(b => <option key={b.code} value={b.code}>{b.code}{b.name && b.name !== b.code ? ` · ${b.name}` : ''}{b.balAccountNo ? ` (${t('bank')} ${b.balAccountNo})` : ''}</option>)}
                  </select>
                </label>
                <label className="text-sm">
                  <span className="block text-[11px] font-semibold uppercase tracking-wider text-gray-500 mb-1">{t('Posting date')}</span>
                  <input type="date" value={date} onChange={e => e.target.value && setDate(e.target.value)}
                    className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm font-semibold bg-white" />
                </label>
              </div>
              {batches && batch && !batches.find(b => b.code === batch)?.balAccountNo && (
                <p className="text-xs text-amber-700">{t('This batch has no balancing bank account: the lines will have no Bal. Account No.')}</p>
              )}
              <p className="text-xs text-gray-500">{t('One payment line per vendor and currency, with its invoices and credit memos applied (Applies-to ID).')}</p>
              <table className="w-full text-sm">
                <thead className="text-xs uppercase tracking-wider text-gray-500 bg-gray-50">
                  <tr><th className="text-left px-2 py-1.5">{t('Vendor')}</th><th className="text-left px-2 py-1.5">{t('Documents')}</th><th className="text-right px-2 py-1.5">{t('Payment')}</th><th className="text-right px-2 py-1.5">{lcy}</th></tr>
                </thead>
                <tbody>
                  {payments.map(p => (
                    <tr key={p.vendorNo + p.currency} className={`border-t border-gray-100 ${p.amount <= 0 ? 'text-red-700' : 'text-gray-800'}`}>
                      <td className="px-2 py-1.5">{p.vendorName} <span className="text-xs text-gray-400">{p.vendorNo}</span></td>
                      <td className="px-2 py-1.5 text-xs">{p.docs.map(d => d.extDocNo || d.docNo).join(', ')}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums whitespace-nowrap">{money(p.amount, locale)} {p.currency}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{p.amountLCY == null ? '—' : money(p.amountLCY, locale)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr className="border-t-2 border-gray-300 font-bold"><td className="px-2 py-1.5" colSpan={3}>{t('{n} payments · {docs} documents', { n: payments.length, docs: docs.length })}</td><td className="px-2 py-1.5 text-right tabular-nums">{money(totalLCY, locale)}</td></tr></tfoot>
              </table>
              {notPositive.length > 0 && <p className="text-xs text-red-700">{t('Credit memos exceed the invoices for {vendors}: that payment will not be created.', { vendors: notPositive.map(p => p.vendorName).join(', ') })}</p>}
            </>
          )}
          {error && <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">{tx(error)}</p>}
        </div>

        <div className="px-5 py-3 border-t border-gray-200 flex justify-end gap-2">
          {result ? (
            <button onClick={onClose} className="bg-gray-900 text-white text-sm font-semibold px-4 py-2 rounded-lg hover:bg-black">{t('Close')}</button>
          ) : (
            <>
              <button onClick={onClose} disabled={sending} className="text-sm font-semibold px-4 py-2 rounded-lg border border-gray-300">{t('Cancel')}</button>
              <button onClick={send} disabled={!batch || sending || !docs.length}
                className="flex items-center gap-2 bg-gray-900 text-white text-sm font-semibold px-4 py-2 rounded-lg hover:bg-black disabled:opacity-40">
                <Send size={14} /> {sending ? t('Sending…') : t('Send to batch {batch}', { batch: batch || '…' })}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
