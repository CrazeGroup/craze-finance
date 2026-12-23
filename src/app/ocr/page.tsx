'use client';

import { Fragment, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Eye, EyeOff, FileText, Paperclip, Plus, RefreshCw, ScanText, Search, Trash2, Upload, UserPlus, X } from 'lucide-react';
import DocPdfLink from '@/components/DocPdfLink';
import FeedbackButton, { sendFeedback, type FeedbackIssue } from '@/components/FeedbackButton';
import { useCompany } from '@/contexts/CompanyContext';
import { useT } from '@/contexts/LanguageContext';
import { ACCEPT, droppedFiles, expandFiles, isDoc, isExcel, isPdf, isXml, pickInvoice } from './emailFiles';
import { ocrPdf } from './tesseract';
import NewVendorDialog from './NewVendorDialog';

type Line = { lineType: string; number: string; description: string; description2: string; quantity: number; unitCost: number; taxCode: string };
type Candidate = { number: string; name: string; currency: string; score: number; reasons: string[]; invoices: number };
type HistoryInvoice = { number: string; vendorInvoiceNumber: string; invoiceDate: string; postingDate: string; currency: string; net: number; total: number; postingDescription: string; lines: Line[] };
type Suggestion = {
  documentType: string; invoiceNo: string; invoiceDate: string; postingDate: string; dueDate: string; postingDescription: string;
  currency: string; net: number | null; vat: number | null; total: number | null; lines: Line[]; comment: string; vatBusPostingGroup?: string;
};
type Doc = {
  file: string; error?: string; loading?: boolean; reading?: boolean; pages?: string; scanned: boolean; ocr?: boolean; currency: string; ids: string[]; vatRates?: Record<string, number>;
  candidates: Candidate[]; vendor: Candidate | null; history: HistoryInvoice[]; suggestion: Suggestion | null;
  existing: { no: string; status: string }[]; warnings: string[]; einvoice?: EInvoice | null;
  // Nº / fecha dudosos: opciones leídas en el PDF (valor + texto de alrededor) y valores propuestos aunque no haya modelo
  fieldHelp?: { invoiceNo?: FieldOption[]; invoiceDate?: FieldOption[] }; fieldValues?: { invoiceNo: string; invoiceDate: string };
  // NIF del PDF que no tiene ningún proveedor en BC: se propone crear el proveedor
  unknownVat?: string;
  // Artículos sugeridos sin historial del proveedor (aprendidos de facturas de cualquier proveedor)
  itemOptions?: { no: string; name: string; why: string; score: number; taxCode?: string; lineType?: string }[];
  confidence?: Partial<Record<'vendor' | 'invoiceNo' | 'invoiceDate' | 'lines' | 'amounts', { level: 'high' | 'medium' | 'low'; why: string }>>;
};
type FieldOption = { value: string; context: string };
// Factura electrónica leída del XML (ZUGFeRD / Factur-X dentro del PDF, o XRechnung)
type EInvoice = {
  format: string; profile: string; file: string; number: string; typeCode: string; seller: string; sellerVat: string; iban: string; orderRef: string; buyerReference: string;
  lines: { name: string; sellerId: string; quantity: number; unit: string; price: number; amount: number; vatPct: number | null }[];
  taxes: { pct: number; basis: number; vat: number; category: string }[]; net: number | null; vat: number | null; total: number | null;
};
// Valores editables de cada factura antes de crearla (importes como texto, formato es-ES)
type FormLine = Omit<Line, 'quantity' | 'unitCost'> & { quantity: string; unitCost: string };
type Form = { documentType: 'invoice' | 'credit_note'; invoiceNo: string; invoiceDate: string; postingDate: string; dueDate: string; postingDescription: string; vatBusPostingGroup: string; currency: string; lines: FormLine[] };
type Status = { saving?: boolean; created?: { id: string; no: string; net: number | null; total: number | null; currency: string }; warnings?: string[]; error?: string | null };

// Importes mostrados en el idioma de la app (los campos editables siguen en formato es-ES, ver toNum/toText)
const fmtNum = (locale: string) => { const nf = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return (v: number | null | undefined) => (v == null ? '—' : nf.format(v)); };
const toNum = (s: string) => parseFloat(String(s).replace(/\./g, '').replace(',', '.')) || 0;
const toText = (v: number) => String(v).replace('.', ',');
const input = 'border border-gray-300 rounded-lg px-2 py-1.5 text-sm bg-white';
const LINE_TYPES = ['Item', 'Account', 'Resource', 'Fixed Asset', 'Charge', 'Comment'];
const blank: FormLine = { lineType: 'Item', number: '', description: '', description2: '', quantity: '1', unitCost: '0', taxCode: '' };

// Adjunto (no se lee): va a su factura (target = nombre del PDF de la factura) al enviarla a BC
type Attachment = { file: File; target: string; done?: string; error?: string };
// Fila de "Factura + adjuntos" antes de procesar
type Row = { id: number; invoice: File | null; attachments: File[] };
const emptyRow = (): Row => ({ id: Date.now() + Math.random(), invoice: null, attachments: [] });

// Lo que el usuario cambió de la propuesta al enviarla a BC (feedback automático; sin las descripciones, que se
// retocan a menudo sin que la propuesta esté mal)
function formChanges(detected: string | undefined, d: Doc, sent: Form): string[] {
  const out: string[] = [];
  if (detected !== undefined && detected !== (d.vendor?.number || '')) out.push(`Vendor: proposed ${detected || '(none)'} → sent ${d.vendor?.number} ${d.vendor?.name}`);
  const p = toForm(d.suggestion, d.fieldValues);
  const fields: [keyof Form, string][] = [['documentType', 'Document type'], ['invoiceNo', 'Invoice no.'], ['invoiceDate', 'Invoice date'], ['dueDate', 'Due date'], ['vatBusPostingGroup', 'VAT Bus. Posting Group'], ['currency', 'Currency']];
  for (const [k, label] of fields) if (String(p[k] || '').trim() !== String(sent[k] || '').trim()) out.push(`${label}: proposed "${p[k] || ''}" → sent "${sent[k] || ''}"`);
  const fmtLine = (l: FormLine) => `${l.lineType} ${l.number || '—'} · ${toNum(l.quantity)} × ${toNum(l.unitCost)} · ${l.taxCode || '—'}`;
  const n = Math.max(p.lines.length, sent.lines.length);
  for (let i = 0; i < n; i++) {
    const a = p.lines[i], b = sent.lines[i];
    if (!a) out.push(`Line ${i + 1} added: ${fmtLine(b)}`);
    else if (!b) out.push(`Line ${i + 1} removed: ${fmtLine(a)}`);
    else if (fmtLine(a) !== fmtLine(b)) out.push(`Line ${i + 1}: proposed ${fmtLine(a)} → sent ${fmtLine(b)}`);
  }
  return out;
}

// Posibles errores de una factura para el botón Feedback: proveedor, tipo, nº, fechas, cada línea (artículo / cuenta,
// grupo de IVA, importe), totales, divisa… Marcados los que ya se han cambiado en pantalla respecto a la propuesta
type Tr = (key: string, vars?: Record<string, string | number>) => string;
function ocrIssues(t: Tr, d: Doc, f?: Form): FeedbackIssue[] {
  const p = toForm(d.suggestion, d.fieldValues);
  const cur = f || p;
  const diff = (k: keyof Form) => String(p[k] || '').trim() !== String(cur[k] || '').trim();
  const out: FeedbackIssue[] = [];
  if (d.vendor) out.push({ label: t('Wrong vendor: {vendor}', { vendor: `${d.vendor.number} ${d.vendor.name}` }) });
  else out.push({ label: t('The vendor was not recognised') , checked: true });
  for (const c of d.candidates.filter(c => c.number !== d.vendor?.number).slice(0, 2)) out.push({ label: t('The vendor is {vendor}', { vendor: `${c.number} ${c.name}` }) });
  out.push({ label: cur.documentType === 'credit_note' ? t('It is an invoice, not a credit memo') : t('It is a credit memo, not an invoice'), checked: diff('documentType') });
  out.push({ label: t('Wrong invoice no.: {no}', { no: p.invoiceNo || '—' }), checked: diff('invoiceNo') || !p.invoiceNo });
  out.push({ label: t('Wrong invoice date: {date}', { date: p.invoiceDate || '—' }), checked: diff('invoiceDate') || !p.invoiceDate });
  if (diff('dueDate')) out.push({ label: t('Wrong due date: {date}', { date: p.dueDate || '—' }), checked: true });
  cur.lines.slice(0, 4).forEach((l, i) => {
    const a = p.lines[i];
    const what = `${l.lineType} ${l.number || '—'}${l.description ? ` ${l.description.slice(0, 40)}` : ''}`;
    out.push({ label: t('Line {n}: wrong item / account ({what})', { n: i + 1, what: a ? `${a.lineType} ${a.number || '—'}${a.description ? ` ${a.description.slice(0, 40)}` : ''}` : what }), checked: !!a && (a.number !== l.number || a.lineType !== l.lineType) });
    out.push({ label: t('Line {n}: wrong VAT group ({vat})', { n: i + 1, vat: (a || l).taxCode || '—' }), checked: !!a && a.taxCode !== l.taxCode });
    out.push({ label: t('Line {n}: wrong amount ({qty} × {cost})', { n: i + 1, qty: (a || l).quantity, cost: (a || l).unitCost }), checked: !!a && (toNum(a.quantity) !== toNum(l.quantity) || toNum(a.unitCost) !== toNum(l.unitCost)) });
  });
  if (cur.lines.length !== p.lines.length) out.push({ label: t('Lines missing or to split (proposed {a}, now {b})', { a: p.lines.length, b: cur.lines.length }), checked: true });
  else out.push({ label: t('Lines missing or to split') });
  if (d.suggestion) out.push({ label: t('Wrong totals (net {net}, VAT {vat}, total {total})', { net: d.suggestion.net ?? '—', vat: d.suggestion.vat ?? '—', total: d.suggestion.total ?? '—' }) });
  out.push({ label: t('Wrong currency: {currency}', { currency: p.currency || d.currency || 'LCY' }), checked: diff('currency') });
  if (diff('vatBusPostingGroup')) out.push({ label: t('Wrong VAT Bus. Posting Group: {group}', { group: p.vatBusPostingGroup || '—' }), checked: true });
  if (d.existing.length) out.push({ label: t('It is not a duplicate (it says it exists: {list})', { list: d.existing.map(e => e.no).join(', ') }) });
  return out;
}

// Qué partes de la propuesta se envían sin cambiar (true) o cambiadas (false): acierto del OCR (/feedback › Accuracy)
function proposalStats(detected: string | undefined, d: Doc, sent: Form) {
  const p = toForm(d.suggestion, d.fieldValues);
  const eq = (k: keyof Form) => String(p[k] || '').trim() === String(sent[k] || '').trim();
  const ls = (f: Form) => f.lines.filter(l => l.lineType !== 'Comment');
  const a = ls(p), b = ls(sent);
  const same = (fn: (l: FormLine) => string) => a.length === b.length && a.every((l, i) => fn(l) === fn(b[i]));
  return {
    vendor: detected === undefined ? undefined : detected === (d.vendor?.number || ''),
    documentType: eq('documentType'), invoiceNo: eq('invoiceNo'), invoiceDate: eq('invoiceDate'), dueDate: eq('dueDate'),
    vatBusPostingGroup: eq('vatBusPostingGroup'), currency: eq('currency'),
    items: same(l => `${l.lineType}|${l.number.trim()}`), vatGroups: same(l => l.taxCode),
    amounts: same(l => (toNum(l.quantity) * toNum(l.unitCost)).toFixed(2)),
  };
}

const toForm = (s: Suggestion | null, fv?: Doc['fieldValues']): Form => ({
  documentType: s?.documentType === 'credit_note' ? 'credit_note' : 'invoice',
  invoiceNo: s?.invoiceNo || fv?.invoiceNo || '', invoiceDate: s?.invoiceDate || fv?.invoiceDate || '', postingDate: s?.postingDate || fv?.invoiceDate || '', dueDate: s?.dueDate || '',
  postingDescription: s?.postingDescription || '', vatBusPostingGroup: s?.vatBusPostingGroup || '', currency: s?.currency || '',
  lines: (s?.lines || []).map(l => ({ ...l, quantity: toText(l.quantity), unitCost: toText(l.unitCost) })),
});

// OCR: facturas de proveedor en PDF → Purchase Invoice sin registrar en BC, con las líneas como en las facturas
// anteriores del mismo proveedor
export default function OcrPage() {
  const { selectedCompany } = useCompany();
  const { t, tx } = useT();
  const [files, setFiles] = useState<File[]>([]);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [forms, setForms] = useState<Record<string, Form>>({});
  const [status, setStatus] = useState<Record<string, Status>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  // Pendientes de procesar: opción 1 (solo facturas) y opción 2 (filas factura + adjuntos)
  const [batch, setBatch] = useState<File[]>([]);
  const [rows, setRows] = useState<Row[]>([emptyRow()]);
  const [notice, setNotice] = useState<string | null>(null);
  // Cuadro sobre el que se está arrastrando ("<fila>:invoice" / "<fila>:att")
  const [dragOver, setDragOver] = useState<string | null>(null);

  // Texto leído con Tesseract de cada PDF sin texto (para no volver a leerlo al cambiar de proveedor)
  const ocrTexts = useRef<Record<string, string>>({});
  // Proveedor reconocido en la primera lectura de cada PDF (para el feedback si se cambia a mano)
  const detected = useRef<Record<string, string>>({});
  // Un PDF por llamada (límite de 4,5 MB por petición en Vercel), dos a la vez. Si el PDF no trae texto (captura,
  // escaneo), se lee la imagen con Tesseract aquí y se manda otra vez con el texto
  const parse = async (file: File, vendor?: string) => {
    setDocs(l => l.map(d => (d.file === file.name ? { ...d, loading: true, error: undefined } : d)));
    try {
      const post = async (text?: string) => {
        const form = new FormData();
        form.append('file', file);
        if (vendor) form.append('vendor', vendor);
        if (text != null) form.append('text', text);
        const res = await fetch('/api/ocr/parse', { method: 'POST', body: form });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || t('Error reading the PDF'));
        return json;
      };
      let json = await post(ocrTexts.current[file.name]);
      if (json.scanned && isPdf(file) && ocrTexts.current[file.name] == null) {
        setDocs(l => l.map(d => (d.file === file.name ? { ...d, reading: true } : d)));
        ocrTexts.current[file.name] = await ocrPdf(file, (done, total) => setDocs(l => l.map(d => (d.file === file.name ? { ...d, pages: `${done}/${total}` } : d)))).catch(() => '');
        json = await post(ocrTexts.current[file.name]);
      }
      if (!vendor && detected.current[file.name] == null) detected.current[file.name] = json.vendor?.number || '';
      setDocs(l => l.map(d => (d.file === file.name ? { ...json, file: file.name, loading: false } : d)));
      setForms(f => ({ ...f, [file.name]: toForm(json.suggestion, json.fieldValues) }));
      setStatus(s => ({ ...s, [file.name]: {} }));
      if (json.vendor) setSelected(prev => new Set(prev).add(file.name));
    } catch (e: any) {
      setDocs(l => l.map(d => (d.file === file.name ? { ...d, loading: false, error: e.message } : d)));
    }
  };
  const read = async (list: File[]) => {
    const pdfs = list.filter(f => isDoc(f) && !files.some(x => x.name === f.name));
    const dup = list.filter(f => files.some(x => x.name === f.name));
    setNotice(dup.length ? t('Already in the list and not processed again: {files}', { files: dup.map(f => f.name).join(', ') }) : null);
    if (!pdfs.length) return;
    setFiles(l => [...l, ...pdfs]);
    setDocs(l => [...l, ...pdfs.map(f => ({ file: f.name, loading: true, scanned: false, currency: '', ids: [], candidates: [], vendor: null, history: [], suggestion: null, existing: [], warnings: [] }))]);
    const queue = [...pdfs];
    await Promise.all([0, 1].map(async () => { for (let f = queue.shift(); f; f = queue.shift()) await parse(f); }));
  };

  const setField = (file: string, k: Exclude<keyof Form, 'lines'>, v: string) => setForms(f => ({ ...f, [file]: { ...f[file], [k]: v } }));
  const setLine = (file: string, i: number, k: keyof FormLine, v: string) =>
    setForms(f => ({ ...f, [file]: { ...f[file], lines: f[file].lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)) } }));
  const addLine = (file: string, from?: Line) =>
    setForms(f => ({ ...f, [file]: { ...f[file], lines: [...f[file].lines, from ? { ...from, quantity: toText(from.quantity), unitCost: toText(from.unitCost) } : { ...blank }] } }));
  const removeLine = (file: string, i: number) => setForms(f => ({ ...f, [file]: { ...f[file], lines: f[file].lines.filter((_, j) => j !== i) } }));
  const remove = (file: string) => {
    setDocs(l => l.filter(d => d.file !== file));
    setFiles(l => l.filter(f => f.name !== file));
    delete ocrTexts.current[file];
    setForms(({ [file]: _f, ...rest }) => rest);
    setStatus(({ [file]: _s, ...rest }) => rest);
    setSelected(prev => { const n = new Set(prev); n.delete(file); return n; });
    setAttachments(l => l.filter(a => a.target !== file));
  };

  // Opción 1: cada PDF es una factura
  const addBatch = (list: File[]) => setBatch(b => [...b, ...list.filter(f => isDoc(f) && !b.some(x => x.name === f.name))]);
  // Ficheros elegidos o soltados: PDFs, o correos de Outlook (.msg/.eml) de los que se sacan sus PDFs
  const expand = async (list: File[], types: string[] = [], withCopies = false) => {
    if (!list.length) {
      setNotice(t('No file received{received}. If dragging from Outlook does not work, save the PDF to the desktop and drag it from there.', { received: types.length ? t(' (the browser received: {types})', { types: types.join(', ') }) : '' }));
      return [];
    }
    const { pdfs, notes } = await expandFiles(list, withCopies);
    setNotice(notes.length ? notes.join(' · ') : null);
    return pdfs;
  };
  const toBatch = async (list: File[], types?: string[]) => addBatch(await expand(list, types));
  // Fila: al cuadro de adjuntos todo son adjuntos; a la factura o a la fila sin factura, el que parece la factura
  // (por el nombre) es la factura y el resto adjuntos
  const toRow = async (r: Row, list: File[], box: 'invoice' | 'att' | 'row', types?: string[]) => {
    const pdfs = await expand(list, types, true);
    if (!pdfs.length) return;
    if (box === 'att' || r.invoice) { addRowAttachments(r.id, pdfs); return; }
    const { invoice, rest } = pickInvoice(pdfs);
    setRowInvoice(r.id, invoice);
    if (rest.length) addRowAttachments(r.id, rest);
  };
  const processBatch = () => { const list = batch; setBatch([]); read(list); };
  // Opción 2: filas factura + adjuntos; al poner la factura en la última fila se añade otra vacía
  const setRowInvoice = (id: number, f: File | null) => setRows(rs => {
    const next = rs.map(r => (r.id === id ? { ...r, invoice: f } : r));
    return next[next.length - 1].invoice ? [...next, emptyRow()] : next;
  });
  const addRowAttachments = (id: number, list: File[]) =>
    setRows(rs => rs.map(r => (r.id === id ? { ...r, attachments: [...r.attachments, ...list.filter(f => !r.attachments.some(x => x.name === f.name))] } : r)));
  const removeRowAttachment = (id: number, name: string) => setRows(rs => rs.map(r => (r.id === id ? { ...r, attachments: r.attachments.filter(a => a.name !== name) } : r)));
  const removeRow = (id: number) => setRows(rs => { const next = rs.filter(r => r.id !== id); return next.length && !next[next.length - 1].invoice ? next : [...next, emptyRow()]; });
  const filledRows = rows.filter(r => r.invoice);
  // Arrastrar ficheros sobre un cuadro de la fila (factura o adjuntos)
  const drop = (key: string, onFiles: (l: File[], types: string[]) => void) => ({
    onDragOver: (e: React.DragEvent) => { e.preventDefault(); e.stopPropagation(); setDragOver(key); },
    onDragLeave: () => setDragOver(k => (k === key ? null : k)),
    onDrop: async (e: React.DragEvent) => { e.preventDefault(); e.stopPropagation(); setDragOver(null); const d = await droppedFiles(e); onFiles(d.files, d.types); },
  });
  const processRows = () => {
    const ready = filledRows.filter(r => !files.some(x => x.name === r.invoice!.name));
    setAttachments(a => [...a, ...ready.flatMap(r => r.attachments.map(f => ({ file: f, target: r.invoice!.name })))]);
    setRows([emptyRow()]);
    read(filledRows.map(r => r.invoice!));
  };
  const uploadAttachments = async (file: string, id: string) => {
    for (const a of attachments.filter(x => x.target === file && !x.done)) {
      try {
        const form = new FormData();
        form.append('id', id);
        form.append('file', a.file);
        const res = await fetch('/api/ocr/attach', { method: 'POST', body: form });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || t('Error attaching the file'));
        setAttachments(l => l.map(x => (x.file === a.file ? { ...x, done: id, error: undefined } : x)));
      } catch (e: any) {
        setAttachments(l => l.map(x => (x.file === a.file ? { ...x, error: e.message } : x)));
      }
    }
  };

  const changeVendor = (d: Doc, vendor: string) => { const f = files.find(x => x.name === d.file); if (f && vendor) parse(f, vendor); };

  const create = async (d: Doc, confirmed = false) => {
    const f = forms[d.file];
    if (!d.vendor || !f.invoiceNo.trim()) { setStatus(s => ({ ...s, [d.file]: { error: t('Choose the vendor and enter the invoice no.') } })); return; }
    const force = d.existing.length > 0;
    if (force && !confirmed && !confirm(t('Invoice {invoice} from {vendor} already exists in BC ({existing}). Create it again?', { invoice: f.invoiceNo, vendor: d.vendor.name, existing: d.existing.map(e => e.no).join(', ') }))) return;
    setStatus(s => ({ ...s, [d.file]: { saving: true } }));
    try {
      const form = new FormData();
      form.append('data', JSON.stringify({
        vendor: d.vendor.number, documentType: f.documentType, invoiceNo: f.invoiceNo.trim(), invoiceDate: f.invoiceDate, postingDate: f.postingDate, dueDate: f.dueDate,
        postingDescription: f.postingDescription, vatBusPostingGroup: f.vatBusPostingGroup, currency: f.currency, ids: d.ids, force,
        lines: f.lines.map(l => ({ ...l, quantity: toNum(l.quantity), unitCost: toNum(l.unitCost) })),
      }));
      const pdf = files.find(x => x.name === d.file);
      if (pdf) form.append('pdf', pdf);
      form.append('stats', JSON.stringify(proposalStats(detected.current[d.file], d, f)));
      form.append('vendorName', d.vendor.name);
      // Texto leído con OCR (PDF escaneado): para aprender dónde estaban el nº y la fecha
      if (ocrTexts.current[d.file]) form.append('text', ocrTexts.current[d.file]);
      const res = await fetch('/api/ocr/create', { method: 'POST', body: form });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || t('Error creating the invoice'));
      setStatus(s => ({ ...s, [d.file]: { created: json, warnings: json.warnings } }));
      // Feedback automático: lo que se cambió de la propuesta (para corregir la lógica del OCR)
      const changes = formChanges(detected.current[d.file], d, f);
      if (changes.length) sendFeedback({
        area: 'ocr', kind: 'auto', title: `${d.file} · ${d.vendor.number} ${d.vendor.name} → ${json.no}`, changes, pdf,
        context: { file: d.file, detectedVendor: detected.current[d.file], vendor: d.vendor, created: json.no, suggestion: d.suggestion, sent: f, warnings: d.warnings },
      }).catch(() => { /* el feedback no impide crear la factura */ });
      await uploadAttachments(d.file, json.id);
      setSelected(prev => { const n = new Set(prev); n.delete(d.file); return n; });
    } catch (e: any) {
      setStatus(s => ({ ...s, [d.file]: { error: e.message } }));
    }
  };
  const ready = (d: Doc) => !d.error && !d.loading && !!d.vendor && !status[d.file]?.created;
  const toSend = docs.filter(d => ready(d) && selected.has(d.file));
  const createSelected = async () => {
    const again = toSend.filter(d => d.existing.length);
    if (again.length && !confirm(t('{n} of the {total} invoices already exist in BC ({list}). Create them again too?', { n: again.length, total: toSend.length, list: again.map(d => forms[d.file]?.invoiceNo).join(', ') }))) return;
    for (const d of toSend) await create(d, true);
  };
  const toggle = (file: string) => setSelected(prev => { const n = new Set(prev); if (n.has(file)) n.delete(file); else n.add(file); return n; });
  const valid = docs.filter(ready);
  const allSelected = valid.length > 0 && valid.every(d => selected.has(d.file));
  // Desmarcar de una vez las marcadas que ya existen en BC o que traen avisos
  const selectedExisting = toSend.filter(d => d.existing.length);
  const selectedWarned = toSend.filter(d => d.warnings.length || status[d.file]?.error);
  const unselect = (list: Doc[]) => setSelected(prev => { const n = new Set(prev); for (const d of list) n.delete(d.file); return n; });

  return (
    <div className="min-h-screen bg-[#F3F4F7] pb-24">
      <main className="w-full px-4 md:px-8 pt-6 space-y-4">
        <header>
          <h1 className="text-3xl font-black text-black tracking-tight flex items-center gap-2"><ScanText /> OCR</h1>
          <p className="text-gray-500 mt-1 text-sm">
            {t('Upload vendor invoices as PDF or e-invoice (ZUGFeRD / Factur-X, XRechnung XML): the vendor is recognised and the header and lines are proposed just like its latest invoices posted in BC ({company}).', { company: selectedCompany })}{' '}
            {t('Review each one and create it as an unposted Purchase Invoice with the PDF attached; then post it in BC.')}
          </p>
        </header>

        {selectedCompany === 'ALL' ? (
          <div className="bg-white border rounded-lg p-4 text-sm text-gray-600">{t('Select a company in the menu.')}</div>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2 items-start">
            {/* Opción 1: varios PDFs, cada uno una factura */}
            <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3"
              onDragOver={e => e.preventDefault()}
              onDrop={async e => { e.preventDefault(); const d = await droppedFiles(e); toBatch(d.files, d.types); }}>
              <div>
                <p className="font-bold text-gray-900">{t('1 · Invoices only')}</p>
                <p className="text-xs text-gray-500">{t('Each PDF, Excel or XML is one invoice. Pick or drag as many as you like, also from Outlook (attachments or the whole email).')}</p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="cursor-pointer inline-flex items-center gap-2 bg-white border border-gray-300 text-gray-900 text-sm font-semibold px-4 py-2 rounded-lg hover:bg-gray-50">
                  <Upload size={16} /> {t('Choose invoices (PDF / Excel / XML)')}
                  <input type="file" accept={ACCEPT} multiple className="hidden" onChange={e => { toBatch(Array.from(e.target.files || [])); e.target.value = ''; }} />
                </label>
                <button onClick={processBatch} disabled={!batch.length}
                  className="ml-auto inline-flex items-center gap-2 bg-black text-white text-sm font-semibold px-4 py-2 rounded-lg hover:bg-gray-800 disabled:opacity-40">
                  <ScanText size={16} /> {t('Process')}{batch.length ? ` (${batch.length})` : ''}
                </button>
              </div>
              {batch.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {batch.map(f => <FileChip key={f.name} name={f.name} onRemove={() => setBatch(b => b.filter(x => x !== f))} />)}
                </div>
              ) : <p className="text-sm text-gray-400 border border-dashed border-gray-300 rounded-lg px-3 py-4 text-center">{t('Drag the invoices here')}</p>}
            </div>

            {/* Opción 2: una fila por factura con sus adjuntos */}
            <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
              <div className="flex items-start gap-3">
                <div>
                  <p className="font-bold text-gray-900">{t('2 · Invoice + attachments')}</p>
                  <p className="text-xs text-gray-500">{t('One row per invoice: the invoice is read and the attachments are added as Attachment when it is sent to BC.')}</p>
                </div>
                <button onClick={processRows} disabled={!filledRows.length}
                  className="ml-auto inline-flex items-center gap-2 bg-black text-white text-sm font-semibold px-4 py-2 rounded-lg hover:bg-gray-800 disabled:opacity-40">
                  <ScanText size={16} /> {t('Process')}{filledRows.length ? ` (${filledRows.length})` : ''}
                </button>
              </div>
              <div className="space-y-2">
                {rows.map((r, i) => (
                  <div key={r.id} {...drop(`${r.id}:row`, (l, t) => toRow(r, l, 'row', t))}
                    className={`flex flex-wrap items-center gap-2 border rounded-lg px-3 py-2 ${dragOver === `${r.id}:row` ? 'border-indigo-500 border-dashed bg-indigo-50/40' : 'border-gray-200'}`}>
                    <span className="text-xs font-bold text-gray-400 w-5">{i + 1}</span>
                    {r.invoice ? <FileChip name={r.invoice.name} strong onRemove={() => setRowInvoice(r.id, null)} /> : (
                      <label {...drop(`${r.id}:invoice`, (l, t) => toRow(r, l, 'invoice', t))}
                        className={`cursor-pointer inline-flex items-center gap-1.5 text-sm font-semibold text-gray-900 border rounded-lg px-3 py-1.5 hover:bg-gray-50 ${dragOver === `${r.id}:invoice` ? 'border-indigo-500 bg-indigo-50 border-dashed' : 'border-gray-300'}`}
                        title={t('Pick or drag the invoice here')}>
                        <Upload size={14} /> {t('Invoice PDF')}
                        <input type="file" accept={ACCEPT} className="hidden" onChange={e => { toRow(r, Array.from(e.target.files || []), 'invoice'); e.target.value = ''; }} />
                      </label>
                    )}
                    {r.attachments.map(a => <FileChip key={a.name} name={a.name} attachment onRemove={() => removeRowAttachment(r.id, a.name)} />)}
                    <label {...(r.invoice ? drop(`${r.id}:att`, (l, t) => toRow(r, l, 'att', t)) : {})}
                      title={r.invoice ? t('Pick or drag the attachments here') : t('Invoice first')}
                      className={`inline-flex items-center gap-1.5 text-sm font-semibold rounded-lg px-3 py-1.5 border ${!r.invoice ? 'text-gray-300 border-gray-200 cursor-not-allowed' : dragOver === `${r.id}:att` ? 'cursor-pointer text-gray-700 border-indigo-500 bg-indigo-50 border-dashed' : 'cursor-pointer text-gray-700 border-gray-300 hover:bg-gray-50'}`}>
                      <Paperclip size={14} /> {t('Attachments')}
                      <input type="file" accept={ACCEPT} multiple disabled={!r.invoice} className="hidden" onChange={e => { toRow(r, Array.from(e.target.files || []), 'att'); e.target.value = ''; }} />
                    </label>
                    {(r.invoice || r.attachments.length > 0) && (
                      <button onClick={() => removeRow(r.id)} title={t('Remove the row')} className="ml-auto p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50"><Trash2 size={14} /></button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {notice && <div className="rounded-lg border px-4 py-2 text-sm bg-amber-50 border-amber-200 text-amber-800">{tx(notice)}</div>}
        {(docs.some(d => d.loading) || valid.length > 1) && (
          <div className="flex flex-wrap items-center gap-3">
            {docs.some(d => d.loading) && <span className="text-sm text-gray-500 flex items-center gap-2"><RefreshCw size={14} className="animate-spin" /> {t('Reading and looking up the vendor’s previous invoices…')}</span>}
            {valid.length > 1 && (
              <div className="ml-auto flex items-center gap-3">
                <label className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(valid.map(d => d.file)))} />
                  {t('Select all')}
                </label>
                {selectedExisting.length > 0 && (
                  <button onClick={() => unselect(selectedExisting)} title={selectedExisting.map(d => forms[d.file]?.invoiceNo || d.file).join(', ')}
                    className="text-sm font-semibold text-amber-800 border border-amber-200 bg-amber-50 rounded-lg px-3 py-2 hover:bg-amber-100">
                    {t('Unselect those already in BC ({n})', { n: selectedExisting.length })}
                  </button>
                )}
                {selectedWarned.length > 0 && (
                  <button onClick={() => unselect(selectedWarned)} title={selectedWarned.map(d => d.file).join(', ')}
                    className="text-sm font-semibold text-gray-700 border border-gray-300 rounded-lg px-3 py-2 hover:bg-gray-50">
                    {t('Unselect those with warnings ({n})', { n: selectedWarned.length })}
                  </button>
                )}
                <button onClick={createSelected} disabled={!toSend.length || Object.values(status).some(s => s.saving)}
                  className="inline-flex items-center gap-2 bg-indigo-600 text-white text-sm font-semibold px-4 py-2.5 rounded-lg hover:bg-indigo-700 disabled:opacity-40">
                  {t('Send selected to BC ({n})', { n: toSend.length })}
                </button>
              </div>
            )}
          </div>
        )}

        {docs.map(d => (
          <DocCard key={d.file} d={d} f={forms[d.file]} attachments={attachments.filter(a => a.target === d.file)}
            onAttachNow={() => status[d.file]?.created && uploadAttachments(d.file, status[d.file].created!.id)} st={status[d.file] || {}} selected={selected.has(d.file)}
            onToggle={() => toggle(d.file)} onRemove={() => remove(d.file)} onVendor={v => changeVendor(d, v)} onCreate={() => create(d)} ocrText={ocrTexts.current[d.file]}
            setField={(k, v) => setField(d.file, k, v)} setLine={(i, k, v) => setLine(d.file, i, k, v)}
            addLine={l => addLine(d.file, l)} removeLine={i => removeLine(d.file, i)} pdf={files.find(x => x.name === d.file)} />
        ))}
      </main>
    </div>
  );
}

function DocCard({ d, f, attachments, onAttachNow, st, selected, onToggle, onRemove, onVendor, onCreate, setField, setLine, addLine, removeLine, pdf, ocrText }: {
  d: Doc; f?: Form; attachments: Attachment[]; onAttachNow: () => void; st: Status; selected: boolean;
  onToggle: () => void; onRemove: () => void; onVendor: (v: string) => void; onCreate: () => void;
  setField: (k: Exclude<keyof Form, 'lines'>, v: string) => void; setLine: (i: number, k: keyof FormLine, v: string) => void;
  addLine: (l?: Line) => void; removeLine: (i: number) => void; pdf?: File; ocrText?: string;
}) {
  const { t, tx, locale } = useT();
  const fmt = fmtNum(locale);
  const [showHistory, setShowHistory] = useState(false);
  const lookups = useLookups();
  // Líneas cuya descripción ha escrito el usuario a mano: solo esas se conservan al elegir otro Nº (feedback 11.12.2026)
  const typedDesc = useRef(new Set<number>());
  // Vista previa del PDF subido (se crea al mostrarla y se libera al ocultarla)
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  useEffect(() => () => { if (pdfUrl) URL.revokeObjectURL(pdfUrl); }, [pdfUrl]);
  // Excel: vista previa como tabla (hojas convertidas a HTML en el navegador)
  const [sheetHtml, setSheetHtml] = useState<string | null>(null);
  const excel = !!pdf && isExcel(pdf);
  const togglePdf = async () => {
    if (excel) {
      if (sheetHtml != null) { setSheetHtml(null); return; }
      const XLSX = await import('xlsx');
      const wb = XLSX.read(await pdf!.arrayBuffer(), { type: 'array' });
      setSheetHtml(wb.SheetNames.map(n => `<h4 style="font-weight:600;margin:8px 0 4px">${n.replace(/</g, '&lt;')}</h4>${XLSX.utils.sheet_to_html(wb.Sheets[n], { header: '', footer: '' })}`).join(''));
      return;
    }
    setPdfUrl(u => (u ? null : pdf ? URL.createObjectURL(pdf) : null));
  };
  const s = d.suggestion;
  const head = (<>
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 border-b border-gray-200">
      {!d.loading && !d.error && d.vendor && !st.created && <input type="checkbox" checked={selected} onChange={onToggle} title={t('Select to send together with the others')} />}
      <FileText size={16} className="text-gray-400" />
      <span className="font-bold text-gray-900">{d.vendor ? `${d.vendor.number} · ${d.vendor.name}` : t('Vendor not recognised')}</span>
      <span className="text-xs text-gray-500">{d.file}{d.ocr ? ` · ${t('no text, read with OCR')}` : d.scanned ? ` · ${t('scanned (no text)')}` : ''}</span>
      {d.einvoice && <span title={d.einvoice.profile} className="text-xs font-semibold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800">{t('E-invoice')} · {d.einvoice.format}</span>}
      {s && <span className="ml-auto text-sm text-gray-600">{d.einvoice ? 'XML' : excel ? 'Excel' : 'PDF'}: {t('net')} <b>{fmt(s.net)}</b> · {t('VAT')} {fmt(s.vat)} · {t('total')} <b>{fmt(s.total)} {s.currency || d.currency}</b><Conf c={d.confidence?.amounts} /></span>}
      {pdf && (
        <button onClick={togglePdf} className={`${s ? '' : 'ml-auto '}inline-flex items-center gap-1 text-xs font-semibold px-2 py-1 rounded-lg border ${pdfUrl ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
          {pdfUrl || sheetHtml != null ? <EyeOff size={14} /> : <Eye size={14} />} {excel ? (sheetHtml != null ? t('Hide Excel') : t('View Excel')) : pdf && isXml(pdf) ? (pdfUrl ? t('Hide XML') : t('View XML')) : pdfUrl ? t('Hide PDF') : t('View PDF')}
        </button>
      )}
      {!d.loading && (
        <FeedbackButton issues={() => ocrIssues(t, d, f)} build={() => ({
          area: 'ocr', title: `${d.file} · ${d.vendor ? `${d.vendor.number} ${d.vendor.name}` : 'proveedor sin reconocer'}`, pdf,
          changes: f ? formChanges(undefined, d, f) : [],
          context: { file: d.file, vendor: d.vendor, candidates: d.candidates.slice(0, 5), suggestion: d.suggestion, current: f, warnings: d.warnings, existing: d.existing, error: d.error, created: st.created?.no },
        })} />
      )}
      <button onClick={onRemove} title={t('Remove from the list (not sent to BC)')} className={`${s || pdf ? '' : 'ml-auto '}p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50`}><X size={16} /></button>
    </div>
    {pdfUrl && (
      <div className="px-4 py-3 border-b border-gray-200 bg-gray-50">
        <iframe src={pdfUrl} title={d.file} className="w-full h-[85vh] min-h-[600px] border border-gray-300 rounded-lg bg-white" />
        <a href={pdfUrl} target="_blank" rel="noreferrer" className="inline-block mt-1 text-xs text-indigo-700 hover:underline">{t('Open in a new tab')}</a>
      </div>
    )}
    {sheetHtml != null && (
      // Tabla generada por SheetJS a partir del propio fichero (solo texto de celdas)
      <div className="px-4 py-3 border-b border-gray-200 bg-gray-50">
        <div className="max-h-[85vh] overflow-auto bg-white border border-gray-300 rounded-lg p-2 text-xs [&_td]:border [&_td]:border-gray-200 [&_td]:px-1.5 [&_td]:py-0.5 [&_table]:border-collapse" dangerouslySetInnerHTML={{ __html: sheetHtml }} />
      </div>
    )}
    {d.einvoice && !d.loading && <EInvoiceLines e={d.einvoice} fmt={fmt} />}
  </>);
  if (d.loading) return <section className="bg-white border border-gray-200 rounded-xl shadow-sm">{head}<p className="p-4 text-sm text-gray-500 flex items-center gap-2"><RefreshCw size={14} className="animate-spin" /> {d.reading ? `${t('PDF without text: reading the image with OCR…')}${d.pages ? ` ${t('page {pages} (expense report: every receipt is read for its VAT)', { pages: d.pages })}` : ''}` : t('Reading the PDF…')}</p></section>;
  if (d.error) return <div className="rounded-lg border px-4 py-3 text-sm bg-red-50 border-red-200 text-red-800"><b>{d.file}</b>: {tx(d.error)}</div>;
  if (!f) return null;

  const sum = f.lines.filter(l => l.lineType !== 'Comment').reduce((a, l) => a + toNum(l.quantity) * toNum(l.unitCost), 0);
  const diff = s?.net != null ? Math.round((sum - s.net) * 100) / 100 : null;
  return (
    <section className="bg-white border border-gray-200 rounded-xl shadow-sm">
      {head}
      <datalist id="ocr-items">{lookups.items.map(x => <option key={x.no} value={x.no} label={x.name}>{x.name}</option>)}</datalist>
      <datalist id="ocr-accounts">{lookups.accounts.map(x => <option key={x.no} value={x.no} label={x.name}>{x.name}</option>)}</datalist>
      <div className="p-4 space-y-3">
        <VendorPicker d={d} onVendor={onVendor} pdf={pdf} ocrText={ocrText} items={f.lines.filter(l => l.lineType !== 'Comment' && l.number.trim()).map(l => l.number.trim())} />
        <div className="flex flex-wrap gap-3 items-end">
          <label className="text-xs font-semibold text-gray-500">{t('Document type')}
            <select value={f.documentType} onChange={e => setField('documentType', e.target.value)}
              className={`${input} block mt-1 ${f.documentType === 'credit_note' ? 'border-amber-400 bg-amber-50 font-semibold text-amber-800' : ''}`}>
              <option value="invoice">{t('Purchase Invoice')}</option>
              <option value="credit_note">{t('Purchase Credit Memo')}</option>
            </select>
          </label>
          <label className="text-xs font-semibold text-gray-500">{f.documentType === 'credit_note' ? t('Vendor Cr. Memo No.') : t('Vendor Invoice No.')}<Conf c={d.confidence?.invoiceNo} />
            <input value={f.invoiceNo} onChange={e => setField('invoiceNo', e.target.value)} className={`${input} block mt-1 w-64 font-mono ${d.fieldHelp?.invoiceNo ? 'border-amber-400 bg-amber-50' : ''}`} />
            {d.fieldHelp?.invoiceNo && <FieldChoices options={d.fieldHelp.invoiceNo} value={f.invoiceNo} onPick={v => setField('invoiceNo', v)} />}
          </label>
          <label className="text-xs font-semibold text-gray-500">{t('Invoice date')}<Conf c={d.confidence?.invoiceDate} />
            <input type="date" value={f.invoiceDate} onChange={e => setField('invoiceDate', e.target.value)} className={`${input} block mt-1 ${d.fieldHelp?.invoiceDate ? 'border-amber-400 bg-amber-50' : ''}`} />
            {d.fieldHelp?.invoiceDate && <FieldChoices options={d.fieldHelp.invoiceDate} value={f.invoiceDate} date onPick={v => setField('invoiceDate', v)} />}
          </label>
          <label className="text-xs font-semibold text-gray-500">{t('Posting date')}
            <input type="date" value={f.postingDate} onChange={e => setField('postingDate', e.target.value)} className={`${input} block mt-1`} />
          </label>
          <label className="text-xs font-semibold text-gray-500">{t('Due date')} <span className="font-normal">{t('(empty: per payment terms)')}</span>
            <input type="date" value={f.dueDate} onChange={e => setField('dueDate', e.target.value)} className={`${input} block mt-1`} />
          </label>
          <label className="text-xs font-semibold text-gray-500 flex-1 min-w-[260px]">Posting Description
            <input value={f.postingDescription} maxLength={100} onChange={e => setField('postingDescription', e.target.value)} className={`${input} block mt-1 w-full`} />
          </label>
          <label className="text-xs font-semibold text-gray-500">VAT Bus. Posting Group <span className="font-normal">{t('(empty: the vendor’s group)')}</span>
            <input value={f.vatBusPostingGroup} onChange={e => setField('vatBusPostingGroup', e.target.value)} className={`${input} block mt-1 w-40 font-mono`} />
          </label>
          <label className="text-xs font-semibold text-gray-500">{t('Invoice currency')} <span className="font-normal">{t('(empty: the vendor’s currency)')}</span>
            <input value={f.currency} maxLength={10} onChange={e => setField('currency', e.target.value.toUpperCase())} className={`${input} block mt-1 w-24 font-mono`} />
          </label>
        </div>

        {d.itemOptions && d.itemOptions.length > 0 && (
          <div className="rounded-lg border border-indigo-200 bg-indigo-50/50 px-3 py-2 space-y-1.5">
            <p className="text-xs font-semibold text-indigo-900">{t('No previous invoices of this vendor: suggested items (click to use it on the first line; what you send is learned)')}</p>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-2">
              {d.itemOptions.map(o => {
                const on = f.lines[0]?.number === o.no;
                return (
                  <button key={o.no} type="button" onClick={() => {
                    if (!f.lines.length) addLine({ lineType: o.lineType || 'Item', number: o.no, description: o.name, description2: '', quantity: 1, unitCost: s?.net ?? 0, taxCode: o.taxCode || '' });
                    else { setLine(0, 'lineType', o.lineType || 'Item'); setLine(0, 'number', o.no); setLine(0, 'description', o.name.slice(0, 100)); if (o.taxCode) setLine(0, 'taxCode', o.taxCode); }
                  }} className={`text-left text-xs rounded-lg border px-3 py-2 ${on ? 'bg-amber-50 border-amber-400 ring-1 ring-amber-300' : 'bg-white border-gray-200 hover:border-gray-400'}`}>
                    <span className="block font-semibold text-gray-900">{o.no} · {o.name}</span>
                    <span className="block text-gray-500">{tx(o.why)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        <table className="w-full text-sm">
          <thead className="text-xs uppercase tracking-wider text-gray-500 bg-gray-50">
            <tr>
              <th className="p-2 text-left whitespace-nowrap">{t('Type')}<Conf c={d.confidence?.lines} /></th><th className="p-2 text-left">{t('No.')}</th><th className="p-2 text-left">{t('Description')}</th><th className="p-2 text-left">Description 2</th>
              <th className="p-2 text-right">{t('Quantity')}</th><th className="p-2 text-right">{t('Unit cost ({currency})', { currency: f.currency || d.vendor?.currency || '' })}</th><th className="p-2 text-left">{t('VAT group')}</th>
              <th className="p-2 text-right">{t('Amount')}</th><th />
            </tr>
          </thead>
          <tbody>
            {f.lines.map((l, i) => (
              <tr key={i} className="border-t border-gray-100">
                <td className="p-1"><select value={l.lineType} onChange={e => setLine(i, 'lineType', e.target.value)} className={input}>{LINE_TYPES.map(t => <option key={t}>{t}</option>)}</select></td>
                <td className="p-1">
                  {/* Nº con lista para elegir (escribiendo nº o nombre): artículos Service en Item, cuentas en Account */}
                  <input value={l.number} list={l.lineType === 'Item' ? 'ocr-items' : l.lineType === 'Account' ? 'ocr-accounts' : undefined}
                    onChange={e => {
                      const v = e.target.value;
                      const hit = (l.lineType === 'Item' ? lookups.items : l.lineType === 'Account' ? lookups.accounts : []).find(x => x.no === v);
                      setLine(i, 'number', v);
                      // Al elegir uno de la lista: su nombre como descripción, salvo que el usuario la haya escrito a mano
                      // (la propuesta o la del modelo es la del Nº anterior; feedback 11.12.2026: se quedaba la del artículo propuesto)
                      if (hit && (!l.description.trim() || !typedDesc.current.has(i))) setLine(i, 'description', hit.name.slice(0, 100));
                    }}
                    placeholder={l.lineType === 'Item' ? t('Service item…') : l.lineType === 'Account' ? t('G/L account…') : ''}
                    disabled={l.lineType === 'Comment'} className={`${input} w-36 font-mono ${!l.number && l.lineType !== 'Comment' ? 'border-red-400' : ''}`} />
                </td>
                <td className="p-1"><input value={l.description} maxLength={100} onChange={e => { typedDesc.current.add(i); setLine(i, 'description', e.target.value); }} className={`${input} w-full min-w-[260px]`} /></td>
                <td className="p-1"><input value={l.description2} maxLength={50} onChange={e => setLine(i, 'description2', e.target.value)} disabled={l.lineType === 'Comment'} className={`${input} w-full min-w-[140px]`} /></td>
                <td className="p-1"><input value={l.quantity} onChange={e => setLine(i, 'quantity', e.target.value)} disabled={l.lineType === 'Comment'} className={`${input} w-20 text-right tabular-nums`} /></td>
                <td className="p-1"><input value={l.unitCost} onChange={e => setLine(i, 'unitCost', e.target.value)} disabled={l.lineType === 'Comment'} className={`${input} w-28 text-right tabular-nums`} /></td>
                <td className="p-1"><VatSelect value={l.taxCode} onChange={v => {
                  setLine(i, 'taxCode', v);
                  // Una sola línea: neto = total del PDF sin el IVA del grupo elegido (OHNE MWST: el total)
                  const pct = d.vatRates?.[v];
                  if (pct != null && s?.total != null && f.lines.filter(x => x.lineType !== 'Comment').length === 1) {
                    setLine(i, 'unitCost', toText(Math.round((s.total / (1 + pct / 100) / (toNum(l.quantity) || 1)) * 100) / 100));
                  }
                }} disabled={l.lineType === 'Comment'} /></td>
                <td className="p-2 text-right tabular-nums whitespace-nowrap">{l.lineType === 'Comment' ? '' : fmt(toNum(l.quantity) * toNum(l.unitCost))}</td>
                <td className="p-1"><button onClick={() => removeLine(i)} title={t('Remove line')} className="p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50"><Trash2 size={14} /></button></td>
              </tr>
            ))}
            <tr className="border-t border-gray-200">
              <td colSpan={7} className="p-2">
                <button onClick={() => addLine()} className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-700 hover:underline"><Plus size={13} /> {t('Add line')}</button>
              </td>
              <td className="p-2 text-right font-bold tabular-nums whitespace-nowrap">{fmt(sum)}</td><td />
            </tr>
          </tbody>
        </table>
        {diff != null && Math.abs(diff) >= 0.01 && (
          <p className="text-xs text-red-700 flex items-center gap-1"><AlertCircle size={13} /> {t('The lines add up to {sum} and the PDF net is {net} (difference {diff}).', { sum: fmt(sum), net: fmt(s!.net), diff: fmt(diff) })}</p>
        )}
        {attachments.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-gray-600">
            <Paperclip size={13} /> {t('Attachments')}:
            {attachments.map(a => (
              <span key={a.file.name} className={`inline-flex items-center gap-1 border rounded px-2 py-0.5 ${a.done ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : a.error ? 'border-red-200 bg-red-50 text-red-700' : 'border-gray-200 bg-gray-50'}`} title={a.error}>
                {a.done && <CheckCircle2 size={12} />}{a.file.name}{a.error ? ' (error)' : ''}
              </span>
            ))}
            {st.created && attachments.some(a => !a.done) && <button onClick={onAttachNow} className="font-semibold text-indigo-700 hover:underline">{t('Attach now to {no}', { no: st.created.no })}</button>}
          </div>
        )}
        {s?.comment && <p className="text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2"><b>{t('Proposal:')}</b> {tx(s.comment)}</p>}
        {d.warnings.map(w => <p key={w} className="text-xs text-amber-800 flex items-center gap-1"><AlertCircle size={13} /> {tx(w)}</p>)}
        {d.existing.map(e => <p key={e.no} className="text-xs text-amber-800 flex items-center gap-1"><AlertCircle size={13} /> {e.status === 'Draft' ? t('Already in BC: {no} (pending)', { no: e.no }) : t('Already in BC: {no} (posted)', { no: e.no })}<DocPdfLink documentNo={e.no} /></p>)}

        {d.history.length > 0 && (
          <div className="border border-gray-200 rounded-lg">
            <button onClick={() => setShowHistory(!showHistory)} className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-gray-50">
              {showHistory ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              <span className="font-semibold text-gray-900">{t('Latest invoices from {vendor}', { vendor: d.vendor?.name })}</span>
              <span className="text-gray-500">{t('{n} posted · model for the proposal', { n: d.history.length })}</span>
            </button>
            {showHistory && (
              <table className="w-full text-sm border-t border-gray-200">
                <thead className="text-xs uppercase tracking-wider text-gray-500 bg-gray-50">
                  <tr><th className="p-2 text-left">{t('Invoice')}</th><th className="p-2 text-left">{t('Date')}</th><th className="p-2 text-left">{t('Type · No.')}</th><th className="p-2 text-left">{t('Description')}</th>
                    <th className="p-2 text-right">{t('Qty')}</th><th className="p-2 text-right">{t('Unit cost')}</th><th className="p-2 text-left">{t('VAT group')}</th><th /></tr>
                </thead>
                <tbody>
                  {d.history.map(h => (
                    <Fragment key={h.number}>
                      {h.lines.map((l, i) => (
                        <tr key={i} className={i ? '' : 'border-t border-gray-200'}>
                          <td className="p-2 whitespace-nowrap">{i ? '' : <><b>{h.number}</b> <span className="text-xs text-gray-500">{h.vendorInvoiceNumber}</span><DocPdfLink documentNo={h.number} />{h.postingDescription && <span className="block text-xs text-gray-500">{h.postingDescription}</span>}</>}</td>
                          <td className="p-2 text-gray-500 whitespace-nowrap">{i ? '' : h.postingDate}</td>
                          <td className="p-2 font-mono text-xs whitespace-nowrap">{l.lineType} · {l.number}</td>
                          <td className="p-2">{l.description}{l.description2 && <span className="text-gray-500"> · {l.description2}</span>}</td>
                          <td className="p-2 text-right tabular-nums">{l.lineType === 'Comment' ? '' : l.quantity}</td>
                          <td className="p-2 text-right tabular-nums">{l.lineType === 'Comment' ? '' : `${fmt(l.unitCost)} ${h.currency}`}</td>
                          <td className="p-2 text-xs">{l.taxCode}</td>
                          <td className="p-2"><button onClick={() => addLine(l)} title={t('Copy this line to the invoice')} className="text-xs font-semibold text-indigo-700 hover:underline whitespace-nowrap">+ {t('copy')}</button></td>
                        </tr>
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {st.warnings?.map(w => <p key={w} className="text-xs text-amber-800 flex items-center gap-1"><AlertCircle size={13} /> {tx(w)}</p>)}
        {st.error && <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{tx(st.error)}</p>}
        <div className="flex items-center gap-3">
          {st.created ? (
            <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
              <CheckCircle2 size={16} /> {t('Purchase Invoice {no} created · net {net} {currency}', { no: st.created.no, net: fmt(st.created.net), currency: st.created.currency })}<DocPdfLink documentNo={st.created.no} />
            </span>
          ) : (
            <button onClick={onCreate} disabled={st.saving || !d.vendor}
              className="inline-flex items-center gap-2 bg-indigo-600 text-white text-sm font-semibold px-4 py-2 rounded-lg hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed">
              {st.saving && <RefreshCw size={14} className="animate-spin" />} {d.existing.length ? t('Send to BC again') : t('Send to BC')}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

// Proveedor: los candidatos reconocidos en el PDF o uno buscado por nº/nombre (vuelve a proponer las líneas)
// VAT Product Posting Groups de la empresa activa (BC), una vez por empresa
const vatGroupsBy: Record<string, Promise<{ code: string; name: string }[]>> = {};
function VatSelect({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const { selectedCompany } = useCompany();
  const [groups, setGroups] = useState<{ code: string; name: string }[]>([]);
  useEffect(() => {
    vatGroupsBy[selectedCompany] ??= fetch('/api/ocr/vat-groups').then(r => r.json()).then(j => j.groups || []).catch(() => []);
    vatGroupsBy[selectedCompany].then(setGroups);
  }, [selectedCompany]);
  // El de la factura modelo aunque no esté en la lista (p. ej. si BC no ha respondido)
  const list = value && !groups.some(g => g.code === value) ? [{ code: value, name: '' }, ...groups] : groups;
  return (
    <select value={value} onChange={e => onChange(e.target.value)} disabled={disabled} className={`${input} w-40`}>
      <option value="">—</option>
      {list.map(g => <option key={g.code} value={g.code} title={g.name}>{g.code}</option>)}
    </select>
  );
}

// Artículos Service y cuentas contables de la empresa para elegir el Nº de las líneas (una carga por empresa y página)
type Lookup = { no: string; name: string };
const lookupCache: Record<string, Promise<Lookup[]>> = {};
function useLookups() {
  const { selectedCompany } = useCompany();
  const [items, setItems] = useState<Lookup[]>([]);
  const [accounts, setAccounts] = useState<Lookup[]>([]);
  useEffect(() => {
    const load = (kind: string) => (lookupCache[`${selectedCompany}:${kind}`] ||= fetch(`/api/ocr/lookup?kind=${kind}`).then(r => r.json()).then(d => d.list || []).catch(() => []));
    load('items').then(setItems);
    load('accounts').then(setAccounts);
  }, [selectedCompany]);
  return { items, accounts };
}

// Punto de confianza de un campo: verde (seguro), ámbar (revisar), rojo (dudoso), con el porqué
function Conf({ c }: { c?: { level: 'high' | 'medium' | 'low'; why: string } }) {
  const { t, tx } = useT();
  if (!c) return null;
  const cls = c.level === 'high' ? 'bg-emerald-500' : c.level === 'medium' ? 'bg-amber-400' : 'bg-red-500';
  const label = c.level === 'high' ? t('Sure') : c.level === 'medium' ? t('Check') : t('Doubtful');
  return <span title={`${label}: ${tx(c.why)}`} className="inline-flex items-center gap-1 ml-1.5 align-middle normal-case"><span className={`inline-block w-2 h-2 rounded-full ${cls}`} /><span className={`text-[10px] font-semibold ${c.level === 'high' ? 'text-emerald-700' : c.level === 'medium' ? 'text-amber-700' : 'text-red-700'}`}>{label}</span></span>;
}

function VendorPicker({ d, onVendor, pdf, ocrText, items }: { d: Doc; onVendor: (v: string) => void; pdf?: File; ocrText?: string; items: string[] }) {
  const { t, tx } = useT();
  const { selectedCompany } = useCompany();
  const [newVendor, setNewVendor] = useState(false);
  // Sin proveedor reconocido o con un NIF que no tiene ningún proveedor: se propone crearlo
  const suggestNew = !!d.unknownVat || !d.vendor;
  const [term, setTerm] = useState('');
  const [results, setResults] = useState<{ number: string; name: string; currency: string; invoices: number }[]>([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState('');
  const search = async () => {
    if (term.trim().length < 2) return;
    setSearching(true);
    try {
      const json = await (await fetch(`/api/ocr/vendors?q=${encodeURIComponent(term.trim())}`)).json();
      const found = json.vendors || [];
      setResults(found);
      setSearched(term.trim());
      // Un solo resultado: se asigna directamente
      if (found.length === 1 && found[0].number !== d.vendor?.number) onVendor(found[0].number);
    } finally {
      setSearching(false);
    }
  };
  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="text-xs font-semibold text-gray-500">{t('Vendor')}<Conf c={d.confidence?.vendor} />
        <select value={d.vendor?.number || ''} onChange={e => onVendor(e.target.value)} className={`${input} block mt-1 max-w-[520px]`}>
          {!d.vendor && <option value="">{t('— choose a vendor —')}</option>}
          {d.vendor && !d.candidates.some(c => c.number === d.vendor!.number) && <option value={d.vendor.number}>{d.vendor.number} · {d.vendor.name}</option>}
          {d.candidates.map(c => (
            <option key={c.number} value={c.number}>{c.number} · {c.name} ({c.currency}, {t('{n} inv./year', { n: c.invoices })}) — {c.reasons.map(x => tx(x)).join(', ')}</option>
          ))}
          {results.filter(r => r.number !== d.vendor?.number && !d.candidates.some(c => c.number === r.number)).map(r => (
            <option key={r.number} value={r.number}>{r.number} · {r.name} ({r.currency}, {t('{n} inv./year', { n: r.invoices })})</option>
          ))}
        </select>
      </label>
      <div className="flex items-center gap-1">
        <input value={term} onChange={e => setTerm(e.target.value)} onKeyDown={e => e.key === 'Enter' && search()} placeholder={t('Search another vendor (no. or name)')} className={`${input} w-64`} />
        <button onClick={search} className="p-2 rounded-lg border border-gray-300 bg-white hover:bg-gray-50" title={t('Search')}>
          {searching ? <RefreshCw size={14} className="animate-spin" /> : <Search size={14} />}
        </button>
      </div>
      {results.length > 1 && <span className="text-xs text-gray-500">{t('{n} found: pick it in the drop-down', { n: results.length })}</span>}
      {!searching && searched && !results.length && <span className="text-xs text-red-700">{t('No vendor found for "{q}"', { q: searched })}</span>}
      <button onClick={() => setNewVendor(true)} title={t('Create the vendor in CRAZE GmbH with the data of the PDF')}
        className={`inline-flex items-center gap-1.5 text-sm font-semibold rounded-lg px-3 py-2 border ${suggestNew ? 'border-amber-400 bg-amber-50 text-amber-900 hover:bg-amber-100' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
        <UserPlus size={14} /> {t('New vendor')}
      </button>
      {suggestNew && (
        <span className="text-xs text-amber-800 max-w-md">{d.unknownVat ? t('VAT ID {vat} is not on any vendor in BC: create it?', { vat: d.unknownVat }) : t('No vendor found with the data of the PDF: create it?')}</span>
      )}
      {newVendor && <NewVendorDialog file={pdf} ocrText={ocrText} ids={d.ids} items={items} company={selectedCompany} onClose={() => setNewVendor(false)} onCreated={no => { setNewVendor(false); onVendor(no); }} />}
    </div>
  );
}

function FileChip({ name, onRemove, strong, attachment }: { name: string; onRemove: () => void; strong?: boolean; attachment?: boolean }) {
  const { t } = useT();
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs max-w-[280px] ${strong ? 'border-gray-900 bg-gray-50 font-semibold text-gray-900' : 'border-gray-200 bg-gray-50 text-gray-700'}`}>
      {attachment ? <Paperclip size={12} className="shrink-0" /> : <FileText size={12} className="shrink-0" />}
      <span className="truncate" title={name}>{name}</span>
      <button onClick={onRemove} title={t('Remove')} className="shrink-0 text-gray-400 hover:text-red-600"><X size={12} /></button>
    </span>
  );
}

// Datos de la factura electrónica (XML): nº, proveedor, referencias, líneas e IVA tal como los manda el proveedor
function EInvoiceLines({ e, fmt }: { e: EInvoice; fmt: (v: number | null | undefined) => string }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="px-4 py-2 border-b border-gray-200 bg-emerald-50/40 text-xs text-gray-700">
      <button onClick={() => setOpen(o => !o)} className="inline-flex items-center gap-1 font-semibold text-emerald-900">
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        {t('E-invoice data: {n} lines', { n: e.lines.length })}
      </button>
      <span className="ml-2">{t('No.')} <b>{e.number}</b> · {e.seller}{e.sellerVat ? ` · ${e.sellerVat}` : ''}{e.iban ? ` · IBAN ${e.iban}` : ''}{e.orderRef ? ` · ${t('Order')} ${e.orderRef}` : ''}{e.buyerReference ? ` · ${t('Buyer reference')} ${e.buyerReference}` : ''}</span>
      {open && (
        <div className="mt-2 max-h-80 overflow-auto border border-gray-200 rounded-lg bg-white">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-gray-50 text-gray-600">
              <tr><th className="p-2 text-left">{t('Description')}</th><th className="p-2 text-left">{t('Vendor item')}</th><th className="p-2 text-right">{t('Quantity')}</th><th className="p-2 text-right">{t('Price')}</th><th className="p-2 text-right">{t('Amount')}</th><th className="p-2 text-right">{t('VAT')} %</th></tr>
            </thead>
            <tbody>
              {e.lines.map((l, i) => (
                <tr key={i} className="border-t border-gray-100">
                  <td className="p-2">{l.name}</td><td className="p-2">{l.sellerId}</td>
                  <td className="p-2 text-right">{l.quantity} {l.unit}</td><td className="p-2 text-right">{fmt(l.price)}</td>
                  <td className="p-2 text-right">{fmt(l.amount)}</td><td className="p-2 text-right">{l.vatPct ?? ''}</td>
                </tr>
              ))}
              {e.taxes.map((x, i) => (
                <tr key={`t${i}`} className="border-t border-gray-200 bg-gray-50 font-semibold">
                  <td className="p-2" colSpan={4}>{t('VAT {pct} % on {basis}', { pct: x.pct, basis: fmt(x.basis) })}</td><td className="p-2 text-right">{fmt(x.vat)}</td><td />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// Opciones del nº / la fecha cuando el OCR duda: cada una con el texto del PDF donde está; al enviar se aprende la elegida
function FieldChoices({ options, value, date, onPick }: { options: FieldOption[]; value: string; date?: boolean; onPick: (v: string) => void }) {
  const { t } = useT();
  const show = (v: string) => (date ? v.split('-').reverse().join('.') : v);
  return (
    <div className="mt-1 max-w-xs space-y-0.5 font-normal">
      <p className="text-[11px] text-amber-800">{t('Not sure: which one is it?')}</p>
      {options.map(o => (
        <button key={o.value} type="button" onClick={() => onPick(o.value)} title={o.context}
          className={`block w-full text-left text-[11px] px-1.5 py-0.5 rounded border truncate ${o.value === value ? 'border-indigo-400 bg-indigo-50 text-indigo-900' : 'border-gray-200 text-gray-700 hover:bg-gray-50'}`}>
          <b className="font-mono">{show(o.value)}</b>{o.context && <span className="text-gray-500"> · {o.context}</span>}
        </button>
      ))}
    </div>
  );
}
