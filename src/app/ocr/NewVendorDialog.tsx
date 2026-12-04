'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Plus, RefreshCw, Trash2, UserPlus, X } from 'lucide-react';
import { useT } from '@/contexts/LanguageContext';
import { companyLabel } from '@/contexts/CompanyContext';
import type { NewVendorDraft, NewVendorOptions } from '@/lib/newVendor';

// Proveedor nuevo desde el OCR: propuesta leída del PDF (cabecera / pie), editable, y se crea en CRAZE GmbH (los
// grupos contables desde el punto de vista alemán; BC los adapta al replicarlo en las demás empresas). Al crearlo, si
// ya está en la empresa de la factura, se aplica a la factura (onCreated)
const EU = new Set('AT BE BG CY CZ DK EE ES FI FR GR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK'.split(' '));
const groupFor = (c: string) => (!c || c === 'DE' ? 'NAC' : EU.has(c) ? 'UE' : 'NO UE');

export default function NewVendorDialog({ file, ocrText, ids, items, company, onClose, onCreated }: {
  file?: File; ocrText?: string; ids: string[]; items: string[]; company: string; onClose: () => void; onCreated: (number: string) => void;
}) {
  const { t, tx } = useT();
  const [draft, setDraft] = useState<NewVendorDraft | null>(null);
  const [options, setOptions] = useState<NewVendorOptions | null>(null);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ number: string; warnings: string[]; available: boolean } | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const form = new FormData();
    if (file) form.append('file', file);
    if (ocrText) form.append('text', ocrText);
    form.append('items', JSON.stringify(items));
    fetch('/api/ocr/new-vendor', { method: 'POST', body: form }).then(r => r.json()).then(d => {
      if (d.error) throw new Error(d.error);
      setDraft(d.draft); setOptions(d.options); setReasons(d.reasons || {});
    }).catch(e => setError(e.message)).finally(() => setLoading(false));
  }, [file, ocrText]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !saving) onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose, saving]);

  const set = (patch: Partial<NewVendorDraft>) => setDraft(d => (d ? { ...d, ...patch } : d));
  // Al cambiar el país, los grupos contables siguen al país si eran los propuestos
  const setCountry = (country: string) => setDraft(d => {
    if (!d) return d;
    const old = groupFor(d.country), g = groupFor(country);
    return {
      ...d, country,
      genBusPostingGroup: d.genBusPostingGroup === old ? g : d.genBusPostingGroup,
      vatBusPostingGroup: d.vatBusPostingGroup === old ? g : d.vatBusPostingGroup,
      vendorPostingGroup: d.vendorPostingGroup === old ? g : d.vendorPostingGroup,
    };
  });

  const create = async () => {
    if (!draft) return;
    if ((!draft.autoNumber && !draft.number.trim()) || !draft.name.trim()) { setError(t('The vendor no. and name are required.')); return; }
    if (!confirm(t('Create vendor {no} {name} in CRAZE GmbH?', { no: draft.number, name: draft.name }))) return;
    setSaving(true); setError('');
    try {
      const res = await fetch('/api/ocr/new-vendor', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ draft, ids }) });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || t('Could not create the vendor'));
      setResult(d);
      // Sin avisos se aplica ya a la factura; con avisos, al cerrar (para que se lean)
      if (d.available && !d.warnings?.length) onCreated(d.number);
    } catch (e: any) { setError(e.message); } finally { setSaving(false); }
  };
  const check = async () => {
    if (!result) return;
    setChecking(true);
    try {
      const approvers = (draft?.approvalUsers || []).map(u => u.userId.trim()).filter(Boolean).join(',');
      const d = await (await fetch(`/api/ocr/new-vendor?check=${encodeURIComponent(result.number)}${approvers ? `&approvers=${encodeURIComponent(approvers)}` : ''}`)).json();
      const warnings = [...result.warnings, ...(d.warnings || [])];
      setResult(r => (r ? { ...r, available: !!d.available, warnings } : r));
      if (d.available && !warnings.length) onCreated(result.number);
    } finally { setChecking(false); }
  };

  const input = 'w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm bg-white';
  const label = 'text-xs font-semibold text-gray-500';
  const hint = (k: string) => (reasons[k] ? <span className="block mt-0.5 text-[11px] font-normal text-indigo-700">{tx(reasons[k])}</span> : null);
  const field = (k: keyof NewVendorDraft, text: string, extra = '') => (
    <label className={`${label} ${extra}`}>{t(text)}
      <input value={String(draft?.[k] ?? '')} onChange={e => set({ [k]: e.target.value } as Partial<NewVendorDraft>)} className={`${input} mt-1`} />
    </label>
  );
  const select = (k: keyof NewVendorDraft, text: string, list: { code: string; name: string }[], reason?: string) => (
    <label className={label}>{t(text)}
      <select value={String(draft?.[k] ?? '')} onChange={e => set({ [k]: e.target.value } as Partial<NewVendorDraft>)} className={`${input} mt-1`}>
        <option value="">—</option>
        {list.map(o => <option key={o.code} value={o.code}>{o.code}{o.name ? ` · ${o.name}` : ''}</option>)}
      </select>
      {reason && hint(reason)}
    </label>
  );
  const groups = (options?.postingGroups || []).map(g => ({ code: g, name: '' }));

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onMouseDown={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div className="w-full max-w-5xl max-h-[92vh] overflow-auto bg-white rounded-xl shadow-2xl p-5 space-y-4 text-left">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-lg font-bold text-gray-900 flex items-center gap-2"><UserPlus size={18} /> {t('New vendor')}</p>
            <p className="text-sm text-gray-500">{t('Read from the PDF (header and footer). It is created in CRAZE GmbH, with the posting groups seen from Germany; BC passes it to the other companies.')}</p>
          </div>
          <button onClick={onClose} disabled={saving} className="text-gray-400 hover:text-gray-700"><X size={18} /></button>
        </div>

        {loading && <p className="text-sm text-gray-500 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> {t('Reading the vendor data from the PDF…')}</p>}
        {error && <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{tx(error)}</p>}

        {result ? (
          <div className="space-y-3">
            <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900 flex items-center gap-2">
              <CheckCircle2 size={16} /> {t('Vendor {no} created in CRAZE GmbH.', { no: result.number })}
              {result.available ? ` ${t('Applied to the invoice.')}` : ''}
            </p>
            {!result.available && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 flex flex-wrap items-center gap-3">
                <span>{t('It is not in {company} yet: BC copies it from CRAZE GmbH. Check again in a moment.', { company: companyLabel(company) })}</span>
                <button onClick={check} disabled={checking} className="inline-flex items-center gap-1 font-semibold border border-amber-300 rounded-md px-2 py-1 bg-white hover:bg-amber-100">
                  {checking ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} {t('Check again')}
                </button>
              </div>
            )}
            {result.warnings.map((w, i) => <p key={i} className="text-sm text-amber-800 flex gap-1.5"><AlertTriangle size={14} className="shrink-0 mt-0.5" /> {tx(w)}</p>)}
            <div className="flex justify-end"><button onClick={() => (result.available ? onCreated(result.number) : onClose())} className="bg-black text-white text-sm font-semibold rounded-lg px-4 py-2">{result.available ? t('Apply to the invoice') : t('Close')}</button></div>
          </div>
        ) : draft && options && (<>
          <section className="space-y-2">
            <p className="text-xs font-bold uppercase tracking-wider text-gray-500">{t('General')}</p>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <label className={label}>{t('No.')}
                <input value={draft.number} onChange={e => set({ number: e.target.value, autoNumber: false })} className={`${input} mt-1 font-semibold`} />
                <span className="block mt-0.5 text-[11px] font-normal text-indigo-700">{draft.autoNumber ? t('next no. of the VENDOR series (VE-…): BC assigns it when creating') : t('no. typed by hand')}</span>
              </label>
              {field('name', 'Name', 'md:col-span-3')}
              {field('address', 'Address', 'md:col-span-2')}
              {field('address2', 'Address 2', 'md:col-span-2')}
              {field('postCode', 'Post Code')}
              {field('city', 'City')}
              <label className={label}>{t('Country/Region Code')}
                <select value={draft.country} onChange={e => setCountry(e.target.value)} className={`${input} mt-1`}>
                  <option value="">—</option>
                  {options.countries.map(c => <option key={c.code} value={c.code}>{c.code} · {c.name}</option>)}
                </select>
                {hint('country')}
              </label>
              {field('vatNo', 'VAT Registration No.')}
              {field('email', 'E-mail', 'md:col-span-2')}
              {field('website', 'Home Page')}
              {field('currency', 'Currency Code (empty = EUR)')}
            </div>
          </section>

          <section className="space-y-2">
            <p className="text-xs font-bold uppercase tracking-wider text-gray-500">{t('Posting Details (seen from CRAZE GmbH)')}</p>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
              {select('genBusPostingGroup', 'Gen. Bus. Posting Group', groups, 'postingGroups')}
              {select('vatBusPostingGroup', 'VAT Bus. Posting Group', groups)}
              {select('vendorPostingGroup', 'Vendor Posting Group', groups)}
            </div>
          </section>

          <section className="space-y-2">
            <p className="text-xs font-bold uppercase tracking-wider text-gray-500">{t('Payments')}</p>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {select('paymentTermsCode', 'Payment Terms Code', options.paymentTerms, 'paymentTerms')}
              {select('paymentMethodCode', 'Payment Method Code', options.paymentMethods, 'paymentMethod')}
            </div>
          </section>

          <section className="space-y-2">
            <p className="text-xs font-bold uppercase tracking-wider text-gray-500">{t('Preferred Bank Account')}</p>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {field('bankCode', 'Code')}
              {field('iban', 'IBAN')}
              {field('swift', 'SWIFT Code')}
              {field('bankName', 'Bank name')}
            </div>
            {!options.bankPage && draft.iban && <p className="text-xs text-amber-800 flex gap-1.5"><AlertTriangle size={13} className="shrink-0 mt-0.5" /> {t('The vendor bank accounts are not published in BC (page 425 "Vendor Bank Account Card" as Vendor_Bank_Account_Card in Web Services): the bank account will have to be added by hand.')}</p>}
          </section>

          <section className="space-y-2">
            <div className="flex items-center gap-3">
              <p className="text-xs font-bold uppercase tracking-wider text-gray-500">{t('Approval Users')}</p>
              <button onClick={() => set({ approvalUsers: [...draft.approvalUsers, { userId: '', weight: 100 }] })} className="inline-flex items-center gap-1 text-xs font-semibold text-gray-700 hover:text-gray-900"><Plus size={12} /> {t('Add')}</button>
              {hint('approvalUsers')}
            </div>
            {(options.approverSets || []).length > 0 && (
              <div className="space-y-1">
                <p className="text-[11px] text-gray-500">{t('Most used approver groups in the GmbH vendors (they depend on who manages the cost): click one to use it')}</p>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                  {options.approverSets!.map((g, i) => {
                    const on = draft.approvalUsers.map(u => `${u.userId}:${u.weight}`).join('|') === g.users.map(u => `${u.userId}:${u.weight}`).join('|');
                    return (
                      <button key={i} type="button" onClick={() => set({ approvalUsers: g.users.map(u => ({ ...u })) })}
                        className={`text-left text-xs rounded-lg border px-3 py-2 ${on ? 'bg-amber-50 border-amber-400 ring-1 ring-amber-300' : 'border-gray-200 hover:border-gray-400 hover:bg-gray-50'}`}>
                        <span className="block font-semibold text-gray-900">{g.users.map(u => `${u.userId} ${u.weight} %`).join(' · ')}</span>
                        <span className="block text-gray-500">{t('{n} vendors', { n: g.vendors })}{g.examples.length ? `: ${g.examples.join(', ')}` : ''}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {draft.approvalUsers.length === 0 && <p className="text-xs text-gray-500">{t('None: add them if this vendor\'s invoices need approval.')}</p>}
            {draft.approvalUsers.map((u, i) => (
              <div key={i} className="flex items-center gap-2">
                <select value={u.userId} onChange={e => set({ approvalUsers: draft.approvalUsers.map((x, k) => (k === i ? { ...x, userId: e.target.value } : x)) })} className={`${input} max-w-xs`}>
                  <option value="">—</option>
                  {[...new Set([...(u.userId ? [u.userId] : []), ...options.users])].map(n => <option key={n} value={n}>{n}</option>)}
                </select>
                <label className="text-xs text-gray-500 flex items-center gap-1">{t('Purchase Orders Approval % Weight')}
                  <input type="number" value={u.weight} onChange={e => set({ approvalUsers: draft.approvalUsers.map((x, k) => (k === i ? { ...x, weight: Number(e.target.value) || 0 } : x)) })} className={`${input} w-24 text-right`} />
                </label>
                <button onClick={() => set({ approvalUsers: draft.approvalUsers.filter((_, k) => k !== i) })} className="text-gray-400 hover:text-red-600"><Trash2 size={14} /></button>
              </div>
            ))}
            {!options.approvalPage && <p className="text-xs text-amber-800 flex gap-1.5"><AlertTriangle size={13} className="shrink-0 mt-0.5" /> {t('The Approval Users are not published in BC (page 50041 "Users Entity Posted Doc CRZ" as Approval_Users in Web Services): they will have to be added by hand.')}</p>}
          </section>

          <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
            <button onClick={onClose} disabled={saving} className="text-sm font-semibold text-gray-600 px-3 py-2">{t('Cancel')}</button>
            <button onClick={create} disabled={saving} className="inline-flex items-center gap-1.5 bg-black text-white text-sm font-semibold rounded-lg px-4 py-2 disabled:opacity-40">
              {saving ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />} {t('Create in CRAZE GmbH')}
            </button>
          </div>
        </>)}
      </div>
    </div>
  );
}
