'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { Check, ChevronDown, ChevronRight, Download, RefreshCw } from 'lucide-react';
import DocPdfLink from '@/components/DocPdfLink';
import { useSortable } from '@/components/useSortable';
import { useT } from '@/contexts/LanguageContext';
import type { StockAtRevaluation } from '@/lib/containersRevaluation';

type Kind = 'goods' | 'china' | 'freight' | 'import' | 'zoll' | 'eust';
type Doc = { no: string; type: 'invoice' | 'creditMemo'; vendor: string; extNo: string; date: string; amount: number; total: number; of: number };
type Row = {
  id: string; container: string; refs: string[]; bl: string; vessel: string; forwarder: string; etd: string; eta: string; month: string;
  received: string; receivedAt: string; stock: StockAtRevaluation; docs: Partial<Record<Kind, Doc[]>>;
};
type Loose = { no: string; type: Doc['type']; kind: Kind; vendor: string; extNo: string; date: string; amount: number; facts: { refs: string[]; containers: string[]; problem?: string } };
type Data = { year: number; computedAt: string; pending: number; rows: Row[]; unassigned: Loose[]; notExpected: Record<string, { by?: string; at: string }>; manual: Record<string, { container: string }> };
type State = 'ok' | 'noDuty' | 'notExpected' | 'missing' | 'pending';

const KINDS: { id: Kind; label: string; hint: string }[] = [
  { id: 'goods', label: 'Goods', hint: 'Invoice of the China vendor (Magic Rainbow, Golden Wire)' },
  { id: 'china', label: 'China handling', hint: 'Monthly Macau handling note, split equally among the invoices it covers' },
  { id: 'freight', label: 'China freight', hint: 'Fr. Meyers Sohn Logistics (Shenzhen): sea or air freight, converted to EUR' },
  { id: 'import', label: 'Import Germany', hint: "Meyer's Sohn GmbH: terminal, clearance and delivery" },
  { id: 'zoll', label: 'Customs duty', hint: 'Zoll invoice. With import VAT and no Zoll invoice, the goods pay no duty' },
  { id: 'eust', label: 'Import VAT', hint: 'EUSt invoice: checked, but recoverable and so not a cost' },
];
// Situación en la revalorización del 31/12/2026
const STOCK: Record<Exclude<StockAtRevaluation, ''>, { label: string; hint: string; cls: string }> = {
  transit: { label: 'TRANSIT', hint: 'In TRANSIT on 31/12/2026: not revalued in BC, its import cost was only booked in the G/L', cls: 'bg-amber-100 text-amber-800' },
  partial: { label: 'Part TRANSIT', hint: 'Partly received on 31/12/2026: the received part was revalued, the rest was still in TRANSIT', cls: 'bg-amber-50 text-amber-800 border border-amber-300' },
  revalued: { label: 'Revalued', hint: 'Already in the warehouse on 31/12/2026: its remaining stock was revalued in BC by unit cost, import cost included', cls: 'bg-emerald-50 text-emerald-800' },
};
const inTransit = (r: Row) => r.stock === 'transit' || r.stock === 'partial';
const COSTS: Kind[] = ['china', 'freight', 'import', 'zoll'];
const sum = (r: Row, k: Kind) => (r.docs[k] || []).reduce((a, d) => a + d.amount, 0);
const logistics = (r: Row) => COSTS.reduce((a, k) => a + sum(r, k), 0);
const ref = (r: string) => { const [l, a, b] = r.split('|'); return `${b}-${l}-${a}`; };

export default function ContainersView() {
  const { t, tx, locale } = useT();
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<'all' | 'incomplete' | 'complete'>('all');
  const [stock, setStock] = useState<'all' | 'transit' | 'revalued' | 'none'>('all');
  const [missing, setMissing] = useState<Kind | ''>('');
  const [query, setQuery] = useState('');
  const [groupBy, setGroupBy] = useState<'none' | 'month' | 'vendor'>('none');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const run = useRef(0);

  useEffect(() => { try { const g = localStorage.getItem('containers:groupBy'); if (g === 'month' || g === 'vendor') setGroupBy(g); } catch { /* sin almacenamiento */ } }, []);

  // Mientras queden PDF por leer se repite la llamada (con tope, por si alguno no se puede leer)
  const load = useCallback(async (y: number, force: boolean) => {
    const id = ++run.current;
    setLoading(true); setError('');
    try {
      let f = force, last = Infinity;
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`/api/containers?year=${y}${f ? '&force=1' : ''}`);
        const j = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        if (id !== run.current) return;
        if (!res.ok) throw new Error(j.error);
        setData(j);
        if (!j.pending || j.pending >= last) break;
        last = j.pending; f = true;
      }
    } catch (e: any) { if (id === run.current) setError(e.message); }
    finally { if (id === run.current) setLoading(false); }
  }, []);
  useEffect(() => { setData(null); void load(year, false); }, [year, load]);

  const post = async (body: any) => {
    setError('');
    const res = await fetch('/api/containers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { setError(j.error || `HTTP ${res.status}`); return null; }
    return j;
  };
  const toggleExpected = async (r: Row, k: Kind, value: boolean) => {
    if (value && !confirm(t('Mark that no "{what}" invoice is expected for {container}?', { what: t(KINDS.find(x => x.id === k)!.label), container: r.container || r.refs[0] }))) return;
    const j = await post({ action: 'notExpected', id: r.id, kind: k, value });
    if (j) setData(d => d && { ...d, notExpected: j.notExpected });
  };
  const assign = async (doc: string, container: string) => { if (await post({ action: 'assign', doc, container })) await load(year, false); };

  const state = useCallback((r: Row, k: Kind): State => {
    if (r.docs[k]?.length) return 'ok';
    if (data?.notExpected[`${r.id}|${k}`]) return 'notExpected';
    if (k === 'zoll' && r.docs.eust?.length) return 'noDuty';
    return r.received ? 'missing' : 'pending';
  }, [data]);
  const done = useCallback((r: Row) => KINDS.filter(k => !['missing', 'pending'].includes(state(r, k.id))).length, [state]);

  const money = (v: number) => v.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const day = (d: string) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString(locale, { day: '2-digit', month: '2-digit', year: '2-digit' }) : '');
  const vendorOf = (r: Row) => r.docs.goods?.[0]?.vendor || '';

  const all = useMemo(() => data?.rows || [], [data]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter(r => (filter === 'all' || (done(r) === KINDS.length) === (filter === 'complete'))
      && (stock === 'all' || (stock === 'transit' ? inTransit(r) : stock === 'revalued' ? r.stock === 'revalued' : !r.stock))
      && (!missing || ['missing', 'pending'].includes(state(r, missing)))
      && (!q || [r.container, r.bl, r.vessel, ...r.refs, ...Object.values(r.docs).flatMap(l => l!.flatMap(d => [d.no, d.extNo]))].some(x => x.toLowerCase().includes(q))));
  }, [all, filter, stock, missing, query, done, state]);

  const { sorted, SortTh } = useSortable(visible, {
    container: r => r.container, refs: r => r.refs[0], vessel: r => r.vessel, etd: r => r.etd, eta: r => r.eta, received: r => r.received, stock: r => r.stock,
    goods: r => (r.docs.goods ? sum(r, 'goods') : null), china: r => (r.docs.china ? sum(r, 'china') : null), freight: r => (r.docs.freight ? sum(r, 'freight') : null),
    import: r => (r.docs.import ? sum(r, 'import') : null), zoll: r => (r.docs.zoll ? sum(r, 'zoll') : null), eust: r => (r.docs.eust ? sum(r, 'eust') : null),
    logistics: r => logistics(r), pct: r => (sum(r, 'goods') ? logistics(r) / sum(r, 'goods') : null), done: r => done(r),
  });
  const groups = useMemo(() => {
    if (groupBy === 'none') return [{ key: '', rows: sorted }];
    const m = new Map<string, Row[]>();
    for (const r of sorted) { const k = groupBy === 'month' ? r.month : vendorOf(r); m.set(k, [...(m.get(k) || []), r]); }
    return [...m].sort((a, b) => (groupBy === 'month' ? b[0].localeCompare(a[0]) : a[0].localeCompare(b[0]))).map(([key, rows]) => ({ key, rows }));
  }, [sorted, groupBy]);

  const complete = all.filter(r => done(r) === KINDS.length).length;
  const COLS = 16;
  const transit = all.filter(inTransit), revalued = all.filter(r => r.stock === 'revalued').length;

  const exportXlsx = () => {
    const label: Record<State, string> = { ok: '', noDuty: t('No duty'), notExpected: t('Not expected'), missing: t('Missing'), pending: t('Pending') };
    const rows = sorted.map(r => ({
      [t('Container')]: r.container, [t('China invoice')]: r.refs.join(', '), [t('B/L')]: r.bl, [t('Vessel')]: r.vessel, [t('Vendor')]: vendorOf(r),
      ETD: r.etd, ETA: r.eta, [t('Received')]: r.received,
      [t('Stock 31/12/26')]: r.stock ? t(STOCK[r.stock].label) : '',
      ...Object.fromEntries(KINDS.map(k => [t(k.label), r.docs[k.id] ? Math.round(sum(r, k.id) * 100) / 100 : label[state(r, k.id)]])),
      [t('Logistics cost')]: Math.round(logistics(r) * 100) / 100, [t('% of goods value')]: sum(r, 'goods') ? Math.round(logistics(r) / sum(r, 'goods') * 1000) / 10 : '',
      [t('Invoices received')]: `${done(r)}/${KINDS.length}`,
    }));
    const inv = sorted.flatMap(r => KINDS.flatMap(k => (r.docs[k.id] || []).map(d => ({
      [t('Container')]: r.container, [t('China invoice')]: r.refs.join(', '), [t('Type')]: t(k.label), [t('Document No.')]: d.no, [t('Vendor')]: d.vendor,
      [t('Vendor Invoice No.')]: d.extNo, [t('Posting Date')]: d.date, [t('Amount (EUR)')]: d.amount, [t('Invoice total (EUR)')]: d.total,
    }))));
    const wb = XLSX.utils.book_new();
    const add = (name: string, list: any[]) => { const ws = XLSX.utils.json_to_sheet(list); if (ws['!ref']) ws['!autofilter'] = { ref: ws['!ref'] }; ws['!cols'] = Object.keys(list[0] || {}).map(() => ({ wch: 17 })); XLSX.utils.book_append_sheet(wb, ws, name); };
    add('Containers', rows); add('Invoices', inv);
    XLSX.writeFile(wb, `Containers_${year}.xlsx`);
  };

  const cell = (r: Row, k: Kind) => {
    const st = state(r, k);
    if (st === 'ok') return <span className="inline-flex items-center gap-1 justify-end text-gray-900"><Check size={12} className="text-emerald-600" />{money(sum(r, k))}</span>;
    if (st === 'noDuty') return <span className="text-gray-400" title={t('Import VAT is posted and there is no Zoll invoice: 0 % duty')}>{t('No duty')}</span>;
    const click = (e: React.MouseEvent) => { e.stopPropagation(); void toggleExpected(r, k, st !== 'notExpected'); };
    if (st === 'notExpected') return <button onClick={click} className="text-gray-400 underline decoration-dotted" title={t('Marked as not expected. Click to expect it again')}>{t('Not expected')}</button>;
    return (
      <button onClick={click} title={t('Not posted in BC yet. Click if this invoice is not expected')}
        className={`px-1.5 py-0.5 rounded text-[11px] font-bold ${st === 'missing' ? 'bg-amber-100 text-amber-800 hover:bg-amber-200' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'}`}>
        {st === 'missing' ? t('Missing') : t('Pending')}
      </button>
    );
  };

  const btn = (on: boolean) => `px-3 py-1.5 rounded-md text-sm font-semibold ${on ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-900'}`;
  const th = 'px-[5px] py-2 text-right';
  const totals = (rows: Row[]) => (
    <>
      {KINDS.map(k => <td key={k.id} className="px-[5px] py-2 text-right whitespace-nowrap">{money(rows.reduce((a, r) => a + sum(r, k.id), 0))}</td>)}
      <td className="px-[5px] py-2 text-right whitespace-nowrap">{money(rows.reduce((a, r) => a + logistics(r), 0))}</td>
      <td className="px-[5px] py-2" />
      <td className="px-[5px] py-2 text-center whitespace-nowrap">{rows.filter(r => done(r) === KINDS.length).length}/{rows.length}</td>
    </>
  );

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <select value={year} onChange={e => setYear(Number(e.target.value))} className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white text-gray-900" title={t('Year of departure (ETD)')}>
          {Array.from({ length: thisYear - 2025 }, (_, i) => thisYear - i).map(y => <option key={y} value={y}>{y}</option>)}
        </select>
        <div className="flex bg-gray-100 rounded-lg p-1">
          {([['all', 'All'], ['incomplete', 'Incomplete'], ['complete', 'Complete']] as const).map(([id, l]) => <button key={id} onClick={() => setFilter(id)} className={btn(filter === id)}>{t(l)}</button>)}
        </div>
        <label className="text-sm text-gray-600 flex items-center gap-2">{t('Group by')}
          <select value={groupBy} onChange={e => { const v = e.target.value as typeof groupBy; setGroupBy(v); try { localStorage.setItem('containers:groupBy', v); } catch { /* sin almacenamiento */ } }}
            className="border border-gray-300 rounded-lg px-2 py-2 text-sm bg-white text-gray-900">
            <option value="none">{t('No grouping')}</option><option value="month">{t('Month of departure')}</option><option value="vendor">{t('Vendor')}</option>
          </select>
        </label>
        <label className="text-sm text-gray-600 flex items-center gap-2">{t('Stock 31/12/26')}
          <select value={stock} onChange={e => setStock(e.target.value as typeof stock)} className="border border-gray-300 rounded-lg px-2 py-2 text-sm bg-white text-gray-900" title={t('Inventory revaluation of 31/12/2026')}>
            <option value="all">{t('All')}</option><option value="transit">{t('TRANSIT, not revalued ({n})', { n: transit.length })}</option><option value="revalued">{t('Revalued ({n})', { n: revalued })}</option>
            {transit.length + revalued < all.length && <option value="none">{t('Not in stock yet ({n})', { n: all.length - transit.length - revalued })}</option>}
          </select>
        </label>
        <input value={query} onChange={e => setQuery(e.target.value)} placeholder={t('Container, China invoice, B/L, invoice no.…')} className="border border-gray-300 rounded-lg px-3 py-2 text-sm w-72 bg-white text-gray-900" />
        <div className="ml-auto flex items-center gap-2">
          {data && <span className="text-xs text-gray-500">{t('Data from {date}', { date: new Date(data.computedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) })}</span>}
          <button onClick={exportXlsx} disabled={!sorted.length} className="flex items-center gap-1.5 border border-gray-300 rounded-lg px-3 py-2 text-sm font-semibold text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-40"><Download size={14} />Excel</button>
          <button onClick={() => load(year, true)} disabled={loading} className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-semibold text-white bg-black hover:bg-gray-800 disabled:opacity-50"><RefreshCw size={14} className={loading ? 'animate-spin' : ''} />{t('Refresh from BC')}</button>
        </div>
      </div>

      {error && <p className="mb-4 rounded-lg border border-red-200 bg-red-50 text-red-700 text-sm px-4 py-3">{tx(error)}</p>}
      {!data && loading && <p className="text-sm text-gray-600">{t('Reading the containers and their invoices from BC…')}</p>}
      {!!data?.pending && <p className="mb-4 rounded-lg border border-sky-200 bg-sky-50 text-sky-800 text-sm px-4 py-3">{t('Reading the PDFs of {n} invoices: until then some may appear as missing.', { n: data.pending })}</p>}

      {data && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3 mb-4">
            {([['Containers', String(all.length)], ['With all their invoices', `${complete}/${all.length}`]] as const).map(([l, v]) => (
              <div key={l} className="bg-white border border-gray-200 rounded-xl px-4 py-3"><p className="text-xs text-gray-500">{t(l)}</p><p className="text-xl font-bold text-gray-900">{v}</p></div>
            ))}
            {KINDS.map(k => {
              const late = all.filter(r => state(r, k.id) === 'missing').length, wait = all.filter(r => state(r, k.id) === 'pending').length;
              return (
                <button key={k.id} onClick={() => setMissing(m => (m === k.id ? '' : k.id))} title={t('Show only the containers without this invoice')}
                  className={`text-left bg-white border rounded-xl px-4 py-3 ${missing === k.id ? 'border-black ring-1 ring-black' : 'border-gray-200 hover:border-gray-400'}`}>
                  <p className="text-xs text-gray-500">{t('Without {what}', { what: t(k.label) })}</p>
                  <p className="text-xl font-bold text-gray-900">{late + wait}</p>
                  <p className="text-[11px] text-gray-500">{t('{n} already received', { n: late })}</p>
                </button>
              );
            })}
          </div>

          {stock === 'transit' && <p className="mb-4 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 text-sm px-4 py-3">{t('In TRANSIT on 31/12/2026: BC has them without import cost, which was booked only in the G/L.')}</p>}

          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
            <div className="table-scroll">
              <table className="w-full text-[11px] text-gray-800">
                <thead className="text-gray-600 [&_button]:gap-0.5">
                  <tr>
                    <SortTh k="container" className="px-[5px] py-2 text-left whitespace-nowrap">{t('Container')}</SortTh>
                    <SortTh k="refs" className="px-[5px] py-2 text-left">{t('China invoice')}</SortTh>
                    <SortTh k="vessel" className="px-[5px] py-2 text-left">{t('Vessel')}</SortTh>
                    <SortTh k="etd" className="px-[5px] py-2 text-left">ETD</SortTh>
                    <SortTh k="eta" className="px-[5px] py-2 text-left">ETA</SortTh>
                    <SortTh k="received" className="px-[5px] py-2 text-left whitespace-nowrap"><span title={t('First transfer receipt of the container in BC')}>{t('Received')}</span></SortTh>
                    <SortTh k="stock" className="px-[5px] py-2 text-left"><span title={t('Inventory revaluation of 31/12/2026')}>{t('Stock 31/12/26')}</span></SortTh>
                    {KINDS.map(k => <SortTh key={k.id} k={k.id} right className={th}><span title={t(k.hint)}>{t(k.label)}</span></SortTh>)}
                    <SortTh k="logistics" right className={th}><span title={t('China handling + China freight + Import Germany + Customs duty')}>{t('Logistics cost')}</span></SortTh>
                    <SortTh k="pct" right className={th}>{t('% of goods value')}</SortTh>
                    <SortTh k="done" className="px-[5px] py-2 text-center">{t('Invoices received')}</SortTh>
                  </tr>
                </thead>
                <tbody>
                  {groups.map(g => (
                    <React.Fragment key={g.key || 'all'}>
                      {groupBy !== 'none' && (
                        <tr className="bg-gray-100 font-bold border-t border-gray-300">
                          <td colSpan={7} className="px-[5px] py-2">{groupBy === 'month' ? `${g.key.substring(5)}/${g.key.substring(2, 4)}` : g.key || '—'} <span className="font-normal text-gray-500">({g.rows.length})</span></td>
                          {totals(g.rows)}
                        </tr>
                      )}
                      {g.rows.map(r => {
                        const isOpen = open.has(r.id), n = done(r), goods = sum(r, 'goods');
                        return (
                          <React.Fragment key={r.id}>
                            <tr className="border-t border-gray-100 hover:bg-gray-50 cursor-pointer" onClick={() => setOpen(p => { const x = new Set(p); if (x.has(r.id)) x.delete(r.id); else x.add(r.id); return x; })}>
                              <td className="px-[5px] py-2 font-semibold whitespace-nowrap">{isOpen ? <ChevronDown size={13} className="inline mr-1 text-gray-400" /> : <ChevronRight size={13} className="inline mr-1 text-gray-400" />}{r.container || <span className="font-normal text-gray-400">{t('No container no.')}</span>}</td>
                              <td className="px-[5px] py-2">{r.refs.map(x => <span key={x} className="block whitespace-nowrap">{x}</span>)}</td>
                              <td className="px-[5px] py-2 text-gray-500 max-w-[94px] truncate" title={r.vessel}>{r.vessel}</td>
                              <td className="px-[5px] py-2 whitespace-nowrap">{day(r.etd)}</td>
                              <td className="px-[5px] py-2 whitespace-nowrap">{day(r.eta)}</td>
                              <td className="px-[5px] py-2 whitespace-nowrap" title={r.receivedAt}>{day(r.received)}</td>
                              <td className="px-[5px] py-2">{r.stock && <span title={t(STOCK[r.stock].hint)} className={`px-1.5 py-0.5 rounded text-[11px] font-bold whitespace-nowrap ${STOCK[r.stock].cls}`}>{t(STOCK[r.stock].label)}</span>}</td>
                              {KINDS.map(k => <td key={k.id} className="px-[5px] py-2 text-right whitespace-nowrap">{cell(r, k.id)}</td>)}
                              <td className="px-[5px] py-2 text-right whitespace-nowrap font-semibold">{money(logistics(r))}</td>
                              <td className="px-[5px] py-2 text-right whitespace-nowrap">{goods ? `${(logistics(r) / goods * 100).toLocaleString(locale, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} %` : ''}</td>
                              <td className="px-[5px] py-2 text-center"><span className={`px-2 py-0.5 rounded-full font-bold ${n === KINDS.length ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-100 text-gray-700'}`}>{n}/{KINDS.length}</span></td>
                            </tr>
                            {isOpen && <tr className="bg-gray-50"><td colSpan={COLS} className="px-8 py-3"><Invoices row={r} money={money} day={day} /></td></tr>}
                          </React.Fragment>
                        );
                      })}
                    </React.Fragment>
                  ))}
                  {!sorted.length && <tr><td colSpan={COLS} className="px-3 py-6 text-center text-gray-500">{t('No containers with these filters.')}</td></tr>}
                </tbody>
                {!!sorted.length && <tfoot><tr className="border-t-2 border-gray-300 bg-gray-50 font-bold"><td colSpan={7} className="px-[5px] py-2">TOTAL ({sorted.length})</td>{totals(sorted)}</tr></tfoot>}
              </table>
            </div>
          </div>
          <p className="text-xs text-gray-500 mt-3">{t('"Missing" = the container has already been received; "Pending" = still on its way. Invoices cancelled by a credit memo are left out. The app looks for new posted invoices every hour.')}</p>

          {!!data.unassigned.length && <Unassigned list={data.unassigned} money={money} day={day} assign={assign} />}
        </>
      )}
    </div>
  );
}

function Invoices({ row, money, day }: { row: Row; money: (v: number) => string; day: (d: string) => string }) {
  const { t } = useT();
  const list = useMemo(() => KINDS.flatMap(k => (row.docs[k.id] || []).map(d => ({ ...d, kind: k.label }))), [row]);
  const { sorted, SortTh } = useSortable(list, { kind: d => d.kind, no: d => d.no, vendor: d => d.vendor, extNo: d => d.extNo, date: d => d.date, amount: d => d.amount });
  return (
    <div>
      {(row.bl || row.forwarder) && <p className="text-gray-600 mb-2">{row.bl && <>{t('B/L')}: <b>{row.bl}</b></>}{row.bl && row.forwarder ? ' · ' : ''}{row.forwarder && <>{t('Forwarder')}: <b>{row.forwarder}</b></>}</p>}
      {row.stock && <p className="text-gray-600 mb-2">{t(STOCK[row.stock].hint)}.</p>}
      <table className="w-full max-w-full">
        <thead className="text-gray-500"><tr>
          <SortTh k="kind" className="py-1 pr-3 text-left">{t('Type')}</SortTh><SortTh k="no" className="py-1 pr-3 text-left">{t('Document No.')}</SortTh><SortTh k="vendor" className="py-1 pr-3 text-left">{t('Vendor')}</SortTh>
          <SortTh k="extNo" className="py-1 pr-3 text-left">{t('Vendor Invoice No.')}</SortTh><SortTh k="date" className="py-1 pr-3 text-left">{t('Posting Date')}</SortTh><SortTh k="amount" right className="py-1 text-right">{t('Amount (EUR)')}</SortTh>
        </tr></thead>
        <tbody>
          {sorted.map((d, i) => (
            <tr key={`${d.no}-${d.kind}-${i}`} className="border-t border-gray-200">
              <td className="py-1 pr-3">{t(d.kind)}{d.type === 'creditMemo' ? ` (${t('Credit Memo')})` : ''}</td>
              <td className="py-1 pr-3 whitespace-nowrap">{d.no}<DocPdfLink documentNo={d.no} company="CRAZE" kind={d.type === 'creditMemo' ? 'purchCrMemo' : 'purchInv'} /></td>
              <td className="py-1 pr-3">{d.vendor}</td><td className="py-1 pr-3">{d.extNo}</td><td className="py-1 pr-3 whitespace-nowrap">{day(d.date)}</td>
              <td className="py-1 text-right whitespace-nowrap">{money(d.amount)}{d.of > 1 && <span className="text-gray-500"> {t('(1/{n} of {total})', { n: d.of, total: money(d.total) })}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Unassigned({ list, money, day, assign }: { list: Loose[]; money: (v: number) => string; day: (d: string) => string; assign: (doc: string, container: string) => Promise<void> }) {
  const { t } = useT();
  const [value, setValue] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const { sorted, SortTh } = useSortable(list, { kind: d => d.kind, no: d => d.no, vendor: d => d.vendor, extNo: d => d.extNo, date: d => d.date, amount: d => d.amount });
  const go = async (doc: string, c: string) => { setBusy(doc); await assign(doc, c); setBusy(''); };
  const why = (d: Loose) => (d.facts.problem === 'noFile' ? t('No PDF attached in BC') : d.facts.problem === 'noText' ? t('The PDF is a scan without text')
    : d.facts.problem ? t('Its PDF names no container') : t('Not found: {what}', { what: [...d.facts.refs.map(ref), ...d.facts.containers].join(', ') || '—' }));
  return (
    <div className="mt-8">
      <h2 className="text-lg font-bold text-gray-900">{t('Invoices without container')} ({list.length})</h2>
      <p className="text-sm text-gray-600 mb-3">{t('Posted invoices whose container could not be recognised. Type the container no. to assign them, or mark that they belong to none.')}</p>
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden"><div className="table-scroll">
        <table className="w-full text-xs text-gray-800">
          <thead className="text-gray-600"><tr>
            <SortTh k="kind" className="px-3 py-2 text-left">{t('Type')}</SortTh><SortTh k="no" className="px-2 py-2 text-left">{t('Document No.')}</SortTh><SortTh k="vendor" className="px-2 py-2 text-left">{t('Vendor')}</SortTh>
            <SortTh k="extNo" className="px-2 py-2 text-left">{t('Vendor Invoice No.')}</SortTh><SortTh k="date" className="px-2 py-2 text-left">{t('Posting Date')}</SortTh><SortTh k="amount" right className="px-2 py-2 text-right">{t('Amount (EUR)')}</SortTh>
            <th className="px-2 py-2 text-left">{t('Reason')}</th><th className="px-2 py-2 text-left">{t('Container')}</th>
          </tr></thead>
          <tbody>
            {sorted.map(d => (
              <tr key={`${d.no}|${d.kind}`} className="border-t border-gray-100">
                <td className="px-3 py-2">{t(KINDS.find(k => k.id === d.kind)!.label)}{d.type === 'creditMemo' ? ` (${t('Credit Memo')})` : ''}</td>
                <td className="px-2 py-2 whitespace-nowrap">{d.no}<DocPdfLink documentNo={d.no} company="CRAZE" kind={d.type === 'creditMemo' ? 'purchCrMemo' : 'purchInv'} /></td>
                <td className="px-2 py-2">{d.vendor}</td><td className="px-2 py-2">{d.extNo}</td><td className="px-2 py-2 whitespace-nowrap">{day(d.date)}</td><td className="px-2 py-2 text-right whitespace-nowrap">{money(d.amount)}</td>
                <td className="px-2 py-2 text-gray-500">{why(d)}</td>
                <td className="px-2 py-2 whitespace-nowrap">
                  <input value={value[d.no] || ''} onChange={e => setValue(v => ({ ...v, [d.no]: e.target.value }))} placeholder="HAMU1234567" className="border border-gray-300 rounded px-2 py-1 w-32 bg-white text-gray-900" />
                  <button disabled={busy === d.no || !(value[d.no] || '').trim()} onClick={() => go(d.no, value[d.no])} className="ml-2 font-semibold text-gray-900 underline disabled:opacity-30">{t('Assign')}</button>
                  <button disabled={busy === d.no} onClick={() => go(d.no, '-')} className="ml-3 text-gray-500 underline disabled:opacity-30">{t('No container')}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div></div>
    </div>
  );
}
