'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Image from 'next/image';
import { Download, RefreshCw, X } from 'lucide-react';
import * as XLSX from 'xlsx';
import { useCompany } from '@/contexts/CompanyContext';
import { useLanguage, useT } from '@/contexts/LanguageContext';
import { makeT } from '../reporting/i18n';
import { ErrorBox, Loading } from '../reporting/ui';

// Intrastat (CRAZE GmbH): recreación del Power BI "Intrastat Report" (Versendung). Slicers Year, Month, Ship-To Country,
// Product Line y License for Royalty; tabla con las columnas de la declaración (cabeceras en alemán, como el Power BI y
// el formulario de Destatis), agrupada por las columnas visibles. Datos de /api/intrastat (src/lib/intrastat.ts).

const FIRST_YEAR = 2023;
type Item = [string, string, string, number, string, string];   // desc, Warennummer, Ursprungsland, Net Weight, Product Line, Royalty Code
type Row = [number, string, string, string, number, number, number];   // mes, país, USt-IdNr., artículo, cantidad, kg, €
type Data = {
  year: number; month: number | null; from: string; to: string; computedAt: string;
  constants: { direction: string; transaction: string; transport: string; dispatchState: string; originRegion: string; unit: string };
  rows: Row[]; items: Record<string, Item>;
  missing: { lines: number; amount: number; items: string[] };
  services?: { amount: number; items: string[] };
};
type Line = { month: number; ship: string; vat: string; tariff: string; origin: string; desc: string; kg: number; qty: number; amount: number; items: Set<string> };

const ALL = '';
// Columnas de la declaración, exactamente como los ficheros que se presentan (la 7.ª va vacía)
const HEADERS = ['Verkehrsrichtung', 'Bezugsmonat', 'Art des Geschäfts', 'Verkehrszweig', 'Versendungsmitgliedstaat', 'Bestimmungsbundesland', '',
  'Ursprungsbundesland', 'Ursprungsland', 'Warennummer', 'Warenbezeichnung', 'Eigenmasse', 'Bes. Maßeinheit', 'Rechnungsbetrag', 'Statistischer Wert',
  'USt-IdNr. des Handelspartners'];

export default function IntrastatPage() {
  const { selectedCompany } = useCompany();
  const { lang } = useLanguage();
  const fmt = useMemo(() => makeT(lang), [lang]);
  const { t, tx, locale } = useT();
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);   // por defecto, el mes anterior (el que se declara)
  const [year, setYear] = useState(prev.getFullYear());
  const [month, setMonth] = useState<number>(prev.getMonth() + 1);   // 0 = todo el año
  const [ship, setShip] = useState(ALL);
  const [line, setLine] = useState(ALL);
  const [royalty, setRoyalty] = useState(ALL);
  const [reload, setReload] = useState({ n: 0, force: false });
  const [state, setState] = useState<{ data: Data | null; loading: boolean; error: string | null }>({ data: null, loading: true, error: null });

  const isGmbh = selectedCompany === 'CRAZE';
  useEffect(() => {
    if (!isGmbh) return;
    let cancelled = false;
    setState(s => ({ ...s, loading: true, error: null }));
    fetch(`/api/intrastat?year=${year}${month ? `&month=${month}` : ''}${reload.force ? '&force=1' : ''}`, { cache: 'no-store' })
      .then(async res => {
        const data = await res.json();
        if (cancelled) return;
        setState(res.ok && !data.error ? { data, loading: false, error: null } : { data: null, loading: false, error: data.error || `HTTP ${res.status}` });
      })
      .catch(err => !cancelled && setState({ data: null, loading: false, error: err.message }));
    return () => { cancelled = true; };
  }, [year, month, reload, isGmbh]);

  const data = state.data;
  // Opciones de cada slicer: solo valores con ventas en el periodo (como el filtro "Rechnungsbetrag no está en blanco")
  const options = useMemo(() => {
    if (!data) return { ships: [], lines: [], royalties: [] };
    const sets = { ships: new Set<string>(), lines: new Set<string>(), royalties: new Set<string>() };
    for (const r of data.rows) {
      const it = data.items[r[3]];
      sets.ships.add(r[1]); sets.lines.add(it[4]); sets.royalties.add(it[5]);
    }
    const sort = (s: Set<string>) => [...s].sort((a, b) => a.localeCompare(b));
    return { ships: sort(sets.ships), lines: sort(sets.lines), royalties: sort(sets.royalties) };
  }, [data]);

  const view = useMemo(() => {
    if (!data) return null;
    const lines = new Map<string, Line>();
    for (const [m, sh, vat, no, qty, kg, amount] of data.rows) {
      const it = data.items[no];
      if ((ship && sh !== ship) || (line && it[4] !== line) || (royalty && it[5] !== royalty)) continue;
      // Agrupado por las columnas de la tabla del Power BI (dos artículos con la misma descripción y código van juntos)
      const key = `${m}|${sh}|${vat}|${it[1]}|${it[2]}|${it[0]}`;
      let l = lines.get(key);
      if (!l) { l = { month: m, ship: sh, vat, tariff: it[1], origin: it[2], desc: it[0], kg: 0, qty: 0, amount: 0, items: new Set() }; lines.set(key, l); }
      l.kg += kg; l.qty += qty; l.amount += amount; l.items.add(no);
    }
    // La declaración va en kg y € enteros, redondeados por fila
    for (const l of lines.values()) { l.kg = Math.round(l.kg); l.amount = Math.round(l.amount); }
    // Una declaración no lleva importes negativos: las filas que los abonos dejan a 0 o en negativo no salen (se indican abajo)
    const out = [...lines.values()].filter(l => l.amount <= 0);
    const rows = [...lines.values()].filter(l => l.amount > 0)
      .sort((a, b) => a.month - b.month || a.ship.localeCompare(b.ship) || a.vat.localeCompare(b.vat) || a.tariff.localeCompare(b.tariff) || a.desc.localeCompare(b.desc));
    const total = rows.reduce((s, l) => ({ kg: s.kg + l.kg, amount: s.amount + l.amount }), { kg: 0, amount: 0 });
    return { rows, total, out: { n: out.length, amount: out.reduce((a, l) => a + l.amount, 0) } };
  }, [data, ship, line, royalty]);

  const clearFilters = () => { setShip(ALL); setLine(ALL); setRoyalty(ALL); };
  const c = data?.constants;
  const mm = (m: number) => String(m).padStart(2, '0');

  const cells = (l: Line): (string | number)[] => [c!.direction, mm(l.month), c!.transaction, c!.transport, c!.dispatchState, l.ship, '',
    c!.originRegion, l.origin, l.tariff, l.desc, l.kg, c!.unit, l.amount, '', l.vat];
  const fileName = (ext: string) => `Intrastat_CRAZE_${data?.year}${data?.month ? `-${mm(data.month)}` : ''}.${ext}`;
  const exportExcel = () => {
    if (!view || !c) return;
    const ws = XLSX.utils.aoa_to_sheet([HEADERS, ...view.rows.map(cells)]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Intrastat');
    XLSX.writeFile(wb, fileName('xlsx'));
  };
  // CSV como los ficheros de la declaración: UTF-8 con BOM, separador ;, CRLF
  const exportCsv = () => {
    if (!view || !c) return;
    const q = (v: string | number) => { const x = String(v); return /[;"\r\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
    const text = [HEADERS, ...view.rows.map(cells)].map(r => r.map(q).join(';')).join('\r\n') + '\r\n';
    const url = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = fileName('csv'); a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const years = Array.from({ length: now.getFullYear() - FIRST_YEAR + 1 }, (_, i) => now.getFullYear() - i);
  const sel = 'border border-gray-300 rounded-lg px-2 py-1.5 text-sm font-semibold bg-white max-w-[180px]';
  const lbl = 'text-[10px] font-semibold uppercase tracking-wider text-gray-500 flex flex-col gap-1';
  const th = 'py-2 px-2 text-[11px] font-bold leading-tight text-white bg-[#1F2A44] text-center align-bottom whitespace-normal min-w-[70px]';
  const td = 'py-1 px-2 text-xs whitespace-nowrap';
  const tdn = `${td} text-right font-mono tabular-nums`;
  const filtered = !!(ship || line || royalty);

  return (
    <div className="rpt-root min-h-screen bg-[#F3F4F7] pb-24">
      <header className="rpt-header sticky top-0 z-20 bg-white border-b border-gray-200">
        <div className="w-full px-4 md:px-8 py-3 flex flex-wrap items-end gap-x-5 gap-y-3">
          <div className="flex items-center gap-4 mr-auto self-center">
            <Image src="/logo.png" alt="Craze Group" width={104} height={50} className="object-contain" />
            <div>
              <p className="font-bold text-gray-900 leading-tight">Intrastat</p>
              <p className="text-xs text-gray-500">
                {data ? `${fmt.date(data.from)} – ${fmt.date(data.to)}` : '…'} · CRAZE GmbH · {t('Dispatches (Versendung)')}
                {data && <> · {t('calculated {date}', { date: new Date(data.computedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) })}</>}
              </p>
            </div>
          </div>
          <label className={lbl}>{t('Year')}
            <select value={year} onChange={e => setYear(Number(e.target.value))} className={sel}>
              {years.map(y => <option key={y} value={y}>{y}</option>)}
            </select>
          </label>
          <label className={lbl}>{t('Month')}
            <select value={month} onChange={e => setMonth(Number(e.target.value))} className={sel}>
              <option value={0}>{t('All')}</option>
              {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{fmt.monthName(`${year}-${mm(m)}`, 'short')}</option>)}
            </select>
          </label>
          <label className={lbl}>Ship-To Country
            <select value={ship} onChange={e => setShip(e.target.value)} className={sel}>
              <option value={ALL}>{t('All')}</option>
              {options.ships.map(v => <option key={v} value={v}>{v || t('(blank)')}</option>)}
            </select>
          </label>
          <label className={lbl}>Product Line
            <select value={line} onChange={e => setLine(e.target.value)} className={sel}>
              <option value={ALL}>{t('All')}</option>
              {options.lines.map(v => <option key={v} value={v}>{v || t('(blank)')}</option>)}
            </select>
          </label>
          <label className={lbl}>License for Royalty
            <select value={royalty} onChange={e => setRoyalty(e.target.value)} className={sel}>
              <option value={ALL}>{t('All')}</option>
              {options.royalties.map(v => <option key={v} value={v}>{v || t('(blank)')}</option>)}
            </select>
          </label>
          <button onClick={clearFilters} disabled={!filtered}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-40">
            <X size={14} /> {t('Clear all filters')}
          </button>
          <button onClick={exportExcel} disabled={!view?.rows.length}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-40">
            <Download size={14} /> Excel
          </button>
          <button onClick={exportCsv} disabled={!view?.rows.length}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-40">
            <Download size={14} /> CSV
          </button>
          <button onClick={() => setReload(r => ({ n: r.n + 1, force: true }))} disabled={state.loading} title={t('Recalculate from BC')}
            className="p-2 rounded-lg border border-gray-300 bg-white text-gray-600 hover:text-gray-900 disabled:opacity-40">
            <RefreshCw size={16} className={state.loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </header>

      <main className="w-full px-4 md:px-8 pt-6 space-y-4">
        {!isGmbh ? <p className="text-sm text-gray-600">{t('Intrastat is only available for CRAZE GmbH: select it in the menu.')}</p>
          : state.error ? <ErrorBox message={tx(state.error)} />
          : !data || !view || !c ? <Loading text={t('Reading the sales of the period from BC…')} />
          : (
            <>
              <div className={`flex flex-wrap gap-x-6 gap-y-1 text-sm ${state.loading ? 'opacity-50' : ''}`}>
                <span><span className="text-gray-500">{t('Lines')}:</span> <b>{fmt.num(view.rows.length)}</b></span>
                <span><span className="text-gray-500">Eigenmasse:</span> <b>{fmt.num(view.total.kg)} kg</b></span>
                <span><span className="text-gray-500">Rechnungsbetrag:</span> <b>{fmt.eur(view.total.amount)}</b></span>
              </div>
              <div className={`bg-white rounded-xl border border-gray-200 table-scroll ${state.loading ? 'opacity-50' : ''}`}>
                <table className="w-full text-sm border-collapse">
                  <thead>
                    <tr>
                      {HEADERS.map((h, i) => <th key={i} className={th}>{h}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {view.rows.length === 0 && (
                      <tr><td colSpan={16} className="py-6 text-center text-sm text-gray-500">{t('No intra-EU sales in this period.')}</td></tr>
                    )}
                    {view.rows.map((l, i) => (
                      <tr key={i} className={`border-t border-gray-100 hover:bg-blue-50/40 ${l.ship === 'DE' || !l.ship ? 'bg-amber-50' : 'odd:bg-white even:bg-gray-50/60'}`}
                        title={l.ship === 'DE' || !l.ship ? t('Ship-to country {c} in BC: a dispatch needs the EU country of destination, check it before filing.', { c: l.ship || '–' }) : undefined}>
                        <td className={`${td} text-center`}>{c.direction}</td>
                        <td className={`${td} text-center`}>{mm(l.month)}</td>
                        <td className={`${td} text-center`}>{c.transaction}</td>
                        <td className={`${td} text-center`}>{c.transport}</td>
                        <td className={`${td} text-center`}>{c.dispatchState}</td>
                        <td className={`${td} text-center font-semibold`}>{l.ship}</td>
                        <td className={td} />
                        <td className={`${td} text-center`}>{c.originRegion}</td>
                        <td className={`${td} text-center`}>{l.origin}</td>
                        <td className={`${td} font-mono`}>{l.tariff}</td>
                        <td className={`${td} whitespace-normal min-w-[220px]`} title={`${t('Items')}: ${[...l.items].join(', ')} · ${t('Quantity')}: ${fmt.num(l.qty)}`}>{l.desc}</td>
                        <td className={tdn}>{fmt.num(l.kg)}</td>
                        <td className={`${td} text-center`}>{c.unit}</td>
                        <td className={`${tdn} ${l.amount < 0 ? 'text-[#C0392B]' : ''}`}>{fmt.num(l.amount)}</td>
                        <td className={tdn} />
                        <td className={`${td} font-mono`}>{l.vat}</td>
                      </tr>
                    ))}
                    {view.rows.length > 0 && (
                      <tr className="border-t-2 border-gray-900 font-semibold bg-white">
                        <td className={td} colSpan={11}>Total</td>
                        <td className={tdn}>{fmt.num(view.total.kg)}</td>
                        <td className={td} />
                        <td className={tdn}>{fmt.num(view.total.amount)}</td>
                        <td className={td} colSpan={2} />
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-gray-500">
                {t('Source: BC Documents LM Components of CRAZE GmbH (posted sales invoices and credit memos), without component lines, VAT Bus. Posting Group other than NO UE and a customer VAT No. not starting with DE, as in the Power BI, and without domestic sales (group NAC delivered in Germany). Credit memos are deducted from the invoices. Eigenmasse = quantity × Gross Weight of the item card; Warennummer = first 8 digits of the Tariff No.; Rechnungsbetrag = line amount in EUR; both rounded to whole numbers per row. Tariff No., origin and description come from the item card as it is today.')}
              </p>
              {view.out.n > 0 && (
                <p className="text-xs text-gray-500">
                  {t('{n} rows are left out because the credit memos leave them at zero or negative ({amount}).', { n: fmt.num(view.out.n), amount: fmt.eur(view.out.amount) })}
                </p>
              )}
              {!!data.services?.items.length && (
                <p className="text-xs text-gray-500">
                  {t('Left out because the item has no Tariff No. (services, not goods): {items} · {amount}', { items: data.services.items.join(', '), amount: fmt.eur(data.services.amount) })}
                </p>
              )}
              {data.missing.lines > 0 && (
                <p className="text-xs text-[#B7791F]">
                  {t('{n} sales lines ({amount}) are left out because their item has no item card in CRAZE GmbH: {items}', { n: fmt.num(data.missing.lines), amount: fmt.eur(data.missing.amount, 2), items: data.missing.items.join(', ') })}
                </p>
              )}
            </>
          )}
      </main>
    </div>
  );
}
