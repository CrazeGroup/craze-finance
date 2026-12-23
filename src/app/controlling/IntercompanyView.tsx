'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, FileDown, RefreshCw, Search } from 'lucide-react';
import * as XLSX from 'xlsx';
import type { Fmt } from '../reporting/i18n';
import { ErrorBox, Grid, Kpi, Loading, Section } from '../reporting/ui';
import CompanySelect, { CONSOLIDATED, REPORT_COMPANIES, useReportCompany } from './CompanySelect';
import { useT } from '@/contexts/LanguageContext';

// Controlling · Intercompany: facturas de venta entre empresas del grupo frente a su factura de compra en la otra
// empresa (mismo nº, importe, divisa, fecha, artículos y cantidades) y, en las ventas de CRAZE GmbH a UK / Group AG
// (drop shipment), la factura de venta final al cliente. Datos: /api/controlling/intercompany (una petición por empresa).
type Cmp = { no: string; description: string; a: number; b: number; aAmount?: number; bAmount?: number; equivalent?: string; aUnitCost?: number; aUnitPrice?: number };
type Row = {
  source: string; target: string; invoiceNo: string; postingDate: string; invoiceDate: string; customer: string; currency: string; amount: number; externalDocNo: string;
  purchase: null | { no: string; vendorInvoiceNo: string; postingDate: string; invoiceDate: string; vendor: string; currency: string; amount: number };
  lines: Cmp[];
  final: null | { no: string; customer: string; postingDate: string; currency: string; amount: number; found: boolean; lines: Cmp[] };
  issues: string[];
  // Incidencias subsanadas con abonos y facturas nuevas (las incidencias se mantienen como comentario)
  corrected?: string[];
  solution?: Solution;
  priceWarnings?: Msg[];
};
// Solución propuesta por el servidor (qué hay y qué falta en el destino; pasos con las fechas de la factura del origen)
type Msg = { text: string; params?: Record<string, string | number> };
type Solution = {
  dates: { postingDate: string; documentDate: string; dueDate: string };
  found: (Msg & { ok: boolean })[]; steps: Msg[]; blockers: Msg[];
  newLines?: { type: string; no: string; description: string; quantity: number; unitCost: number; amount: number; location: string; project: string; task: string; vat: string }[];
};
type Validation = { by?: string; at: string };
const rowKey = (r: Row) => `${r.source}|${r.invoiceNo}`;
type Orphan = { target: string; no: string; vendorInvoiceNo: string; postingDate: string; invoiceDate: string; vendor: string; currency: string; amount: number; source?: string };
type Excluded = { invoiceNo: string; creditMemoNo: string; target: string; postingDate: string; externalDocNo: string; creditMemoAmount: number; source?: string };
type Data = { rows: Row[]; orphanPurchases: Orphan[]; excludedCredited?: Excluded[]; warnings: string[]; markupPct?: number };

const GROUPINGS = [
  { id: 'none', label: 'No grouping' },
  { id: 'month', label: 'Month' },
  { id: 'pair', label: 'Source company → target' },
  { id: 'issue', label: 'Issue type' },
] as const;
type Grouping = typeof GROUPINGS[number]['id'];
const th = 'py-2 px-2 text-[10px] font-semibold uppercase tracking-wider text-gray-500 whitespace-nowrap text-left';
const td = 'py-1.5 px-2 whitespace-nowrap';
// Tipo de incidencia (texto del servidor en inglés, o en castellano en cachés antiguas) sin empresa, números ni importes
const issueType = (i: string) => i.replace(/\s*\(.*$/, '').replace(/ (en|in) (Craze UK|CRAZE Group AG|CRAZE|Craze Iberia SL|Craze Entertainment).*$/, '').replace(/ (con|with) (Vendor Invoice No\.|nº|no\.).*$/, '');

export default function IntercompanyView({ fmt, company: globalCompany }: { fmt: Fmt; company: string }) {
  const { t, tx } = useT();
  const { num, date } = fmt;
  const [company, setCompany] = useReportCompany(globalCompany);
  // Por defecto el mes en curso (del día 1 a hoy), agrupado por empresa origen → destino
  const [from, setFrom] = useState(() => `${new Date().toISOString().substring(0, 7)}-01`);
  const [to, setTo] = useState(() => new Date().toISOString().substring(0, 10));
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [grouping, setGrouping] = useState<Grouping>('pair');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [reload, setReload] = useState({ n: 0, force: false });
  const [state, setState] = useState<{ data: Data | null; loading: boolean; error: string | null }>({ data: null, loading: true, error: null });
  // Incidencias validadas a mano (revisadas y dadas por buenas), compartidas entre usuarios
  const [validated, setValidated] = useState<Record<string, Validation>>({});
  const [saving, setSaving] = useState<string | null>(null);
  useEffect(() => {
    fetch('/api/controlling/intercompany/validated', { cache: 'no-store' }).then(r => r.json())
      .then(d => d.validated && setValidated(d.validated)).catch(() => {});
  }, [reload]);
  const isValidated = (r: Row) => !!validated[rowKey(r)];
  // Con incidencia pendiente: tiene incidencias, no están subsanadas y nadie las ha validado
  const pending = (r: Row) => r.issues.length > 0 && !r.corrected?.length && !isValidated(r);
  const setValid = async (r: Row, on: boolean) => {
    const key = rowKey(r);
    setSaving(key);
    try {
      const res = await fetch('/api/controlling/intercompany/validated', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, validated: on }) });
      const d = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok || d.error) throw new Error(d.error || `HTTP ${res.status}`);
      setValidated(d.validated);
    } catch (e: any) {
      alert(t('Could not save the validation: {msg}', { msg: tx(e.message) }));
    } finally {
      setSaving(null);
    }
  };

  useEffect(() => {
    if (!from || !to || from > to) return;
    let cancelled = false;
    setState({ data: null, loading: true, error: null });
    const one = async (co: string): Promise<Data> => {
      const res = await fetch(`/api/controlling/intercompany?company=${encodeURIComponent(co)}&from=${from}&to=${to}${reload.force ? '&force=1' : ''}`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok || data.error) throw new Error(`${co}: ${data.error || `HTTP ${res.status}`}`);
      return { ...data, orphanPurchases: data.orphanPurchases.map((o: Orphan) => ({ ...o, source: co })), excludedCredited: (data.excludedCredited || []).map((x: Excluded) => ({ ...x, source: co })) };
    };
    // Consolidado: las facturas emitidas por todas las empresas
    const load = company === CONSOLIDATED
      ? Promise.allSettled(REPORT_COMPANIES.map(one)).then(settled => {
        const parts = settled.flatMap(r => (r.status === 'fulfilled' ? [r.value] : []));
        const failed = settled.flatMap(r => (r.status === 'rejected' ? [t('Not included: {msg}', { msg: tx(String(r.reason?.message || r.reason)) })] : []));
        if (!parts.length) throw new Error(failed.join(' · '));
        return { markupPct: parts[0].markupPct, rows: parts.flatMap(p => p.rows), orphanPurchases: parts.flatMap(p => p.orphanPurchases), excludedCredited: parts.flatMap(p => p.excludedCredited || []), warnings: [...failed, ...parts.flatMap(p => p.warnings)] };
      })
      : one(company);
    load.then(data => !cancelled && setState({ data, loading: false, error: null }))
      .catch(err => !cancelled && setState({ data: null, loading: false, error: err.message }));
    return () => { cancelled = true; };
  }, [company, from, to, reload]);

  const d = state.data;
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (d?.rows || []).filter(r => (!onlyIssues || pending(r))
      && (!q || [r.invoiceNo, r.externalDocNo, r.purchase?.no, r.purchase?.vendorInvoiceNo, r.final?.no, r.final?.customer, r.customer].some(v => v && v.toLowerCase().includes(q))))
      .sort((a, b) => a.postingDate.localeCompare(b.postingDate) || a.invoiceNo.localeCompare(b.invoiceNo));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d, onlyIssues, search, validated]);
  const toggle = (k: string) => setOpen(o => ({ ...o, [k]: !o[k] }));
  const money = (v: number, cur: string) => `${num(v, 2)} ${cur}`;

  const groupKeys = (r: Row): string[] => grouping === 'month' ? [r.postingDate.substring(0, 7)]
    : grouping === 'pair' ? [`${r.source} → ${r.target}`]
    : grouping === 'issue' ? (r.corrected?.length ? ['Corrected'] : isValidated(r) ? ['Validated'] : r.issues.length ? Array.from(new Set(r.issues.map(issueType))) : ['Correct']) : ['all'];
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const groupLabel = (k: string) => (grouping === 'month' ? `${cap(fmt.monthOnly(k))} ${k.substring(0, 4)}` : grouping === 'issue' ? tx(k) : k);

  const exportExcel = () => {
    const out = rows.map(r => ({
      [t('Source company')]: r.source, [t('Target company')]: r.target, [t('Sales invoice')]: r.invoiceNo, 'Posting Date': r.postingDate, [t('Invoice date')]: r.invoiceDate,
      [t('Inv. currency')]: r.currency, [t('Amount excl. VAT')]: r.amount, 'External Document No.': r.externalDocNo,
      [t('Purchase invoice')]: r.purchase?.no || '', 'Vendor Invoice No.': r.purchase?.vendorInvoiceNo || '', [t('Purchase date')]: r.purchase?.invoiceDate || '',
      [t('Purchase currency')]: r.purchase?.currency || '', [t('Purchase amount')]: r.purchase?.amount ?? '',
      [t('Final sale')]: r.final?.found ? r.final.no : '', [t('Final sale date')]: r.final?.found ? r.final.postingDate || '' : '', [t('Final customer')]: r.final?.customer || '', [t('Issues')]: r.issues.map(tx).join(' · ') || t('Correct'), [t('Price warnings')]: (r.priceWarnings || []).map(w => t(w.text, w.params)).join(' · '), [t('Corrected')]: r.corrected?.map(tx).join(' · ') || '', [t('Proposed solution')]: r.solution ? [...r.solution.blockers.map(b => `⚠ ${t(b.text, b.params)}`), ...r.solution.steps.map((st, i) => `${i + 1}. ${t(st.text, st.params)}`)].join('\n') : '',
      [t('Validated')]: validated[rowKey(r)] ? `${validated[rowKey(r)].by || t('Yes')} ${validated[rowKey(r)].at.substring(0, 10)}` : '',
    }));
    const orphans = (d?.orphanPurchases || []).map(o => ({ [t('Company (purchase)')]: o.target, [t('Vendor')]: o.vendor, [t('Purchase invoice')]: o.no, 'Vendor Invoice No.': o.vendorInvoiceNo, [t('Date')]: o.invoiceDate, [t('Inv. currency')]: o.currency, [t('Amount')]: o.amount }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(out), t('Intercompany invoices'));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(orphans), t('Purchases without sale'));
    XLSX.writeFile(wb, `Intercompany_${company}_${from}_${to}.xlsx`.replace(/\s+/g, '_'));
  };

  // Líneas por artículo: unidades e importe sin IVA de la venta, la compra y (drop shipment) la venta final
  // Solución propuesta: nada se ejecuta desde aquí
  const SolutionBox = ({ r }: { r: Row }) => {
    const sol = r.solution!;
    const msg = (m: Msg) => t(m.text, Object.fromEntries(Object.entries(m.params || {}).map(([k, v]) => [k,
      ['posting', 'doc', 'due'].includes(k) && /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? date(String(v)) : k === 'amount' ? money(Number(v), r.currency) : v])));
    return (
      <div className="mb-3 border border-sky-200 bg-sky-50/60 rounded-lg px-4 py-3 text-[12px] whitespace-normal">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 mb-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-sky-900">{t('Proposed solution')}</span>
          <span className="text-gray-600">{t('Dates of {no}: Posting Date {posting} · Document Date {doc} · Due Date {due}', { no: r.invoiceNo, posting: date(sol.dates.postingDate), doc: date(sol.dates.documentDate), due: sol.dates.dueDate ? date(sol.dates.dueDate) : '–' })}</span>
          <span className="text-gray-400 italic">{t('Nothing is executed from here')}</span>
        </div>
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-gray-500 mb-1">{t('In {company}', { company: r.target })}</p>
            <ul className="space-y-0.5">
              {sol.found.map((f, i) => <li key={i} className="flex gap-1.5">{f.ok ? <CheckCircle2 size={13} className="text-emerald-600 shrink-0 mt-0.5" /> : <AlertTriangle size={13} className="text-amber-600 shrink-0 mt-0.5" />}<span>{msg(f)}</span></li>)}
            </ul>
            {sol.blockers.length > 0 && <>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-[#C0392B] mt-2 mb-1">{t('To resolve first')}</p>
              <ul className="space-y-0.5 text-[#C0392B]">{sol.blockers.map((b, i) => <li key={i} className="flex gap-1.5"><AlertTriangle size={13} className="shrink-0 mt-0.5" /><span>{msg(b)}</span></li>)}</ul>
            </>}
          </div>
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-gray-500 mb-1">{t('Steps')}</p>
            <ol className="list-decimal pl-5 space-y-0.5">{sol.steps.map((st, i) => <li key={i}>{msg(st)}</li>)}</ol>
          </div>
        </div>
        {sol.newLines?.length ? (
          <table className="mt-3 w-full bg-white border border-gray-200 rounded-lg">
            <thead><tr className="border-b border-gray-200 bg-gray-50">
              {['Type', 'No.', 'Description', 'Quantity', 'Unit cost', 'Amount', 'Location', 'Project', 'Project task', 'VAT Prod. Posting Group'].map(h => <th key={h} className={`${th} ${['Quantity', 'Unit cost', 'Amount'].includes(h) ? 'text-right' : ''}`}>{t(h)}</th>)}
            </tr></thead>
            <tbody>
              {sol.newLines.map((l, i) => (
                <tr key={i} className="border-b border-gray-100">
                  <td className={td}>{l.type}</td><td className={`${td} font-mono font-semibold`}>{l.no}</td><td className={td}>{l.description}</td>
                  <td className={`${td} text-right font-mono`}>{num(l.quantity)}</td><td className={`${td} text-right font-mono`}>{num(l.unitCost, Math.abs(l.unitCost * 100 - Math.round(l.unitCost * 100)) > 1e-6 ? 6 : 2)}</td>
                  <td className={`${td} text-right font-mono`}>{num(l.amount, 2)}</td><td className={td}>{l.location || '–'}</td><td className={`${td} font-mono`}>{l.project || '–'}</td><td className={`${td} font-mono`}>{l.task || '–'}</td><td className={td}>{l.vat || '–'}</td>
                </tr>
              ))}
              <tr className="font-semibold"><td className={td} colSpan={5}>{t('Total')}</td><td className={`${td} text-right font-mono`}>{num(sol.newLines.reduce((a, l) => a + l.amount, 0), 2)}</td><td colSpan={4} /></tr>
            </tbody>
          </table>
        ) : null}
      </div>
    );
  };

  const LinesTable = ({ r }: { r: Row }) => {
    // Precio intercompañía esperado = Unit Cost × (1 + recargo de la Intercompany Setup)
    const markup = (state.data?.markupPct ?? 10) / 100;
    const items = Array.from(new Set([...r.lines.map(l => l.no), ...(r.final?.lines || []).map(l => l.no)])).sort();
    const pCur = r.purchase?.currency || r.target, fCur = r.final?.currency || '';
    const rowsData = items.map(no => {
      const l = r.lines.find(x => x.no === no), f = r.final?.lines.find(x => x.no === no);
      return {
        no, l, f, eq: l?.equivalent, description: l?.description || f?.description || '',
        unitCost: l?.aUnitCost, unitPrice: l?.aUnitPrice,
        sale: l?.a ?? f?.a ?? 0, saleAmt: l?.aAmount ?? f?.aAmount ?? 0, purch: l?.b ?? 0, purchAmt: l?.bAmount ?? 0, fin: f?.b ?? 0, finAmt: f?.bAmount ?? 0,
      };
    });
    const sum = (k: 'saleAmt' | 'purchAmt' | 'finAmt') => rowsData.reduce((t, x) => t + x[k], 0);
    const red = 'text-[#C0392B] font-semibold';
    const sub = 'block text-[10px] font-normal normal-case tracking-normal text-gray-400';
    return (
      <table className="w-full text-[12px] bg-white border border-gray-200 rounded-lg">
        <thead><tr className="border-b border-gray-200 bg-gray-50">
          <th className={th}>{t('Item')}</th><th className={th}>{t('Description')}</th>
          <th className={`${th} text-right`}>{t('Sale {company}', { company: r.source })}<span className={sub}>{t('pcs.')}</span></th><th className={`${th} text-right`}>{t('Sale {company}', { company: r.source })}<span className={sub}>{t('amount {cur}', { cur: r.currency })}</span></th>
          <th className={`${th} text-right`}>{t('Unit Cost {company}', { company: r.source })}<span className={sub}>LCY</span></th>
          <th className={`${th} text-right`}>{t('Unit Price {company}', { company: r.source })}<span className={sub}>LCY</span></th>
          <th className={`${th} text-right`}>{t('Markup')}<span className={sub}>{t('check: cost + {pct} %', { pct: num(markup * 100, markup * 100 % 1 ? 1 : 0) })}</span></th>
          <th className={`${th} text-right`}>{t('Purchase {company}', { company: r.target })}<span className={sub}>{t('pcs.')}</span></th><th className={`${th} text-right`}>{t('Purchase {company}', { company: r.target })}<span className={sub}>{t('amount {cur}', { cur: pCur })}</span></th>
          {r.final && <><th className={`${th} text-right`}>{t('Final sale {company}', { company: r.target })}<span className={sub}>{t('pcs.')}</span></th><th className={`${th} text-right`}>{t('Final sale {company}', { company: r.target })}<span className={sub}>{t('amount {cur}', { cur: fCur })}</span></th></>}
        </tr></thead>
        <tbody>
          {rowsData.map(x => {
            const qtyBad = !x.eq && !!r.purchase && Math.abs(x.sale - x.purch) > 0.0001;
            const amtBad = !x.eq && !!r.purchase && Math.abs(x.saleAmt - x.purchAmt) > 0.05;
            const finBad = !!r.final?.found && Math.abs(x.sale - x.fin) > 0.0001;
            return (
              <tr key={x.no} className={`border-b border-gray-100 ${qtyBad || amtBad || finBad ? 'bg-red-50' : ''}`}>
                <td className={`${td} font-mono font-semibold`}>{x.no}</td>
                <td className={td}>{x.description}{x.eq && <span className="ml-2 text-[11px] text-emerald-700 font-semibold">✓ {x.eq}</span>}</td>
                <td className={`${td} text-right font-mono`}>{num(x.sale)}</td>
                <td className={`${td} text-right font-mono`}>{num(x.saleAmt, 2)}</td>
                <td className={`${td} text-right font-mono`}>{x.unitCost !== undefined ? num(x.unitCost, 4) : '–'}</td>
                {(() => {
                  const expected = x.unitCost !== undefined ? Math.round(x.unitCost * (1 + markup) * 10000) / 10000 : undefined;
                  const bad = expected !== undefined && x.unitPrice !== undefined && x.unitCost! > 0 && Math.abs(x.unitPrice - expected) > Math.max(0.01, expected * 0.005);
                  return (
                    <td className={`${td} text-right font-mono ${bad ? red : ''}`} title={expected !== undefined ? t('Expected {price} (Unit Cost + {pct} %)', { price: num(expected, 4), pct: num(markup * 100, markup * 100 % 1 ? 1 : 0) }) : undefined}>
                      {x.unitPrice !== undefined ? num(x.unitPrice, 4) : '–'}
                      {bad && <span className="block text-[10px] font-normal">{t('expected {price}', { price: num(expected!, 4) })}</span>}
                    </td>
                  );
                })()}
                {(() => {
                  // % realmente aplicado = Unit Price / Unit Cost − 1, validado contra el recargo de la Intercompany Setup
                  if (x.unitCost === undefined || x.unitPrice === undefined || !(x.unitCost > 0)) return <td className={`${td} text-right`}>–</td>;
                  const expected = Math.round(x.unitCost * (1 + markup) * 10000) / 10000;
                  const bad = Math.abs(x.unitPrice - expected) > Math.max(0.01, expected * 0.005);
                  return (
                    <td className={`${td} text-right font-mono whitespace-nowrap ${bad ? red : 'text-green-700'}`}>
                      {num((x.unitPrice / x.unitCost - 1) * 100, 1)} % {bad ? '✗' : '✓'}
                    </td>
                  );
                })()}
                <td className={`${td} text-right font-mono ${qtyBad ? red : ''}`}>{r.purchase ? num(x.purch) : '–'}</td>
                <td className={`${td} text-right font-mono ${amtBad ? red : ''}`}>{r.purchase ? num(x.purchAmt, 2) : '–'}</td>
                {r.final && <td className={`${td} text-right font-mono ${finBad ? red : ''}`}>{r.final.found ? num(x.fin) : '–'}</td>}
                {r.final && <td className={`${td} text-right font-mono`}>{r.final.found ? num(x.finAmt, 2) : '–'}</td>}
              </tr>
            );
          })}
          <tr className="bg-gray-50 font-semibold">
            <td className={td} colSpan={2}>{t('Total')}</td>
            <td className={td} /><td className={`${td} text-right font-mono`}>{num(sum('saleAmt'), 2)}</td>
            <td className={td} /><td className={td} /><td className={td} />
            <td className={td} /><td className={`${td} text-right font-mono ${r.purchase && Math.abs(sum('saleAmt') - sum('purchAmt')) > 0.05 ? red : ''}`}>{r.purchase ? num(sum('purchAmt'), 2) : '–'}</td>
            {r.final && <><td className={td} /><td className={`${td} text-right font-mono`}>{r.final.found ? num(sum('finAmt'), 2) : '–'}</td></>}
          </tr>
        </tbody>
      </table>
    );
  };

  const RowsTable = ({ list }: { list: Row[] }) => (
    <table className="w-full text-[12px]">
      <thead><tr className="border-b border-gray-200 bg-gray-50">
        <th className={th} /><th className={th}>{t('Source → target')}</th><th className={th}>{t('Sales invoice')}</th><th className={th}>{t('Date')}</th>
        <th className={`${th} text-right`}>{t('Amount')}</th><th className={th}>{t('Purchase invoice')}</th><th className={th}>Vendor Inv. No.</th><th className={th}>{t('Purchase date')}</th>
        <th className={`${th} text-right`}>{t('Purchase amount')}</th><th className={th}>{t('Final sale (drop shipment)')}</th><th className={th}>{t('Final sale date')}</th><th className={th}>{t('Issues')}</th>
      </tr></thead>
      <tbody>
        {list.map(r => {
          const k = rowKey(r), v = validated[k], canValidate = r.issues.length > 0 && !r.corrected?.length;
          return (
            <Fragment key={k}>
              <tr className={`border-b border-gray-100 hover:bg-gray-50 cursor-pointer ${r.issues.length ? '' : ''}`} onClick={() => toggle(k)}>
                <td className={td}>{pending(r) ? <AlertTriangle size={14} className="text-amber-600" /> : <CheckCircle2 size={14} className={r.corrected?.length ? 'text-sky-600' : v && canValidate ? 'text-violet-600' : 'text-emerald-600'} />}</td>
                <td className={`${td} text-gray-600`}>{r.source} → {r.target}</td>
                <td className={`${td} font-mono font-semibold`}>{open[k] ? '▾ ' : '▸ '}{r.invoiceNo}</td>
                <td className={`${td} font-mono`}>{date(r.invoiceDate)}</td>
                <td className={`${td} text-right font-mono`}>{money(r.amount, r.currency)}</td>
                <td className={`${td} font-mono`}>{r.purchase?.no || '–'}</td>
                <td className={`${td} font-mono`}>{r.purchase?.vendorInvoiceNo || '–'}</td>
                <td className={`${td} font-mono`}>{r.purchase ? date(r.purchase.invoiceDate) : '–'}</td>
                <td className={`${td} text-right font-mono`}>{r.purchase ? money(r.purchase.amount, r.purchase.currency) : '–'}</td>
                <td className={td}>{r.final ? (r.final.found ? <span className="font-mono">{r.final.no} <span className="text-gray-500 font-sans">{r.final.customer}</span></span> : <span className="text-gray-400">{r.externalDocNo || '–'}</span>) : <span className="text-gray-300">n/a</span>}</td>
                <td className={`${td} font-mono`}>{r.final?.found && r.final.postingDate ? date(r.final.postingDate) : '–'}</td>
                <td className="py-1.5 px-2 text-[11px] min-w-[240px]">
                  {r.corrected?.length ? <span className="block mb-0.5 text-sky-800 font-semibold">{t('Corrected:')} <span className="font-normal">{r.corrected.map(tx).join(' · ')}</span></span> : null}
                  {canValidate && (
                    <label onClick={e => e.stopPropagation()} className={`flex items-center gap-1.5 mb-0.5 font-semibold cursor-pointer ${v ? 'text-violet-800' : 'text-gray-600'}`}>
                      <input type="checkbox" checked={!!v} disabled={saving === k} onChange={e => setValid(r, e.target.checked)} />
                      {v ? <span>{v.by ? t('Validated by {by} on {date}', { by: v.by, date: date(v.at.substring(0, 10)) }) : t('Validated on {date}', { date: date(v.at.substring(0, 10)) })}</span> : <span>{t('Validate issues')}</span>}
                    </label>
                  )}
                  <span className={r.corrected?.length || v ? 'text-gray-500' : 'text-[#C0392B]'}>{r.issues.map(tx).join(' · ') || <span className="text-emerald-700">{t('Correct')}</span>}</span>
                  {r.priceWarnings?.map((w, i) => <span key={i} className="flex gap-1 mt-0.5 text-amber-700"><AlertTriangle size={12} className="shrink-0 mt-0.5" />{t(w.text, w.params)}</span>)}
                  {r.solution && !v && <span className="block mt-0.5 text-sky-700 font-semibold">{open[k] ? '▾' : '▸'} {t('Proposed solution')}{r.solution.blockers.length ? ` · ${t('{n} to resolve first', { n: r.solution.blockers.length })}` : ''}</span>}
                </td>
              </tr>
              {open[k] && <tr><td /><td colSpan={11} className="py-2 pr-2">{r.solution && !isValidated(r) && <SolutionBox r={r} />}<LinesTable r={r} /></td></tr>}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );

  const groups = useMemo(() => {
    const m = new Map<string, Row[]>();
    for (const r of rows) for (const k of groupKeys(r)) m.set(k, [...(m.get(k) || []), r]);
    return Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, grouping, validated]);

  const total = d?.rows.length || 0, bad = d?.rows.filter(pending).length || 0, fixed = d?.rows.filter(r => r.corrected?.length).length || 0, valid = d?.rows.filter(r => r.issues.length && !r.corrected?.length && isValidated(r)).length || 0;
  return (
    <Section title="Intercompany" source={t('Posted sales invoices to group companies (API v2 salesInvoices + lines) vs the purchase invoice in the other company (purchaseInvoices + lines) and, in drop shipments from CRAZE GmbH to UK / Group AG, the final sale to the customer')}>
      <div className="flex flex-wrap items-end gap-4">
        <CompanySelect value={company} onChange={setCompany} />
        {([[t('From'), from, setFrom], [t('Until'), to, setTo]] as const).map(([label, value, set]) => (
          <label key={label} className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
            {label}
            <input type="date" value={value} onChange={e => set(e.target.value)}
              className="block mt-1 border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-semibold text-gray-900 bg-white normal-case tracking-normal" />
          </label>
        ))}
        <label className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
          {t('Group by')}
          <select value={grouping} onChange={e => setGrouping(e.target.value as Grouping)}
            className="block mt-1 border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-semibold text-gray-900 bg-white normal-case tracking-normal">
            {GROUPINGS.map(g => <option key={g.id} value={g.id}>{t(g.label)}</option>)}
          </select>
        </label>
        <label className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 flex-1 min-w-[200px]">
          {t('Search')}
          <span className="mt-1 flex items-center gap-2 border border-gray-300 rounded-lg px-3 py-1.5 bg-white">
            <Search size={14} className="text-gray-400" />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t('Invoice no., External Doc. No., customer…')} className="w-full text-sm outline-none normal-case tracking-normal font-normal" />
          </span>
        </label>
        <label className="flex items-center gap-2 text-sm font-semibold text-gray-700 pb-2">
          <input type="checkbox" checked={onlyIssues} onChange={e => setOnlyIssues(e.target.checked)} /> {t('Only with issues')}
        </label>
        <button onClick={exportExcel} disabled={state.loading || !d}
          className="flex items-center gap-2 bg-gray-900 text-white text-sm font-semibold px-3 py-2 rounded-lg hover:bg-black disabled:opacity-40">
          <FileDown size={16} /> {t('Export Excel')}
        </button>
        <button onClick={() => setReload(r => ({ n: r.n + 1, force: true }))} disabled={state.loading} title={t('Reload from BC')}
          className="p-2 rounded-lg border border-gray-300 bg-white text-gray-600 hover:text-gray-900 disabled:opacity-40">
          <RefreshCw size={16} className={state.loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {from > to ? <ErrorBox message={t('The From date is after the To date.')} />
        : state.error ? <ErrorBox message={tx(state.error)} />
        : state.loading || !d ? <Loading text={t('Reading sales and purchase invoices of the group companies from Business Central…')} />
        : (
          <>
            {d.warnings.map(w => <p key={w} className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">{tx(w)}</p>)}
            <Grid cols={4}>
              <Kpi label={t('Intercompany invoices')} value={num(total)} sub={t('Sales to group companies in the period')} />
              <Kpi label={t('Correct')} value={num(total - bad)} sub={total ? `${num(((total - bad) / total) * 100, 1)} %${fixed ? ` · ${t('{n} corrected with credit memos / new invoices', { n: num(fixed) })}` : ''}${valid ? ` · ${t('{n} validated by hand', { n: num(valid) })}` : ''}` : ''} />
              <Kpi highlight tone="main" label={t('With issues')} value={num(bad)} sub={t('No purchase, different amount, currency, date or items, or no final sale')} />
              <Kpi label={t('Purchases without sales invoice')} value={num(d.orphanPurchases.length)} sub={t('Purchases from a group company whose Vendor Invoice No. is not one of its sales in the period')} />
            </Grid>
            <div className="rpt-card bg-white rounded-xl border border-gray-200 overflow-x-auto">
              {grouping === 'none' ? <RowsTable list={rows} /> : (
                <div className="p-2 space-y-1">
                  {groups.map(([k, list]) => (
                    <div key={k} className="border border-gray-200 rounded-lg">
                      <button onClick={() => toggle(`g:${k}`)} className="w-full flex items-center gap-2 px-3 py-2 text-left text-sm bg-gray-50 hover:bg-gray-100">
                        {open[`g:${k}`] ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span className="font-semibold text-gray-900">{groupLabel(k)}</span>
                        <span className="ml-auto text-xs text-gray-500">{t('{n} invoices · {m} with issues', { n: list.length, m: list.filter(pending).length })}{list.some(r => r.corrected?.length) ? ` · ${t('{n} corrected', { n: list.filter(r => r.corrected?.length).length })}` : ''}{list.some(r => r.issues.length && !r.corrected?.length && isValidated(r)) ? ` · ${t('{n} validated', { n: list.filter(r => r.issues.length && !r.corrected?.length && isValidated(r)).length })}` : ''}</span>
                      </button>
                      {open[`g:${k}`] && <div className="overflow-x-auto"><RowsTable list={list} /></div>}
                    </div>
                  ))}
                </div>
              )}
              {!rows.length && <p className="text-sm text-gray-500 p-4">{t('No intercompany invoices with these filters.')}</p>}
            </div>
            {d.orphanPurchases.length > 0 && (
              <div className="rpt-card bg-white rounded-xl border border-gray-200 table-scroll">
                <p className="px-4 pt-3 font-bold text-gray-900">{t('Purchases from group companies without a sales invoice in the period')}</p>
                <table className="w-full text-[12px] mt-2">
                  <thead><tr className="border-b border-gray-200 bg-gray-50">
                    <th className={th}>{t('Company (purchase)')}</th><th className={th}>{t('Vendor')}</th><th className={th}>{t('Purchase invoice')}</th><th className={th}>Vendor Invoice No.</th><th className={th}>{t('Date')}</th><th className={`${th} text-right`}>{t('Amount')}</th>
                  </tr></thead>
                  <tbody>
                    {d.orphanPurchases.map(o => (
                      <tr key={`${o.target}|${o.no}`} className="border-b border-gray-100">
                        <td className={td}>{o.target}</td><td className={td}>{o.vendor}</td><td className={`${td} font-mono`}>{o.no}</td>
                        <td className={`${td} font-mono`}>{o.vendorInvoiceNo || '–'}</td><td className={`${td} font-mono`}>{date(o.invoiceDate)}</td>
                        <td className={`${td} text-right font-mono`}>{money(o.amount, o.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="px-4 py-2 text-xs text-gray-500">{t('They may be sales invoices of another period, credit memos or a Vendor Invoice No. that does not match the sales invoice no.')}</p>
              </div>
            )}
            {(d.excludedCredited || []).length > 0 && (
              <p className="text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                <span className="font-semibold">{t('Excluded (zero-amount invoice credited):')} </span>
                {(d.excludedCredited || []).map((x, i) => <span key={`${x.source}|${x.invoiceNo}`}>{i ? ' · ' : ''}{x.invoiceNo} ↔ {t('credit memo {no}', { no: x.creditMemoNo })} ({x.target}, ext. {x.externalDocNo || '–'})</span>)}
              </p>
            )}
            <p className="text-xs text-gray-500">
              {t('Matched by number: the purchase invoice must carry the sales invoice no. as Vendor Invoice No. (an extra trailing dot is accepted). In Craze Entertainment purchases, the GmbH foilbag posted as AA-00049 is accepted. Blank currency = local currency of each company (CRAZE, Iberia and Entertainment EUR, UK GBP, Group AG CHF).')}
              {' '}{t('Date = invoice date (Document Date) of both. Items and quantities by item no. Drop shipment (CRAZE → UK / Group AG): the final sale is searched by no. or by External Document No.; click an invoice to see the line comparison. Credit memos are not compared yet; zero-amount invoices that were credited (credit memo with the same invoice no. or the same External Document No.) are excluded together with their credit memo.')}
            </p>
          </>
        )}
    </Section>
  );
}
