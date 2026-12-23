'use client';
// Gráfico cronológico del saldo consolidado (Cashflow): línea = saldo al cierre de cada día / semana / mes, puntos =
// total de entradas (relleno, sobre 0) y de salidas (hueco, bajo 0) del periodo, línea roja = Min. Consolidated Balance.
// Todo en la divisa del consolidado y en un solo eje. Se recorre arrastrando, con la rueda horizontal, las flechas o la
// barra de abajo; al pulsar un periodo se listan sus movimientos. Se calcula en la página, sin API.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, MailCheck, Maximize2, Minimize2, X } from 'lucide-react';
import { useT } from '@/contexts/LanguageContext';
import { useSortable } from '@/components/useSortable';

export type ChartMovement = { date: string; description: string; account: string; accountAmount: number; amount: number };
type Level = 'day' | 'week' | 'month';
type Period = { from: Date; to: Date; items: ChartMovement[]; inflow: number; outflow: number; closing: number };

const LEVELS: { id: Level; label: string }[] = [{ id: 'day', label: 'Day' }, { id: 'week', label: 'Week' }, { id: 'month', label: 'Month' }];
const WINDOW: Record<Level, number> = { day: 42, week: 26, month: 12 };
const COLOR = { in: '#059669', out: '#D97706', min: '#DC2626' };
// Color de la línea según el saldo: verde en positivo; por debajo, de amarillo a naranja y rojo al acercarse al mínimo
const RISK = { ok: '#16A34A', near: '#EAB308', mid: '#F97316', limit: '#DC2626' };
const M = { top: 18, right: 20, bottom: 40, left: 76 };
const HEIGHT = 380;
// A toda la página cabe todo sin desplazarse: la lista del periodo tiene un alto fijo y el gráfico ocupa el resto
const FULL_LIST = 'clamp(150px, 24vh, 300px)';
const FULL_KEY = 'cashflow:chartFull';

const startOf = (d: Date, level: Level) =>
  level === 'month' ? new Date(d.getFullYear(), d.getMonth(), 1)
    : new Date(d.getFullYear(), d.getMonth(), d.getDate() - (level === 'week' ? (d.getDay() + 6) % 7 : 0));
const step = (d: Date, level: Level, n = 1) =>
  level === 'month' ? new Date(d.getFullYear(), d.getMonth() + n, 1)
    : new Date(d.getFullYear(), d.getMonth(), d.getDate() + n * (level === 'week' ? 7 : 1));
// Semana ISO: la del jueves de esa semana
const isoWeek = (monday: Date) => {
  const thu = new Date(Date.UTC(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3));
  return Math.ceil(((thu.getTime() - Date.UTC(thu.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
};
// Intervalo del eje por empresa (pedido por el usuario); el resto de empresas, automático. Si no caben las líneas
// (p. ej. los totales por mes de GmbH), se dobla hasta que quepan.
const AXIS_STEP: Record<string, number> = { 'CRAZE': 250_000, 'CRAZE Group AG': 50_000, 'Craze Iberia SL': 100_000, 'Craze UK': 20_000 };
const MAX_TICKS = 20;
const niceStep = (range: number, count: number) => {
  const raw = range / count, pow = 10 ** Math.floor(Math.log10(raw)), f = raw / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
};

export default function BalanceChartDialog({ company, onClose, movements, opening, min, currency, symbol, claimedExcluded, onToggleClaimed }: {
  company: string; onClose: () => void; movements: ChartMovement[]; opening: number; min: number | null; currency: string;
  symbol: (currency: string) => string; claimedExcluded: boolean; onToggleClaimed: () => void;
}) {
  const { t, locale } = useT();
  const [level, setLevel] = useState<Level>('day');
  const [anchor, setAnchor] = useState(() => startOf(new Date(), 'day')); // primer periodo visible (fecha)
  const [selected, setSelected] = useState<number | null>(null);          // inicio del periodo elegido
  const [hover, setHover] = useState<number | null>(null);                // índice en `periods`
  const [width, setWidth] = useState(900);
  const [full, setFull] = useState(() => { try { return localStorage.getItem(FULL_KEY) === '1'; } catch { return false; } });
  const [boxH, setBoxH] = useState(HEIGHT);
  const height = full ? Math.max(200, boxH) : HEIGHT;
  const toggleFull = () => { try { localStorage.setItem(FULL_KEY, full ? '0' : '1'); } catch { /* sin almacenamiento */ } setFull(!full); };
  const boxRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; start: number; moved: boolean } | null>(null);
  const wheelAcc = useRef(0);

  const periods = useMemo(() => {
    const today = new Date();
    const times = movements.map(m => new Date(m.date).getTime());
    const first = startOf(new Date(times.reduce((a, b) => Math.min(a, b), today.getTime())), level);
    const last = times.reduce((a, b) => Math.max(a, b), today.getTime());
    const list: Period[] = [];
    const byStart = new Map<number, Period>();
    for (let d = first; d.getTime() <= last; d = step(d, level)) {
      const next = step(d, level);
      const p: Period = { from: d, to: new Date(next.getFullYear(), next.getMonth(), next.getDate() - 1), items: [], inflow: 0, outflow: 0, closing: 0 };
      list.push(p); byStart.set(d.getTime(), p);
    }
    for (const m of movements) {
      const p = byStart.get(startOf(new Date(m.date), level).getTime());
      if (!p) continue;
      p.items.push(m);
      if (m.amount >= 0) p.inflow += m.amount; else p.outflow += m.amount;
    }
    let balance = opening;
    for (const p of list) { balance += p.inflow + p.outflow; p.closing = balance; }
    return list;
  }, [movements, opening, level]);

  const size = Math.min(WINDOW[level], periods.length);
  const maxStart = periods.length - size;
  const indexOf = (d: Date) => { const time = startOf(d, level).getTime(); const i = periods.findIndex(p => p.from.getTime() >= time); return i < 0 ? periods.length - 1 : i; };
  const start = Math.max(0, Math.min(maxStart, indexOf(anchor)));
  const todayIndex = indexOf(new Date());
  const goTo = (i: number) => { setAnchor(periods[Math.max(0, Math.min(maxStart, i))].from); setHover(null); };
  const goRef = useRef<(delta: number) => void>(() => {});
  const plotW = Math.max(100, width - M.left - M.right), plotH = height - M.top - M.bottom;
  const slot = plotW / size;
  const slotRef = useRef(slot);
  useEffect(() => { goRef.current = delta => goTo(start + delta); slotRef.current = slot; });

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { setWidth(el.clientWidth); setBoxH(el.clientHeight); });
    ro.observe(el);
    // Rueda / trackpad en horizontal (o con Mayús): mueve el gráfico sin que el navegador vuelva atrás
    const onWheel = (e: WheelEvent) => {
      const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
      if (Math.abs(dx) <= Math.abs(e.shiftKey ? 0 : e.deltaY)) return;
      e.preventDefault();
      wheelAcc.current += dx;
      const n = Math.trunc(wheelAcc.current / slotRef.current);
      if (n) { wheelAcc.current -= n * slotRef.current; goRef.current(n); }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => { ro.disconnect(); el.removeEventListener('wheel', onWheel); };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return; // la barra ya se mueve con las flechas
      if (e.key === 'ArrowLeft') goRef.current(-1);
      if (e.key === 'ArrowRight') goRef.current(1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const visible = periods.slice(start, start + size);
  // Escala: los datos visibles, el 0 y el mínimo
  const values = [0, ...(min !== null ? [min] : []), ...visible.flatMap(p => [p.closing, p.inflow, p.outflow])];
  const rawLo = Math.min(...values), rawHi = Math.max(...values);
  let tick = AXIS_STEP[company] ?? niceStep(rawHi - rawLo || 1000, 8);
  while ((rawHi - rawLo) / tick > MAX_TICKS) tick *= 2;
  const lo = Math.floor((rawLo - tick * 0.15) / tick) * tick, hi = Math.ceil((rawHi + tick * 0.15) / tick) * tick;
  const ticks = Array.from({ length: Math.round((hi - lo) / tick) + 1 }, (_, i) => Math.round(lo + i * tick));
  const y = (v: number) => M.top + ((hi - v) / (hi - lo)) * plotH;
  const x = (i: number) => M.left + (i + 0.5) * slot;

  // Degradado vertical en coordenadas del gráfico: de `safe` (0, o el doble del mínimo si éste es positivo) al mínimo.
  // Sin mínimo fijado: verde en positivo y rojo en negativo.
  const limit = min ?? 0, safe = limit > 0 ? limit * 2 : 0;
  const gradTop = y(safe), gradBottom = Math.max(y(limit), gradTop + 0.01);

  const money = (v: number, c = currency) => `${symbol(c)}${v.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const short = (v: number) => v.toLocaleString(locale, { notation: 'compact', maximumFractionDigits: 2 });
  const dm = (d: Date) => d.toLocaleDateString(locale, { day: '2-digit', month: '2-digit' });
  const label = (p: Period) =>
    level === 'day' ? p.from.toLocaleDateString(locale, { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' })
      : level === 'week' ? `${t('W{n}', { n: isoWeek(p.from) })} · ${dm(p.from)} – ${p.to.toLocaleDateString(locale, { day: '2-digit', month: '2-digit', year: 'numeric' })}`
        : p.from.toLocaleDateString(locale, { month: 'long', year: 'numeric' });
  const axisLabel = (p: Period) =>
    level === 'day' ? dm(p.from) : level === 'week' ? t('W{n}', { n: isoWeek(p.from) }) : p.from.toLocaleDateString(locale, { month: 'short', year: '2-digit' });
  // Etiquetas del eje: en días, los lunes; en el resto, las que quepan
  const every = Math.max(1, Math.ceil(52 / slot));
  const showLabel = (p: Period, i: number) => level === 'day' && slot * 7 >= 52 && slot < 52 ? p.from.getDay() === 1 : (start + i) % every === 0;

  const hovered = hover !== null && hover >= start && hover < start + size ? periods[hover] : null;
  const chosen = periods.find(p => p.from.getTime() === selected) ?? periods[todayIndex];
  const chosenIndex = periods.indexOf(chosen);
  const todayX = todayIndex >= start && todayIndex < start + size ? x(todayIndex - start) : null;

  const indexAt = (clientX: number) => {
    const r = boxRef.current!.getBoundingClientRect();
    const i = Math.floor((clientX - r.left - M.left) / slot);
    return i >= 0 && i < size ? start + i : null;
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (d) {
      const dx = e.clientX - d.x;
      if (Math.abs(dx) > 5) d.moved = true;
      if (d.moved) { goTo(d.start - Math.round(dx / slot)); return; }
    }
    setHover(indexAt(e.clientX));
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved) { const i = indexAt(e.clientX); if (i !== null) setSelected(periods[i].from.getTime()); }
  };
  const changeLevel = (l: Level) => { setLevel(l); setSelected(null); setHover(null); };

  const { sorted, SortTh } = useSortable(chosen.items, {
    date: m => new Date(m.date).getTime(), description: m => m.description, account: m => m.account, amount: m => m.amount,
  });

  const nav = 'p-1.5 rounded border border-gray-200 text-gray-700 hover:bg-gray-100 disabled:opacity-30 disabled:hover:bg-transparent';
  const tipLeft = hovered ? x(hover! - start) : 0;
  const tipRight = tipLeft > width / 2;

  return (
    <div className={`fixed inset-0 z-50 bg-black/40 flex items-center justify-center ${full ? '' : 'p-4'}`} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={t('Consolidated balance over time')} className={`bg-white shadow-2xl w-full overflow-y-auto text-gray-900 ${full ? 'h-full p-4 flex flex-col' : 'p-5 rounded-xl max-w-[1500px] max-h-[95vh]'}`}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="font-black text-lg">{t('Consolidated balance over time')} ({currency})</h2>
            <p className="text-xs text-gray-500 mt-0.5">
              {t('Closing balance of all accounts with today\'s rates, and the inflows and outflows of each period. Drag the chart to move, click a period to see its lines.')}
              {claimedExcluded ? ' ' + t('Claimed invoices are excluded, as in the table.') : ''}
            </p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button onClick={toggleFull} title={full ? t('Reduce window') : t('Expand to full page')} aria-label={full ? t('Reduce window') : t('Expand to full page')} className="p-1.5 text-gray-500 hover:text-black hover:bg-gray-100 rounded">
              {full ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
            </button>
            <button onClick={onClose} title={t('Close')} className="p-1.5 text-gray-500 hover:text-black hover:bg-gray-100 rounded"><X size={18} /></button>
          </div>
        </div>

        <div className={`flex flex-wrap items-center gap-x-6 gap-y-3 mb-2 ${full ? 'mt-2' : 'mt-4'}`}>
          <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden">
            {LEVELS.map(l => (
              <button key={l.id} onClick={() => changeLevel(l.id)} aria-pressed={level === l.id}
                className={`px-4 py-1.5 text-sm font-bold ${level === l.id ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}>{t(l.label)}</button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <button className={nav} disabled={start === 0} onClick={() => goTo(start - size)} title={t('Page back')}><ChevronsLeft size={16} /></button>
            <button className={nav} disabled={start === 0} onClick={() => goTo(start - 1)} title={t('One period back')}><ChevronLeft size={16} /></button>
            <button className="px-3 py-1 rounded border border-gray-200 text-sm font-semibold hover:bg-gray-100" onClick={() => { goTo(todayIndex); setSelected(null); }}>{t('Today')}</button>
            <button className={nav} disabled={start >= maxStart} onClick={() => goTo(start + 1)} title={t('One period forward')}><ChevronRight size={16} /></button>
            <button className={nav} disabled={start >= maxStart} onClick={() => goTo(start + size)} title={t('Page forward')}><ChevronsRight size={16} /></button>
            <span className="ml-3 text-sm font-semibold text-gray-700 whitespace-nowrap">
              {visible[0].from.toLocaleDateString(locale)} – {visible[visible.length - 1].to.toLocaleDateString(locale)}
            </span>
          </div>
          <button type="button" onClick={onToggleClaimed} aria-pressed={claimedExcluded} title={t('Include or exclude from the balance the receipts already claimed from the customer')}
            className={`inline-flex items-center gap-2 whitespace-nowrap px-3 py-1.5 rounded-lg border text-sm font-bold ${claimedExcluded ? 'bg-amber-500/20 text-amber-800 border-amber-500/50' : 'bg-white text-gray-900 border-gray-200 hover:bg-amber-500/10 hover:text-amber-800'}`}>
            <MailCheck size={16} /> {claimedExcluded ? t('Claimed excluded from balance') : t('Exclude claimed from balance')}
          </button>
          <div className="flex flex-wrap items-center gap-4 text-xs text-gray-700 md:ml-auto">
            <span className="inline-flex items-center gap-1.5" title={t('Green: positive. Yellow, orange and red: the closer to the minimum.')}><svg width="32" height="8">{[RISK.ok, RISK.near, RISK.mid, RISK.limit].map((c, i) => <rect key={c} x={i * 8} y="2.5" width="8" height="3" fill={c} />)}</svg>{t('Closing balance')}</span>
            <span className="inline-flex items-center gap-1.5"><svg width="10" height="10"><circle cx="5" cy="5" r="4" fill={COLOR.in} /></svg>{t('Inflows')}</span>
            <span className="inline-flex items-center gap-1.5"><svg width="10" height="10"><circle cx="5" cy="5" r="3.5" fill="#fff" stroke={COLOR.out} strokeWidth="2" /></svg>{t('Outflows')}</span>
            {min !== null && <span className="inline-flex items-center gap-1.5"><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke={COLOR.min} strokeWidth="2" /></svg>{t('Min. Consolidated Balance')}</span>}
          </div>
        </div>

        <div ref={boxRef} className={`relative select-none cursor-grab active:cursor-grabbing ${full ? 'flex-1 min-h-[200px]' : ''}`} style={{ touchAction: 'pan-y' }}
          onPointerDown={e => { if (e.button !== 0) return; drag.current = { x: e.clientX, start, moved: false }; e.currentTarget.setPointerCapture(e.pointerId); }}
          onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => { drag.current = null; }} onPointerLeave={() => setHover(null)}>
          <svg width={width} height={height} className={full ? 'absolute inset-0' : 'block'} role="img" aria-label={t('Consolidated balance over time')}>
            <defs>
              <linearGradient id="cashflow-risk" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={gradTop} y2={gradBottom}>
                <stop offset="0" stopColor={RISK.ok} /><stop offset="0" stopColor={RISK.near} />
                <stop offset="0.5" stopColor={RISK.mid} /><stop offset="1" stopColor={RISK.limit} />
              </linearGradient>
            </defs>
            {ticks.map(v => (
              <g key={v}>
                <line x1={M.left} x2={width - M.right} y1={y(v)} y2={y(v)} stroke={v === 0 ? '#9CA3AF' : '#EEF0F3'} />
                <text x={M.left - 8} y={y(v) + 4} textAnchor="end" fontSize="11" fill="#6B7280">{short(v)}</text>
              </g>
            ))}
            {chosenIndex >= start && chosenIndex < start + size && (
              <rect x={x(chosenIndex - start) - slot / 2} y={M.top} width={slot} height={plotH} fill="#24305E" opacity="0.07" />
            )}
            {todayX !== null && (
              <g>
                <line x1={todayX} x2={todayX} y1={M.top} y2={M.top + plotH} stroke="#9CA3AF" strokeDasharray="3 3" />
                <text x={todayX} y={M.top - 6} textAnchor="middle" fontSize="11" fontWeight="600" fill="#4B5563">{t('Today')}</text>
              </g>
            )}
            {visible.map((p, i) => showLabel(p, i) && (
              <text key={p.from.getTime()} x={x(i)} y={height - M.bottom + 18} textAnchor="middle" fontSize="11" fill="#6B7280">{axisLabel(p)}</text>
            ))}
            {hovered && <line x1={tipLeft} x2={tipLeft} y1={M.top} y2={M.top + plotH} stroke="#6B7280" />}
            {min !== null && (
              <g>
                <line x1={M.left} x2={width - M.right} y1={y(min)} y2={y(min)} stroke={COLOR.min} strokeWidth="2" />
                <text x={width - M.right - 4} y={y(min) - 6} textAnchor="end" fontSize="11" fontWeight="700" fill="#374151" stroke="#fff" strokeWidth="3" paintOrder="stroke">{t('Minimum: {amount}', { amount: money(min) })}</text>
              </g>
            )}
            <polyline points={visible.map((p, i) => `${x(i)},${y(p.closing)}`).join(' ')} fill="none" stroke="url(#cashflow-risk)" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />
            {visible.map((p, i) => (
              <g key={p.from.getTime()}>
                {p.inflow > 0 && <circle cx={x(i)} cy={y(p.inflow)} r={hover === start + i ? 6 : 4.5} fill={COLOR.in} stroke="#fff" strokeWidth="1.5" />}
                {p.outflow < 0 && <circle cx={x(i)} cy={y(p.outflow)} r={hover === start + i ? 5.5 : 4} fill="#fff" stroke={COLOR.out} strokeWidth="2" />}
              </g>
            ))}
            {hovered && <circle cx={tipLeft} cy={y(hovered.closing)} r="5" fill="url(#cashflow-risk)" stroke="#fff" strokeWidth="2" />}
          </svg>
          {hovered && (
            <div className="absolute top-6 z-10 pointer-events-none bg-white border border-gray-200 rounded-lg shadow-lg px-3 py-2 text-xs w-72"
              style={tipRight ? { right: width - tipLeft + 12 } : { left: tipLeft + 12 }}>
              <p className="font-bold text-gray-900 mb-1">{label(hovered)}</p>
              {[[t('Closing balance'), hovered.closing], [t('Inflows'), hovered.inflow], [t('Outflows'), hovered.outflow]].map(([name, v]) => (
                <p key={name as string} className="flex justify-between gap-4"><span className="text-gray-500">{name}</span><span className="font-semibold tabular-nums">{money(v as number)}</span></p>
              ))}
              {min !== null && hovered.closing < min && <p className="font-bold text-red-700 mt-1">{t('Below minimum')}</p>}
              {hovered.items.length > 0 && (
                <div className="border-t border-gray-100 mt-1.5 pt-1.5 space-y-0.5">
                  {[...hovered.items].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)).slice(0, 5).map((m, i) => (
                    <p key={i} className="flex justify-between gap-3"><span className="truncate text-gray-700">{m.description}</span><span className="tabular-nums whitespace-nowrap">{money(m.amount)}</span></p>
                  ))}
                  {hovered.items.length > 5 && <p className="text-gray-500">{t('and {n} more', { n: hovered.items.length - 5 })}</p>}
                </div>
              )}
            </div>
          )}
        </div>
        {maxStart > 0 && (
          <div style={{ paddingLeft: M.left, paddingRight: M.right }}>
            <input type="range" min={0} max={maxStart} value={start} onChange={e => goTo(Number(e.target.value))} aria-label={t('Move through time')} className="w-full accent-gray-900 cursor-pointer" />
          </div>
        )}

        <div className={`border border-gray-200 rounded-lg overflow-hidden ${full ? 'mt-2 shrink-0 flex flex-col' : 'mt-4'}`} style={full ? { height: FULL_LIST } : undefined}>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 px-4 py-2.5 text-sm border-b border-gray-200">
            <span className="font-black">{label(chosen)}</span>
            <span className="text-gray-600">{t('Inflows')} <b className="text-gray-900">{money(chosen.inflow)}</b></span>
            <span className="text-gray-600">{t('Outflows')} <b className="text-gray-900">{money(chosen.outflow)}</b></span>
            <span className="text-gray-600">{t('Closing balance')} <b className={chosen.closing < 0 ? 'text-red-600' : 'text-gray-900'}>{money(chosen.closing)}</b></span>
            {min !== null && chosen.closing < min && <span className="text-xs font-bold uppercase text-red-700">{t('Below minimum')}</span>}
          </div>
          {chosen.items.length === 0 ? <p className="px-4 py-3 text-sm text-gray-500">{t('No lines in this period.')}</p> : (
            <div className={`table-scroll ${full ? 'flex-1 min-h-0' : ''}`} style={{ maxHeight: full ? 'none' : 260 }}>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-xs text-gray-500">
                    <SortTh k="date" className="text-left px-4 py-2">{t('Date')}</SortTh>
                    <SortTh k="description" className="text-left px-4 py-2">{t('Description')}</SortTh>
                    <SortTh k="account" className="text-left px-4 py-2">{t('Account')}</SortTh>
                    <SortTh k="amount" right className="text-right px-4 py-2">{t('Amount')}</SortTh>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {sorted.map((m, i) => (
                    <tr key={i}>
                      <td className="px-4 py-1.5 whitespace-nowrap">{new Date(m.date).toLocaleDateString(locale)}</td>
                      <td className="px-4 py-1.5">{m.description}</td>
                      <td className="px-4 py-1.5">{m.account}</td>
                      <td className={`px-4 py-1.5 text-right tabular-nums whitespace-nowrap font-semibold ${m.amount < 0 ? 'text-red-600' : 'text-emerald-700'}`}>
                        {money(m.amount)}{m.account !== currency && <span className="block text-[11px] font-normal text-gray-500">{money(m.accountAmount, m.account)}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
