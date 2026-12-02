'use client';

import React, { Fragment, useEffect, useMemo, useState } from 'react';
import Image from 'next/image';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { useCompany } from '@/contexts/CompanyContext';
import { useLanguage, useT } from '@/contexts/LanguageContext';
import { makeT } from '../reporting/i18n';
import { ErrorBox, Grid, Kpi, Loading, Section } from '../reporting/ui';

// KAM Commissions (CRAZE GmbH): la tabla dinámica de "Documents LM Components" por Salesperson Name → Customer Group,
// con todas las provisiones de BC, los % de Conditions de cada grupo y el % efectivo de Provision HHRR, más los datos
// que se tocan a mano para calcular el bonus real: gasto adicional (por grupo) y % de comisión real (por comercial, o
// por grupo si es distinto). Bonus real = (Turnover Net of Provision Sales − gasto adicional) × % real.
// Datos de /api/kam-commissions (src/lib/kamCommissions.ts).

const FIRST_YEAR = 2024;
const COLS = ['amount', 'skonto', 'partner', 'conditions', 'bonus', 'totalSales', 'turnover', 'hhrr', 'netTurnover', 'royalties', 'marketing'] as const;
type ColKey = typeof COLS[number];
const LABELS: Record<ColKey, string> = {
  amount: 'Amount (LCY)', skonto: 'Provision Skonto', partner: 'Provision Accounting Partner', conditions: 'Provision Conditions',
  bonus: 'Provision Bonus', totalSales: 'Total Provision Sales', turnover: 'Turnover Net of Provision Sales', hhrr: 'Provision HHRR',
  netTurnover: 'Net Turnover', royalties: 'Provision Royalties', marketing: 'Provision Marketing',
};
// Columna → % de Conditions_CRZ
const COND: Partial<Record<ColKey, (c: Condition) => number>> = {
  skonto: c => c.skonto, partner: c => c.partner, conditions: c => c.conditions, bonus: c => c.bonus, marketing: c => c.marketing,
  totalSales: c => c.skonto + c.partner + c.conditions + c.bonus,
};
type Condition = { from: string; to: string; partnerCode: string; skonto: number; partner: number; conditions: number; bonus: number; marketing: number };
type Data = { year: number; from: string; to: string; computedAt: string; groups: Record<string, string>; conditions: Record<string, Condition[]>; rows: (string | number)[][] };
type Inputs = { rate: Record<string, number>; rateG: Record<string, number>; extra: Record<string, number>; excluded: string[]; updatedBy?: string; updatedAt?: string };
type Agg = Record<ColKey, number> & { extra: number; real: number; lines: number };
type Grp = { code: string; a: Agg; rate: number; ownRate: boolean };
type Sp = { name: string; a: Agg; groups: Grp[]; rate: number | null; provPct: number | null; excluded: boolean };

const zero = (): Agg => ({ ...Object.fromEntries(COLS.map(k => [k, 0])), extra: 0, real: 0, lines: 0 }) as Agg;
const addTo = (t: Agg, a: Agg) => { for (const k of COLS) t[k] += a[k]; t.extra += a.extra; t.real += a.real; t.lines += a.lines; };
const base = (a: Agg) => a.turnover - a.extra;
const hhrrPct = (a: Agg) => (a.turnover ? (a.hhrr / a.turnover) * 100 : null);
const num = (s: string) => { const v = Number(s.replace(/\s/g, '').replace(',', '.')); return s.trim() === '' || !Number.isFinite(v) ? null : v; };

// Campo numérico que guarda al salir (o con Enter); vacío = borrar
function NumInput({ value, placeholder, onSave, width = 'w-20', title }: { value: number | undefined; placeholder?: string; onSave: (v: number | null) => void; width?: string; title?: string }) {
  const [text, setText] = useState(value === undefined ? '' : String(value));
  useEffect(() => { setText(value === undefined ? '' : String(value)); }, [value]);
  const commit = () => { const v = num(text); if (v !== (value ?? null)) onSave(v); };
  return (
    <input value={text} placeholder={placeholder} title={title} inputMode="decimal"
      onClick={e => e.stopPropagation()} onChange={e => setText(e.target.value)} onBlur={commit}
      onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { setText(value === undefined ? '' : String(value)); } }}
      className={`${width} text-right font-mono tabular-nums text-sm border border-amber-300 bg-amber-50/60 rounded px-1.5 py-0.5 placeholder:text-gray-400 focus:outline-none focus:ring-1 focus:ring-amber-500`} />
  );
}

export default function KamCommissionsPage() {
  const { selectedCompany } = useCompany();
  const { lang } = useLanguage();
  const fmt = useMemo(() => makeT(lang), [lang]);
  const { eur, pct } = fmt;
  const { t, tx, locale } = useT();
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const [reload, setReload] = useState({ n: 0, force: false });
  const [state, setState] = useState<{ data: Data | null; loading: boolean; error: string | null }>({ data: null, loading: true, error: null });
  const [inputs, setInputs] = useState<Inputs>({ rate: {}, rateG: {}, extra: {}, excluded: [] });
  const [saveError, setSaveError] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());

  const isGmbh = selectedCompany === 'CRAZE';
  useEffect(() => {
    if (!isGmbh) return;
    let cancelled = false;
    setState(s => ({ data: s.data?.year === year ? s.data : null, loading: true, error: null }));
    fetch(`/api/kam-commissions?year=${year}${reload.force ? '&force=1' : ''}`, { cache: 'no-store' })
      .then(async res => {
        const d = await res.json();
        if (cancelled) return;
        if (res.ok && !d.error) { setState({ data: d.data, loading: false, error: null }); setInputs(d.inputs); }
        else setState({ data: null, loading: false, error: d.error || `HTTP ${res.status}` });
      })
      .catch(err => !cancelled && setState({ data: null, loading: false, error: err.message }));
    return () => { cancelled = true; };
  }, [year, reload, isGmbh]);

  const save = (kind: 'rate' | 'rateG' | 'extra' | 'excluded', key: string, value: number | boolean | null) => {
    // Al momento en pantalla; el servidor devuelve lo guardado (con lo que otros hayan tocado)
    setInputs(p => {
      const n: Inputs = { ...p, rate: { ...p.rate }, rateG: { ...p.rateG }, extra: { ...p.extra }, excluded: [...p.excluded] };
      if (kind === 'excluded') n.excluded = value ? [...new Set([...n.excluded, key])] : n.excluded.filter(x => x !== key);
      else if (value === null) delete n[kind][key]; else n[kind][key] = value as number;
      return n;
    });
    setSaveError(null);
    fetch('/api/kam-commissions', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year, kind, key, value }) })
      .then(async r => { const d = await r.json(); if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`); setInputs(d.inputs); })
      .catch(e => setSaveError(e.message));
  };

  const data = state.data;
  const view = useMemo(() => {
    if (!data) return null;
    const sps = new Map<string, Map<string, Agg>>();
    for (const r of data.rows) {
      const sp = String(r[0]), g = String(r[1]);
      if (!sps.has(sp)) sps.set(sp, new Map());
      const a = zero();
      a.lines = Number(r[2]) || 0;
      COLS.forEach((k, i) => { a[k] = Number(r[3 + i]) || 0; });
      const m = sps.get(sp)!;
      if (m.has(g)) addTo(m.get(g)!, a); else m.set(g, a);
    }
    const total = zero();
    const out: Sp[] = [...sps.entries()].map(([name, gm]) => {
      const spa = zero();
      for (const a of gm.values()) addTo(spa, a);
      const provPct = hhrrPct(spa);
      const spRate = inputs.rate[name] ?? null;
      const groups: Grp[] = [...gm.entries()].map(([code, a]) => {
        const own = inputs.rateG[`${name}|${code}`];
        // Sin % real: el de la provisión (bonus real = provisión mientras no se toque)
        const rate = own ?? spRate ?? hhrrPct(a) ?? provPct ?? 0;
        a.extra = inputs.extra[`${name}|${code}`] || 0;
        a.real = (base(a) * rate) / 100;
        return { code, a, rate, ownRate: own !== undefined };
      });
      spa.extra = groups.reduce((s, g) => s + g.a.extra, 0);
      spa.real = groups.reduce((s, g) => s + g.a.real, 0);
      const excluded = inputs.excluded.includes(name);
      if (!excluded) addTo(total, spa);
      return { name, a: spa, groups, rate: spRate, provPct, excluded };
    });
    return { sps: out, total };
  }, [data, inputs]);

  // Orden por columna (comerciales y, dentro, sus grupos)
  type SortKey = 'name' | ColKey | 'extra' | 'base' | 'rate' | 'real' | 'diff';
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 } | null>(null);
  const sortBy = (key: SortKey) => setSort(p => {
    const first: 1 | -1 = key === 'name' ? 1 : -1;
    if (p?.key !== key) return { key, dir: first };
    return p.dir === first ? { key, dir: (first * -1) as 1 | -1 } : null;
  });
  const val = (a: Agg, name: string, rate: number | null, key: SortKey): number | string => {
    switch (key) {
      case 'name': return name;
      case 'extra': return a.extra;
      case 'base': return base(a);
      case 'rate': return rate ?? -Infinity;
      case 'real': return a.real;
      case 'diff': return a.real - a.hhrr;
      default: return a[key];
    }
  };
  const sorted = <T,>(list: T[], get: (x: T) => { a: Agg; name: string; rate: number | null }, dflt: (x: T, y: T) => number) => {
    if (!sort) return [...list].sort(dflt);
    return [...list].sort((x, y) => {
      const gx = get(x), gy = get(y);
      const vx = val(gx.a, gx.name, gx.rate, sort.key), vy = val(gy.a, gy.name, gy.rate, sort.key);
      if (typeof vx === 'string' || typeof vy === 'string') return String(vx).localeCompare(String(vy), undefined, { numeric: true }) * sort.dir;
      return (vx === vy ? 0 : vx < vy ? -1 : 1) * sort.dir;
    });
  };

  const th = 'py-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 text-right align-bottom';
  const td = 'py-1.5 px-2 text-right font-mono tabular-nums whitespace-nowrap align-top';
  const sh = (key: SortKey, label: React.ReactNode, cls = '') => (
    <th key={key} className={`${th.replace(key === 'name' ? 'text-right' : '¬', 'text-left')} ${cls}`}>
      <button onClick={() => sortBy(key)} title={t('Sort')} className={`inline-flex items-end gap-1 uppercase tracking-wider hover:text-gray-900 ${key === 'name' ? '' : 'flex-row-reverse text-right'} ${sort?.key === key ? 'text-gray-900' : ''}`}>
        <span className="max-w-[110px] leading-tight">{label}</span>
        {sort?.key === key ? (sort.dir === 1 ? <ArrowUp size={12} className="shrink-0" /> : <ArrowDown size={12} className="shrink-0" />) : <ArrowUpDown size={12} className="opacity-30 shrink-0" />}
      </button>
    </th>
  );

  // % pequeño bajo el importe: en un grupo, el de Conditions; en comercial/total, el efectivo
  const condText = (code: string, k: ColKey): { text: string; title: string } | null => {
    const get = COND[k];
    const list = data?.conditions[code];
    if (!get || !list?.length) return null;
    const vals = [...new Set(list.map(c => Math.round(get(c) * 1000) / 1000))];
    const text = vals.length === 1 ? pct(vals[0], 2) : vals.map(v => pct(v, 2)).join(' / ');
    const title = list.map(c => `${fmt.date(c.from)} – ${c.to < '1900' ? '…' : fmt.date(c.to)}: ${pct(get(c), 3)}${k === 'partner' && c.partnerCode ? ` (${c.partnerCode})` : ''}`).join('\n');
    return { text, title: `${t('Conditions of the Customer Group')}\n${title}` };
  };
  const effPct = (a: Agg, k: ColKey) => {
    if (k === 'amount' || k === 'turnover' || k === 'netTurnover') return null;
    const b = k === 'hhrr' ? a.turnover : a.amount;
    return b ? (a[k] / b) * 100 : null;
  };
  const cell = (a: Agg, k: ColKey, group?: string) => {
    const cond = group !== undefined && k !== 'hhrr' ? condText(group, k) : null;
    const eff = effPct(a, k);
    return (
      <td key={k} className={`${td} ${k === 'amount' || k === 'turnover' || k === 'hhrr' ? 'font-semibold' : ''}`}>
        <div>{eur(a[k])}</div>
        {cond ? (
          <div className="text-[11px]" title={cond.title}>
            {eff !== null && a[k] !== 0 && !cond.text.includes('/') && Math.abs(eff - (COND[k]!(data!.conditions[group!][0]))) > 0.05
              && <span className="text-gray-400" title={t('Effective %: provision ÷ Amount (LCY)')}>{pct(eff, 2)} · </span>}
            <span className="text-[#1F5FA8]">{cond.text}</span>
          </div>
        )
          : eff !== null && a[k] ? <div className="text-[11px] text-gray-400" title={k === 'hhrr' ? t('Effective %: Provision HHRR ÷ Turnover Net of Provision Sales') : t('Effective %: provision ÷ Amount (LCY)')}>{pct(eff, 2)}</div> : null}
      </td>
    );
  };
  const diffCell = (a: Agg) => {
    const d = a.real - a.hhrr;
    return <td className={`${td} font-semibold ${Math.abs(d) < 0.005 ? 'text-gray-400' : d > 0 ? 'text-[#C0392B]' : 'text-[#2E7D4F]'}`} title={t('Real bonus − Provision HHRR (positive = the provision falls short)')}>{Math.abs(d) < 0.005 ? '–' : `${d > 0 ? '+' : ''}${eur(d)}`}</td>;
  };

  const years = Array.from({ length: thisYear - FIRST_YEAR + 1 }, (_, i) => thisYear - i);
  const toggle = (k: string) => setOpen(p => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const groupName = (code: string) => data?.groups[code] || '';

  return (
    <div className="rpt-root min-h-screen bg-[#F3F4F7] pb-24">
      <header className="rpt-header sticky top-0 z-20 bg-white border-b border-gray-200">
        <div className="w-full px-4 md:px-8 py-3 flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="flex items-center gap-4 mr-auto">
            <Image src="/logo.png" alt="Craze Group" width={104} height={50} className="object-contain" />
            <div>
              <p className="font-bold text-gray-900 leading-tight">{t('KAM Commissions')}</p>
              <p className="text-xs text-gray-500">
                {data ? `${fmt.date(data.from)} – ${fmt.date(data.to)}` : '…'} · CRAZE GmbH
                {data && <> · {t('calculated {date}', { date: new Date(data.computedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) })}</>}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {view && <button onClick={() => setOpen(open.size ? new Set() : new Set(view.sps.map(s => s.name)))} className="text-xs text-gray-500 underline hover:text-gray-900">{open.size ? t('Collapse all') : t('Expand all')}</button>}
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

      <main className="w-full px-4 md:px-8 pt-6 space-y-8">
        {!isGmbh ? <p className="text-sm text-gray-600">{t('KAM Commissions is only available for CRAZE GmbH: select it in the menu.')}</p>
          : state.error ? <ErrorBox message={tx(state.error)} />
          : !data || !view ? <Loading text={t('Reading Documents LM Components (the first time it can take a couple of minutes)…')} />
          : (
            <>
              <Section title={`${t('KAM Commissions')} ${data.year}`} source={t('Sales invoices and credit memos (Documents LM Components, without Main Item lines) · conditions from Conditions by Customer Group')}>
                <Grid cols={5}>
                  <Kpi label={t('Amount (LCY)')} value={eur(view.total.amount)} />
                  <Kpi label={t('Turnover Net of Provision Sales')} value={eur(view.total.turnover)} sub={view.total.amount ? pct((view.total.turnover / view.total.amount) * 100) : undefined} />
                  <Kpi label={t('Provision HHRR')} value={eur(view.total.hhrr)} sub={hhrrPct(view.total) !== null ? `${pct(hhrrPct(view.total)!, 2)} ${t('of turnover')}` : undefined} />
                  <Kpi label={t('Real bonus')} value={eur(view.total.real)} tone="main" highlight
                    sub={view.total.extra ? t('additional expense {v}', { v: eur(view.total.extra) }) : undefined} />
                  <Kpi label={t('Real bonus − provision')} value={`${view.total.real - view.total.hhrr > 0 ? '+' : ''}${eur(view.total.real - view.total.hhrr)}`}
                    sub={t('positive = the provision falls short')} />
                </Grid>
              </Section>

              <Section title={t('By Salesperson')} source={t('Click a salesperson to see their Customer Groups · the % under each provision is the Customer Group condition (blue) or the effective % (grey) · yellow fields are entered by hand and saved for everyone')}>
                {saveError && <ErrorBox message={t('Could not save: {msg}', { msg: tx(saveError) })} />}
                <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr>
                        {sh('name', t('Salesperson / Customer Group'))}
                        {COLS.map(k => sh(k, t(LABELS[k])))}
                        {sh('extra', t('Additional expense'), 'bg-amber-50')}
                        {sh('base', t('Bonus base'), 'bg-amber-50')}
                        {sh('rate', t('Real commission %'), 'bg-amber-50')}
                        {sh('real', t('Real bonus'), 'bg-amber-50')}
                        {sh('diff', t('Real bonus − Provision HHRR'), 'bg-amber-50')}
                      </tr>
                    </thead>
                    <tbody>
                      {sorted(view.sps, s => ({ a: s.a, name: s.name, rate: s.rate ?? s.provPct }), (x, y) => Number(x.excluded) - Number(y.excluded) || y.a.amount - x.a.amount).map(s => {
                        const isOpen = open.has(s.name);
                        return (
                          <Fragment key={s.name || '—'}>
                            <tr className={`border-t border-gray-200 cursor-pointer hover:bg-gray-50 ${isOpen ? 'bg-gray-50' : ''} ${s.excluded ? 'opacity-45' : ''}`} onClick={() => toggle(s.name)}>
                              <td className="py-1.5 px-2 whitespace-nowrap align-top">
                                <span className="inline-flex items-center gap-1 font-semibold text-gray-900">{isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{s.name || t('(no salesperson)')}</span>
                                <span className="text-xs text-gray-500"> · {s.groups.length}</span>
                                <label className="ml-2 inline-flex items-center gap-1 text-[11px] text-gray-500" onClick={e => e.stopPropagation()} title={t('Untick to leave this salesperson out of the totals')}>
                                  <input type="checkbox" checked={!s.excluded} onChange={e => save('excluded', s.name, !e.target.checked)} /> {t('in total')}
                                </label>
                              </td>
                              {COLS.map(k => cell(s.a, k))}
                              <td className={`${td} bg-amber-50/40`}>{s.a.extra ? eur(s.a.extra) : <span className="text-gray-300">–</span>}</td>
                              <td className={`${td} bg-amber-50/40`}>{eur(base(s.a))}</td>
                              <td className={`${td} bg-amber-50/40`}>
                                <NumInput value={inputs.rate[s.name]} placeholder={s.provPct !== null ? fmt.num(s.provPct, 2) : ''}
                                  title={t('Real commission % of the contract (empty = the provision %, {p})', { p: s.provPct !== null ? pct(s.provPct, 2) : '–' })}
                                  onSave={v => save('rate', s.name, v)} width="w-16" />
                              </td>
                              <td className={`${td} bg-amber-50/40 font-semibold`}>{eur(s.a.real)}</td>
                              {diffCell(s.a)}
                            </tr>
                            {isOpen && sorted(s.groups, g => ({ a: g.a, name: g.code, rate: g.rate }), (x, y) => y.a.amount - x.a.amount).map(g => {
                              const k = `${s.name}|${g.code}`;
                              return (
                                <tr key={k} className={`border-t border-gray-100 bg-gray-50/50 ${s.excluded ? 'opacity-45' : ''}`}>
                                  <td className="py-1.5 px-2 pl-8 whitespace-nowrap align-top max-w-[300px] truncate">
                                    <span className="font-mono text-xs text-gray-500">{g.code || t('(no group)')}</span> <span className="text-gray-800">{groupName(g.code)}</span>
                                    {!data.conditions[g.code]?.length && g.code && <span className="ml-1 text-[10px] text-gray-400">{t('no conditions in {year}', { year: data.year })}</span>}
                                  </td>
                                  {COLS.map(c => cell(g.a, c, g.code))}
                                  <td className={`${td} bg-amber-50/40`}><NumInput value={inputs.extra[k]} placeholder="0" title={t('Additional expense of this Customer Group (€), subtracted from the bonus base')} onSave={v => save('extra', k, v)} width="w-24" /></td>
                                  <td className={`${td} bg-amber-50/40`}>{eur(base(g.a))}</td>
                                  <td className={`${td} bg-amber-50/40`}>
                                    <NumInput value={inputs.rateG[k]} placeholder={fmt.num(g.ownRate ? g.rate : (s.rate ?? s.provPct ?? 0), 2)}
                                      title={t("Only if this Customer Group has another % (empty = the salesperson's)")} onSave={v => save('rateG', k, v)} width="w-16" />
                                  </td>
                                  <td className={`${td} bg-amber-50/40`}>{eur(g.a.real)}</td>
                                  {diffCell(g.a)}
                                </tr>
                              );
                            })}
                          </Fragment>
                        );
                      })}
                      <tr className="border-t-2 border-gray-900 font-semibold">
                        <td className="py-2 px-2">Total{inputs.excluded.length ? <span className="text-xs font-normal text-gray-500"> · {t('{n} excluded', { n: inputs.excluded.length })}</span> : null}</td>
                        {COLS.map(k => cell(view.total, k))}
                        <td className={td}>{view.total.extra ? eur(view.total.extra) : '–'}</td>
                        <td className={td}>{eur(base(view.total))}</td>
                        <td className={td}>{view.total.turnover - view.total.extra ? pct((view.total.real / base(view.total)) * 100, 2) : '–'}</td>
                        <td className={td}>{eur(view.total.real)}</td>
                        {diffCell(view.total)}
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p className="text-xs text-gray-500">
                  {t('Bonus base = Turnover Net of Provision Sales − additional expense. Real bonus = bonus base × real commission % (while it is empty, the Provision HHRR %, so the difference is 0).')}
                  {' '}{t('Provision HHRR is what BC provisions for the KAM; its % is not published in BC, so the effective one is shown (Provision HHRR ÷ Turnover Net of Provision Sales).')}
                  {inputs.updatedAt && <> {t('Last change by {user} on {date}.', { user: inputs.updatedBy || '—', date: new Date(inputs.updatedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) })}</>}
                </p>
              </Section>
            </>
          )}
      </main>
    </div>
  );
}
