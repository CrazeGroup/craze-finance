'use client';

import React, { Fragment, useEffect, useMemo, useState } from 'react';
import Image from 'next/image';
import { ChevronDown, ChevronRight, Download, FilePlus2, RefreshCw, RotateCcw } from 'lucide-react';
import { useCompany } from '@/contexts/CompanyContext';
import { useLanguage, useT } from '@/contexts/LanguageContext';
import { useSortable } from '@/components/useSortable';
import { makeT } from '../reporting/i18n';
import { ErrorBox, Loading, Section } from '../reporting/ui';
import CostPlusInvoiceDialog from './CostPlusInvoiceDialog';
import { downloadCostPlusXlsx, type XlsRow } from './exportExcel';

// Cálculo cost plus (Craze Iberia SL): 1) gastos del grupo 6 por mes, nóminas (640 + 642) y resto; 2) nómina de cada
// mes repartida en Core / Servicio recurrente / Ventas con un % por mes (editable; por defecto el del año); 3) reparto de
// la factura cost plus a CRAZE GmbH y CRAZE Group AG por su facturación de grupo, con markup. Los campos amarillos se
// guardan para todos (/api/cost-plus PATCH, src/lib/costPlus.ts).

const FIRST_YEAR = 2025;
const COMPANY = 'Craze Iberia SL';
const CONCEPTS = [
  { key: 'core', label: 'Core', desc: 'Development / IT / Product / Management' },
  { key: 'recurring', label: 'Recurring service', desc: 'Operations / Back office / Recurring support' },
  { key: 'sales', label: 'Sales', desc: 'Cross-functional sales team (DE + CH/RoW)' },
] as const;
type Pct3 = [number, number, number];
type Data = { year: number; from: string; to: string; computedAt: string; accounts: [string, string, number[]][]; excludedClosing: string[] };
type Inputs = { payrollPct: Record<string, Pct3>; defaultPct: Pct3 | null; billing: { gmbh: number; ag: number }; markupPct: number; updatedBy?: string; updatedAt?: string };
type Acc = { no: string; name: string; months: number[]; total: number; payroll: boolean };

const isPayroll = (no: string) => no.startsWith('640') || no.startsWith('642');
const MONTHS = Array.from({ length: 12 }, (_, i) => i);
const mk = (m: number) => String(m + 1).padStart(2, '0');
const sum = (a: number[]) => a.reduce((s, v) => s + v, 0);
const r2 = (v: number) => Math.round(v * 100) / 100;
const num = (s: string) => { const v = Number(s.replace(/\s/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.')); return s.trim() === '' || !Number.isFinite(v) ? null : v; };
// Reparte un importe en partes que suman exactamente el total (al céntimo): la última se lleva el redondeo
const split = (total: number, pcts: number[]) => {
  const parts = pcts.map(p => r2((total * p) / 100));
  // Solo si los % suman 100: si no, cada parte es su % (y la página avisa de que no suman 100)
  if (Math.abs(sum(pcts) - 100) < 0.01) parts[parts.length - 1] = r2(total - sum(parts.slice(0, -1)));
  return parts;
};

// value null = campo vacío (aún sin introducir)
function NumInput({ value, onSave, width = 'w-20', title, digits }: { value: number | null; onSave: (v: number) => void; width?: string; title?: string; digits?: number }) {
  const show = (v: number | null) => (v === null ? '' : digits === undefined ? String(v) : v.toFixed(digits));
  const [text, setText] = useState(show(value));
  useEffect(() => { setText(show(value)); }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = () => { const v = num(text); if (v === null) setText(show(value)); else if (v !== value) onSave(v); };
  return (
    <input value={text} title={title} inputMode="decimal" onClick={e => e.stopPropagation()} onChange={e => setText(e.target.value)} onBlur={commit}
      onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setText(show(value)); }}
      className={`${width} text-right font-mono tabular-nums text-xs border border-amber-300 bg-amber-50/60 rounded px-1 py-0.5 focus:outline-none focus:ring-1 focus:ring-amber-500`} />
  );
}

export default function CostPlusPage() {
  const { selectedCompany } = useCompany();
  const { lang } = useLanguage();
  const fmt = useMemo(() => makeT(lang), [lang]);
  const { t, tx, locale } = useT();
  const eur = (v: number) => fmt.eur(v, 2);
  const pct = (v: number, d = 4) => fmt.pct(v, d);
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const [reload, setReload] = useState({ n: 0, force: false });
  const [state, setState] = useState<{ data: Data | null; loading: boolean; error: string | null }>({ data: null, loading: true, error: null });
  const [inputs, setInputs] = useState<Inputs | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [showInvoice, setShowInvoice] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());

  const isIberia = selectedCompany === COMPANY;
  useEffect(() => {
    if (!isIberia) return;
    let cancelled = false;
    setState(s => ({ data: s.data?.year === year ? s.data : null, loading: true, error: null }));
    fetch(`/api/cost-plus?year=${year}${reload.force ? '&force=1' : ''}`, { cache: 'no-store' })
      .then(async res => {
        const d = await res.json();
        if (cancelled) return;
        if (res.ok && !d.error) { setState({ data: d.data, loading: false, error: null }); setInputs(d.inputs); }
        else setState({ data: null, loading: false, error: d.error || `HTTP ${res.status}` });
      })
      .catch(err => !cancelled && setState({ data: null, loading: false, error: err.message }));
    return () => { cancelled = true; };
  }, [year, reload, isIberia]);

  const save = (kind: 'month' | 'default' | 'billing' | 'markup', key: string | undefined, value: unknown) => {
    setInputs(p => {
      if (!p) return p;
      const n: Inputs = { ...p, payrollPct: { ...p.payrollPct }, billing: { ...p.billing } };
      if (kind === 'month') { if (value === null) delete n.payrollPct[key!]; else n.payrollPct[key!] = value as Pct3; }
      else if (kind === 'default') n.defaultPct = value as Pct3;
      else if (kind === 'billing') n.billing = { ...n.billing, [key!]: value as number };
      else n.markupPct = value as number;
      return n;
    });
    setSaveError(null);
    fetch('/api/cost-plus', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year, kind, key, value }) })
      .then(async r => { const d = await r.json(); if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`); setInputs(d.inputs); })
      .catch(e => setSaveError(e.message));
  };

  const data = state.data;
  const accounts: Acc[] = useMemo(() => (data?.accounts || []).map(([no, name, months]) => ({ no, name, months, total: sum(months), payroll: isPayroll(no) })), [data]);
  const { sorted, SortTh } = useSortable(accounts, {
    no: a => a.no, name: a => a.name, total: a => a.total,
    ...Object.fromEntries(MONTHS.map(m => [`m${m}`, (a: Acc) => a.months[m]])),
  } as Record<string, (a: Acc) => string | number>);

  const view = useMemo(() => {
    if (!data || !inputs) return null;
    const payroll = MONTHS.map(m => r2(sum(accounts.filter(a => a.payroll).map(a => a.months[m]))));
    const other = MONTHS.map(m => r2(sum(accounts.filter(a => !a.payroll).map(a => a.months[m]))));
    // Sin % propio ni % por defecto, el mes no se puede repartir (null)
    const pctOf = (m: number): Pct3 | null => inputs.payrollPct[mk(m)] || inputs.defaultPct;
    const concepts = MONTHS.map(m => { const p = pctOf(m); return p ? split(payroll[m], p) : null; });
    // Meses con gasto: hasta el último con algo contabilizado
    const last = MONTHS.reduce((l, m) => (payroll[m] || other[m] ? m : l), -1);
    return { payroll, other, pctOf, concepts, last, months: MONTHS.filter(m => m <= Math.max(last, 0)) };
  }, [data, inputs, accounts]);


  const years = Array.from({ length: thisYear - FIRST_YEAR + 1 }, (_, i) => thisYear - i);
  const monthLabel = (m: number) => fmt.monthCode(`${year}-${mk(m)}`);
  const toggle = (k: string) => setOpen(p => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const th = 'py-2 px-2 text-right text-[11px] font-semibold uppercase tracking-wide text-gray-500 whitespace-nowrap';
  const td = 'py-1.5 px-2 text-right font-mono tabular-nums whitespace-nowrap';
  const money = (v: number) => (Math.abs(v) < 0.005 ? <span className="text-gray-300">–</span> : eur(v));

  // ---------- Bloque 3: factura cost plus ----------
  // Cada mes es una factura: conceptos + resto = base, + markup; cada fila repartida a GmbH / Group AG (al céntimo)
  type InvRow = { key: string; label: string; sub?: string; kind: 'concept' | 'base' | 'markup' | 'total'; amount: number; gmbh: number; ag: number };
  const invoice = useMemo(() => {
    if (!view || !inputs) return null;
    const billTotal = inputs.billing.gmbh + inputs.billing.ag;
    const gmbhPct = billTotal ? (inputs.billing.gmbh / billTotal) * 100 : 0;
    const agPct = billTotal ? 100 - gmbhPct : 0;
    const row = (key: string, label: string, kind: InvRow['kind'], amount: number, sub?: string): InvRow => {
      const [g, a] = split(amount, [gmbhPct, agPct]);
      return { key, label, sub, kind, amount, gmbh: g, ag: a };
    };
    // Mes con nómina y sin % para repartirla: null (se avisa y no se suma)
    const byMonth = view.months.map(m => {
      const c = view.concepts[m];
      if (!c && view.payroll[m]) return null;
      const rows = [
        ...CONCEPTS.map((k, i) => row(k.key, t(k.label), 'concept', c?.[i] || 0, t('Payroll'))),
        row('other', t('Other expenses'), 'concept', view.other[m], t('Group 6 without 640/642/6300')),
      ];
      const sumOf = (k: 'amount' | 'gmbh' | 'ag') => r2(sum(rows.map(r => r[k])));
      const base: InvRow = { key: 'base', label: t('Cost base'), kind: 'base', amount: sumOf('amount'), gmbh: sumOf('gmbh'), ag: sumOf('ag') };
      const markup = row('markup', t('Markup {p}', { p: fmt.pct(inputs.markupPct, 2) }), 'markup', r2((base.amount * inputs.markupPct) / 100));
      const total: InvRow = { key: 'total', label: t('Total to invoice'), kind: 'total', amount: r2(base.amount + markup.amount), gmbh: r2(base.gmbh + markup.gmbh), ag: r2(base.ag + markup.ag) };
      return [...rows, base, markup, total];
    });
    const missing = view.months.filter((_, i) => !byMonth[i]);
    const template = byMonth.find(Boolean) || null;
    // Total del año = suma de las facturas de cada mes
    const yearTotal = template?.map((r, j) => ({ amount: r2(sum(byMonth.map(b => b?.[j].amount || 0))), gmbh: r2(sum(byMonth.map(b => b?.[j].gmbh || 0))), ag: r2(sum(byMonth.map(b => b?.[j].ag || 0))) })) || [];
    return { byMonth, missing, template, yearTotal, gmbhPct, agPct, billTotal };
  }, [view, inputs, t, fmt]);

  // Líneas de las facturas de un mes: en inglés (es un documento para el cliente, no se traduce), sin las filas de
  // base y total; el markup en su propia línea
  const INV_LABEL: Record<string, string> = { core: 'Core', recurring: 'Recurring service', sales: 'Sales', other: 'Other expenses' };
  const linesOf = (m: number) => {
    const i = view?.months.indexOf(m) ?? -1;
    const b = i >= 0 ? invoice?.byMonth[i] : null;
    if (!b || !inputs) return null;
    const desc = (key: string) => `Service Cost Plus ${monthLabel(m)} - ${key === 'markup' ? `Markup ${inputs.markupPct}%` : INV_LABEL[key]}`;
    const pick = (f: 'gmbh' | 'ag') => b.filter(r => r.kind === 'concept' || r.kind === 'markup').map(r => ({ description: desc(r.key), amount: r[f] }));
    return { gmbh: pick('gmbh'), ag: pick('ag') };
  };
  const exportExcel = () => {
    if (!invoice?.template || !view) return;
    const rows: XlsRow[] = [];
    invoice.template.forEach((r, j) => {
      for (const [f, entity] of [['amount', t('Total')], ['gmbh', `CRAZE GmbH · ${pct(invoice.gmbhPct, 2)}`], ['ag', `CRAZE Group AG · ${pct(invoice.agPct, 2)}`]] as const)
        rows.push({ label: r.sub ? `${r.label} (${r.sub})` : r.label, entity, kind: r.kind, main: f === 'amount', values: invoice.byMonth.map(b => (b ? b[j][f] : null)), total: invoice.yearTotal[j][f] });
    });
    void downloadCostPlusXlsx({
      title: `${t('Cost plus invoice split')} ${year} · Craze Iberia SL`,
      subtitle: `${t('Markup')} ${fmt.pct(inputs!.markupPct, 2)} · CRAZE GmbH ${pct(invoice.gmbhPct)} / CRAZE Group AG ${pct(invoice.agPct)}`,
      months: view.months.map(monthLabel), rows, headers: { concept: t('Concept'), entity: t('Entity'), total: t('Total') },
      file: `Cost_plus_Craze_Iberia_${year}.xlsx`,
    });
  };

  const setConceptPct = (m: number, i: number, v: number) => {
    const cur = [...(view!.pctOf(m) || [0, 0, 0])] as Pct3;
    cur[i] = v;
    save('month', mk(m), cur);
  };
  const setDefaultPct = (i: number, v: number) => {
    const cur = [...(inputs!.defaultPct || [0, 0, 0])] as Pct3;
    cur[i] = v;
    save('default', undefined, cur);
  };

  return (
    <div className="rpt-root min-h-screen bg-[#F3F4F7] pb-24">
      <header className="rpt-header sticky top-0 z-20 bg-white border-b border-gray-200">
        <div className="w-full px-4 md:px-8 py-3 flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="flex items-center gap-4 mr-auto">
            <Image src="/logo.png" alt="Craze Group" width={104} height={50} className="object-contain" />
            <div>
              <p className="font-bold text-gray-900 leading-tight">{t('Cost Plus Calculation')}</p>
              <p className="text-xs text-gray-500">
                {data ? `${fmt.date(data.from)} – ${fmt.date(data.to)}` : '…'} · Craze Iberia SL
                {data && <> · {t('calculated {date}', { date: new Date(data.computedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) })}</>}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 hidden sm:inline">{t('Year')}</span>
            <select value={year} onChange={e => { setYear(Number(e.target.value)); setOpen(new Set()); }} className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-semibold bg-white">
              {years.map(y => <option key={y} value={y}>{y}</option>)}
            </select>
            <button onClick={() => setReload(r => ({ n: r.n + 1, force: true }))} disabled={state.loading} title={t('Recalculate from BC')}
              className="p-2 rounded-lg border border-gray-300 bg-white text-gray-600 hover:text-gray-900 disabled:opacity-40">
              <RefreshCw size={16} className={state.loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>
      </header>

      <main className="w-full px-4 md:px-8 pt-6 space-y-10">
        {!isIberia ? <p className="text-sm text-gray-600">{t('Cost Plus Calculation is only available for Craze Iberia SL: select it in the menu.')}</p>
          : state.error ? <ErrorBox message={tx(state.error)} />
          : !data || !view || !inputs ? <Loading text={t('Reading the G/L entries of group 6…')} />
          : (
            <>
              {saveError && <ErrorBox message={t('Could not save: {msg}', { msg: tx(saveError) })} />}

              {/* 1. Gastos mensuales */}
              <Section title={`1. ${t('Monthly expenses')}`} source={t('G/L entries of the group 6 accounts, without year-end closing entries or corporate income tax (6300) · payroll = 640 Salaries and wages + 642 Social security paid by the company · click a row to see its accounts (click a column header to sort them)')}>
                <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr>
                        <SortTh k="name" className={`${th} text-left`}>{t('Expenses / account')}</SortTh>
                        {view.months.map(m => <SortTh key={m} k={`m${m}`} className={th} right>{monthLabel(m)}</SortTh>)}
                        <SortTh k="total" className={th} right>{t('Total')}</SortTh>
                      </tr>
                    </thead>
                    <tbody>
                      {[{ key: 'payroll', label: t('Payroll expenses (640 + 642)'), values: view.payroll, accs: sorted.filter(a => a.payroll) },
                        { key: 'other', label: t('Other expenses'), values: view.other, accs: sorted.filter(a => !a.payroll) }].map(g => (
                        <Fragment key={g.key}>
                          <tr className="border-t border-gray-200 cursor-pointer hover:bg-gray-50 font-semibold" onClick={() => toggle(g.key)}>
                            <td className="py-1.5 px-2 whitespace-nowrap"><span className="inline-flex items-center gap-1">{open.has(g.key) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{g.label}</span> <span className="text-xs font-normal text-gray-500">· {g.accs.length}</span></td>
                            {view.months.map(m => <td key={m} className={td}>{money(g.values[m])}</td>)}
                            <td className={td}>{money(sum(g.values))}</td>
                          </tr>
                          {open.has(g.key) && g.accs.map(a => (
                            <tr key={a.no} className="border-t border-gray-100 text-gray-600 bg-gray-50/50">
                              <td className="py-1 pl-8 pr-2 whitespace-nowrap text-xs"><span className="font-mono">{a.no}</span> {a.name}</td>
                              {view.months.map(m => <td key={m} className={`${td} text-xs`}>{money(a.months[m])}</td>)}
                              <td className={`${td} text-xs`}>{money(a.total)}</td>
                            </tr>
                          ))}
                        </Fragment>
                      ))}
                      <tr className="border-t-2 border-gray-900 font-bold bg-gray-50">
                        <td className="py-2 px-2">{t('Total group 6 without 6300')}</td>
                        {view.months.map(m => <td key={m} className={td}>{money(view.payroll[m] + view.other[m])}</td>)}
                        <td className={td}>{money(sum(view.payroll) + sum(view.other))}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </Section>

              {/* 2. Desglose de nóminas */}
              <Section title={`2. ${t('Payroll split by month')}`} source={t('BC posts the payroll as one entry, so each month is split with the % entered here (yellow, saved for everyone); months without their own % use the default % · the amounts add up to 640 + 642 to the cent')}>
                <div className="flex flex-wrap items-center gap-3 text-xs text-gray-600">
                  <span className="font-semibold uppercase tracking-wide text-gray-500">{t('Default %')}</span>
                  {CONCEPTS.map((c, i) => (
                    <label key={c.key} className="inline-flex items-center gap-1">{t(c.label)} <NumInput value={inputs.defaultPct?.[i] ?? null} onSave={v => setDefaultPct(i, v)} digits={6} width="w-24" /> %</label>
                  ))}
                  {!inputs.defaultPct ? <span className="text-[#C0392B] font-semibold">{t('Enter the default % of the year to split the payroll (it is saved in the app, not in the code)')}</span>
                    : Math.abs(sum(inputs.defaultPct) - 100) > 0.00005 && <span className="text-[#C0392B] font-semibold">{t('The % add up to {p}, not 100', { p: pct(sum(inputs.defaultPct)) })}</span>}
                </div>
                <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr>
                        <th className={`${th} text-left`}>{t('Payroll category')}</th>
                        <th className={`${th} text-left`}>{t('Description')}</th>
                        {view.months.map(m => <th key={m} className={th}>{monthLabel(m)}</th>)}
                        <th className={th}>{t('Total')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {CONCEPTS.map((c, i) => {
                        const tot = sum(view.months.map(m => view.concepts[m]?.[i] || 0));
                        const payTot = sum(view.payroll);
                        return (
                          <tr key={c.key} className="border-t border-gray-200 align-top">
                            <td className="py-1.5 px-2 font-semibold whitespace-nowrap">{t(c.label)}</td>
                            <td className="py-1.5 px-2 text-xs text-gray-500">{t(c.desc)}</td>
                            {view.months.map(m => {
                              const own = !!inputs.payrollPct[mk(m)];
                              return (
                                <td key={m} className={td}>
                                  <div className="text-[#1F5FA8] font-semibold">{view.concepts[m] ? money(view.concepts[m]![i]) : <span className="text-gray-300">–</span>}</div>
                                  <div className="mt-0.5 inline-flex items-center gap-0.5">
                                    <NumInput value={view.pctOf(m)?.[i] ?? null} onSave={v => setConceptPct(m, i, v)} width="w-[5.5rem]" digits={6}
                                      title={own ? t('Own % of this month') : t('Default % (type to give this month its own %)')} />
                                    <span className={`text-[10px] ${own ? 'text-gray-700' : 'text-gray-400'}`}>%</span>
                                  </div>
                                </td>
                              );
                            })}
                            <td className={`${td} font-semibold`}>
                              <div>{money(tot)}</div>
                              <div className="text-[11px] text-gray-500">{payTot ? pct((tot / payTot) * 100) : '–'}</div>
                            </td>
                          </tr>
                        );
                      })}
                      <tr className="border-t-2 border-gray-900 font-bold bg-gray-50 align-top">
                        <td className="py-2 px-2" colSpan={2}>{t('Total payroll')} <span className="text-xs font-normal text-gray-500">· {t('ties to 640 + 642')}</span></td>
                        {view.months.map(m => {
                          const p = sum(view.pctOf(m) || [0]);
                          const own = !!inputs.payrollPct[mk(m)];
                          return (
                            <td key={m} className={td}>
                              <div>{money(view.payroll[m])}</div>
                              <div className={`text-[11px] font-normal inline-flex items-center gap-1 ${Math.abs(p - 100) > 0.00005 ? 'text-[#C0392B] font-semibold' : 'text-gray-500'}`}>
                                {pct(p)}
                                {own && <button onClick={() => save('month', mk(m), null)} title={t('Back to the default %')} className="text-gray-400 hover:text-gray-900"><RotateCcw size={11} /></button>}
                              </div>
                            </td>
                          );
                        })}
                        <td className={td}>{money(sum(view.payroll))}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </Section>

              {/* 3. Reparto factura cost plus */}
              <Section title={`3. ${t('Cost plus invoice split')}`} source={t('Each month: payroll by category + other expenses, plus the markup, split between CRAZE GmbH and CRAZE Group AG by their group billing (yellow, saved per year) · the year total is the sum of the months')}>
                <div className="flex flex-wrap items-center gap-4 text-sm">
                  <label className="inline-flex items-center gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">{t('Markup %')}</span>
                    <NumInput value={inputs.markupPct} onSave={v => save('markup', undefined, v)} width="w-16" /> %
                  </label>
                  {invoice?.template && (
                    <>
                      <button onClick={exportExcel} className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-sm text-gray-700 hover:text-gray-900"><Download size={14} /> Excel</button>
                      <button onClick={() => setShowInvoice(true)} className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#C8186C] text-white text-sm font-semibold hover:opacity-90"><FilePlus2 size={14} /> {t('Create invoice')}</button>
                    </>
                  )}
                  {inputs.updatedAt && <span className="text-xs text-gray-400">{t('last change {date} by {user}', { date: new Date(inputs.updatedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }), user: inputs.updatedBy || '–' })}</span>}
                </div>

                {invoice && (
                  <>
                    <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto xl:w-1/2">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <th className={`${th} text-left`}>{t('Group entity / market')}</th>
                            <th className={`${th} text-left`}>{t('Tax regime / VAT')}</th>
                            <th className={th}>{t('Group billing (€)')}</th>
                            <th className={th}>{t('% split (benefit)')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {([['gmbh', 'CRAZE GmbH (DE)', t('EU B2B – reverse charge (Form 349)'), invoice.gmbhPct], ['ag', 'CRAZE Group AG (CH / RoW)', t('Non-EU – Art. 69 LIVA (no VAT)'), invoice.agPct]] as const).map(([k, name, regime, p]) => (
                            <tr key={k} className="border-t border-gray-200">
                              <td className="py-1.5 px-2 font-semibold whitespace-nowrap">{name}</td>
                              <td className="py-1.5 px-2 text-xs text-gray-600">{regime}</td>
                              <td className={td}><NumInput value={inputs.billing[k]} onSave={v => save('billing', k, v)} width="w-28" digits={0} /></td>
                              <td className={td}>{pct(p)}</td>
                            </tr>
                          ))}
                          <tr className="border-t-2 border-gray-900 font-bold bg-gray-50">
                            <td className="py-2 px-2">{t('Total group sales')}</td>
                            <td className="py-2 px-2 text-xs font-normal text-gray-600">{t('OECD benefit split base')}</td>
                            <td className={td}>{fmt.eur(invoice.billTotal)}</td>
                            <td className={td}>{pct(invoice.billTotal ? 100 : 0)}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>

                    {invoice.missing.length > 0 && <ErrorBox message={t('Enter the payroll split % (default or own) for: {months}', { months: invoice.missing.map(monthLabel).join(', ') })} />}
                    {invoice.template && (
                      <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                        <table className="w-full text-sm">
                          <thead className="bg-gray-50 border-b border-gray-200">
                            <tr>
                              <th className={`${th} text-left`}>{t('Concept')}</th>
                              {view.months.map(m => <th key={m} className={th}>{monthLabel(m)}</th>)}
                              <th className={th}>{t('Total')}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {invoice.template.map((r, j) => {
                              const strong = r.kind === 'base' || r.kind === 'total';
                              const cell = (v: number, extra = '') => <td className={`${td} ${extra}`}>{r.kind === 'total' ? eur(v) : money(v)}</td>;
                              const lines: [string, string, 'amount' | 'gmbh' | 'ag'][] = [
                                ['amount', '', 'amount'],
                                ['gmbh', `CRAZE GmbH · ${pct(invoice.gmbhPct, 2)}`, 'gmbh'],
                                ['ag', `CRAZE Group AG · ${pct(invoice.agPct, 2)}`, 'ag'],
                              ];
                              return (
                                <Fragment key={r.key}>
                                  {lines.map(([k, entity, f]) => {
                                    const main = k === 'amount';
                                    const bg = r.kind === 'total' ? 'bg-[#FCE8F1]' : r.kind === 'base' ? 'bg-gray-50' : '';
                                    const top = !main ? 'border-t border-gray-100' : r.kind === 'total' ? 'border-t-2 border-gray-900' : r.kind === 'base' ? 'border-t-2 border-gray-300' : 'border-t border-gray-200';
                                    const tone = main ? (strong ? 'font-bold' : 'font-semibold') : `text-xs ${r.kind === 'total' ? 'text-[#C8186C] font-semibold' : 'text-gray-600'}`;
                                    return (
                                      <tr key={k} className={`${top} ${bg}`}>
                                        <td className={`py-1 whitespace-nowrap ${main ? 'px-2' : 'pl-8 pr-2'} ${tone}`}>
                                          {main ? <>{r.label}{r.sub && <span className="text-xs font-normal text-gray-500"> · {r.sub}</span>}</> : entity}
                                        </td>
                                        {view.months.map((m, i) => {
                                          const b = invoice.byMonth[i];
                                          return b ? <Fragment key={m}>{cell(b[j][f], tone)}</Fragment>
                                            : <td key={m} className={`${td} text-gray-300`} title={t('Enter the payroll split % (default or own) for: {months}', { months: monthLabel(m) })}>–</td>;
                                        })}
                                        {cell(invoice.yearTotal[j][f], `${tone} bg-gray-50/60`)}
                                      </tr>
                                    );
                                  })}
                                </Fragment>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </Section>
            </>
          )}
      </main>
      {showInvoice && view && invoice && (
        <CostPlusInvoiceDialog year={year} eur={eur} onClose={() => setShowInvoice(false)} linesOf={linesOf}
          months={view.months.map((m, i) => ({ m, label: monthLabel(m), ok: !!invoice.byMonth[i] }))}
          defaultMonth={[...view.months].reverse().find((m, k) => !!invoice.byMonth[view.months.length - 1 - k]) ?? view.months[view.months.length - 1]} />
      )}
    </div>
  );
}
