'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, X, Calendar, Download, Plus, Send } from 'lucide-react';
import { companyLabel } from '@/contexts/CompanyContext';
import { exportChinaPayments } from './exportExcel';
import { useT } from '@/contexts/LanguageContext';
import DocPdfLink, { purchasePdfKind } from '@/components/DocPdfLink';

// Previsión de pagos a China (CHINA TRF): proveedor → pago (Scheduled Payment Date, vacía = To be confirmed) → facturas.
// Cambiar la fecha de un pago o de una factura la escribe en BC (Vendor Ledger Entries, Scheduled Payment Date).
type Entry = {
  entryNo: number; vendorNo: string; vendorName: string; documentType: string; documentNo: string; externalDocumentNo: string;
  postingDate: string; dueDate: string; currencyCode: string; remainingAmount: number; remainingAmtLCY: number; scheduledDate: string | null;
  appliesToId: string;
};
const TBC = '';

export default function ChinaPaymentsView() {
  const { t, locale } = useT();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [company, setCompany] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState<string | null>(null);
  const [openVendors, setOpenVendors] = useState<Record<string, boolean>>({});
  const [openPayments, setOpenPayments] = useState<Record<string, boolean>>({});

  const load = async () => {
    setLoading(true); setError('');
    try {
      const res = await fetch('/api/china-payments', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setEntries(data.entries || []); setCompany(data.company || '');
    } catch (e: any) { setError(e.message || String(e)); } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  const today = new Date().toISOString().substring(0, 10);
  const fmtDate = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(locale);
  const eur = (v: number) => `€${v.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // Proveedor (mayor importe primero) → pagos (To be confirmed primero, luego por fecha) → facturas
  const vendors = useMemo(() => {
    const map = new Map<string, { vendorNo: string; name: string; total: number; payments: Map<string, Entry[]> }>();
    for (const e of entries) {
      if (!map.has(e.vendorNo)) map.set(e.vendorNo, { vendorNo: e.vendorNo, name: e.vendorName, total: 0, payments: new Map() });
      const v = map.get(e.vendorNo)!;
      v.total += e.remainingAmtLCY;
      const key = e.scheduledDate || TBC;
      if (!v.payments.has(key)) v.payments.set(key, []);
      v.payments.get(key)!.push(e);
    }
    return Array.from(map.values()).sort((a, b) => a.total - b.total).map(v => ({
      ...v,
      payments: Array.from(v.payments.entries()).sort(([a], [b]) => (a === TBC ? -1 : b === TBC ? 1 : a < b ? -1 : 1))
        .map(([date, list]) => ({ date, list: list.sort((x, y) => x.dueDate < y.dueDate ? -1 : 1), total: list.reduce((s, e) => s + e.remainingAmtLCY, 0) })),
    }));
  }, [entries]);
  const grandTotal = entries.reduce((s, e) => s + e.remainingAmtLCY, 0);
  // Total por fecha de pago, todos los proveedores
  const byDate = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of entries) m.set(e.scheduledDate || TBC, (m.get(e.scheduledDate || TBC) || 0) + e.remainingAmtLCY);
    return Array.from(m.entries()).sort(([a], [b]) => (a === TBC ? -1 : b === TBC ? 1 : a < b ? -1 : 1));
  }, [entries]);

  // Escribe la fecha en BC para esas facturas (null = vaciar → To be confirmed); true si todas se cambiaron
  const setDate = async (list: Entry[], date: string | null, key: string): Promise<boolean> => {
    const what = list.length === 1 ? (list[0].externalDocumentNo || list[0].documentNo) : t('{n} invoices', { n: list.length });
    const msg = date
      ? t('Set the Scheduled Payment Date of {what} to {date} in Business Central?', { what, date: fmtDate(date) })
      : t('Clear the Scheduled Payment Date of {what} in Business Central (To be confirmed)?', { what });
    if (!confirm(msg)) return false;
    setSaving(key);
    try {
      const res = await fetch('/api/china-payments', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryNos: list.map(e => e.entryNo), date, docs: list.map(e => e.documentNo) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      const failed = (data.results || []).filter((r: any) => !r.ok);
      if (failed.length) alert(t('{n} could not be changed in BC:', { n: failed.length }) + '\n' + failed.map((r: any) => `${list.find(e => e.entryNo === r.entryNo)?.documentNo}: ${r.error}`).join('\n'));
      const okIds = new Set((data.results || []).filter((r: any) => r.ok).map((r: any) => r.entryNo));
      setEntries(prev => prev.map(e => okIds.has(e.entryNo) ? { ...e, scheduledDate: date } : e));
      return failed.length === 0;
    } catch (e: any) {
      alert(t('Could not change the date: {error}', { error: e.message || e }));
      return false;
    } finally { setSaving(null); }
  };

  // Pago al Payment Journal (lote CHINA): una línea al proveedor por el total, con las facturas marcadas para liquidar.
  // Fecha de registro: la del pago, o hoy si no tiene o ya pasó
  const sendToJournal = async (list: Entry[], date: string, key: string) => {
    const postingDate = date && date >= today ? date : today;
    const total = list.reduce((s, e) => s + e.remainingAmtLCY, 0);
    if (!confirm(t('Send to the Payment Journal (batch CHINA) a payment of {amount} to {vendor} with posting date {date}, applying {n} invoices?', { amount: eur(-total), vendor: list[0].vendorName, date: fmtDate(postingDate), n: list.length }))) return;
    setSaving(key);
    try {
      const res = await fetch('/api/china-payments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entryNos: list.map(e => e.entryNo), postingDate }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      const ids = new Set(list.map(e => e.entryNo));
      setEntries(prev => prev.map(e => ids.has(e.entryNo) ? { ...e, appliesToId: data.documentNo || 'CHINA' } : e));
      alert(t('Payment {doc} created in the Payment Journal, batch CHINA: {amount}, {n} invoices applied. Review it and post it in BC.', { doc: data.documentNo, amount: eur(data.amount), n: data.invoices }));
    } catch (e: any) {
      alert(t('Could not send the payment: {error}', { error: e.message || e }));
    } finally { setSaving(null); }
  };
  // Estado en el diario: todas las facturas del pago ya marcadas (Applies-to ID), algunas, o ninguna
  const journalBadge = (list: Entry[]) => {
    const ids = [...new Set(list.map(e => e.appliesToId).filter(Boolean))];
    if (!ids.length) return null;
    const all = list.every(e => e.appliesToId);
    return <span title={t('Applies-to ID in Vendor Ledger Entries')} className={`text-xs font-semibold px-2 py-0.5 rounded ${all ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
      {all ? t('In Payment Journal · {doc}', { doc: ids.join(', ') }) : t('{n} of {total} in Payment Journal', { n: list.filter(e => e.appliesToId).length, total: list.length })}
    </span>;
  };

  // "Add payment": proveedor + fecha + facturas sin Scheduled Payment Date (To be confirmed) → un pago nuevo
  const [adding, setAdding] = useState<{ vendorNo: string; date: string; selected: Record<number, boolean> } | null>(null);
  const vendorList = useMemo(() => Array.from(new Map(entries.map(e => [e.vendorNo, e.vendorName])).entries())
    .map(([vendorNo, name]) => ({ vendorNo, name })).sort((a, b) => a.name.localeCompare(b.name)), [entries]);
  const addCandidates = adding ? entries.filter(e => e.vendorNo === adding.vendorNo && !e.scheduledDate).sort((a, b) => (a.dueDate < b.dueDate ? -1 : 1)) : [];
  const addSelected = addCandidates.filter(e => adding?.selected[e.entryNo]);
  const addTotal = addSelected.reduce((s, e) => s + e.remainingAmtLCY, 0);
  const submitPayment = async () => {
    if (!adding?.date || !addSelected.length) return;
    if (await setDate(addSelected, adding.date, 'add')) setAdding(null);
  };

  const [exporting, setExporting] = useState(false);
  const exportExcel = async () => {
    setExporting(true);
    try {
      await exportChinaPayments({ vendors, byDate, grandTotal, company, companyLabel: companyLabel(company), today, t });
    } catch (e: any) { alert(t('Could not create the Excel: {error}', { error: e.message || e })); } finally { setExporting(false); }
  };

  const dateLabel = (d: string) => d ? fmtDate(d) : t('To be confirmed');
  const dateClass = (d: string) => !d ? 'text-gray-700' : d <= today ? 'text-red-600' : 'text-gray-900';

  // Selector de fecha + vaciar, para un pago (todas sus facturas) o una factura. "Change date" abre un campo de
  // fecha visible con OK (un input de fecha invisible encima del botón no abre el calendario en Chrome).
  const [editing, setEditing] = useState<{ k: string; value: string } | null>(null);
  const renderDateEditor = (list: Entry[], value: string, k: string) => (
    <span className="inline-flex items-center gap-1" onClick={e => e.stopPropagation()}>
      {editing?.k === k ? (
        <>
          <input type="date" autoFocus value={editing.value}
            onChange={e => setEditing({ k, value: e.target.value })}
            onKeyDown={e => {
              if (e.key === 'Enter' && editing.value && editing.value !== value) { setEditing(null); setDate(list, editing.value, k); }
              if (e.key === 'Escape') setEditing(null);
            }}
            className="border border-indigo-300 rounded px-1.5 py-0.5 text-xs text-gray-900" />
          <button disabled={!editing.value || editing.value === value}
            onClick={() => { const v = editing.value; setEditing(null); setDate(list, v, k); }}
            className="px-2 py-0.5 rounded bg-indigo-600 text-white text-xs font-bold disabled:opacity-40">OK</button>
          <button onClick={() => setEditing(null)} className="p-1 rounded text-gray-500 hover:bg-gray-100" title={t('Cancel')}><X size={12} /></button>
        </>
      ) : (
        <>
          <button disabled={saving !== null} onClick={() => setEditing({ k, value: value || today })}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-xs font-semibold ${saving === k ? 'opacity-50' : 'hover:bg-indigo-50 border-indigo-200 text-indigo-800'}`}
            title={t('Change the Scheduled Payment Date in BC')}>
            <Calendar size={12} /> {saving === k ? t('Saving…') : t('Change date')}
          </button>
          {value && (
            <button disabled={saving !== null} onClick={() => setDate(list, null, k)} className="p-1 rounded text-gray-500 hover:text-red-600 hover:bg-red-50" title={t('Clear the date (To be confirmed)')}>
              <X size={12} />
            </button>
          )}
        </>
      )}
    </span>
  );

  if (loading) return <div className="flex justify-center items-center h-64"><div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-teal-400"></div></div>;
  if (error) return <div className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">{t('Could not read the CHINA TRF entries from BC: {error}', { error })}</div>;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-gray-700 font-semibold">
          {t('Open vendor entries with payment method CHINA TRF, grouped by Scheduled Payment Date (live from BC). Changing a date updates it in Vendor Ledger Entries.')}
        </p>
        <div className="flex gap-2">
          <button onClick={() => setAdding({ vendorNo: vendorList[0]?.vendorNo || '', date: '', selected: {} })} disabled={!vendorList.length}
            className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-sm font-bold hover:bg-indigo-700 disabled:opacity-50">
            <Plus size={14} /> {t('Add payment')}
          </button>
          <button onClick={exportExcel} disabled={exporting} className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-gray-200 bg-white text-sm font-bold hover:bg-gray-50 disabled:opacity-50"><Download size={14} /> {exporting ? t('Exporting…') : t('Export Excel')}</button>
          <button onClick={load} className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-gray-200 bg-white text-sm font-bold hover:bg-gray-50"><RefreshCw size={14} /> {t('Reload from BC')}</button>
        </div>
      </div>

      {/* Pagos por fecha (todos los proveedores) */}
      <div className="flex flex-wrap gap-2">
        {byDate.map(([d, total]) => (
          <div key={d || 'tbc'} className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm">
            <div className={`text-xs font-bold ${dateClass(d)}`}>{dateLabel(d)}</div>
            <div className="font-black text-gray-900">{eur(total)}</div>
          </div>
        ))}
        <div className="rounded-lg border border-gray-300 bg-gray-100 px-3 py-2 text-sm">
          <div className="text-xs font-bold text-gray-700">{t('Grand total')}</div>
          <div className="font-black text-gray-900">{eur(grandTotal)}</div>
        </div>
      </div>

      <div className="rounded-2xl border border-gray-200 bg-white shadow overflow-hidden">
        <div className="table-scroll">
          <table className="w-full text-left text-sm border-collapse">
            <thead>
              <tr className="border-b border-gray-200 bg-gray-50 text-gray-700 font-semibold">
                <th className="p-3">{t('Vendor / payment / invoice')}</th>
                <th className="p-3">{t('Document')}</th>
                <th className="p-3">{t('Posting Date')}</th>
                <th className="p-3">{t('Due Date')}</th>
                <th className="p-3 text-right">{t('Remaining')}</th>
                <th className="p-3 text-right">{t('Amount (EUR)')}</th>
                <th className="p-3">{t('Scheduled Payment Date')}</th>
              </tr>
            </thead>
            <tbody>
              {vendors.length === 0 && <tr><td colSpan={7} className="p-8 text-center text-gray-600">{t('No open CHINA TRF entries.')}</td></tr>}
              {vendors.map(v => {
                const vOpen = openVendors[v.vendorNo] !== false;
                return (
                  <React.Fragment key={v.vendorNo}>
                    <tr className="bg-sky-100/70 border-b border-gray-200 cursor-pointer" onClick={() => setOpenVendors(o => ({ ...o, [v.vendorNo]: !vOpen }))}>
                      <td className="p-3 font-black text-gray-900" colSpan={5}>
                        <span className="inline-flex items-center gap-2">{vOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{v.name} <span className="text-xs font-semibold text-gray-600">{v.vendorNo}</span></span>
                      </td>
                      <td className="p-3 text-right font-black text-gray-900">{eur(v.total)}</td>
                      <td />
                    </tr>
                    {vOpen && v.payments.map(p => {
                      const pk = `${v.vendorNo}|${p.date}`;
                      const pOpen = !!openPayments[pk];
                      return (
                        <React.Fragment key={pk}>
                          <tr className="border-b border-gray-100 hover:bg-gray-50 cursor-pointer" onClick={() => setOpenPayments(o => ({ ...o, [pk]: !pOpen }))}>
                            <td className="p-3 pl-8 font-bold" colSpan={5}>
                              <span className={`inline-flex items-center gap-2 ${dateClass(p.date)}`}>
                                {pOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{dateLabel(p.date)}
                                <span className="text-xs font-semibold text-gray-500">{t('{n} invoices', { n: p.list.length })}</span>
                              </span>
                            </td>
                            <td className={`p-3 text-right font-bold ${dateClass(p.date)}`}>{eur(p.total)}</td>
                            <td className="p-3">
                              <span className="inline-flex flex-wrap items-center gap-2">
                                {renderDateEditor(p.list, p.date, pk)}
                                {journalBadge(p.list) || (p.date !== TBC && (
                                  <button disabled={saving !== null} onClick={ev => { ev.stopPropagation(); sendToJournal(p.list, p.date, `j${pk}`); }}
                                    title={t('Create the payment in the Payment Journal (batch CHINA) with these invoices marked in Apply Entries')}
                                    className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-xs font-semibold ${saving === `j${pk}` ? 'opacity-50' : 'hover:bg-emerald-50 border-emerald-300 text-emerald-800'}`}>
                                    <Send size={12} /> {saving === `j${pk}` ? t('Sending…') : t('Payment Journal')}
                                  </button>
                                ))}
                              </span>
                            </td>
                          </tr>
                          {pOpen && p.list.map(e => (
                            <tr key={e.entryNo} className="border-b border-gray-100 bg-gray-50/60 text-gray-800">
                              <td className="py-2 px-3 pl-16 font-semibold">{e.externalDocumentNo || '—'}{e.appliesToId && <span className="ml-2 text-xs font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800" title={t('Applies-to ID in Vendor Ledger Entries')}>{e.appliesToId}</span>}</td>
                              <td className="py-2 px-3">
                                <span className="inline-flex items-center gap-1">{e.documentNo}<DocPdfLink company={company} documentNo={e.documentNo} kind={purchasePdfKind(e.documentType)} /></span>
                                {e.documentType !== 'Invoice' && <span className="ml-1 text-xs text-gray-500">({e.documentType})</span>}
                              </td>
                              <td className="py-2 px-3">{e.postingDate ? fmtDate(e.postingDate) : '-'}</td>
                              <td className="py-2 px-3">{e.dueDate ? fmtDate(e.dueDate) : '-'}</td>
                              <td className="py-2 px-3 text-right">{e.currencyCode ? `${e.currencyCode} ${e.remainingAmount.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ''}</td>
                              <td className="py-2 px-3 text-right font-semibold">{eur(e.remainingAmtLCY)}</td>
                              <td className="py-2 px-3">{renderDateEditor([e], e.scheduledDate || '', `e${e.entryNo}`)}</td>
                            </tr>
                          ))}
                        </React.Fragment>
                      );
                    })}
                  </React.Fragment>
                );
              })}
              {vendors.length > 0 && (
                <tr className="bg-gray-100 font-black text-gray-900">
                  <td className="p-3" colSpan={5}>{t('Grand total')}</td>
                  <td className="p-3 text-right">{eur(grandTotal)}</td>
                  <td />
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      {/* Nuevo pago: facturas sin fecha del proveedor, total a medida que se marcan */}
      {adding && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex justify-center items-center p-4" onClick={() => saving === null && setAdding(null)}>
          <div className="bg-white border border-gray-200 rounded-2xl w-full max-w-4xl max-h-[90vh] shadow-2xl flex flex-col overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-center p-5 border-b border-gray-200 bg-gray-50">
              <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2"><Plus size={18} /> {t('Add payment')}</h3>
              <button onClick={() => setAdding(null)} className="text-gray-900 hover:text-gray-600"><X size={20} /></button>
            </div>
            <div className="p-5 flex flex-wrap gap-4 items-end border-b border-gray-200">
              <label className="text-sm font-bold text-gray-900">
                {t('Vendor')}
                <select value={adding.vendorNo} onChange={e => setAdding({ vendorNo: e.target.value, date: adding.date, selected: {} })}
                  className="block mt-1 bg-white border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-normal">
                  {vendorList.map(v => <option key={v.vendorNo} value={v.vendorNo}>{v.name}</option>)}
                </select>
              </label>
              <label className="text-sm font-bold text-gray-900">
                {t('Payment date')}
                <input type="date" value={adding.date} onChange={e => setAdding({ ...adding, date: e.target.value })}
                  className="block mt-1 bg-white border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-normal" />
              </label>
              <p className="text-xs text-gray-600 font-semibold pb-2">{t('Open invoices of the vendor without Scheduled Payment Date (To be confirmed).')}</p>
            </div>
            <div className="overflow-auto flex-1">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-gray-50 text-gray-700 font-semibold">
                  <tr>
                    <th className="p-3 w-10">
                      <input type="checkbox" checked={addCandidates.length > 0 && addSelected.length === addCandidates.length}
                        onChange={e => setAdding({ ...adding, selected: e.target.checked ? Object.fromEntries(addCandidates.map(c => [c.entryNo, true])) : {} })} />
                    </th>
                    <th className="p-3">{t('Vendor Invoice No.')}</th>
                    <th className="p-3">{t('Document')}</th>
                    <th className="p-3">{t('Posting Date')}</th>
                    <th className="p-3">{t('Due Date')}</th>
                    <th className="p-3 text-right">{t('Amount (EUR)')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {addCandidates.length === 0 && <tr><td colSpan={6} className="p-6 text-center text-gray-600">{t('This vendor has no open invoices without a payment date.')}</td></tr>}
                  {addCandidates.map(e => (
                    <tr key={e.entryNo} className={`cursor-pointer ${adding.selected[e.entryNo] ? 'bg-indigo-50' : 'hover:bg-gray-50'}`}
                      onClick={() => setAdding({ ...adding, selected: { ...adding.selected, [e.entryNo]: !adding.selected[e.entryNo] } })}>
                      <td className="p-3"><input type="checkbox" readOnly checked={!!adding.selected[e.entryNo]} /></td>
                      <td className="p-3 font-semibold">{e.externalDocumentNo || '—'}</td>
                      <td className="p-3">{e.documentNo}{e.documentType !== 'Invoice' && <span className="ml-1 text-xs text-gray-500">({e.documentType})</span>}</td>
                      <td className="p-3">{e.postingDate ? fmtDate(e.postingDate) : '-'}</td>
                      <td className={`p-3 ${e.dueDate && e.dueDate < today ? 'text-red-600 font-semibold' : ''}`}>{e.dueDate ? fmtDate(e.dueDate) : '-'}</td>
                      <td className="p-3 text-right font-semibold">{eur(e.remainingAmtLCY)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="p-5 border-t border-gray-200 bg-gray-50 flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm">
                <span className="text-gray-700 font-semibold">{t('{n} of {total} invoices selected', { n: addSelected.length, total: addCandidates.length })}</span>
                <span className="ml-3 text-lg font-black text-gray-900">{eur(addTotal)}</span>
              </div>
              <div className="flex gap-2">
                <button onClick={() => setAdding(null)} className="px-4 py-2 rounded-lg border border-gray-200 bg-white text-sm font-bold">{t('Cancel')}</button>
                <button onClick={submitPayment} disabled={!adding.date || !addSelected.length || saving !== null}
                  title={!adding.date ? t('Choose the payment date') : !addSelected.length ? t('Select at least one invoice') : ''}
                  className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-bold hover:bg-indigo-700 disabled:opacity-50">
                  {saving === 'add' ? t('Saving…') : t('Schedule payment')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
