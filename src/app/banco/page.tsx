'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, ChevronDown, FileText, Loader2, Plus, Send, Trash2, Upload } from 'lucide-react';
import { companyLabel, useCompany } from '@/contexts/CompanyContext';
import { useT } from '@/contexts/LanguageContext';
import FeedbackButton, { sendFeedback, type FeedbackIssue } from '@/components/FeedbackButton';
import ApplyPicker from './ApplyPicker';
import { discLate } from '@/lib/pmtDisc';
import type { AccountType, AmazonOrigin, AppliedDoc, AppliesType, MovementResult, SuggestedLine } from '@/lib/banco';

// BANCO: sube el extracto del banco (CSV o Excel), cuadra los movimientos con las Bank Account Ledger Entries de la cuenta elegida
// y sugiere las líneas del General Journal de los que faltan, para enviarlas al lote del banco (p. ej. SPARKASSE).
type Bank = { number: string; name: string; iban: string; currency: string; kind?: AccountType };
type Journal = { code: string; name: string; bankNo: string };
type Row = MovementResult & { selected: boolean; documentNo: string; lines: SuggestedLine[] };
type Filter = 'new' | 'batch' | 'posted' | 'all';

const TYPES: { value: AccountType; label: string }[] = [
  { value: 'G/L Account', label: 'Account' }, { value: 'Customer', label: 'Customer' },
  { value: 'Vendor', label: 'Vendor' }, { value: 'Bank Account', label: 'Bank' },
];
const fmtNum = (v: number, locale = 'es-ES') => v.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fdate = (d: string) => d.split('-').reverse().join('.');
const cents = (v: number) => Math.round(v * 100);
// Feedback: la línea propuesta y la enviada, para ver qué se ha corregido
const appliedNos = (l: SuggestedLine) => l.applies?.map(a => a.docNo) || (l.appliesToDocNo ? [l.appliesToDocNo] : []);
const lineText = (l: SuggestedLine) => `${l.accountType || '—'} ${l.accountNo || '—'}${appliedNos(l).length ? ` appl. ${appliedNos(l).join(', ')}` : ''} ${fmtNum(l.amount)}`;
// Documentos que liquida la línea: ninguno, uno (Applies-to Doc. No.) o varios con una sola línea (applies)
const setApplied = (docs: AppliedDoc[]): Partial<SuggestedLine> => ({
  applies: docs.length > 1 ? docs : undefined,
  appliesToDocType: docs.length === 1 ? docs[0].docType : undefined, appliesToDocNo: docs.length === 1 ? docs[0].docNo : undefined,
  disc: docs.length === 1 ? docs[0].disc : undefined, late: docs.length === 1 ? docs[0].late : undefined,
});
const rowChange = (r: Row) => {
  const proposed = (r.suggestion?.lines || []).filter(l => l.accountNo);
  if (!proposed.length) return null;
  const a = proposed.map(lineText).join(' + '), b = r.lines.map(lineText).join(' + ');
  return a === b ? null : `${fdate(r.date)} · ${(r.name || r.purpose).slice(0, 60)} · ${fmtNum(r.amount)}: proposed ${a} (${r.suggestion?.source || 'no source'}) → sent ${b}`;
};
const movementContext = (r: Row) => ({
  date: r.date, name: r.name, purpose: r.purpose, text: r.text, iban: r.iban, amount: r.amount, suggestion: r.suggestion, doubtful: r.doubtful, sent: r.lines, documentNo: r.documentNo,
});
// Posibles errores de un movimiento para el botón Feedback. Marcados los que ya se han cambiado respecto a la propuesta
type Tr = (key: string, vars?: Record<string, string | number>) => string;
function bancoIssues(t: Tr, r: Row, names: Record<string, string>): FeedbackIssue[] {
  const out: FeedbackIssue[] = [];
  const acc = (l: SuggestedLine) => `${l.accountType} ${l.accountNo} ${names[`${l.accountType}|${l.accountNo}`] || l.accountName || ''}`.trim();
  if (r.status === 'posted') {
    out.push({ label: r.matched.length ? t('It is not in BC: wrongly matched with {doc}', { doc: r.matched.map(e => e.docNo).join(', ') }) : t('It is not in BC: wrongly taken as posted by the balance') });
    if (r.matched.length) out.push({ label: t('Matched with the wrong BC entry ({doc})', { doc: r.matched.map(e => `${e.docNo} ${e.balNo}`).join(', ') }) });
    return out;
  }
  if (r.status === 'batch') return [{ label: t('It is not in the batch (wrongly matched with a batch line)') }];
  const proposed = (r.suggestion?.lines || []).filter(l => l.accountNo);
  const changed = proposed.length > 0 && proposed.map(acc).join('+') !== r.lines.map(acc).join('+');
  if (proposed.length) for (const l of proposed) out.push({ label: t('Wrong account: {account}', { account: acc(l) }), checked: changed });
  else out.push({ label: t('No proposal: it should have found the account'), checked: r.lines.some(l => l.accountNo) });
  const applied = proposed.filter(l => appliedNos(l).length);
  if (applied.length) out.push({ label: t('Wrong invoice applied: {doc}', { doc: applied.flatMap(appliedNos).join(', ') }), checked: applied.flatMap(appliedNos).join() !== r.lines.flatMap(appliedNos).join() });
  else if (proposed.some(l => l.accountType === 'Vendor' || l.accountType === 'Customer') || r.lines.some(l => l.accountType === 'Vendor' || l.accountType === 'Customer')) out.push({ label: t('It should be applied to an open invoice') });
  if (proposed.length > 1 || r.lines.length > 1) out.push({ label: t('Wrong split between the lines'), checked: proposed.length !== r.lines.length });
  if (r.suggestion?.note && /Already posted\?/.test(r.suggestion.note)) {
    out.push({ label: t('It is already posted in BC (duplicate)') });
    out.push({ label: t('It is not posted yet: the "Already posted?" note is wrong') });
  }
  out.push({ label: t('Wrong description') });
  out.push({ label: t('Wrong document no.') });
  return out;
}

// Origen de un pago de Amazon: bandera y país que da la API, y el marketplace cuyo acceso lo ha devuelto
const AMAZON_SITES: Record<string, string> = {
  DE: 'Amazon.de', FR: 'Amazon.fr', IT: 'Amazon.it', ES: 'Amazon.es', UK: 'Amazon.co.uk', NL: 'Amazon.nl', SE: 'Amazon.se', PL: 'Amazon.pl', BE: 'Amazon.com.be',
};
function AmazonBadge({ origin }: { origin: AmazonOrigin }) {
  const { t, locale } = useT();
  const iso = origin.country.toUpperCase() === 'UK' ? 'GB' : origin.country.toUpperCase();
  const valid = /^[A-Z]{2}$/.test(iso);
  const flag = valid ? String.fromCodePoint(...[...iso].map(c => 0x1f1e6 + c.charCodeAt(0) - 65)) : '';
  const country = valid ? new Intl.DisplayNames([locale], { type: 'region' }).of(iso) || iso : origin.country || '—';
  return (
    <span className="inline-flex flex-wrap items-center gap-1 text-xs font-semibold">
      <span title={t('Country of the payment according to the Amazon API')} className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-1.5 py-0.5 text-gray-800">
        {flag && <span className="text-base leading-none">{flag}</span>}{country}{valid ? ` (${origin.country.toUpperCase()})` : ''}
      </span>
      <span title={t('Marketplace whose API access returned this payment')} className="rounded-md border border-orange-200 bg-orange-50 px-1.5 py-0.5 text-orange-800">
        {t('Marketplace')}: {AMAZON_SITES[origin.marketplace] || origin.marketplace}
      </span>
    </span>
  );
}

const linesOk = (r: Row) => r.lines.length > 0 && r.lines.every(l => l.accountType && l.accountNo.trim() && l.amount)
  && cents(r.lines.reduce((t, l) => t + l.amount, 0)) === cents(r.amount);

export default function BancoPage() {
  const { selectedCompany } = useCompany();
  const { t, tx, locale } = useT();
  const fmt = (v: number) => fmtNum(v, locale);
  const [banks, setBanks] = useState<Bank[]>([]);
  const [journals, setJournals] = useState<Journal[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  // Cuentas por tipo, para los desplegables: [nº, nombre]
  const accountLists = useMemo(() => {
    const out: Record<string, [string, string][]> = {};
    for (const [k, name] of Object.entries(names)) { const [type, no] = k.split('|'); (out[type] ||= []).push([no, name]); }
    for (const l of Object.values(out)) l.sort((a, b) => a[0].localeCompare(b[0]));
    return out;
  }, [names]);
  const [bankNo, setBankNo] = useState('');
  const [journalCode, setJournalCode] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [info, setInfo] = useState<{ warning: string; entries: number; from: string; cutoff: { until: string; balance: number; last: { date: string; bank: number; bc: number } } | null; check: { from: string; gap: number; explained: number; residual: number } | null; held: { date: string; valueDate: string; name: string; purpose: string; amount: number; amazon?: AmazonOrigin }[] } | null>(null);
  const [filter, setFilter] = useState<Filter>('new');
  const [loading, setLoading] = useState('');
  const [error, setError] = useState('');
  const [sent, setSent] = useState<{ lines: number; documentNumbers: string[]; warnings: string[] } | null>(null);
  // Amazon Vendor (AMAVEN): los pagos se leen de la API de Amazon en vez de un extracto
  // Vacío = desde la última revisión (los pagos ya leídos se guardan); una fecha relee la API desde ese día
  const [amazonFrom, setAmazonFrom] = useState('');
  const [amazonInfo, setAmazonInfo] = useState<{ readFrom: string; oldDone: number; checkedUntil: string } | null>(null);
  const isAmazon = (no: string) => /^AMAVEN$/i.test(no) || /amazon\s*vendor/i.test(banks.find(b => b.number === no)?.name || '');
  const amazon = isAmazon(bankNo);

  useEffect(() => {
    if (selectedCompany === 'ALL') return;
    setLoading(t('Loading bank accounts…'));
    fetch('/api/banco').then(r => r.json()).then(d => {
      if (d.error) throw new Error(d.error);
      setBanks(d.banks);
      setJournals(d.journals);
      setNames(d.names || {});
      let saved = '';
      try { saved = localStorage.getItem('crz-banco-bank') || ''; } catch { /* sin almacenamiento */ }
      const first = d.banks.find((b: Bank) => b.number === saved) || d.banks.find((b: Bank) => d.journals.some((j: Journal) => j.bankNo === b.number)) || d.banks[0];
      if (first) chooseBank(first.number, d.journals);
    }).catch(e => setError(e.message)).finally(() => setLoading(''));
  }, [selectedCompany]); // eslint-disable-line react-hooks/exhaustive-deps

  const chooseBank = (no: string, js = journals) => {
    setBankNo(no);
    setJournalCode(js.find(j => j.bankNo === no)?.code || '');
    setRows([]);
    setInfo(null);
    setAmazonInfo(null);
    setSent(null);
    try { localStorage.setItem('crz-banco-bank', no); } catch { /* sin almacenamiento */ }
  };

  // Al elegir el fichero, selecciona la cuenta de BC con el IBAN del extracto (columna Auftragskonto)
  const chooseFile = async (f: File | null) => {
    setFile(f);
    setRows([]);
    setInfo(null);
    setSent(null);
    if (!f) return;
    // Solo en CSV (Sparkasse: Auftragskonto en la primera columna); en Excel la cuenta se elige a mano
    const iban = /\.csv$/i.test(f.name) ? (await f.text()).split(/\r?\n/)[1]?.split(';')[0]?.replace(/["\s]/g, '').toUpperCase() : '';
    const bank = iban && banks.find(b => b.iban === iban);
    if (bank && bank.number !== bankNo) {
      setBankNo(bank.number);
      setJournalCode(journals.find(j => j.bankNo === bank.number)?.code || '');
    }
  };

  const analyze = async () => {
    if ((!amazon && !file) || !bankNo) return;
    setLoading(amazon ? t('Reading the Amazon payments and matching them with AMAVEN (Amazon allows reading one payment every 2 s)…') : t('Matching the statement with BC…'));
    setError('');
    setSent(null);
    try {
      let res: Response;
      if (amazon) {
        res = await fetch('/api/banco/amazon', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bankNo, journalCode, from: amazonFrom || undefined }),
        });
      } else {
        const form = new FormData();
        form.append('file', file!);
        form.append('bankNo', bankNo);
        form.append('journalCode', journalCode);
        res = await fetch('/api/banco', { method: 'POST', body: form });
      }
      const d = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok) throw new Error(d.error || t('Error analysing the statement'));
      // Extracto de tarjeta con el banco elegido: el servidor usa la cuenta y el lote de la tarjeta
      if (d.resolvedFrom && d.bankNo) { setBankNo(d.bankNo); if (d.journalCode) setJournalCode(d.journalCode); }
      setInfo({ warning: d.resolvedFrom ? t('Card statement: analysed against the card account {acc} (batch {batch}) instead of {bank}.', { acc: d.bankNo, batch: d.journalCode, bank: d.resolvedFrom }) : d.warning, entries: d.entries, from: d.from, cutoff: d.cutoff || null, check: d.check || null, held: d.held || [] });
      setAmazonInfo(d.amazon || null);
      // Oldest first, as in BC, so the batch's Document Nos. follow the dates (feedback 11.12.2026).
      // Statements listed newest first (Sparkasse CSV) are reversed first, so the order within a day stays chronological too.
      const list: MovementResult[] = [...d.movements];
      if (list.length > 1 && list[0].date > list[list.length - 1].date) list.reverse();
      list.sort((a, b) => a.date.localeCompare(b.date));
      setRows(list.map((m: MovementResult) => {
        const row: Row = { ...m, selected: false, documentNo: m.suggestion?.documentNo || '', lines: m.suggestion?.lines.map(l => ({ ...l })) || [] };
        row.selected = m.status === 'new' && !m.pending && !m.doubtful && linesOk(row);
        return row;
      }));
      setFilter('new');
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading('');
    }
  };

  const update = (idx: number, change: (r: Row) => Row) => setRows(rs => rs.map(r => (r.idx === idx ? change(r) : r)));
  const setLine = (idx: number, i: number, patch: Partial<SuggestedLine>) =>
    update(idx, r => ({ ...r, lines: r.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));

  const counts = useMemo(() => ({
    all: rows.length, posted: rows.filter(r => r.status === 'posted').length,
    batch: rows.filter(r => r.status === 'batch').length, new: rows.filter(r => r.status === 'new').length,
  }), [rows]);
  const shown = rows.filter(r => filter === 'all' || r.status === filter);
  const toSend = rows.filter(r => r.status === 'new' && r.selected);
  const invalid = toSend.filter(r => !linesOk(r));

  const send = async () => {
    if (!toSend.length || invalid.length) return;
    if (!confirm(t('Send {n} movements ({lines} lines) to batch {code}?', { n: toSend.length, lines: toSend.reduce((s, r) => s + r.lines.length, 0), code: journalCode }))) return;
    setLoading(t('Sending to batch {code}…', { code: journalCode }));
    setError('');
    try {
      const res = await fetch('/api/banco/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          journalCode, bankNo, movements: toSend.map(r => ({ date: r.date, documentNo: r.documentNo, lines: r.lines })),
          // Acierto: por movimiento, si había propuesta y si se envió sin cambiarla
          stats: toSend.map(r => { const proposal = (r.suggestion?.lines || []).some(l => l.accountNo); return { source: r.suggestion?.source || '', proposal, accepted: proposal && !rowChange(r) }; }),
        }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || t('Error sending to BC'));
      setSent(d);
      // Feedback automático: los movimientos en los que se cambió la cuenta o el reparto propuestos
      const changed = toSend.filter(r => rowChange(r));
      if (changed.length) sendFeedback({
        area: 'banco', kind: 'auto', pdf: file, title: `${bankNo} → batch ${journalCode}: ${changed.length} of ${toSend.length} movements corrected`,
        changes: changed.map(r => rowChange(r)!), context: { bankNo, journalCode, movements: changed.map(movementContext) },
      }).catch(() => { /* el feedback no impide el envío */ });
      const done = new Set(toSend.map(r => r.idx));
      setRows(rs => rs.map(r => (done.has(r.idx) ? { ...r, status: 'batch', selected: false } : r)));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading('');
    }
  };

  if (selectedCompany === 'ALL') {
    return <div className="min-h-screen bg-[#F3F4F7] p-8"><p className="text-sm text-gray-600">{t('Select a specific company in the side menu.')}</p></div>;
  }

  const input = 'border border-gray-200 rounded-md px-2 py-1 text-sm focus:ring-2 focus:ring-black outline-none';
  const th = 'px-3 py-2 font-semibold';
  return (
    <div className="min-h-screen bg-[#F3F4F7] pb-28">
      <header className="sticky top-0 z-20 bg-white border-b border-gray-200">
        <div className="w-full px-4 md:px-8 py-3 flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="mr-auto">
            <p className="font-bold text-gray-900 leading-tight text-lg">BANCO</p>
            <p className="text-xs text-gray-500">{companyLabel(selectedCompany)} · {amazon ? t('breakdown of the Amazon Vendor payments (API) → AMAVEN; the receipt is uploaded with the SPARKASSE statement') : t('bank statement → General Journal')}</p>
          </div>
          {loading && <span className="flex items-center gap-2 text-sm text-gray-500"><Loader2 size={16} className="animate-spin" /> {loading}</span>}
        </div>
      </header>

      <main className="w-full px-4 md:px-8 pt-6 space-y-4">
        <section className="bg-white rounded-xl border border-gray-200 p-4 flex flex-wrap items-end gap-4">
          <label className="text-xs font-semibold text-gray-500 uppercase tracking-wider">
            Bank Account
            <select value={bankNo} onChange={e => chooseBank(e.target.value)} className={`${input} block mt-1 normal-case tracking-normal font-normal min-w-72`}>
              {banks.map(b => <option key={b.number} value={b.number}>{b.number} · {b.name}{b.currency ? ` (${b.currency})` : ''}{b.kind === 'G/L Account' ? ` · ${t('credit card')}` : ''}</option>)}
            </select>
          </label>
          <label className="text-xs font-semibold text-gray-500 uppercase tracking-wider">
            {t('General Journal batch')}
            <select value={journalCode} onChange={e => {
              // Lote de una tarjeta (C.C.ASCHEN → 4600998): la cuenta pasa a ser la de la tarjeta
              const j = journals.find(x => x.code === e.target.value);
              setJournalCode(e.target.value);
              if (j?.bankNo && j.bankNo !== bankNo && banks.some(b => b.number === j.bankNo)) { setBankNo(j.bankNo); setRows([]); setInfo(null); setSent(null); }
            }} className={`${input} block mt-1 normal-case tracking-normal font-normal min-w-56`}>
              <option value="">{t('(none)')}</option>
              {journals.map(j => <option key={j.code} value={j.code}>{j.code}{j.name && j.name !== j.code ? ` · ${j.name}` : ''}{j.bankNo ? ` → ${j.bankNo}` : ''}</option>)}
            </select>
          </label>
          {amazon ? (
            <label className="text-xs font-semibold text-gray-500 uppercase tracking-wider" title={t('Empty: since the last check (one week before). Enter a date to read the Amazon payments again from that day.')}>
              {t('Re-read Amazon from (optional)')}
              <input type="date" value={amazonFrom} onChange={e => setAmazonFrom(e.target.value)} className={`${input} block mt-1 normal-case tracking-normal font-normal`} />
            </label>
          ) : (
          <div className="text-xs font-semibold text-gray-500 uppercase tracking-wider">
            {t('Statement (CSV or Excel)')}
            {/* El input de fichero, oculto: el botón es la etiqueta */}
            <label className={`mt-1 flex items-center gap-2 cursor-pointer border rounded-lg px-3 py-2 text-sm font-semibold normal-case tracking-normal max-w-xs ${file ? 'border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100' : 'border-dashed border-indigo-400 bg-white text-indigo-700 hover:bg-indigo-50'}`}>
              <FileText size={16} className="shrink-0" />
              <span className="truncate">{file ? file.name : t('Select statement…')}</span>
              <input type="file" accept=".csv,.xls,.xlsx,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={e => chooseFile(e.target.files?.[0] || null)} className="hidden" />
            </label>
          </div>
          )}
          <button onClick={analyze} disabled={(!amazon && !file) || !bankNo || !!loading}
            className="flex items-center gap-2 bg-gray-900 text-white text-sm font-semibold px-3 py-2 rounded-lg hover:bg-black disabled:opacity-40">
            <Upload size={16} /> {amazon ? t('Read Amazon payments') : t('Analyse')}
          </button>
        </section>

        {error && <p className="bg-white border border-red-200 rounded-xl p-4 text-sm text-red-700 flex items-center gap-2"><AlertCircle size={16} /> {tx(error)}</p>}
        {amazon && amazonInfo && (
          <p className="text-xs text-gray-500 px-1">
            {t('Amazon payments read since {date} and saved; {n} earlier payments already have their breakdown in AMAVEN and are not checked again.', { date: fdate(amazonInfo.readFrom), n: amazonInfo.oldDone })}
          </p>
        )}
        {info?.warning && <p className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm text-amber-900 flex items-center gap-2"><AlertCircle size={16} /> {tx(info.warning)}</p>}
        {!!info?.held.length && (
          <div className="bg-gray-50 border border-gray-200 rounded-xl px-4 py-3 text-sm text-gray-700">
            <p className="font-semibold flex items-center gap-2"><AlertCircle size={16} className="text-gray-500" />
              {amazon
                ? (info.held.length === 1 ? t('{n} Amazon payment in progress (IN_PROGRESS, not sent yet): not suggested ·', { n: 1 }) : t('{n} Amazon payments in progress (IN_PROGRESS, not sent yet): not suggested ·', { n: info.held.length }))
                : (info.held.length === 1 ? t('{n} vorgemerkt movement (held, not yet charged to the account): not suggested ·', { n: 1 }) : t('{n} vorgemerkt movements (held, not yet charged to the account): not suggested ·', { n: info.held.length }))} {fmt(info.held.reduce((s, m) => s + m.amount, 0))}
            </p>
            <ul className="mt-1 ml-6 text-xs text-gray-500 space-y-0.5">
              {info.held.map((m, i) => <li key={i}>{m.valueDate || m.date} · {m.amazon && <><AmazonBadge origin={m.amazon} /> · </>}{m.name || '—'} · {m.purpose.slice(0, 90)} · <span className="font-mono">{fmt(m.amount)}</span></li>)}
            </ul>
          </div>
        )}
        {sent && (
          <div className="bg-green-50 border border-green-200 rounded-xl px-4 py-3 text-sm text-green-900 space-y-1">
            <p className="flex items-center gap-2 font-semibold"><CheckCircle2 size={16} /> {t('{n} lines created in batch {code} (not posted)', { n: sent.lines, code: journalCode })}{sent.documentNumbers.length ? `: ${sent.documentNumbers[0]}${sent.documentNumbers.length > 1 ? ` … ${sent.documentNumbers[sent.documentNumbers.length - 1]}` : ''}` : ''}</p>
            {sent.warnings.map((w, i) => <p key={i} className="text-amber-800">{tx(w)}</p>)}
          </div>
        )}

        {rows.length > 0 && (
          <section className="bg-white rounded-xl border border-gray-200 overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-200 flex flex-wrap items-center gap-3">
              <div className="flex bg-gray-100 rounded-lg p-1">
                {([['new', 'To post'], ['batch', 'In the batch'], ['posted', 'Already in BC'], ['all', 'All']] as [Filter, string][]).map(([id, label]) => (
                  <button key={id} onClick={() => setFilter(id)}
                    className={`px-3 py-1 rounded-md text-sm font-semibold ${filter === id ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-900'}`}>
                    {t(label)} <span className="text-gray-400 font-normal">{counts[id]}</span>
                  </button>
                ))}
              </div>
              <p className="text-xs text-gray-500">
                {t(banks.find(b => b.number === bankNo)?.kind === 'G/L Account' ? 'Matched with {n} G/L entries of card account {bank} since {date}' : 'Matched with {n} Bank Ledger Entries of {bank} since {date}', { n: info?.entries, bank: bankNo, date: info ? fdate(info.from) : '' })}
                {journalCode ? ` ${t('and with the pending lines of batch {code}', { code: journalCode })}` : ''}.
                {info?.cutoff?.until && <> {t('BC balance = statement up to')} <b>{fdate(info.cutoff.until)}</b> ({fmt(info.cutoff.balance)}): {t('everything before is taken as posted.')}</>}
                {info?.cutoff && info.cutoff.last.date !== info.cutoff.until && (
                  <span className="text-amber-700"> {t('On {date}: statement {bank}, BC {bc} (diff. {diff}).', { date: fdate(info.cutoff.last.date), bank: fmt(info.cutoff.last.bank), bc: fmt(info.cutoff.last.bc), diff: fmt(info.cutoff.last.bank - info.cutoff.last.bc) })}</span>
                )}
                {info?.check && (Math.abs(info.check.residual) < 0.005
                  ? <span className="text-emerald-700"> {t('Check: what is to post and in the batch explains the whole difference with BC since {date}.', { date: fdate(info.check.from) })}</span>
                  : <span className="font-semibold text-red-700"> {t('Check: {amount} of the difference with BC since {date} is not explained by the movements to post. Something is missing or matched wrongly: review the doubtful rows.', { amount: fmt(info.check.residual), date: fdate(info.check.from) })}</span>)}
                {rows.some(r => r.loose?.kind === 'amount') && (
                  <span className="text-gray-600"> {t('Movements posted in BC with another amount: {diff} difference in total.', { diff: fmt(rows.reduce((t2, r) => t2 + (r.loose?.kind === 'amount' ? r.loose.diff : 0), 0)) })}</span>
                )}
              </p>
              {filter === 'new' && counts.new > 0 && (
                <button onClick={() => setRows(rs => { const all = rs.filter(r => r.status === 'new').every(r => r.selected); return rs.map(r => (r.status === 'new' ? { ...r, selected: !all } : r)); })}
                  className="ml-auto text-xs font-semibold text-gray-600 hover:text-gray-900">{t('Select / deselect all')}</button>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-500">
                  <tr>
                    <th className={`${th} w-8`} />
                    <th className={`${th} text-left`}>{t('Date')}</th>
                    <th className={`${th} text-left`}>{t('Counterparty / purpose')}</th>
                    <th className={`${th} text-right`}>{t('Amount')}</th>
                    <th className={`${th} text-left`}>{filter === 'posted' || filter === 'batch' ? t('In BC') : t('Journal lines')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {shown.map(r => (
                    <tr key={r.idx} className={`align-top ${r.status === 'new' && !r.selected ? 'bg-gray-50/60' : ''}`}>
                      <td className="px-3 py-2">
                        {r.status === 'new' && <input type="checkbox" checked={r.selected} onChange={e => update(r.idx, x => ({ ...x, selected: e.target.checked }))} className="mt-1" />}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {fdate(r.date)}
                        {r.pending && <span className="block text-[11px] font-semibold text-amber-700">vorgemerkt</span>}
                      </td>
                      <td className="px-3 py-2 max-w-md">
                        <p className="font-medium text-gray-900">{r.name || r.text}</p>
                        {r.amazon && <p className="my-1"><AmazonBadge origin={r.amazon} /></p>}
                        <p className="text-xs text-gray-500 break-words">{r.purpose}</p>
                        {r.iban && <p className="text-[11px] text-gray-400">{r.iban}</p>}
                      </td>
                      <td className={`px-3 py-2 text-right whitespace-nowrap font-semibold ${r.amount < 0 ? 'text-red-700' : 'text-green-700'}`}>{fmt(r.amount)}</td>
                      <td className="px-3 py-2">
                        {r.status !== 'new' ? (
                          <div className="space-y-0.5 text-xs text-gray-600">
                            {r.status === 'batch' && <p className="font-semibold text-sky-700">{t('In batch {code}, not posted', { code: journalCode })}</p>}
                            {r.byBalance && <p className="text-emerald-700">{t('Matched by balance: BC has the same balance as the bank on {date} (posted with another date, amount or grouped)', { date: info?.cutoff ? fdate(info.cutoff.until) : '' })}</p>}
                            {r.loose && (
                              <p className="text-emerald-700">{r.loose.kind === 'group'
                                ? t('Posted in BC together with {n} other movement(s): {amount} on {date}', { n: r.loose.others, amount: fmt(r.loose.bcAmount), date: fdate(r.loose.bcDate) })
                                : r.loose.kind === 'amount'
                                  ? t('Posted in BC with {amount} on {date} (difference {diff})', { amount: fmt(r.loose.bcAmount), date: fdate(r.loose.bcDate), diff: fmt(r.loose.diff) })
                                  : t('Posted in BC on {date}', { date: fdate(r.loose.bcDate) })}</p>
                            )}
                            {r.alternatives?.length ? (
                              <p className="text-amber-700 font-semibold">{t('Doubtful: it could also be {docs}', { docs: r.alternatives.map(e => `${e.docNo} ${fdate(e.date)}${e.balNo ? ` ${e.balNo}` : ''} ${e.description.slice(0, 40)}`).join(' · ') })}</p>
                            ) : null}
                            {r.matched.map((e, i) => (
                              <p key={i}>{e.docNo} · {fdate(e.date)} · {e.balType ? `${e.balType} ${e.balNo} · ` : ''}{e.description}{r.matched.length > 1 ? ` · ${fmt(e.amount)}` : ''}</p>
                            ))}
                            <div className="flex justify-end">
                              <FeedbackButton issues={() => bancoIssues(t, r, names)} build={() => ({
                                area: 'banco', pdf: file, title: `${bankNo} · ${fdate(r.date)} · ${(r.name || r.purpose).slice(0, 60)} · ${fmt(r.amount)}`,
                                changes: [], context: { bankNo, journalCode, movement: { ...movementContext(r), status: r.status, matched: r.matched, byBalance: r.byBalance } },
                              })} />
                            </div>
                          </div>
                        ) : (
                          <LinesEditor row={r} bankNo={bankNo} file={file} input={input} names={names} lists={accountLists} setLine={(i, p) => setLine(r.idx, i, p)}
                            setDoc={v => update(r.idx, x => ({ ...x, documentNo: v }))}
                            addLine={() => update(r.idx, x => ({ ...x, lines: [...x.lines, { accountType: x.lines[0]?.accountType || '', accountNo: x.lines[0]?.accountNo || '', accountName: '', description: x.lines[0]?.description || '', amount: Math.round((x.amount - x.lines.reduce((t, l) => t + l.amount, 0)) * 100) / 100 }] }))}
                            removeLine={i => update(r.idx, x => ({ ...x, lines: x.lines.filter((_, j) => j !== i) }))} />
                        )}
                      </td>
                    </tr>
                  ))}
                  {!shown.length && <tr><td colSpan={5} className="px-3 py-8 text-center text-gray-500">{t('Nothing in this view.')}</td></tr>}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </main>

      {counts.new > 0 && (
        <div className="fixed bottom-0 left-64 right-0 z-20 bg-white border-t border-gray-200 px-4 md:px-8 py-3 flex flex-wrap items-center gap-4">
          <p className="text-sm text-gray-600 mr-auto">
            {t('{n} movements selected', { n: toSend.length })} · {fmt(toSend.reduce((s, r) => s + r.amount, 0))}
            {invalid.length > 0 && <span className="text-red-700"> · {t('{n} without an account or with lines that do not add up to the amount', { n: invalid.length })}</span>}
          </p>
          <button onClick={send} disabled={!journalCode || !toSend.length || invalid.length > 0 || !!loading}
            className="flex items-center gap-2 bg-gray-900 text-white text-sm font-semibold px-4 py-2 rounded-lg hover:bg-black disabled:opacity-40">
            <Send size={16} /> {t('Send to batch {code}', { code: journalCode || '…' })}
          </button>
        </div>
      )}
    </div>
  );
}

// Cliente o proveedor elegido a mano: su nombre delante de la descripción, en lugar del de la cuenta anterior (en los
// movimientos de banco solo se ve la descripción; feedback de Jordi Osorio, 21.12.2026)
function withParty(l: SuggestedLine, no: string, names: Record<string, string>) {
  if (l.accountType !== 'Customer' && l.accountType !== 'Vendor') return l.description;
  const name = names[`${l.accountType}|${no.trim()}`];
  if (!name) return l.description;
  const old = names[`${l.accountType}|${l.accountNo.trim()}`] || l.accountName;
  let rest = l.description.trim();
  for (const n of [old, name]) if (n && rest.toLowerCase().startsWith(n.toLowerCase())) rest = rest.slice(n.length).trim();
  return `${name} ${rest}`.trim().substring(0, 100);
}

function LinesEditor({ row, bankNo, file, input, names, lists, setLine, setDoc, addLine, removeLine }: {
  row: Row; bankNo: string; file: File | null; input: string; names: Record<string, string>; lists: Record<string, [string, string][]>; setLine: (i: number, patch: Partial<SuggestedLine>) => void; setDoc: (v: string) => void;
  addLine: () => void; removeLine: (i: number) => void;
}) {
  const { t, tx, locale } = useT();
  const fmt = (v: number) => fmtNum(v, locale);
  const s = row.suggestion;
  const diff = row.amount - row.lines.reduce((t, l) => t + l.amount, 0);
  return (
    <div className="space-y-1.5 min-w-[560px]">
      {row.lines.map((l, i) => (
        <div key={i}>
          <div className="flex items-center gap-1.5">
          <select value={l.accountType} onChange={e => setLine(i, { accountType: e.target.value as AccountType, ...setApplied([]) })} className={`${input} w-28 ${!l.accountType ? 'border-red-300' : ''}`}>
            <option value="">—</option>
            {TYPES.map(o => <option key={o.value} value={o.value}>{t(o.label)}</option>)}
          </select>
          <AccountPicker value={l.accountNo} options={lists[l.accountType] || []} onChange={no => setLine(i, { accountNo: no, accountName: '', ...(no.trim() !== l.accountNo.trim() ? setApplied([]) : {}), description: withParty(l, no, names) })}
            className={`${input} w-32 ${!l.accountNo.trim() ? 'border-red-300' : ''}`} />
          {(() => {
            const key = `${l.accountType}|${l.accountNo.trim()}`;
            const name = names[key] || l.accountName;
            // Una cuenta sin nombre en BC (99999999 de CRAZE Group AG) existe: solo falta si no está en la lista
            const unknown = !name && !(key in names) && (l.accountType === 'G/L Account' || l.accountType === 'Bank Account') && !!l.accountNo.trim() && Object.keys(names).length > 0;
            return <span title={name} className={`w-44 truncate text-xs ${unknown ? 'text-red-600 font-semibold' : 'text-gray-600'}`}>{name || (unknown ? t('Does not exist in BC') : '')}</span>;
          })()}
          <input value={l.description} onChange={e => setLine(i, { description: e.target.value })} maxLength={100} className={`${input} flex-1 min-w-0`} />
          {row.lines.length > 1 ? (
            <input type="number" step="0.01" value={l.amount} onChange={e => setLine(i, { amount: parseFloat(e.target.value) || 0 })} className={`${input} w-28 text-right`} />
          ) : (
            // Una sola línea lleva siempre el importe del movimiento; para repartirlo se añade otra línea y entonces los
            // importes se pueden editar (feedback 10.12.2026: "¿por qué no me deja editar el amount?")
            <button type="button" onClick={addLine} title={t('The only line always takes the movement amount. Click to add a second line and split it: then both amounts can be edited.')}
              className="w-28 text-right text-gray-500 border border-dashed border-gray-300 rounded px-1.5 py-1 hover:border-gray-500 hover:text-gray-800">{fmt(l.amount)}</button>
          )}
          {(l.accountType === 'Customer' || l.accountType === 'Vendor') && !!l.accountNo.trim() && (
            <ApplyPicker side={l.accountType} no={l.accountNo.trim()} amount={l.amount} date={row.date} applied={appliedNos(l)}
              onApply={(docs, discounts) => {
                const party = (names[`${l.accountType}|${l.accountNo.trim()}`] || l.accountName || l.description).replace(/\s+\S*\d\S*$/, '');
                const applied = docs.map((d, j): AppliedDoc => ({
                  docType: appliesType(d.docType), docNo: d.docNo, amount: Math.round((d.remaining - discounts[j]) * 100) / 100,
                  ...(discounts[j] ? { disc: discounts[j], late: discLate(row.date, d) || undefined } : {}),
                }));
                // Una sola línea aunque sean varios documentos; la única línea lleva siempre el importe del movimiento
                setLine(i, {
                  ...setApplied(applied),
                  ...(docs.length === 1 ? { description: `${party} ${docs[0].docNo}`.trim().substring(0, 100) } : {}),
                  amount: row.lines.length === 1 ? l.amount : Math.round(applied.reduce((s, d) => s + d.amount, 0) * 100) / 100,
                });
              }} />
          )}
          {l.appliesToDocNo && (
            <button onClick={() => setLine(i, setApplied([]))} title={t('Remove the application')}
              className="text-[11px] bg-sky-50 text-sky-700 border border-sky-200 rounded px-1.5 py-0.5 whitespace-nowrap hover:line-through">{t('appl. {doc}', { doc: l.appliesToDocNo })}{l.disc ? ` · ${t('disc. {d}', { d: fmt(l.disc) })}` : ''}</button>
          )}
          {row.lines.length > 1 && <button onClick={() => removeLine(i)} className="text-gray-400 hover:text-red-600"><Trash2 size={14} /></button>}
          </div>
          {!!l.applies?.length && (
            <div className="flex flex-wrap items-center gap-1 mt-1 text-[11px]">
              <span className="text-gray-500">{t('One payment line applying {n} documents:', { n: l.applies.length })}</span>
              {l.applies.map(d => (
                <button key={`${d.docType}|${d.docNo}`} type="button" title={t('Remove the application')}
                  onClick={() => setLine(i, setApplied(l.applies!.filter(x => x !== d)))}
                  className="bg-sky-50 text-sky-700 border border-sky-200 rounded px-1.5 py-0.5 whitespace-nowrap hover:line-through">{d.docNo} · {fmt(d.amount)}{d.disc ? ` (${t('disc. {d}', { d: fmt(d.disc) })})` : ''}</button>
              ))}
              {(() => {
                const rest = l.amount - l.applies.reduce((s, d) => s + d.amount, 0);
                return cents(rest) !== 0 && <span className="text-amber-700 font-semibold">{t('difference {d}', { d: fmt(rest) })}</span>;
              })()}
            </div>
          )}
        </div>
      ))}
      {row.lines.some(l => l.late || l.applies?.some(d => d.late)) && (
        <p className="text-[11px] text-amber-700">{t('Cash discount taken after its date: BC will not grant it on its own. Extend the Pmt. Disc. Tolerance Date of the invoice in BC, or post the difference.')}</p>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <input value={row.documentNo} onChange={e => setDoc(e.target.value)} placeholder={t('Document no. (auto)')} className={`${input} w-40 text-xs`} />
        <button onClick={addLine} className="flex items-center gap-1 font-semibold text-gray-600 hover:text-gray-900"><Plus size={12} /> {t('Line')}</button>
        {s?.source && <span className="bg-gray-100 text-gray-600 rounded px-1.5 py-0.5 font-semibold">{tx(s.source)}</span>}
        {s?.note && <span className={row.doubtful ? 'text-amber-700 font-semibold' : 'text-gray-500'}>{tx(s.note)}</span>}
        {cents(diff) !== 0 && <span className="text-red-700 font-semibold">{t('{amount} missing', { amount: fmt(diff) })}</span>}
        <FeedbackButton className="ml-auto" issues={() => bancoIssues(t, row, names)} build={() => ({
          area: 'banco', pdf: file, title: `${bankNo} · ${fdate(row.date)} · ${(row.name || row.purpose).slice(0, 60)} · ${fmt(row.amount)}`,
          changes: [rowChange(row)].filter((c): c is string => !!c), context: { bankNo, movement: movementContext(row) },
        })} />
      </div>
    </div>
  );
}

// Selector de cuenta con búsqueda (nº o nombre) sobre todas las cuentas del tipo: G/L Accounts, Vendors, Customers o
// Bank Accounts. La lista se abre con posición fija para que no la recorte la tabla; Enter sin resultados deja lo escrito.
const appliesType = (t: string): AppliesType => (/credit/i.test(t) ? 'Credit Memo' : /refund/i.test(t) ? 'Refund' : /payment/i.test(t) ? 'Payment' : 'Invoice');
const plain = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function AccountPicker({ value, options, onChange, className }: {
  value: string; options: [string, string][]; onChange: (no: string) => void; className: string;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hi, setHi] = useState(0);
  const [pos, setPos] = useState({ left: 0, top: 0, up: false });
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const hits = useMemo(() => {
    const words = plain(q).split(/\s+/).filter(Boolean);
    const all = words.length ? options.filter(([no, name]) => { const txt = plain(`${no} ${name}`); return words.every(w => txt.includes(w)); }) : options;
    return all.slice(0, 200);
  }, [q, options]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!pop.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false); };
    const off = (e: Event) => { if (!pop.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    window.addEventListener('scroll', off, true);
    return () => { document.removeEventListener('mousedown', close); window.removeEventListener('scroll', off, true); };
  }, [open]);
  useEffect(() => { pop.current?.querySelector(`[data-i="${hi}"]`)?.scrollIntoView({ block: 'nearest' }); }, [hi]);
  const show = () => {
    const r = btn.current!.getBoundingClientRect();
    const up = r.bottom + 330 > window.innerHeight && r.top > 330;
    setPos({ left: Math.min(r.left, window.innerWidth - 430), top: up ? r.top - 4 : r.bottom + 4, up });
    setQ(''); setHi(Math.max(0, options.findIndex(o => o[0] === value))); setOpen(true);
  };
  const pick = (no: string) => { onChange(no); setOpen(false); btn.current?.focus(); };
  return (
    <>
      <button ref={btn} type="button" onClick={() => (open ? setOpen(false) : show())} className={`${className} flex items-center justify-between gap-1 text-left`}>
        <span className="truncate">{value || <span className="text-gray-400">{t('Choose…')}</span>}</span>
        <ChevronDown size={14} className="text-gray-400 flex-shrink-0" />
      </button>
      {open && (
        <div ref={pop} style={{ left: pos.left, top: pos.top, transform: pos.up ? 'translateY(-100%)' : undefined }}
          className="fixed z-50 w-[420px] bg-white border border-gray-200 rounded-lg shadow-xl p-2">
          <input autoFocus value={q} placeholder={options.length ? t('Search {n} by no. or name…', { n: options.length }) : t('Choose the account type first')}
            onChange={e => { setQ(e.target.value); setHi(0); }}
            onKeyDown={e => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setHi(h => Math.min(h + 1, hits.length - 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => Math.max(h - 1, 0)); }
              else if (e.key === 'Enter') { e.preventDefault(); if (hits[hi]) pick(hits[hi][0]); else if (q.trim()) pick(q.trim()); }
              else if (e.key === 'Escape') { setOpen(false); btn.current?.focus(); }
            }}
            className="w-full border border-gray-300 rounded-md px-2.5 py-1.5 text-sm focus:outline-none focus:border-gray-900" />
          <div className="mt-1.5 max-h-72 overflow-y-auto">
            {hits.map(([no, name], i) => (
              <button key={no} type="button" data-i={i} onMouseEnter={() => setHi(i)} onClick={() => pick(no)}
                className={`w-full flex gap-3 px-2 py-1.5 rounded text-left text-sm ${i === hi ? 'bg-gray-100' : ''} ${no === value ? 'font-semibold' : ''}`}>
                <span className="w-24 flex-shrink-0 text-gray-900">{no}</span>
                <span className="truncate text-gray-600">{name}</span>
              </button>
            ))}
            {!hits.length && <p className="px-2 py-2 text-xs text-gray-500">{q.trim() ? t('No results. Enter to use "{q}".', { q: q.trim() }) : t('No accounts.')}</p>}
            {hits.length === 200 && <p className="px-2 py-1 text-[11px] text-gray-400">{t('First 200: type to narrow down.')}</p>}
          </div>
        </div>
      )}
    </>
  );
}
