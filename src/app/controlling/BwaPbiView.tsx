'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileDown, RefreshCw } from 'lucide-react';
import * as XLSX from 'xlsx';
import type { Fmt } from '../reporting/i18n';
import { ErrorBox, Loading, Section } from '../reporting/ui';
import BwaAccountDrill, { type DrillSpec } from './BwaAccountDrill';
import BwaResultBridge, { type Bridge, type BridgeItem } from './BwaResultBridge';
import { useT } from '@/contexts/LanguageContext';

// Controlling · BWA (Power BI): las páginas del Power BI "BWA" (Annual, Monthly, Annual - Detail, Exchg_Cur) leídas de
// BC en vivo. Filas = líneas BWA, desplegables por nivel (cuenta de mapeo); columnas según la página.
type Line = { code: string; description: string; formula: string[] | null; highlight: 'high' | 'med' | null };
type Account = { account: string; bwa: string; level: string; description: string };
type Data = {
  year: number; rates: { GBP: number | null; CHF: number | null };
  currencies: { code: string; description: string; rate: number; date: string }[];
  lines: Line[]; accounts: Account[]; no2?: Record<string, string>; companies: string[]; cells: [string, number, string, string, number][];
};

const INTERCO = 'CRAZE Intercompany';
const CONSOL = 'CRAZE Consolidated';
const SALES = 'SALES REVENUES';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PAGES = [
  { id: 'datev', label: 'Annual vs DATEV' },
  { id: 'annual', label: 'Annual' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'fx', label: 'Exchange Rates' },
] as const;
type Page = typeof PAGES[number]['id'];
// Nombre de una línea BWA con su número de BWA group: "1020 - SALES REVENUES"
// Monthly: líneas con una fila de % por mes sobre Sales Revenues (1020) o Net Turnover (1051)
const MONTHLY_PCT_LINES = ['1080', '1300', '1302', '1380'];
const PCT_BASES = [{ code: '1020', label: '1020 - Sales Revenues' }, { code: '1051', label: '1051 - Net Turnover' }];
const lineName = (l: { code: string; description: string }) => `${l.code} - ${l.description}`;
const th = 'py-2 px-2 text-[10px] font-semibold uppercase tracking-wider whitespace-nowrap text-right';
const td = 'py-1.5 px-2 whitespace-nowrap tabular-nums text-right';
const ym = (y: number, m: number) => `${y}-${String(m).padStart(2, '0')}`;

export default function BwaPbiView({ fmt }: { fmt: Fmt }) {
  const { t, tx } = useT();
  const { num, date } = fmt;
  // Nombre del mes dentro de una frase ("marzo" / "March") y con mayúscula inicial
  const monthIn = (m: number) => fmt.monthOnly(`2000-${String(m).padStart(2, '0')}`);
  const now = new Date();
  const [page, setPage] = useState<Page>('datev');
  const [year, setYear] = useState(now.getFullYear());
  // Hasta mes (acumulado del año): por defecto el último mes cerrado
  const [toMonth, setToMonth] = useState(now.getMonth() === 0 ? 12 : now.getMonth());
  const [company, setCompany] = useState(CONSOL);
  const [pctBase, setPctBase] = useState('1020');
  const [headH, setHeadH] = useState(0);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [reload, setReload] = useState({ n: 0, force: false });
  const [state, setState] = useState<{ data: Data | null; loading: boolean; error: string | null }>({ data: null, loading: true, error: null });

  useEffect(() => {
    let cancelled = false;
    setState({ data: null, loading: true, error: null });
    fetch(`/api/controlling/bwa-pbi?year=${year}${reload.force ? '&force=1' : ''}`, { cache: 'no-store' })
      .then(async res => {
        const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        if (!cancelled) setState(res.ok && !data.error ? { data, loading: false, error: null } : { data: null, loading: false, error: data.error || `HTTP ${res.status}` });
      })
      .catch(err => !cancelled && setState({ data: null, loading: false, error: err.message }));
    return () => { cancelled = true; };
  }, [year, reload]);

  const d = state.data;

  // Índice: columna (sociedad / Intercompany / Consolidated) → cuenta → mes → importe
  const index = useMemo(() => {
    const idx = new Map<string, Map<string, Map<string, number>>>();
    const put = (col: string, acc: string, m: string, v: number) => {
      const byAcc = idx.get(col) || new Map(); idx.set(col, byAcc);
      const byMonth = byAcc.get(acc) || new Map(); byAcc.set(acc, byMonth);
      byMonth.set(m, (byMonth.get(m) || 0) + v);
    };
    for (const [c, el, acc, m, v] of d?.cells || []) {
      put(c, acc, m, v);
      put(el ? INTERCO : CONSOL, acc, m, v);
    }
    return idx;
  }, [d]);

  const accountsOf = useMemo(() => {
    const map = new Map<string, Account[]>();
    for (const a of d?.accounts || []) map.set(a.bwa, [...(map.get(a.bwa) || []), a]);
    return map;
  }, [d]);
  const lineAccounts = (l: Line) => (l.formula || [l.code]).flatMap(c => accountsOf.get(c) || []);

  const sum = (col: string, accs: Account[], months: string[]) => {
    const byAcc = index.get(col);
    if (!byAcc) return 0;
    let s = 0;
    for (const a of accs) { const bm = byAcc.get(a.account); if (bm) for (const m of months) s += bm.get(m) || 0; }
    return s;
  };
  const ytd = (y: number) => Array.from({ length: toMonth }, (_, i) => ym(y, i + 1));
  const salesLine = d?.lines.find(l => l.description === SALES);
  const salesOf = (col: string, months: string[]) => (salesLine ? sum(col, lineAccounts(salesLine), months) : 0);

  const columnsCompanies = d ? [...d.companies, INTERCO, CONSOL] : [];
  const money = (v: number) => (Math.abs(v) < 0.005 ? '' : num(v, 0));
  const pctTxt = (v: number | null) => (v == null || !isFinite(v) ? '' : `${num(v * 100, 1)} %`);
  const div = (a: number, b: number) => (b ? a / b : null);

  // ---------- Definición de columnas de cada página ----------
  // drill: sociedad y meses del importe, para el desglose de una cuenta al hacer clic en la celda
  type Col = { key: string; label: string; sub?: string; value: (accs: Account[], line: Line | null) => number | null; kind: 'money' | 'pct'; red?: (accs: Account[], line: Line | null) => boolean; drill?: { scope: string; months: string[]; label: string } };
  const columns: Col[] = useMemo(() => {
    if (!d) return [];
    if (page === 'datev') {
      const cur = ytd(year), prev = ytd(year - 1);
      const isSales = (l: Line | null) => l?.description === SALES;
      // Year -1 = saldos de BC del mismo periodo del año anterior (los de 2025 ya son los de DATEV)
      const bcPrev = (accs: Account[]) => sum(company, accs, prev);
      const salesPrev = salesLine ? bcPrev(lineAccounts(salesLine)) : 0;
      const pCur = (accs: Account[], l: Line | null) => (isSales(l) ? null : div(sum(company, accs, cur), salesOf(company, cur)));
      const pPrev = (accs: Account[], l: Line | null) => (isSales(l) ? null : div(bcPrev(accs), salesPrev));
      const pDiff = (accs: Account[], l: Line | null) => { const a = pCur(accs, l), b = pPrev(accs, l); return a == null || b == null ? null : a - b; };
      return [
        { key: 'prev', label: 'Year -1', sub: `${year - 1}`, kind: 'money', value: bcPrev, drill: { scope: company, months: prev, label: `Year -1 (${year - 1})` } },
        { key: 'pprev', label: '%', kind: 'pct', value: pPrev },
        { key: 'cur', label: 'Year', sub: `${year}`, kind: 'money', value: accs => sum(company, accs, cur), drill: { scope: company, months: cur, label: `Year (${year})` } },
        { key: 'pcur', label: '%', kind: 'pct', value: pCur },
        { key: 'diff', label: '€ diff.', kind: 'money', value: accs => sum(company, accs, cur) - bcPrev(accs) },
        { key: 'pdiff', label: '%', sub: 'p.p.', kind: 'pct', value: pDiff, red: (accs, l) => (pDiff(accs, l) ?? 0) < 0 },
      ];
    }
    if (page === 'annual') {
      // Annual: solo el acumulado del año hasta el mes elegido y su % sobre Sales Revenues, sin comparar con el año anterior
      const cur = ytd(year);
      const pCur = (accs: Account[], l: Line | null) => (l?.description === SALES ? null : div(sum(company, accs, cur), salesOf(company, cur)));
      return [
        { key: 'cur', label: 'Year', sub: `${year}`, kind: 'money', value: accs => sum(company, accs, cur), drill: { scope: company, months: cur, label: `Year (${year})` } },
        { key: 'pcur', label: '%', kind: 'pct', value: pCur },
      ];
    }
    if (page === 'monthly') {
      return [
        ...MONTHS.map((m, i) => ({ key: m, label: m, kind: 'money' as const, value: (accs: Account[]) => sum(company, accs, [ym(year, i + 1)]), drill: { scope: company, months: [ym(year, i + 1)], label: `${m} ${year}` } })),
        { key: 'total', label: 'Total', sub: `${year}`, kind: 'money', value: accs => sum(company, accs, MONTHS.map((_, i) => ym(year, i + 1))), drill: { scope: company, months: MONTHS.map((_, i) => ym(year, i + 1)), label: t('Year {year}', { year }) } },
      ];
    }
    return [];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d, page, year, toMonth, company, index, t]);

  // Desglose abierto por cuenta (clic en el nombre = columna principal de la página; clic en un importe = ese importe)
  const [drills, setDrills] = useState<Record<string, DrillSpec>>({});
  const mainDrillCol = page === 'datev' || page === 'annual' ? 'cur' : 'total';
  const lastDay = (ymStr: string) => { const [y, m] = ymStr.split('-').map(Number); return `${ymStr}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`; };
  const openDrill = (a: Account, c: Col | undefined) => {
    if (!c?.drill || !c.drill.months.length) return;
    const spec: DrillSpec = {
      account: a.account, accountName: a.description, scope: c.drill.scope, label: c.drill.label,
      from: `${c.drill.months[0]}-01`, to: lastDay(c.drill.months[c.drill.months.length - 1]),
    };
    setDrills(ds => {
      const cur = ds[a.account];
      const same = cur && cur.scope === spec.scope && cur.from === spec.from && cur.to === spec.to;
      const next = { ...ds };
      if (same) delete next[a.account]; else next[a.account] = spec;
      return next;
    });
  };
  useEffect(() => { setDrills({}); }, [page, year, toMonth, company]);

  // Monthly: % de una línea sobre la línea base elegida, con los meses de la columna
  const baseLine = d?.lines.find(l => l.code === pctBase);
  const monthlyPct = (c: Col, l: Line) => {
    const months = c.drill?.months;
    return months && baseLine ? div(sum(company, lineAccounts(l), months), sum(company, lineAccounts(baseLine), months)) : null;
  };
  const showPct = (l: Line) => page === 'monthly' && MONTHLY_PCT_LINES.includes(l.code);
  // Todas las páginas: COGS (1060) en % sobre Net Turnover (1051), en positivo, en cada columna de importes
  const netLine = d?.lines.find(l => l.code === '1051');
  const showCogsPct = (l: Line) => l.code === '1060' && !!netLine;
  const cogsPct = (c: Col, l: Line): number | null => {
    if (!netLine || c.kind !== 'money') return null;
    if (c.drill) return div(-sum(c.drill.scope, lineAccounts(l), c.drill.months), sum(c.drill.scope, lineAccounts(netLine), c.drill.months));
    return null;
  };

  const cell = (c: Col, accs: Account[], line: Line | null) => {
    const v = c.value(accs, line);
    return c.kind === 'pct' ? pctTxt(v) : money(v || 0);
  };

  const exportExcel = () => {
    if (!d) return;
    const rows: Record<string, string | number | null>[] = [];
    for (const l of d.lines) {
      const accs = lineAccounts(l);
      const row: Record<string, string | number | null> = { 'BWA Group': lineName(l), 'No.': '', Level: '', Description: '' };
      columns.forEach(c => { row[`${c.label}${c.sub ? ` ${c.sub}` : ''}`] = c.value(accs, l); });
      rows.push(row);
      if (showCogsPct(l)) {
        const cr: Record<string, string | number | null> = { 'BWA Group': `% ${lineName(l)} s/ ${lineName(netLine!)}`, 'No.': '', Level: '', Description: '' };
        columns.forEach(c => { cr[`${c.label}${c.sub ? ` ${c.sub}` : ''}`] = cogsPct(c, l); });
        rows.push(cr);
      }
      if (showPct(l)) {
        const pr: Record<string, string | number | null> = { 'BWA Group': `% ${lineName(l)} s/ ${pctBase}`, 'No.': '', Level: '', Description: '' };
        columns.forEach(c => { pr[`${c.label}${c.sub ? ` ${c.sub}` : ''}`] = monthlyPct(c, l); });
        rows.push(pr);
      }
      if (!l.formula) for (const a of accountsOf.get(l.code) || []) {
        const sub: Record<string, string | number | null> = { 'BWA Group': lineName(l), 'No.': a.account, Level: a.level, Description: a.description };
        columns.forEach(c => { sub[`${c.label}${c.sub ? ` ${c.sub}` : ''}`] = c.value([a], null); });
        rows.push(sub);
      }
    }
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), PAGES.find(p => p.id === page)!.label.substring(0, 31));
    XLSX.writeFile(wb, `BWA_${page}_${company}_${year}${page === 'monthly' ? '' : `_${t('to')}_${toMonth}`}.xlsx`.replace(/\s+/g, '_'));
  };

  // Resumen de por qué cambia el Net Income frente al año anterior (Annual vs DATEV: acumulado hasta el
  // mes elegido; Monthly: el mes elegido abajo frente al mismo mes del año anterior)
  const [bridgeMonth, setBridgeMonth] = useState(now.getMonth() === 0 ? 12 : now.getMonth());
  const bridge: Bridge | null = (() => {
    if (!d || page === 'fx' || page === 'annual') return null;
    const scope = company;
    const curM = page === 'monthly' ? [ym(year, bridgeMonth)] : ytd(year);
    const prevM = page === 'monthly' ? [ym(year - 1, bridgeMonth)] : ytd(year - 1);
    const vCur = (accs: Account[]) => sum(scope, accs, curM);
    const vPrev = (accs: Account[]) => sum(scope, accs, prevM);
    const byCode = new Map(d.lines.map(l => [l.code, l]));
    const gmLine = d.lines.find(l => l.code === '1080');
    const niLine = d.lines.find(l => l.code === '1380');
    if (!salesLine || !gmLine || !niLine) return null;
    const sAcc = lineAccounts(salesLine);
    const sCur = vCur(sAcc), sPrev = vPrev(sAcc);
    const gmCur = vCur(lineAccounts(gmLine)), gmPrev = vPrev(lineAccounts(gmLine));
    const gmPctPrev = sPrev ? gmPrev / sPrev : null, gmPctCur = sCur ? gmCur / sCur : null;
    const items: BridgeItem[] = [];
    const accLabel = (a: Account) => `${a.account} ${a.description}`;
    // Volumen: la variación de ventas con el margen bruto % del año anterior
    if (gmPctPrev != null) items.push({
      key: 'volume', label: t('Sales volume'), impact: (sCur - sPrev) * gmPctPrev,
      detail: t('Sales {change} € ({pct}) at the previous year\'s gross margin of {gm} %', { change: `${sCur - sPrev >= 0 ? '+' : ''}${num(sCur - sPrev, 0)}`, pct: sPrev ? `${sCur - sPrev >= 0 ? '+' : ''}${num(((sCur - sPrev) / Math.abs(sPrev)) * 100, 1)} %` : t('new'), gm: num(gmPctPrev * 100, 1) }),
    });
    // Margen: cada cuenta de las líneas del margen bruto (salvo ventas) por lo que pesa ahora sobre la venta
    const gmCodes = (gmLine.formula || []).filter(c => c !== salesLine.code);
    const ratio = sPrev ? sCur / sPrev : 1;
    const marginAccs = gmCodes.flatMap(c => accountsOf.get(c) || []).map(a => ({ a, impact: vCur([a]) - vPrev([a]) * ratio }))
      .filter(x => Math.abs(x.impact) >= 1).sort((x, y) => Math.abs(y.impact) - Math.abs(x.impact));
    items.push({
      key: 'margin', label: gmPctCur != null && gmPctPrev != null && gmPctCur < gmPctPrev ? t('Lower gross margin on sales') : t('Gross margin on sales'),
      impact: marginAccs.reduce((t, x) => t + x.impact, 0),
      detail: gmPctCur != null && gmPctPrev != null ? t('Gross margin {prev} % → {cur} % ({pp} p.p.) on {sales} € of sales', { prev: num(gmPctPrev * 100, 1), cur: num(gmPctCur * 100, 1), pp: `${gmPctCur - gmPctPrev >= 0 ? '+' : ''}${num((gmPctCur - gmPctPrev) * 100, 1)}`, sales: num(sCur, 0) }) : undefined,
      accounts: marginAccs.slice(0, 5).map(x => ({ label: accLabel(x.a), impact: x.impact })),
    });
    // Resto de partidas del resultado
    for (const code of (niLine.formula || []).filter(c => c !== salesLine.code && !gmCodes.includes(c))) {
      const l = byCode.get(code);
      if (!l) continue;
      const accs = accountsOf.get(code) || [];
      const c = vCur(accs), p = vPrev(accs);
      const accDiffs = accs.map(a => ({ a, impact: vCur([a]) - vPrev([a]) })).filter(x => Math.abs(x.impact) >= 1).sort((x, y) => Math.abs(y.impact) - Math.abs(x.impact));
      items.push({
        key: code, label: lineName(l), impact: c - p,
        detail: `${num(p, 0)} → ${num(c, 0)} €${sCur && sPrev ? ` · ${t('{prev} % → {cur} % of sales', { prev: num((-p / sPrev) * 100, 1), cur: num((-c / sCur) * 100, 1) })}` : ''}`,
        accounts: accDiffs.slice(0, 3).map(x => ({ label: accLabel(x.a), impact: x.impact })),
      });
    }
    const monthsTxt = page === 'monthly' ? `${monthIn(bridgeMonth)} ${year} vs ${monthIn(bridgeMonth)} ${year - 1}`
      : `${monthIn(1)}–${monthIn(toMonth)} ${year} vs ${year - 1}`;
    return {
      title: `${monthsTxt} · ${scope}`, cur: vCur(lineAccounts(niLine)), prev: vPrev(lineAccounts(niLine)), items,
      salesCur: sCur, salesPrev: sPrev, gmPctCur, gmPctPrev,
      margin: scope === 'CRAZE' || scope === CONSOL ? { year, fromM: page === 'monthly' ? bridgeMonth : 1, toM: page === 'monthly' ? bridgeMonth : toMonth } : undefined,
    };
  })();

  const select = 'block mt-1 border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-semibold text-gray-900 bg-white normal-case tracking-normal';
  const label = 'text-[11px] font-semibold uppercase tracking-wider text-gray-500';
  // Cabecera y primera línea (1020 - Sales Revenues) inmovilizadas al bajar, como en Excel: la tabla se desplaza dentro de su
  // recuadro (alto de la ventana) y la primera línea se fija justo debajo de la cabecera, cuya altura se mide
  const headRef = (el: HTMLTableRowElement | null) => { if (el && el.offsetHeight !== headH) setHeadH(el.offsetHeight); };
  const rowStyle = (l: Line) => l.highlight === 'high' ? 'bg-[#333333] text-white font-bold' : l.highlight === 'med' ? 'bg-[#E6E6E6] text-gray-900 font-bold' : 'text-gray-900';
  const expandable = d?.lines.filter(l => !l.formula && (accountsOf.get(l.code)?.length || 0) > 0) || [];
  const allOpen = expandable.length > 0 && expandable.every(l => open[l.code]);

  return (
    <Section title="BWA (Power BI)" source={t('glEntriesUnion + mappingAccounts + bwas (BC custom API) · GBP/CHF to EUR with Currencies_Excel · same as the BWA Power BI')}>
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex bg-gray-100 rounded-lg p-1">
          {PAGES.map(p => (
            <button key={p.id} onClick={() => setPage(p.id)}
              className={`px-3 py-1 rounded-md text-sm font-semibold ${page === p.id ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-900'}`}>
              {p.label}
            </button>
          ))}
        </div>
        <label className={label}>
          {t('Year')}
          <select value={year} onChange={e => setYear(Number(e.target.value))} className={select}>
            {Array.from({ length: 5 }, (_, i) => now.getFullYear() - i).map(y => <option key={y} value={y}>{y}</option>)}
          </select>
        </label>
        {(page === 'datev' || page === 'annual') && (
          <label className={label}>
            {t('Up to month')}
            <select value={toMonth} onChange={e => setToMonth(Number(e.target.value))} className={select}>
              {MONTHS.map((m, i) => <option key={m} value={i + 1}>{String(i + 1).padStart(2, '0')}/{String(year).slice(2)}</option>)}
            </select>
          </label>
        )}
        {page !== 'fx' && (
          <label className={label}>
            {t('CRAZE Company')}
            <select value={company} onChange={e => setCompany(e.target.value)} className={select}>
              {columnsCompanies.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
        )}
        {page === 'monthly' && (
          <label className={label}>
            {t('% of')}
            <select value={pctBase} onChange={e => setPctBase(e.target.value)} className={select}>
              {PCT_BASES.map(b => <option key={b.code} value={b.code}>{b.label}</option>)}
            </select>
          </label>
        )}
        <div className="ml-auto flex gap-2">
          {page !== 'fx' && (
            <button onClick={exportExcel} disabled={state.loading || !d}
              className="flex items-center gap-2 bg-gray-900 text-white text-sm font-semibold px-3 py-2 rounded-lg hover:bg-black disabled:opacity-40">
              <FileDown size={16} /> {t('Export Excel')}
            </button>
          )}
          <button onClick={() => setReload(r => ({ n: r.n + 1, force: true }))} disabled={state.loading} title={t('Reload from BC')}
            className="p-2 rounded-lg border border-gray-300 bg-white text-gray-600 hover:text-gray-900 disabled:opacity-40">
            <RefreshCw size={16} className={state.loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {state.error ? <ErrorBox message={tx(state.error)} />
        : state.loading || !d ? <Loading text={t('Reading the G/L entries of {prev} and {year} from Business Central…', { prev: year - 1, year })} />
        : page === 'fx' ? (
          <div className="rpt-card bg-white rounded-xl border border-gray-200 overflow-x-auto max-w-xl">
            <p className="px-4 pt-4 font-bold text-gray-900">Currency Exchange Rates</p>
            <table className="w-full text-[13px] mt-2">
              <thead><tr className="border-b border-gray-200 bg-gray-50 text-gray-500">
                <th className={`${th} text-left`}>Code</th><th className={`${th} text-left`}>Description</th><th className={th}>Exchange Rate Amt</th><th className={th}>Exchange Rate Date</th>
              </tr></thead>
              <tbody>
                {d.currencies.map(c => (
                  <tr key={c.code} className="border-b border-gray-100">
                    <td className="py-2 px-2 font-semibold">{c.code}</td><td className="py-2 px-2">{c.description}</td>
                    <td className={td}>{num(c.rate, 6)}</td><td className={td}>{date(c.date)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="px-4 py-3 text-xs text-gray-500">{t('Amounts of UK (GBP) and Group AG (CHF) × this rate = EUR, as in the Power BI.')}</p>
          </div>
        ) : (
          <>
            <div className="rpt-card bg-white rounded-xl border border-gray-200 overflow-auto max-h-[calc(100vh-140px)]">
              <table className="w-full text-[12.5px]">
                <thead className="sticky top-0 z-20">
                  <tr ref={headRef} className="bg-gray-50 text-gray-500">
                    <th className={`${th} text-left bg-gray-50 border-b border-gray-200`}>
                      <button onClick={() => setOpen(allOpen ? {} : Object.fromEntries(expandable.map(l => [l.code, true])))}
                        className="flex items-center gap-1 uppercase hover:text-gray-900" title={t('Expand or collapse all levels')}>
                        {allOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />} BWA Group → No.
                      </button>
                    </th>
                    {columns.map(c => (
                      <th key={c.key} className={`${th} bg-gray-50 border-b border-gray-200`}>{c.label}{c.sub && <span className="block font-normal normal-case tracking-normal">{c.sub}</span>}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {d.lines.map((l, li) => {
                    const accs = lineAccounts(l);
                    const subs = l.formula ? [] : accountsOf.get(l.code) || [];
                    // Primera línea fija bajo la cabecera (cada celda, con el fondo de su fila)
                    const frozen = li === 0 ? `sticky z-10 ${l.highlight ? 'bg-inherit' : 'bg-white'}` : '';
                    const frozenTop = li === 0 ? { top: headH } : undefined;
                    return (
                      <Fragment key={l.code}>
                        <tr className={`border-b border-gray-100 ${rowStyle(l)} ${subs.length ? 'cursor-pointer' : ''}`} onClick={() => subs.length && setOpen(o => ({ ...o, [l.code]: !o[l.code] }))}>
                          <td className={`py-1.5 px-2 whitespace-nowrap ${frozen}`} style={frozenTop}>
                            <span className="inline-flex items-center gap-1">
                              {subs.length ? (open[l.code] ? <ChevronDown size={13} className="opacity-60" /> : <ChevronRight size={13} className="opacity-60" />) : <span className="w-[13px]" />}
                              {lineName(l)}
                            </span>
                          </td>
                          {columns.map(c => (
                            <td key={c.key} style={frozenTop} className={`${td} ${frozen} ${c.red?.(accs, l) ? 'bg-[#FFBABD] text-[#80292E]' : ''} ${c.kind === 'pct' && !l.highlight ? 'text-[#2B408E]' : ''}`}>{cell(c, accs, l)}</td>
                          ))}
                        </tr>
                        {showCogsPct(l) && (
                          <tr className="border-b border-gray-100 text-[12px] italic text-[#2B408E] bg-[#F5F7FC]">
                            <td className="py-1 px-2 pl-6 whitespace-nowrap">% COGS s/ {lineName(netLine!)}</td>
                            {columns.map(c => <td key={c.key} className={`${td} py-1`}>{pctTxt(cogsPct(c, l))}</td>)}
                          </tr>
                        )}
                        {showPct(l) && (
                          <tr className="border-b border-gray-100 text-[12px] italic text-[#2B408E] bg-[#F5F7FC]">
                            <td className="py-1 px-2 pl-6 whitespace-nowrap">% s/ {pctBase}</td>
                            {columns.map(c => <td key={c.key} className={`${td} py-1`}>{pctTxt(monthlyPct(c, l))}</td>)}
                          </tr>
                        )}
                        {open[l.code] && subs.map(a => (
                          <Fragment key={a.account}>
                            <tr className={`border-b border-gray-100 text-[12px] text-gray-600 ${drills[a.account] ? 'bg-[#FDF2F7]' : ''}`}>
                              <td className="py-1 px-2 pl-9 whitespace-nowrap cursor-pointer hover:text-[#C8186C]" title={t('BWA level {level} · click to see the breakdown', { level: a.level })}
                                onClick={() => openDrill(a, columns.find(c => c.key === mainDrillCol))}>
                                <span className="inline-block w-16 tabular-nums">{a.account}</span>{a.description}
                              </td>
                              {columns.map(c => (
                                <td key={c.key} onClick={c.drill ? () => openDrill(a, c) : undefined}
                                  title={c.drill ? t('Breakdown of {label}', { label: c.drill.label }) : undefined}
                                  className={`${td} py-1 ${c.kind === 'pct' ? 'text-[#2B408E]' : ''} ${c.drill ? 'cursor-pointer hover:underline hover:text-[#C8186C]' : ''}`}>{cell(c, [a], null)}</td>
                              ))}
                            </tr>
                            {drills[a.account] && (
                              <tr><td colSpan={columns.length + 1} className="p-0">
                                <BwaAccountDrill fmt={fmt} spec={drills[a.account]} onClose={() => setDrills(ds => { const next = { ...ds }; delete next[a.account]; return next; })} />
                              </td></tr>
                            )}
                          </Fragment>
                        ))}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-gray-500">
              {page === 'datev' && `${t('Year -1 = the BC balances of the same period of the previous year.')} `}
              {page === 'annual' && t('Accumulated amount of {year} from January to {month}, {company}, with its % of Sales Revenues.', { year, month: monthIn(toMonth), company })}
              {page === 'monthly' && t('Amount of each month of {year}, {company}. Below Gross Margin, EBITDA, EBIT and Net Income, their % of {base} for each month.', { year, company, base: PCT_BASES.find(b => b.code === pctBase)!.label })}
              {' '}{t('Amounts in EUR with the sign inverted (income positive). Click a line to see its levels.')}
            </p>
            {bridge && (
              <BwaResultBridge key={`${page}-${year}-${company}`} b={bridge} fmt={fmt}
                extra={page === 'monthly' ? (
                  <label className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 flex items-center gap-2">
                    {t('Month to compare')}
                    <select value={bridgeMonth} onChange={e => setBridgeMonth(Number(e.target.value))} className="border border-gray-300 rounded-lg px-2 py-1 text-sm font-semibold bg-white normal-case tracking-normal text-gray-900">
                      {MONTHS.map((m, i) => <option key={m} value={i + 1}>{fmt.monthCode(ym(year, i + 1))}</option>)}
                    </select>
                  </label>
                ) : undefined} />
            )}
          </>
        )}
    </Section>
  );
}
