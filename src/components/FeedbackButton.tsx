'use client';

import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ImagePlus, Loader2, MessageSquareWarning, X } from 'lucide-react';
import { useT } from '@/contexts/LanguageContext';

// Feedback de OCR y BANCO (página /feedback). sendFeedback: envío sin interfaz (las correcciones al enviar a BC);
// FeedbackButton: botón "Feedback" con los posibles errores del caso para marcar (proveedor, artículo, nº…), un texto y
// capturas; adjunta el contexto del caso y el fichero (PDF / XML de la factura, extracto del banco)
export type FeedbackPayload = {
  area: 'ocr' | 'banco'; kind?: 'auto' | 'manual'; title: string; message?: string; changes?: string[]; context?: unknown; pdf?: File | null;
  images?: Blob[];
};
// Posible error del caso, para marcarlo con un clic (checked: ya se cambió en pantalla)
export type FeedbackIssue = { label: string; checked?: boolean };

// Captura de pantalla reducida a JPEG (máx. 1600 px) para no pasar del límite de 4,5 MB por petición de Vercel
export async function shrinkImage(file: Blob): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const out = await new Promise<Blob | null>(res => canvas.toBlob(res, 'image/jpeg', 0.85));
    return out && out.size < file.size ? out : file;
  } catch { return file; }
}
export async function sendFeedback(p: FeedbackPayload) {
  const form = new FormData();
  form.append('data', JSON.stringify({ area: p.area, kind: p.kind || 'manual', title: p.title, message: p.message || '', changes: p.changes || [], context: p.context ?? null }));
  const imgs = (p.images || []).slice(0, 6);
  imgs.forEach((b, i) => form.append('images', b, `captura-${i + 1}.${b.type === 'image/png' ? 'png' : 'jpg'}`));
  const imgBytes = imgs.reduce((t, b) => t + b.size, 0);
  // El PDF solo si cabe con las capturas en la petición
  if (p.pdf && p.pdf.size <= 4 * 1024 * 1024 && p.pdf.size + imgBytes <= 4.2 * 1024 * 1024) form.append('pdf', p.pdf);
  const res = await fetch('/api/feedback', { method: 'POST', body: form });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'Could not send');
  return json.id as string;
}

export default function FeedbackButton({ build, issues, className = '' }: {
  // Se llama al enviar, para llevar el estado de ese momento (lo que hay en pantalla)
  build: () => Omit<FeedbackPayload, 'message' | 'kind'>; className?: string;
  // Posibles errores, calculados al abrir con lo que hay en pantalla
  issues?: () => FeedbackIssue[];
}) {
  const { t, tx } = useT();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [error, setError] = useState('');
  const [images, setImages] = useState<{ blob: Blob; url: string }[]>([]);
  const [options, setOptions] = useState<FeedbackIssue[]>([]);
  const [marked, setMarked] = useState<Set<string>>(new Set());
  // El panel flota sobre la página (position fixed), para que las tablas con scroll no lo recorten
  const btnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Si se desplaza la página, el panel fijo se quedaría lejos del botón: se cierra (no al desplazarse dentro del panel)
  useEffect(() => {
    if (!open || !pos) return;
    const close = (e: Event) => { if (!panelRef.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('scroll', close, true);
    return () => window.removeEventListener('scroll', close, true);
  }, [open, pos]);
  const openPanel = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) {
      const below = window.innerHeight - r.bottom - 12, above = r.top - 12;
      const up = below < 420 && above > below;
      setPos({ left: Math.max(8, Math.min(r.right - 384, window.innerWidth - 392)), top: up ? Math.max(8, r.top - Math.min(above, 640) - 4) : r.bottom + 4, maxHeight: Math.min(up ? above : below, 640) });
    }
    const list = issues ? issues().filter((x, i, a) => x.label && a.findIndex(y => y.label === x.label) === i).slice(0, 12) : [];
    setOptions(list);
    setMarked(new Set(list.filter(x => x.checked).map(x => x.label)));
    setOpen(true);
  };
  const toggle = (label: string) => setMarked(m => { const n = new Set(m); if (n.has(label)) n.delete(label); else n.add(label); return n; });
  const addImages = async (files: (File | Blob)[]) => {
    const list = files.filter(f => /^image\//.test(f.type));
    if (!list.length) return;
    const shrunk = await Promise.all(list.map(shrinkImage));
    setImages(prev => [...prev, ...shrunk.map(blob => ({ blob, url: URL.createObjectURL(blob) }))].slice(0, 6));
  };
  const removeImage = (i: number) => setImages(prev => { URL.revokeObjectURL(prev[i].url); return prev.filter((_, k) => k !== i); });
  const send = async () => {
    if (!text.trim() && !images.length && !marked.size) return;
    setState('sending'); setError('');
    try {
      const message = [...options.filter(o => marked.has(o.label)).map(o => `• ${o.label}`), text.trim()].filter(Boolean).join('\n');
      await sendFeedback({ ...build(), kind: 'manual', message, images: images.map(x => x.blob) });
      images.forEach(x => URL.revokeObjectURL(x.url));
      setState('sent'); setText(''); setImages([]); setMarked(new Set()); setOpen(false);
    } catch (e: any) { setError(e.message); setState('idle'); }
  };
  if (state === 'sent' && !open) return (
    <button onClick={() => { setState('idle'); openPanel(); }} title={t('Send another comment')}
      className={`inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 ${className}`}><CheckCircle2 size={13} /> {t('Feedback sent')}</button>
  );
  return (
    <span className={`relative inline-flex ${className}`}>
      <button ref={btnRef} onClick={() => (open ? setOpen(false) : openPanel())} title={t('Report an error in the proposal so the logic can be fixed')}
        className="inline-flex items-center gap-1 text-xs font-semibold text-gray-500 hover:text-amber-700"><MessageSquareWarning size={13} /> {t('Feedback')}</button>
      {open && (
        <div ref={panelRef} style={pos ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : undefined}
          className={`${pos ? 'fixed overflow-auto' : 'absolute right-0 top-6'} z-50 w-96 bg-white border border-gray-200 rounded-lg shadow-xl p-3 space-y-2 text-left`}
          onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); addImages(Array.from(e.dataTransfer.files)); }}>
          <div className="flex items-center justify-between">
            <span className="text-sm font-bold text-gray-900">{t('What is wrong?')}</span>
            <button onClick={() => setOpen(false)} className="text-gray-400 hover:text-gray-700"><X size={14} /></button>
          </div>
          {options.length > 0 && (
            <div className="space-y-1 max-h-56 overflow-auto">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">{t('Possible errors (mark the ones that apply)')}</p>
              {options.map(o => (
                <label key={o.label} className={`flex items-start gap-2 text-xs rounded-md px-2 py-1 cursor-pointer border ${marked.has(o.label) ? 'bg-amber-50 border-amber-300 text-amber-900' : 'border-gray-200 text-gray-700 hover:bg-gray-50'}`}>
                  <input type="checkbox" checked={marked.has(o.label)} onChange={() => toggle(o.label)} className="mt-0.5" />
                  <span className="break-words">{tx(o.label)}</span>
                </label>
              ))}
            </div>
          )}
          <textarea autoFocus={!options.length} value={text} onChange={e => setText(e.target.value)} rows={4} maxLength={4000}
            placeholder={options.length ? t('Details: what it should be (e.g. the vendor is VE-00066 / the item is AA-00031)') : t('E.g.: the vendor is VE-00066, not VE-00078 / it is a credit memo / the invoice no. is the one at the top right')}
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}
            onPaste={e => { const files = Array.from(e.clipboardData.files); if (files.some(f => /^image\//.test(f.type))) { e.preventDefault(); addImages(files); } }}
            className="w-full border border-gray-300 rounded-md px-2.5 py-1.5 text-sm focus:outline-none focus:border-gray-900" />
          <div className="flex flex-wrap items-center gap-2">
            {images.map((x, i) => (
              <span key={x.url} className="relative">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={x.url} alt={t('Screenshot {n}', { n: i + 1 })} className="h-14 w-20 object-cover rounded border border-gray-200" />
                <button onClick={() => removeImage(i)} title={t('Remove')} className="absolute -top-1.5 -right-1.5 bg-white border border-gray-300 rounded-full p-0.5 text-gray-500 hover:text-red-600"><X size={10} /></button>
              </span>
            ))}
            {images.length < 6 && (
              <label className="inline-flex items-center gap-1 text-xs font-semibold text-gray-600 border border-dashed border-gray-300 rounded-md px-2 py-1.5 cursor-pointer hover:border-gray-500">
                <ImagePlus size={13} /> {t('Attach screenshot')}
                <input type="file" accept="image/*" multiple className="hidden" onChange={e => { addImages(Array.from(e.target.files || [])); e.target.value = ''; }} />
              </label>
            )}
          </div>
          <p className="text-[11px] text-gray-500">{t('Paste a screenshot with Cmd/Ctrl+V in the text, drag it here or attach it (up to 6). What is on screen and the file (invoice PDF / bank statement) are attached too.')}</p>
          {error && <p className="text-xs text-red-700">{tx(error)}</p>}
          <div className="flex justify-end">
            <button onClick={send} disabled={(!text.trim() && !images.length && !marked.size) || state === 'sending'}
              className="inline-flex items-center gap-1.5 bg-black text-white text-xs font-semibold rounded-md px-3 py-1.5 disabled:opacity-40">
              {state === 'sending' && <Loader2 size={12} className="animate-spin" />} {t('Send feedback')}
            </button>
          </div>
        </div>
      )}
    </span>
  );
}
