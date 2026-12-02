'use client';

import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Download, Eye, EyeOff, FileSpreadsheet, FileText, Loader2, MessageSquareWarning, RefreshCw, RotateCcw, Wand2, XCircle } from 'lucide-react';
import { companyLabel } from '@/contexts/CompanyContext';
import AccuracyView from './AccuracyView';
import { useT } from '@/contexts/LanguageContext';

// FEEDBACK de OCR y BANCO: correcciones guardadas al enviar a BC (lo que se cambió de la propuesta) y comentarios del
// botón "Algo está mal". Claude los revisa, corrige la lógica y los marca como aplicados con una nota
type Item = {
  id: string; at: string; by: string; company: string; area: 'ocr' | 'banco'; kind: 'auto' | 'manual';
  title: string; message: string; changes: string[]; context: unknown; hasPdf: boolean; pdfName?: string; fileType?: string; notifiedAt?: string;
  images?: { name: string; type: string }[];
  status: 'pending' | 'applied' | 'dismissed'; resolution?: string; resolvedBy?: string; resolvedAt?: string;
};
type StatusFilter = 'pending' | 'applied' | 'dismissed' | 'all';

const when = (iso: string, locale: string) => new Date(iso).toLocaleString(locale, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
// Etiquetas en inglés: se traducen al mostrarlas (plural: botón de filtro)
const STATUS: Record<Item['status'], { label: string; plural: string; cls: string }> = {
  pending: { label: 'Pending', plural: 'Pending cases', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  applied: { label: 'Applied', plural: 'Applied cases', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  dismissed: { label: 'Dismissed', plural: 'Dismissed cases', cls: 'bg-gray-100 text-gray-600 border-gray-200' },
};

export default function FeedbackPage() {
  const { t, tx } = useT();
  const [items, setItems] = useState<Item[]>([]);
  // Pestañas: casos de feedback o acierto de las propuestas
  const [tab, setTab] = useState<'cases' | 'accuracy'>('cases');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [status, setStatus] = useState<StatusFilter>('pending');
  const [area, setArea] = useState<'all' | 'ocr' | 'banco'>('all');

  const load = () => {
    setLoading(true); setError('');
    fetch('/api/feedback').then(r => r.json()).then(d => { if (d.error) throw new Error(d.error); setItems(d.items); })
      .catch(e => setError(e.message)).finally(() => setLoading(false));
  };
  useEffect(load, []);

  const patch = async (id: string, body: { status?: Item['status']; resolution?: string }) => {
    const res = await fetch('/api/feedback', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ...body }) });
    const d = await res.json();
    if (res.ok) {
      setItems(l => l.map(i => (i.id === id ? d.item : i)));
      if (d.notifyError) alert(t('Marked as applied, but the e-mail to the sender could not be sent: {error}', { error: tx(d.notifyError) }));
    }
    else alert(d.error ? tx(d.error) : t('Could not save the changes'));
  };

  const byArea = items.filter(i => area === 'all' || i.area === area);
  const count = (s: StatusFilter) => byArea.filter(i => s === 'all' || i.status === s).length;
  const shown = useMemo(() => byArea.filter(i => status === 'all' || i.status === status), [byArea, status]); // eslint-disable-line react-hooks/exhaustive-deps
  const chip = (active: boolean) => `px-3 py-1.5 rounded-md text-sm font-semibold ${active ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500 hover:text-gray-800'}`;

  return (
    <div className="min-h-screen bg-[#F3F4F7] pb-16">
      <header className="sticky top-0 z-20 bg-white border-b border-gray-200">
        <div className="w-full px-4 md:px-8 py-3 flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="mr-auto">
            <p className="font-bold text-gray-900 leading-tight text-lg flex items-center gap-2"><MessageSquareWarning size={18} /> {t('OCR / BANK FEEDBACK')}</p>
            <p className="text-xs text-gray-500">{t('Corrections made when sending to BC and "Feedback" comments, with their file, to fix the logic of the proposals')}</p>
          </div>
          <div className="flex bg-gray-100 rounded-lg p-1">
            {([['cases', 'Cases'], ['accuracy', 'Accuracy']] as const).map(([k, label]) => (
              <button key={k} onClick={() => setTab(k)} className={`px-3 py-1.5 rounded-md text-sm font-semibold ${tab === k ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500 hover:text-gray-800'}`}>{t(label)}</button>
            ))}
          </div>
          <button onClick={load} className="flex items-center gap-1.5 text-sm font-semibold text-gray-700 border border-gray-300 rounded-lg px-3 py-1.5 hover:bg-gray-50">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> {t('Refresh')}
          </button>
        </div>
      </header>

      {tab === 'accuracy' ? <main className="w-full px-4 md:px-8 pt-5"><AccuracyView /></main> :
      <main className="w-full px-4 md:px-8 pt-5 space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex bg-gray-100 rounded-lg p-1">
            {(['pending', 'applied', 'dismissed', 'all'] as StatusFilter[]).map(s => (
              <button key={s} onClick={() => setStatus(s)} className={chip(status === s)}>
                {s === 'all' ? t('All cases') : t(STATUS[s].plural)} <span className="text-gray-400 font-normal">{count(s)}</span>
              </button>
            ))}
          </div>
          <div className="flex bg-gray-100 rounded-lg p-1">
            {([['all', 'OCR and Bank'], ['ocr', 'OCR'], ['banco', 'Bank']] as const).map(([a, label]) => (
              <button key={a} onClick={() => setArea(a)} className={chip(area === a)}>{t(label)}</button>
            ))}
          </div>
        </div>

        {error && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{tx(error)}</div>}
        {loading && !items.length && <p className="text-sm text-gray-500 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> {t('Loading…')}</p>}
        {!loading && !shown.length && !error && (
          <div className="bg-white border border-gray-200 rounded-xl p-8 text-center text-sm text-gray-500">
            {status === 'pending' ? t('There is no pending feedback.') : t('Nothing in this view.')}
            <p className="mt-1 text-xs">{t('It is saved automatically when a changed proposal is sent to BC, or with the "Feedback" button of each invoice (OCR) and transaction (Bank).')}</p>
          </div>
        )}
        {shown.map(i => <Card key={i.id} i={i} patch={patch} />)}
      </main>}
    </div>
  );
}

function Card({ i, patch }: { i: Item; patch: (id: string, body: { status?: Item['status']; resolution?: string }) => Promise<void> }) {
  const { t, tx, locale } = useT();
  const [showContext, setShowContext] = useState(false);
  const [showFile, setShowFile] = useState(false);
  const fileUrl = `/api/feedback/pdf?id=${encodeURIComponent(i.id)}`;
  const type = i.fileType || 'application/pdf';
  // Se ve aquí lo que el navegador sabe mostrar (PDF, XML); el Excel / CSV del banco se descarga
  const viewable = /^(application\/pdf|application\/xml|text\/xml)/.test(type);
  const sheet = /excel|spreadsheet|csv/.test(type);
  const [note, setNote] = useState(i.resolution || '');
  const [saving, setSaving] = useState(false);
  const run = async (body: { status?: Item['status']; resolution?: string }) => { setSaving(true); await patch(i.id, body); setSaving(false); };
  const st = STATUS[i.status];
  return (
    <section className="bg-white border border-gray-200 rounded-xl shadow-sm">
      <div className="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center gap-2">
        <span className={`text-[11px] font-bold uppercase tracking-wider rounded px-1.5 py-0.5 ${i.area === 'ocr' ? 'bg-indigo-50 text-indigo-700' : 'bg-sky-50 text-sky-700'}`}>{i.area === 'ocr' ? 'OCR' : t('Bank')}</span>
        <span className={`inline-flex items-center gap-1 text-[11px] font-semibold rounded px-1.5 py-0.5 ${i.kind === 'auto' ? 'bg-gray-100 text-gray-600' : 'bg-amber-50 text-amber-800'}`}>
          {i.kind === 'auto' ? <><Wand2 size={11} /> {t('Correction when sending')}</> : <><MessageSquareWarning size={11} /> {t('Feedback')}</>}
        </span>
        <span className="font-semibold text-gray-900 break-all">{i.title}</span>
        <span className={`ml-auto text-xs font-semibold border rounded-full px-2 py-0.5 ${st.cls}`}>{t(st.label)}</span>
      </div>
      <div className="px-4 py-3 space-y-2 text-sm">
        <p className="text-xs text-gray-500">{companyLabel(i.company)} · {i.by || t('user')} · {when(i.at, locale)}</p>
        {i.message && <p className="whitespace-pre-wrap text-gray-900 border-l-2 border-amber-300 pl-3">{i.message}</p>}
        {i.changes.length > 0 && (
          <ul className="space-y-0.5 text-xs text-gray-700">
            {i.changes.map((c, k) => <li key={k} className="font-mono break-words">• {tx(c)}</li>)}
          </ul>
        )}
        {i.images && i.images.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {i.images.map((img, n) => (
              <a key={n} href={`/api/feedback/image?id=${encodeURIComponent(i.id)}&n=${n}`} target="_blank" rel="noreferrer" title={t('Open the screenshot')}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={`/api/feedback/image?id=${encodeURIComponent(i.id)}&n=${n}`} alt={img.name} className="h-24 max-w-[200px] object-cover rounded-md border border-gray-200 hover:border-gray-500" />
              </a>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-4 text-xs">
          {i.hasPdf && (
            <span className="inline-flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 font-semibold text-gray-800">{sheet ? <FileSpreadsheet size={13} /> : <FileText size={13} />} {i.pdfName || 'PDF'}</span>
              {viewable && (
                <button onClick={() => setShowFile(v => !v)} className={`inline-flex items-center gap-1 font-semibold rounded-md border px-2 py-0.5 ${showFile ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-gray-200 text-indigo-700 hover:bg-indigo-50'}`}>
                  {showFile ? <EyeOff size={12} /> : <Eye size={12} />} {showFile ? t('Hide') : t('View')}
                </button>
              )}
              <a href={`${fileUrl}&download=1`} className="inline-flex items-center gap-1 font-semibold rounded-md border border-gray-200 px-2 py-0.5 text-gray-700 hover:bg-gray-50"><Download size={12} /> {t('Download')}</a>
            </span>
          )}
          <button onClick={() => setShowContext(v => !v)} className="inline-flex items-center gap-1 font-semibold text-gray-500 hover:text-gray-900">
            {showContext ? <ChevronDown size={13} /> : <ChevronRight size={13} />} {t('Case data')}
          </button>
        </div>
        {showFile && viewable && <iframe src={fileUrl} title={i.pdfName || 'PDF'} className="w-full max-w-4xl h-[560px] border border-gray-300 rounded-lg bg-white" />}
        {showContext && <pre className="text-[11px] bg-gray-50 border border-gray-200 rounded-lg p-3 max-h-80 overflow-auto">{JSON.stringify(i.context, null, 2)}</pre>}

        <div className="pt-2 border-t border-gray-100 flex flex-wrap items-end gap-2">
          <label className="flex-1 min-w-[280px] text-xs font-semibold text-gray-500">{t('Resolution')}
            <input value={note} onChange={e => setNote(e.target.value)} onBlur={() => note !== (i.resolution || '') && run({ resolution: note })}
              placeholder={t('What was fixed in the logic (or why it is dismissed). When applied, it is e-mailed to the sender with the file')}
              className="block mt-1 w-full border border-gray-200 rounded-md px-2 py-1.5 text-sm font-normal focus:outline-none focus:border-gray-900" />
          </label>
          {i.status === 'pending' ? (<>
            <button disabled={saving} onClick={() => run({ status: 'applied', resolution: note })} className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-800 border border-emerald-200 bg-emerald-50 rounded-md px-2.5 py-1.5 hover:bg-emerald-100"><CheckCircle2 size={13} /> {t('Applied')}</button>
            <button disabled={saving} onClick={() => run({ status: 'dismissed', resolution: note })} className="inline-flex items-center gap-1 text-xs font-semibold text-gray-600 border border-gray-200 rounded-md px-2.5 py-1.5 hover:bg-gray-50"><XCircle size={13} /> {t('Dismiss')}</button>
          </>) : (
            <button disabled={saving} onClick={() => run({ status: 'pending' })} className="inline-flex items-center gap-1 text-xs font-semibold text-gray-600 border border-gray-200 rounded-md px-2.5 py-1.5 hover:bg-gray-50"><RotateCcw size={13} /> {t('Reopen')}</button>
          )}
          {i.resolvedAt && <span className="text-[11px] text-gray-400">{i.resolvedBy || ''} · {when(i.resolvedAt, locale)}</span>}
          {i.notifiedAt && <span className="text-[11px] text-emerald-700" title={t('The sender was told by e-mail, with the solution and the file')}>✉ {t('{user} notified {date}', { user: i.by.split('@')[0], date: when(i.notifiedAt, locale) })}</span>}
        </div>
      </div>
    </section>
  );
}
