'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import * as XLSX from 'xlsx';
import { ChevronDown, ChevronRight, RefreshCw, Upload } from 'lucide-react';
import { useCompany } from '@/contexts/CompanyContext';
import { useLanguage, useT } from '@/contexts/LanguageContext';
import { useSortable } from '@/components/useSortable';
import { makeT } from '../reporting/i18n';
import { ErrorBox, Loading, Section } from '../reporting/ui';

// Costs Increase Revision (CRAZE GmbH): coste por euro facturado de envío, importación, almacenaje y producto, por año (2024 → hoy)
// y Business Unit. Datos de /api/costs-increase (src/lib/costsIncrease.ts); el Excel COGS se lee aquí y se sube.

const FIRST_YEAR = 2024;
const BUS = ['CRAZE TOYS', 'COSMETICS', 'PUBLISHING', 'PASMO TOYS', ''] as const;
// Sin Zoll: depende de los códigos arancelarios, no del aumento de costes (src/lib/costsIncrease.ts)
const COMPS = ['container', 'import', 'serviceLog'] as const;
type Comp = typeof COMPS[number];
type SalesYear = { year: number; from: string; to: string; computedAt: string; rows: (string | number)[][]; logisticUnassigned: number; items?: Record<string, number>; lastMonth?: number; coverage?: number[]; shippingGl?: number[]; shippingSource?: string; productEstimated?: { amount: number; sales: number; lines: number; noCost: number; byRatio?: number; byRatioSales?: number };
  logisticTotal?: number[]; intercompany?: { sales: number; product: number; logistic: number }; byShipment?: (string | number)[][] };
type StorageMonth = { month: string; cost: number; source: string; m3: number; units: number; unitsNoVol: number; skus: number; skusNoVol: number; pallets?: number; palletsEst?: number };
type StorageData = {
  computedAt: string; months: StorageMonth[]; rows: (string | number)[][]; items: (string | number)[][];
  info: Record<string, [string, string]>; noVolume: [string, number][];
};
type Container = {
  id: string; month: string; goods: number; costs: Record<Comp, number>; est: Partial<Record<Comp, string>>;
  bu: Record<string, number>; alloc: 'items' | 'mix'; invoices: number; matched: number;
  uvp?: Record<string, [number, number]>;   // BU → [valor a HAP (UVP), goods que cubre]
};
type ImportData = { computedAt: string; file: { name: string; uploadedAt: string; by: string } | null; containers: Container[]; unmatchedInvoices: string[] };
type Load<T> = { data: T | null; loading: boolean; error: string | null };
type PurchaseData = { computedAt: string; rows: (string | number)[][]; info: Record<string, [string, string, number?, number?]> };
// Base de la subida del precio de compra: HAP (UVP) de la ficha (valor de hoy) o Purchase Value (precio del año anterior)
type PriceBase = 'uvp' | 'prev';
// Precio de compra ÷ UVP fuera de este rango = UVP de la ficha en otra unidad (display ↔ unidad): fuera de la base UVP
const UVP_MIN = 0.05, UVP_MAX = 0.6;
type InventoryMonths = { computedAt: string; rows: (string | number)[][] };
// Tabla 1 (sobre la venta): envío y producto. Importación y almacenaje van en la tabla 2, sobre el valor de lo importado
type Agg = { sales: number; shipping: number; product: number };
const KINDS = [['shipping', 'Shipping logistics'], ['product', 'Product cost']] as const;
type Kind = typeof KINDS[number][0];
const compLabel: Record<Comp, string> = { container: 'Container', import: 'Import', serviceLog: 'Service Log' };
const zero = (): Agg => ({ sales: 0, shipping: 0, product: 0 });
const total = (a: Agg) => a.shipping + a.product;

// Dashboard "Price Increase Analysis YoY" (Anna, 11/12/2026): columnas ALL + cada BU; "No BU" solo cuenta en ALL
const DASH_COLS: { key: string; label: string; bus: string[] }[] = [
  { key: 'ALL', label: 'ALL', bus: [...BUS] }, { key: 'CRAZE TOYS', label: 'TOYS', bus: ['CRAZE TOYS'] },
  { key: 'COSMETICS', label: 'COSMETICS', bus: ['COSMETICS'] }, { key: 'PUBLISHING', label: 'PUBLISHING', bus: ['PUBLISHING'] },
  { key: 'PASMO TOYS', label: 'PASMO', bus: ['PASMO TOYS'] },
];
// Datos manuales del bloque FUTURE (no están en BC): pp por BU de Assembly y Packing Costs, Operating Expenses (% del año y
// del anterior, solo ALL) y los factores del objetivo; se guardan por año en ApiConfig (GET/POST /api/costs-increase)
type Future = { assembly: Record<string, number | null>; packing: Record<string, number | null>; opexCur: number | null; opexPrev: number | null;
  fcaFactor: number | null; ddpFactor: number | null; startAdd: number | null };
const FUTURE_DEFAULT: Future = { assembly: {}, packing: {}, opexCur: 39.3, opexPrev: 33.9, fcaFactor: 0.4, ddpFactor: 0.45, startAdd: 3.1 };
// Sell-in de Commercial Analysis (facturado + pedidos abiertos) de las cuatro empresas en EUR, como lo sacó Anna
const SELLIN_COMPANIES = ['GmbH', 'UK', 'Swiss', 'Asia'];
type SellInAgg = Record<number, Record<string, { amt: number[]; qty: number[] }>>;   // año → BU → por mes (índice 1-12)

// Celda editable: guarda al salir del campo o con Enter
function NumCell({ value, onCommit, width = 'w-16', placeholder = '' }: { value: number | null | undefined; onCommit: (v: number | null) => void; width?: string; placeholder?: string }) {
  const [txt, setTxt] = useState(value == null ? '' : String(value));
  useEffect(() => { setTxt(value == null ? '' : String(value)); }, [value]);
  const commit = () => {
    const v = txt.trim() === '' ? null : Number(txt.replace(',', '.'));
    if (v !== null && !Number.isFinite(v)) { setTxt(value == null ? '' : String(value)); return; }
    if (v !== (value ?? null)) onCommit(v);
  };
  return <input value={txt} placeholder={placeholder} onChange={e => setTxt(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
    className={`${width} border border-amber-300 bg-amber-50 rounded px-1 py-0.5 text-right font-mono text-xs`} />;
}

const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* sin almacenamiento */ } },
};

// ---------- Lectura del Excel COGS (hoja COST OF GOODS) ----------
const normHead = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const isoDate = (v: unknown): string => {
  if (typeof v === 'number' && v > 20000) return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().substring(0, 10);
  if (v instanceof Date) return v.toISOString().substring(0, 10);
  const m = String(v ?? '').match(/(\d{1,2})[./](\d{1,2})[./](\d{2,4})/);
  if (m) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return /^\d{4}-\d\d-\d\d/.test(String(v ?? '')) ? String(v).substring(0, 10) : '';
};
function parseCogs(buf: ArrayBuffer) {
  const wb = XLSX.read(buf, { type: 'array' });
  const names = [...wb.SheetNames].sort((a, b) => (normHead(b) === 'COSTOFGOODS' ? 1 : 0) - (normHead(a) === 'COSTOFGOODS' ? 1 : 0));
  for (const name of names) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: true });
    const h = rows.findIndex(r => Array.isArray(r) && r.some(c => normHead(c) === 'CONTAINERN') && r.some(c => normHead(c) === 'GOODS'));
    if (h < 0) continue;
    const head = (rows[h] as unknown[]).map(normHead);
    const col = (k: string) => head.indexOf(k);
    const need = { invDate: col('INVOICEDATE'), type: col('INVOICETYPE'), supplier: col('SUPPLIER'), invNo: col('INVOICENUMBER'),
      bt: col('BTSMLINVOICE'), cont: col('CONTAINERN'), contDate: col('CONTAINERDATE'), goods: col('GOODS'),
      sl: col('SERVICELOG'), slR: col('SERVICELOGREASSIGNED'), ct: col('CONTAINER'), ctR: col('CONTAINERREASSIGNED'),
      im: col('IMPORT'), z: col('CUSTOMSZOLL') };
    const missing = Object.entries(need).filter(([k, i]) => i < 0 && !['bt', 'slR', 'ctR', 'supplier', 'z'].includes(k)).map(([k]) => k);
    if (missing.length) throw new Error(`Columns not found in sheet ${name}: ${missing.join(', ')}`);
    const num = (r: unknown[], i: number) => (i < 0 ? 0 : Number(r[i]) || 0);
    const txt = (r: unknown[], i: number) => (i < 0 ? '' : String(r[i] ?? '').trim());
    const out = rows.slice(h + 1).filter((r): r is unknown[] => Array.isArray(r) && r.length > 0 && (txt(r, need.cont) !== '' || num(r, need.goods) !== 0))
      .map(r => [
        isoDate(r[need.invDate]), txt(r, need.type), txt(r, need.supplier), txt(r, need.invNo), txt(r, need.bt), txt(r, need.cont), isoDate(r[need.contDate]),
        // En el Excel los costes van en negativo
        -num(r, need.goods), -(num(r, need.sl) + num(r, need.slR)), -(num(r, need.ct) + num(r, need.ctR)), -num(r, need.im), -num(r, need.z),
      ]);
    return { sheet: name, rows: out };
  }
  throw new Error('No sheet with the columns CONTAINERNº and GOODS (COST OF GOODS) was found.');
}

export default function CostsIncreasePage() {
  const { selectedCompany } = useCompany();
  const { lang } = useLanguage();
  const fmt = useMemo(() => makeT(lang), [lang]);
  const { eur, pct, num } = fmt;
  const { t, tx, locale } = useT();
  const isGmbh = selectedCompany === 'CRAZE';
  const thisYear = new Date().getFullYear();
  const years = useMemo(() => Array.from({ length: thisYear - FIRST_YEAR + 1 }, (_, i) => FIRST_YEAR + i), [thisYear]);

  const [sel, setSel] = useState<Set<string>>(new Set(BUS));
  const [asAmount, setAsAmount] = useState(false);
  const [fromM, setFromM] = useState(1);
  const [toM, setToM] = useState(12);
  const [showCont, setShowCont] = useState(false);
  const [showStM, setShowStM] = useState(false);
  // Reparto del almacenaje: por huecos de pallet (mínimo 1 por artículo y almacén) o por m³
  const [byPallet, setByPallet] = useState(true);
  // Vista HAP (UVP): almacenaje repartido por valor HAP del stock (por defecto) o por huecos de pallet redondeados (check)
  const [hapPallets, setHapPallets] = useState(false);
  useEffect(() => { setHapPallets(store.get('costsIncrease:hapPallets') === '1'); }, []);
  useEffect(() => { setByPallet(store.get('costsIncrease:storageBasis') !== 'm3'); }, []);
  const storCost = (r: (string | number)[]) => Number(byPallet && r[3] != null ? r[3] : r[2]) || 0;
  const [showStI, setShowStI] = useState(false);
  const [stYear, setStYear] = useState(new Date().getFullYear());
  const [stor, setStor] = useState<Load<StorageData>>({ data: null, loading: true, error: null });
  const [purch, setPurch] = useState<Load<PurchaseData>>({ data: null, loading: true, error: null });
  const [inv, setInv] = useState<Load<InventoryMonths>>({ data: null, loading: true, error: null });
  const [sales, setSales] = useState<Record<number, Load<SalesYear>>>({});
  const [imp, setImp] = useState<Load<ImportData>>({ data: null, loading: true, error: null });
  const [reload, setReload] = useState({ n: 0, force: false });
  const [upload, setUpload] = useState<{ busy: boolean; msg: string | null; error: string | null }>({ busy: false, msg: null, error: null });
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const v = store.get('costsIncrease:bu');
    if (v) { try { const a = JSON.parse(v); if (Array.isArray(a) && a.length) setSel(new Set(a)); } catch { /* ignorar */ } }
    setAsAmount(store.get('costsIncrease:amount') === '1');
  }, []);
  const changeSel = (next: Set<string>) => { setSel(next); store.set('costsIncrease:bu', JSON.stringify([...next])); };
  const toggleBu = (bu: string) => { const n = new Set(sel); if (n.has(bu)) n.delete(bu); else n.add(bu); if (n.size) changeSel(n); };

  const loadImport = (force: boolean) => {
    setImp(s => ({ ...s, loading: true, error: null }));
    return fetch(`/api/costs-increase?part=import${force ? '&force=1' : ''}`, { cache: 'no-store' })
      .then(async r => { const d = await r.json(); setImp(r.ok && !d.error ? { data: d, loading: false, error: null } : { data: null, loading: false, error: d.error || `HTTP ${r.status}` }); })
      .catch(e => setImp({ data: null, loading: false, error: e.message }));
  };
  useEffect(() => {
    if (!isGmbh) return;
    const force = reload.force;
    for (const y of years) {
      setSales(p => ({ ...p, [y]: { data: p[y]?.data ?? null, loading: true, error: null } }));
      // Al forzar, solo el año en curso (los cerrados no cambian)
      fetch(`/api/costs-increase?part=sales&year=${y}${force && y === thisYear ? '&force=1' : ''}`, { cache: 'no-store' })
        .then(async r => { const d = await r.json(); setSales(p => ({ ...p, [y]: r.ok && !d.error ? { data: d, loading: false, error: null } : { data: null, loading: false, error: d.error || `HTTP ${r.status}` } })); })
        .catch(e => setSales(p => ({ ...p, [y]: { data: null, loading: false, error: e.message } })));
    }
    loadImport(force);
    setStor(s => ({ ...s, loading: true, error: null }));
    fetch(`/api/costs-increase?part=storage${force ? '&force=1' : ''}`, { cache: 'no-store' })
      .then(async r => { const d = await r.json(); setStor(r.ok && !d.error ? { data: d, loading: false, error: null } : { data: null, loading: false, error: d.error || `HTTP ${r.status}` }); })
      .catch(e => setStor({ data: null, loading: false, error: e.message }));
    setPurch(s => ({ ...s, loading: true, error: null }));
    fetch(`/api/costs-increase?part=purchases${force ? '&force=1' : ''}`, { cache: 'no-store' })
      .then(async r => { const d = await r.json(); setPurch(r.ok && !d.error ? { data: d, loading: false, error: null } : { data: null, loading: false, error: d.error || `HTTP ${r.status}` }); })
      .catch(e => setPurch({ data: null, loading: false, error: e.message }));
    setInv(s => ({ ...s, loading: true, error: null }));
    fetch(`/api/costs-increase?part=inventory${force ? '&force=1' : ''}`, { cache: 'no-store' })
      .then(async r => { const d = await r.json(); setInv(r.ok && !d.error ? { data: d, loading: false, error: null } : { data: null, loading: false, error: d.error || `HTTP ${r.status}` }); })
      .catch(e => setInv({ data: null, loading: false, error: e.message }));
  }, [reload, isGmbh, years, thisYear]);

  const onFile = async (f: File) => {
    setUpload({ busy: true, msg: null, error: null });
    try {
      const { rows } = parseCogs(await f.arrayBuffer());
      const r = await fetch('/api/costs-increase', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: f.name, rows }) });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`);
      setUpload({ busy: false, msg: t('{rows} rows, {containers} containers uploaded', { rows: d.rows, containers: d.containers }), error: null });
      await loadImport(false);
    } catch (e: any) {
      setUpload({ busy: false, msg: null, error: e.message });
    }
  };

  // ---------- Agregados por año y BU (periodo de meses elegido) ----------
  // Año en curso: hasta el último mes con el Logistic Cost cargado (lastMonth)
  const lastM = (y: number) => sales[y]?.data?.lastMonth ?? 12;
  const inMonths = (m: number, y: number) => m >= fromM && m <= toM && m <= lastM(y);
  const agg = useMemo(() => {
    const out: Record<number, Record<string, Agg>> = {};
    for (const y of years) out[y] = Object.fromEntries(BUS.map(b => [b, zero()]));
    for (const y of years) {
      const d = sales[y]?.data;
      if (!d) continue;
      // Envío: cuenta 6740 00 del mes, repartida como el Total Charges de Logistic Cost del mes (sin él, por la venta)
      const tableM = Array(13).fill(0), salesM = Array(13).fill(0);
      for (const [m, , s, , l] of d.rows as [number, string, number, number, number][]) { tableM[m] += l; salesM[m] += s; }
      // Con el total de la tabla (también las facturas intercompañía), su parte de la cuenta 6740 00 queda fuera
      if (d.logisticTotal) for (let m = 1; m <= 12; m++) tableM[m] = d.logisticTotal[m - 1] || tableM[m];
      for (const [m, bu0, s, p, l] of d.rows as [number, string, number, number, number][]) {
        if (!inMonths(m, y)) continue;
        const bu = BUS.includes(bu0 as any) ? bu0 : '';
        const a = out[y][bu];
        const gl = d.shippingGl?.[m - 1];
        a.sales += s; a.product += p;
        a.shipping += gl == null ? l : tableM[m] ? l * (gl / tableM[m]) : salesM[m] ? gl * (s / salesM[m]) : 0;
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sales, years, fromM, toM]);
  const sumSel = (y: number, bus: Iterable<string>) => { const a = zero(); for (const b of bus) for (const k of Object.keys(a) as (keyof Agg)[]) a[k] += agg[y]?.[b]?.[k] || 0; return a; };

  const perEur = (a: Agg, k: Kind | 'total') => { const v = k === 'total' ? total(a) : a[k]; return a.sales ? v / a.sales : null; };
  const showVal = (a: Agg, k: Kind | 'total') => {
    const v = k === 'total' ? total(a) : a[k];
    if (asAmount) return eur(v);
    const r = perEur(a, k);
    return r === null ? '–' : eur(r, 3);
  };
  const delta = (a: Agg, b: Agg, k: Kind | 'total') => {
    const x = perEur(a, k), y = perEur(b, k);
    if (x === null || y === null || !b.sales) return <span className="text-gray-300">–</span>;
    const d = x - y;
    const rel = y ? (d / y) * 100 : null;
    return (
      <span className={d > 0.0005 ? 'text-[#C0392B]' : d < -0.0005 ? 'text-[#2E7D4F]' : 'text-gray-500'}>
        {d > 0 ? '+' : ''}{num(d * 100, 2)} ct{rel !== null && <span className="text-[11px] text-gray-500"> ({rel > 0 ? '+' : ''}{num(rel, 0)} %)</span>}
      </span>
    );
  };

  const loadingAny = imp.loading || stor.loading || years.some(y => sales[y]?.loading);
  const errors = [...years.map(y => sales[y]?.error ? `${y}: ${tx(sales[y].error!)}` : ''), imp.error ? `${t('Import (COGS)')}: ${tx(imp.error)}` : '',
    stor.error ? `${t('Storage')}: ${tx(stor.error)}` : ''].filter(Boolean);
  const ready = years.every(y => sales[y]?.data) && !!imp.data && (!!stor.data || !!stor.error);
  const lastYear = sales[thisYear]?.data;
  const buLabel = (b: string) => b || t('No BU');

  // Tabla principal: filas = tipo de coste
  const selAgg = useMemo(() => Object.fromEntries(years.map(y => [y, sumSel(y, sel)])) as Record<number, Agg>,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agg, sel, years]);
  type MainRow = { k: Kind | 'total'; label: string };
  const mainRows: MainRow[] = KINDS.map(([k, l]) => ({ k, label: t(l) }));
  const mainGet: Record<string, (r: MainRow) => string | number | null> = { name: r => r.label };
  for (const y of years) mainGet[`y${y}`] = r => (asAmount ? (r.k === 'total' ? total(selAgg[y]) : selAgg[y][r.k as Kind]) : perEur(selAgg[y], r.k));
  const main = useSortable(mainRows, mainGet);

  // Tabla por BU
  type BuRow = { bu: string; a: Record<number, Agg> };
  const buRows: BuRow[] = BUS.filter(b => sel.has(b)).map(bu => ({ bu, a: Object.fromEntries(years.map(y => [y, agg[y]?.[bu] || zero()])) }));
  const buGet: Record<string, (r: BuRow) => string | number | null> = { name: r => buLabel(r.bu) };
  for (const y of years) {
    buGet[`sales${y}`] = r => r.a[y].sales;
    for (const [k] of [...KINDS, ['total', '']] as const) buGet[`${k}${y}`] = r => (asAmount ? (k === 'total' ? total(r.a[y]) : r.a[y][k as Kind]) : perEur(r.a[y], k as Kind | 'total'));
  }
  const byBu = useSortable(buRows, buGet);

  // Contenedores
  const contRows = useMemo(() => (imp.data?.containers || []).filter(c => {
    const y = Number(c.month.substring(0, 4)); const m = Number(c.month.substring(5, 7));
    return y >= FIRST_YEAR && inMonths(m, y) && Object.keys(c.bu).some(b => sel.has(BUS.includes(b as any) ? b : ''));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [imp.data, fromM, toM, sel, sales]);
  const ctot = (c: Container) => COMPS.reduce((t, k) => t + c.costs[k], 0);
  const cont = useSortable(contRows, {
    id: c => c.id, month: c => c.month, goods: c => c.goods, container: c => c.costs.container, import: c => c.costs.import,
    serviceLog: c => c.costs.serviceLog, total: c => ctot(c), pct: c => (c.goods ? ctot(c) / c.goods : null),
    bu: c => Object.entries(c.bu).sort((a, b) => b[1] - a[1])[0]?.[0] || '', matched: c => (c.invoices ? c.matched / c.invoices : null),
  });
  // Base de las subidas / del coste de importación: HAP (UVP) de la ficha o Purchase Value (lo que se pagó)
  const [priceBase, setPriceBase] = useState<PriceBase>('uvp');
  useEffect(() => { const v = store.get('costsIncrease:priceBase'); if (v === 'prev' || v === 'uvp') setPriceBase(v); }, []);
  const changePriceBase = (v: PriceBase) => { setPriceBase(v); store.set('costsIncrease:priceBase', v); };
  // Coste de importación sobre el valor del contenedor: por año de llegada (CONTAINER DATE) y BU, con el desglose.
  // uvp / ucov: valor a HAP (UVP) de la parte de los goods con UVP en sus líneas y los goods que cubre
  type ImpVal = { goods: number; n: number; uvp: number; ucov: number } & Record<Comp, number>;
  const impVal = useMemo(() => {
    const out: Record<number, Record<string, ImpVal>> = {};
    for (const c of imp.data?.containers || []) {
      const y = Number(c.month.substring(0, 4)), m = Number(c.month.substring(5, 7));
      if (y < FIRST_YEAR || !inMonths(m, y)) continue;
      for (const [b0, x] of Object.entries(c.bu)) {
        const bu = BUS.includes(b0 as any) ? b0 : '';
        out[y] = out[y] || {};
        const a = out[y][bu] = out[y][bu] || { goods: 0, n: 0, uvp: 0, ucov: 0, container: 0, import: 0, serviceLog: 0 };
        a.goods += Math.max(0, c.goods) * x; a.n += x;
        // Valor a UVP del contenedor en esta BU (ya en valor absoluto, no por la parte x)
        const u = c.uvp?.[b0];
        if (u && c.goods > 0) { a.uvp += u[0]; a.ucov += u[1]; }
        for (const k of COMPS) a[k] += c.costs[k] * x;
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imp.data, fromM, toM, sales]);
  // Almacenaje (6740 01) por año y BU. Purchase Value: repartido por m³ / huecos de pallet (selector). HAP (UVP): repartido
  // por el valor HAP del stock a fin de mes, o por huecos de pallet redondeados hacia arriba (check); hap = Σ valor HAP del
  // stock a fin de mes (la página usa la media de los meses: suma ÷ meses)
  const buildStorAgg = (base: PriceBase) => {
    const out: Record<number, Record<string, number>> = {};
    const hap: Record<number, Record<string, number>> = {};
    const months: Record<number, Set<string>> = {};
    for (const r of (stor.data?.rows || []) as (string | number)[][]) {
      const ym = String(r[0]), b0 = String(r[1]);
      const v = base === 'uvp' ? Number(hapPallets ? r[3] : r[4] ?? r[3]) || 0 : storCost(r);
      const y = Number(ym.substring(0, 4));
      if (y < FIRST_YEAR || !inMonths(Number(ym.substring(5, 7)), y)) continue;
      const bu = BUS.includes(b0 as any) ? b0 : '';
      out[y] = out[y] || {}; hap[y] = hap[y] || {};
      out[y][bu] = (out[y][bu] || 0) + v;
      hap[y][bu] = (hap[y][bu] || 0) + (Number(r[5]) || 0);
      (months[y] = months[y] || new Set()).add(ym);
    }
    return { cost: out, hap, months };
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const storAgg = useMemo(() => buildStorAgg(priceBase), [stor.data, fromM, toM, sales, byPallet, priceBase, hapPallets]);
  // El dashboard va siempre sobre HAP (UVP), como lo pidió Anna, sea cual sea la base elegida en las tablas
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const storAggUvp = useMemo(() => buildStorAgg('uvp'), [stor.data, fromM, toM, sales, hapPallets]);
  // Inventario a coste (ValueEntries, parte en M+F/HUETTEMANN) por año y BU: suma de los fines de mes del filtro y nº de meses
  const invCostAgg = useMemo(() => {
    const val: Record<number, Record<string, number>> = {};
    const months: Record<number, Set<string>> = {};
    for (const r of (inv.data?.rows || []) as (string | number)[][]) {
      const ym = String(r[0]), b0 = String(r[1]);
      const y = Number(ym.substring(0, 4));
      if (y < FIRST_YEAR || !inMonths(Number(ym.substring(5, 7)), y)) continue;
      const bu = BUS.includes(b0 as any) ? b0 : '';
      val[y] = val[y] || {};
      val[y][bu] = (val[y][bu] || 0) + (Number(r[3]) || 0);
      (months[y] = months[y] || new Set()).add(ym);
    }
    return { val, months };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inv.data, fromM, toM, sales]);
  // base = denominador: goods (Purchase Value) o goods a HAP (UVP) = goods × (valor a UVP ÷ goods con UVP) de cada BU;
  // con HAP (UVP), una BU sin ningún goods valorable a UVP queda fuera (también su coste y almacenaje)
  // HAP (UVP): el almacenaje va sobre su propia base, invHap = valor HAP medio del stock a fin de mes (BU sin él: fuera)
  // Purchase Value: el almacenaje va sobre el inventario medio a coste (invCost), no sobre lo importado (BU sin él: fuera)
  type T2 = ImpVal & { storage: number; base: number; invHap: number; invCost: number; nm: number; pb: PriceBase };
  const t2Sum = (y: number, bus: string[], pb: PriceBase = priceBase): T2 => {
    const sa = pb === 'uvp' ? storAggUvp : storAgg;
    const nm = sa.months[y]?.size || 1;
    const a: T2 = { goods: 0, n: 0, uvp: 0, ucov: 0, container: 0, import: 0, serviceLog: 0, storage: 0, base: 0, invHap: 0, invCost: 0, nm, pb };
    const nc = invCostAgg.months[y]?.size || 1;
    for (const b of bus) {
      const v = impVal[y]?.[b];
      const base = !v ? 0 : pb === 'uvp' ? (v.ucov > 0 ? v.goods * (v.uvp / v.ucov) : 0) : v.goods;
      if (v && (pb !== 'uvp' || base)) { a.goods += v.goods; a.n += v.n; a.uvp += v.uvp; a.ucov += v.ucov; a.base += base; for (const k of COMPS) a[k] += v[k]; }
      const inv = (sa.hap[y]?.[b] || 0) / nm;
      const invC = (invCostAgg.val[y]?.[b] || 0) / nc;
      if (pb === 'uvp' ? !inv : !invC) continue;
      a.storage += sa.cost[y]?.[b] || 0; a.invHap += inv; a.invCost += invC;
    }
    return a;
  };
  const selBus = BUS.filter(b => sel.has(b));
  const t2 = Object.fromEntries(years.map(y => [y, t2Sum(y, selBus)])) as Record<number, T2>;
  type T2Key = Comp | 'importTotal' | 'storage' | 'total';
  const t2Val = (a: T2, k: T2Key) => (k === 'importTotal' ? COMPS.reduce((t, c) => t + a[c], 0) : k === 'total' ? COMPS.reduce((t, c) => t + a[c], 0) + a.storage : a[k]);
  // € de coste por € de base: importación ÷ goods (o goods a HAP); almacenaje ÷ goods (Purchase Value) o ÷ stock a HAP (HAP)
  const t2Rate = (a: T2, k: T2Key): number | null => {
    const imp = a.base ? COMPS.reduce((t, c) => t + a[c], 0) / a.base : null;
    // HAP: coste anual (los meses del año con datos llevados a 12, p. ej. 2026 01–11 × 12/11) ÷ stock medio, para comparar años
    const sto = a.pb === 'uvp' ? (a.invHap ? (a.storage * 12 / a.nm) / a.invHap : null) : a.invCost ? (a.storage * 12 / a.nm) / a.invCost : null;
    if (k === 'storage') return sto;
    if (k === 'total') return imp === null && sto === null ? null : (imp || 0) + (sto || 0);
    return a.base ? t2Val(a, k) / a.base : null;
  };
  // Coste en % de la base (HAP (UVP) o Purchase Value): 0,0200 € por € = 2,00 % (petición de Anna, 11/12/2026)
  const t2Show = (a: T2, k: T2Key) => (asAmount ? eur(t2Val(a, k)) : t2Rate(a, k) === null ? '–' : pct(t2Rate(a, k)! * 100, 2));
  // Δ = diferencia entre los % de cada año, en puntos porcentuales (regla de Anna, 11/12/2026: sobre un % no se da el %
  // de incremento, como en la BWA); el % de incremento relativo solo en el tooltip
  const ppDelta = (x: number | null, y: number | null, digits = 2) => {
    if (x === null || y === null) return <span className="text-gray-300">–</span>;
    const d = (x - y) * 100;
    const rel = y ? ((x - y) / y) * 100 : null;
    return (
      <span title={rel === null ? '' : `${rel > 0 ? '+' : ''}${num(rel, 1)} %`} className={d > 0.005 ? 'text-[#C0392B]' : d < -0.005 ? 'text-[#2E7D4F]' : 'text-gray-500'}>
        {d > 0 ? '+' : ''}{num(d, digits)} pp
      </span>
    );
  };
  const t2Delta = (a: T2, b: T2, k: T2Key) => ppDelta(t2Rate(a, k), t2Rate(b, k));
  type T2Row = { k: T2Key; label: string; sub?: boolean; strong?: boolean };
  const t2Rows: T2Row[] = [
    ...COMPS.map(k => ({ k, label: compLabel[k], sub: true })),
    { k: 'importTotal', label: t('Import logistics'), strong: true },
    { k: 'storage', label: t('Storage'), strong: true },
  ];
  const t2BuGet: Record<string, (b: string) => string | number | null> = { bu: b => buLabel(b) };
  for (const y of years) {
    t2BuGet[`goods${y}`] = b => t2Sum(y, [b]).goods;
    for (const k of ['importTotal', 'storage', 'total'] as const) t2BuGet[`${k}${y}`] = b => (asAmount ? t2Val(t2Sum(y, [b]), k) : t2Rate(t2Sum(y, [b]), k));
  }
  const t2Bu = useSortable(BUS.filter(b => sel.has(b)), t2BuGet);
  // Evolución del precio de compra: compras de cada año (meses elegidos), independiente de la venta. Variación = precio
  // medio por unidad de cada artículo frente al del año anterior, mismos artículos, ponderado por las unidades del año
  // Con base HAP (UVP) (fijo, de la ficha): nivel = compras ÷ Σ unidades × UVP de todas las compras del año y su variación
  // en % frente al año anterior (también artículos nuevos). Los artículos sin UVP (o con el UVP en otra unidad) quedan fuera.
  type PAgg = { cost: number; units: number; items: number; common: number; p1: number; p0: number; outliers: number;
    lV: number; lbV: number; oddV: number };
  const pZero = (): PAgg => ({ cost: 0, units: 0, items: 0, common: 0, p1: 0, p0: 0, outliers: 0, lV: 0, lbV: 0, oddV: 0 });
  const purchAgg = useMemo(() => {
    const d = purch.data;
    const out: Record<number, Record<string, PAgg>> = {};
    if (!d) return out;
    const byItem = new Map<string, { q: number; c: number }>();   // `${año}|${artículo}`
    for (const [ym, no, q, c] of d.rows as [string, string, number, number][]) {
      const m = Number(ym.substring(5, 7));
      if (m < fromM || m > toM) continue;
      const k = `${ym.substring(0, 4)}|${no}`;
      const x = byItem.get(k) || { q: 0, c: 0 };
      x.q += q; x.c += c;
      byItem.set(k, x);
    }
    // Variantes del mismo producto (52327DE / 52327EN / …V2): por el número base, si el artículo exacto no se compró
    const base = (no: string) => no.match(/^\d{4,}/)?.[0] || no;
    const byBase = new Map<string, { q: number; c: number }>();
    for (const [k, x] of byItem) {
      if (x.q <= 0 || x.c <= 0) continue;
      const [ys, no] = k.split('|');
      const kb = `${ys}|${base(no)}`;
      const v = byBase.get(kb) || { q: 0, c: 0 };
      v.q += x.q; v.c += x.c;
      byBase.set(kb, v);
    }
    for (const [k, x] of byItem) {
      const [ys, no] = k.split('|');
      const y = Number(ys);
      if (y < FIRST_YEAR || x.q <= 0 || x.c <= 0) continue;
      const bu0 = d.info[no]?.[1] || '';
      const bu = BUS.includes(bu0 as any) ? bu0 : '';
      out[y] = out[y] || {};
      const a = out[y][bu] = out[y][bu] || pZero();
      a.cost += x.c; a.units += x.q; a.items++;
      let uvp = Number(d.info[no]?.[2]) || 0;
      // UVP de la ficha en otra unidad (precio de compra < 5 % o > 60 % del UVP; lo normal es 13–20 %): p. ej. 51702
      // comprado a 0,68 € con UVP 95,76 € (el del display) o 66720 VE6 a 36,6 € con UVP 29,99 € (el de una unidad)
      if (uvp > 0 && (x.c / x.q / uvp < UVP_MIN || x.c / x.q / uvp > UVP_MAX)) { a.oddV += x.c; uvp = 0; }
      if (uvp > 0) { a.lV += x.c; a.lbV += x.q * uvp; }
      let prev = byItem.get(`${y - 1}|${no}`);
      if (!prev || prev.q <= 0 || prev.c <= 0) prev = byBase.get(`${y - 1}|${base(no)}`);
      if (!prev || prev.q <= 0 || prev.c <= 0) continue;
      const r = (x.c / x.q) / (prev.c / prev.q);
      // Saltos de ×2 o ÷2: cambio de unidad (display ↔ unidad), no de precio
      if (r >= 2 || r <= 0.5) { a.outliers++; continue; }
      a.common += x.c; a.p1 += x.c; a.p0 += x.q * (prev.c / prev.q);
    }
    return out;
  }, [purch.data, fromM, toM]);
  const pSum = (y: number, bus: string[]) => {
    const a = pZero();
    for (const b of bus) { const x = purchAgg[y]?.[b]; if (!x) continue; for (const k of Object.keys(a) as (keyof PAgg)[]) a[k] += x[k]; }
    return a;
  };
  // Purchase Value: subida del precio de cada artículo frente al año anterior (mismos artículos), ponderada por las unidades
  const pChange = (a: PAgg) => (a.p0 ? a.p1 / a.p0 - 1 : null);
  // Parte de las compras que entra: comparada (Purchase Value) o con HAP (UVP) válido
  const pCommon = (a: PAgg) => (priceBase === 'uvp' ? a.lV : a.common);
  // Nivel: compras ÷ HAP (UVP), p. ej. el precio de compra es el 19 % del UVP
  const pLevel = (a: PAgg) => (priceBase === 'uvp' && a.lbV ? a.lV / a.lbV : null);
  const baseName = 'HAP (UVP)';
  // Variación del nivel compras ÷ UVP frente al año anterior (todas las compras con UVP, también artículos nuevos), en pp
  const pLevelChg = (y: number, bus: string[] = BUS.filter(b => sel.has(b))) => {
    const a = pLevel(pSum(y, bus)), b = pLevel(pSum(y - 1, bus));
    return a === null || !b ? null : a / b - 1;
  };
  const pPp = (y: number, bus: string[]) => { const a = pLevel(pSum(y, bus)), b = pLevel(pSum(y - 1, bus)); return a === null || b === null ? null : (a - b) * 100; };
  // Subida en %
  const fmtChange = (c: number | null) => (c === null ? '–' : `${c > 0 ? '+' : ''}${pct(c * 100, 1)}`);
  const priceSelector = (note: string) => (
    <div className="flex flex-wrap items-center gap-3">
      <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">{t('Price change on')}</span>
      <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-sm">
        {([['uvp', 'HAP (UVP)'], ['prev', 'Purchase Value']] as [PriceBase, string][]).map(([k, l]) => (
          <button key={k} onClick={() => changePriceBase(k)}
            className={`px-3 py-1.5 font-semibold ${priceBase === k ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}>{l}</button>
        ))}
      </div>
      <span className="text-xs text-gray-500">{note}</span>
    </div>
  );
  const pIndex = (upTo: number) => {   // índice acumulado desde el primer año (base 100), solo Purchase Value
    let idx = 100;
    for (const y of years) {
      if (y === years[0] || y > upTo) continue;
      const c = pChange(pSum(y, BUS.filter(b => sel.has(b))));
      if (c !== null) idx *= 1 + c;
    }
    return idx;
  };
  type PRow = { y: number; a: PAgg };
  const pRows: PRow[] = years.map(y => ({ y, a: pSum(y, BUS.filter(b => sel.has(b))) }));
  const pt = useSortable(pRows, {
    y: r => r.y, cost: r => r.a.cost, units: r => r.a.units, items: r => r.a.items,
    change: r => pChange(r.a), index: r => pIndex(r.y), level: r => pLevel(r.a), lchg: r => pPp(r.y, BUS.filter(b => sel.has(b))), coverage: r => (r.a.cost ? pCommon(r.a) / r.a.cost : null),
  });

  // Almacenaje sobre el valor del inventario a fin de mes (M+F + HUETTEMANN): % = Lagerkosten del mes ÷ valor del stock
  const invByMonth = useMemo(() => {
    const cost = new Map<string, number>(), value = new Map<string, number>();
    for (const r of (stor.data?.rows || []) as [string, string, number, number][]) {
      const [ym, b0] = r; const v = storCost(r);
      const bu = BUS.includes(b0 as any) ? b0 : '';
      if (sel.has(bu)) cost.set(ym, (cost.get(ym) || 0) + v);
    }
    for (const [ym, b0, , st] of (inv.data?.rows || []) as [string, string, number, number][]) {
      const bu = BUS.includes(b0 as any) ? b0 : '';
      if (sel.has(bu)) value.set(ym, (value.get(ym) || 0) + st);
    }
    return { cost, value };
  }, [stor.data, inv.data, sel, byPallet]);
  const ymY = (y: number, m: number) => `${y}-${String(m).padStart(2, '0')}`;
  const invPct = (y: number, m: number) => {
    const c = invByMonth.cost.get(ymY(y, m)), v = invByMonth.value.get(ymY(y, m));
    return c != null && v && inMonths(m, y) ? c / v : null;
  };
  const invYear = (y: number) => {
    let cost = 0, value = 0, n = 0;
    for (let m = 1; m <= 12; m++) {
      const c = invByMonth.cost.get(ymY(y, m)), v = invByMonth.value.get(ymY(y, m));
      if (c == null || !v || !inMonths(m, y)) continue;
      cost += c; value += v; n++;
    }
    return { cost, avgValue: n ? value / n : 0, monthly: value ? cost / value : null, annual: value ? (cost / value) * 12 : null, n };
  };
  const invMonths = Array.from({ length: 12 }, (_, i) => i + 1).filter(m => m >= fromM && m <= toM);
  // € por m³ al mes (Lagerkosten total ÷ m³ en almacén; igual para todas las BU porque el reparto es por m³)
  const m3Year = (y: number) => {
    let cost = 0, m3 = 0, n = 0;
    for (const mo of stor.data?.months || []) {
      if (Number(mo.month.substring(0, 4)) !== y || !mo.m3 || !inMonths(Number(mo.month.substring(5, 7)), y)) continue;
      cost += mo.cost; m3 += mo.m3; n++;
    }
    let pc = 0, pal = 0;
    for (const mo of stor.data?.months || []) {
      if (Number(mo.month.substring(0, 4)) !== y || !mo.pallets || !inMonths(Number(mo.month.substring(5, 7)), y)) continue;
      pc += mo.cost; pal += mo.pallets;
    }
    return { perM3: m3 ? cost / m3 : null, avgM3: n ? m3 / n : 0, perPal: pal ? pc / pal : null, avgPal: n ? pal / n : 0 };
  };
  const pctDelta = (x: number | null, y: number | null, digits = 2) => {
    if (x === null || y === null) return <span className="text-gray-300">–</span>;
    const d = (x - y) * 100, rel = y ? ((x - y) / y) * 100 : null;
    return <span className={d > 0.005 ? 'text-[#C0392B]' : d < -0.005 ? 'text-[#2E7D4F]' : 'text-gray-500'}>{d > 0 ? '+' : ''}{num(d, digits)} pp{rel !== null && <span className="text-[11px] text-gray-500"> ({rel > 0 ? '+' : ''}{num(rel, 0)} %)</span>}</span>;
  };

  // Venta y coste logístico por Shipment Method (LM, sin Main Item): coste = Total Charges de Logistic Cost enlazado a cada
  // factura, escalado a la cuenta 6740 00 de cada mes, todos los años. El campo Logistic_Cost de la LM no se usa: es el total del documento repetido en cada línea
  // (sumado por línea lo multiplica) y solo viene informado desde ~10/2026, así que dejaba 2026 casi sin coste.
  type ShipAgg = { sales: number; table: number; lm: number; inv: number; pal: number; shp: number; invNo: number; salesNo: number };
  // Por año × BU × método (el dashboard lo necesita por BU, sin el filtro de BUs); shipAgg = las BUs elegidas
  const shipByBu = useMemo(() => {
    const out: Record<number, Record<string, Record<string, ShipAgg>>> = {};
    for (const y of years) {
      out[y] = {};
      const d = sales[y]?.data;
      const rowsY = (d?.byShipment || []) as [number, string, string, number, number, number, number?, number?, number?, number?, number?][];
      // Escalado a la cuenta 6740 00 del mes, como en la tabla de arriba: factor = cuenta ÷ Total Charges del mes (también
      // intercompañía, que queda fuera); un mes sin Total Charges reparte la cuenta por la venta
      const tableM = Array(13).fill(0), salesM = Array(13).fill(0);
      for (const [m, , , sv, tb] of rowsY) { tableM[m] += tb; salesM[m] += sv; }
      if (d?.logisticTotal) for (let m = 1; m <= 12; m++) tableM[m] = d.logisticTotal[m - 1] || tableM[m];
      for (const [m, b0, method, sv, tb0, lm, iv, pl, sh, ino, sno] of rowsY) {
        const bu = BUS.includes(b0 as any) ? b0 : '';
        if (!inMonths(m, y)) continue;
        const gl = d?.shippingGl?.[m - 1];
        const tb = gl == null ? tb0 : tableM[m] ? tb0 * (gl / tableM[m]) : salesM[m] ? gl * (sv / salesM[m]) : 0;
        const byM = out[y][bu] = out[y][bu] || {};
        const a = byM[method] = byM[method] || { sales: 0, table: 0, lm: 0, inv: 0, pal: 0, shp: 0, invNo: 0, salesNo: 0 };
        a.sales += sv; a.table += tb; a.lm += lm; a.inv += iv || 0; a.pal += pl || 0; a.shp += sh || 0; a.invNo += ino || 0; a.salesNo += sno || 0;
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sales, years, fromM, toM]);
  const shipSum = (y: number, bus: Iterable<string>) => {
    const out: Record<string, ShipAgg> = {};
    for (const b of bus) for (const [m, a] of Object.entries(shipByBu[y]?.[b] || {})) {
      const x = out[m] = out[m] || { sales: 0, table: 0, lm: 0, inv: 0, pal: 0, shp: 0, invNo: 0, salesNo: 0 };
      for (const k of Object.keys(x) as (keyof ShipAgg)[]) x[k] += a[k];
    }
    return out;
  };
  const shipAgg = useMemo(() => Object.fromEntries(years.map(y => [y, shipSum(y, sel)])) as Record<number, Record<string, ShipAgg>>,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shipByBu, sel, years]);
  // Filtro de shipment methods (vacío = todos); se recuerda en el navegador
  const [shipOff, setShipOff] = useState<Set<string>>(new Set());
  useEffect(() => { try { const a = JSON.parse(store.get('costsIncrease:shipOff') || '[]'); if (Array.isArray(a)) setShipOff(new Set(a)); } catch { /* ignorar */ } }, []);
  const changeShipOff = (n: Set<string>) => { setShipOff(n); store.set('costsIncrease:shipOff', JSON.stringify([...n])); };
  const shipCost = (_y: number, a?: ShipAgg) => (a ? a.table : 0);
  const shipAll = (y: number) => Object.values(shipAgg[y] || {}).reduce((t, a) => t + a.sales, 0);
  const shipTotal = (y: number) => Object.entries(shipAgg[y] || {}).filter(([m]) => !shipOff.has(m)).map(([, a]) => a).reduce((t, a) => ({ sales: t.sales + a.sales, cost: t.cost + shipCost(y, a) }), { sales: 0, cost: 0 });
  const shipMethods = useMemo(() => [...new Set(years.flatMap(y => Object.keys(shipAgg[y] || {})))], [shipAgg, years]);
  const lastY = years[years.length - 1];
  // Medias por factura y por pallet de cada método, y su variación del último año frente al anterior
  const shipAvg = (y: number, m: string) => {
    const a = shipAgg[y]?.[m]; if (!a) return null;
    // Medias solo con las facturas que tienen coste logístico (las que no lo tienen bajarían las medias)
    const c = shipCost(y, a), invC = a.inv - a.invNo, salesC = a.sales - a.salesNo;
    // Sin muestra suficiente (menos de 20 facturas con coste o menos de la mitad de las facturas): sin medias
    if (invC < 20 || invC < a.inv / 2) return { inv: a.inv, invNo: a.invNo, salesInv: null, costInv: null, palInv: null, costPal: null, rate: null, few: true };
    return { few: false, inv: a.inv, invNo: a.invNo, salesInv: invC > 0.5 ? salesC / invC : null, costInv: invC > 0.5 ? c / invC : null, palInv: invC > 0.5 ? a.pal / invC : null,
      costPal: a.pal ? a.table / a.pal : null, rate: salesC > 0 && c ? c / salesC : null };
  };
  const relDelta = (x: number | null | undefined, y: number | null | undefined) => (x != null && y ? x / y - 1 : null);
  const prevY = years[years.length - 2];
  const shipA = useSortable(shipMethods.filter(m => !shipOff.has(m) && m !== '(not linked)'), {
    method: m => m,
    ...Object.fromEntries(years.flatMap(y => [
      [`i${y}`, (m: string) => shipAvg(y, m)?.inv ?? null], [`n${y}`, (m: string) => shipAvg(y, m)?.invNo ?? null], [`s${y}`, (m: string) => shipAvg(y, m)?.salesInv ?? null],
      [`r${y}`, (m: string) => shipAvg(y, m)?.rate ?? null],
      [`c${y}`, (m: string) => shipAvg(y, m)?.costInv ?? null], [`p${y}`, (m: string) => shipAvg(y, m)?.palInv ?? null],
      [`e${y}`, (m: string) => shipAvg(y, m)?.costPal ?? null],
    ])),
    dS: m => relDelta(shipAvg(lastY, m)?.salesInv, shipAvg(prevY, m)?.salesInv),
    dC: m => relDelta(shipAvg(lastY, m)?.costInv, shipAvg(prevY, m)?.costInv),
    dE: m => relDelta(shipAvg(lastY, m)?.costPal, shipAvg(prevY, m)?.costPal),
    dR: m => { const a = shipAvg(lastY, m)?.rate, b = shipAvg(prevY, m)?.rate; return a != null && b != null ? a - b : null; },
  } as Record<string, (m: string) => string | number | null>);
  // Logistic % of sales de un método y su variación frente al año anterior en pp (% relativo en el tooltip)
  const shipRate = (y: number, a?: ShipAgg) => (a?.sales && shipCost(y, a) ? shipCost(y, a) / a.sales : null);
  const shipRateDelta = (x: number | null, z: number | null) => ppDelta(x, z);
  const shipLabel = (m: string) => (m === '(not linked)' ? t('(shipments without invoice)') : m === '(blank)' ? t('(no shipment method)') : m);
  const shipT = useSortable(shipMethods.filter(m => !shipOff.has(m)), {
    method: m => m,
    ...Object.fromEntries(years.flatMap(y => [
      [`s${y}`, (m: string) => shipAgg[y]?.[m]?.sales ?? null],
      [`p${y}`, (m: string) => { const t = shipAll(y); return t ? (shipAgg[y]?.[m]?.sales || 0) / t : null; }],
      [`c${y}`, (m: string) => shipCost(y, shipAgg[y]?.[m]) || null],
      [`r${y}`, (m: string) => { const a = shipAgg[y]?.[m]; return a?.sales ? shipCost(y, a) / a.sales : null; }],
      [`d${y}`, (m: string) => { const x = shipRate(y, shipAgg[y]?.[m]), z = shipRate(y - 1, shipAgg[y - 1]?.[m]); return x !== null && z !== null ? x - z : null; }],
    ])),
  } as Record<string, (m: string) => string | number | null>);

  const estCount = useMemo(() => {
    let n = 0, prev = 0, mix = 0;
    for (const c of imp.data?.containers || []) {
      for (const k of COMPS) if (c.est[k]) { n++; if (c.est[k] !== 'month') prev++; }
      if (c.alloc === 'mix') mix++;
    }
    return { n, prev, mix };
  }, [imp.data]);

  // ---------- Dashboard Price Increase Analysis YoY (Anna, 11/12/2026) ----------
  // Año elegido frente al anterior; todo en pp (diferencia entre los % de cada año)
  const [dashYear, setDashYear] = useState(thisYear);
  useEffect(() => { const v = Number(store.get('costsIncrease:dashYear')); if (v > FIRST_YEAR && v <= thisYear) setDashYear(v); }, [thisYear]);
  const [future, setFuture] = useState<Future>(FUTURE_DEFAULT);
  const [futureMsg, setFutureMsg] = useState<{ from: number | null; error: string | null }>({ from: null, error: null });
  useEffect(() => {
    if (!isGmbh) return;
    fetch(`/api/costs-increase?part=future&year=${dashYear}`, { cache: 'no-store' })
      .then(async r => { const d = await r.json(); if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`);
        setFuture({ ...FUTURE_DEFAULT, ...(d.values || {}) }); setFutureMsg({ from: d.from, error: null }); })
      .catch(e => setFutureMsg({ from: null, error: e.message }));
  }, [dashYear, isGmbh]);
  const saveFuture = (next: Future) => {
    setFuture(next);
    fetch('/api/costs-increase', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ future: { year: dashYear, values: next } }) })
      .then(async r => { const d = await r.json(); if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`); setFutureMsg({ from: dashYear, error: null }); })
      .catch(e => setFutureMsg(m => ({ ...m, error: e.message })));
  };
  // Sell-in (Commercial Analysis): mismas fuentes y exclusiones que esa página (sin componentes, unidades Raw Article)
  const [sellRaw, setSellRaw] = useState<Load<SellInAgg> & { warnings: string[] }>({ data: null, loading: false, error: null, warnings: [] });
  useEffect(() => {
    if (!isGmbh) return;
    let stop = false;
    setSellRaw(s => ({ ...s, loading: true, error: null }));
    const get = (u: string) => fetch(u, { cache: 'no-store' }).then(async r => { const d = await r.json(); if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`); return d; });
    const calls = [dashYear - 1, dashYear].flatMap(y => SELLIN_COMPANIES.map(c => get(`/api/commercial/facts?company=${c}&year=${y}`)
      .then(d => ({ y, c, d, err: null as string | null })).catch(e => ({ y, c, d: null, err: e.message as string }))));
    Promise.all([get('/api/commercial/dims'), Promise.all(calls)]).then(([dims, facts]) => {
      if (stop) return;
      const buOf = new Map<string, string>((dims.items || []).map((i: any) => [i.no, i.bu || '']));
      for (const f of facts) for (const i of f.d?.items || []) buOf.set(i.no, i.bu || '');
      const out: SellInAgg = {};
      for (const f of facts) {
        if (!f.d) continue;
        for (const r of f.d.rows as (string | number)[][]) {
          if (r[2] === 2) continue;   // componentes (Commercial Analysis: component = false)
          const m = Number(r[0]); const bu = buOf.get(String(r[7])) ?? '';
          const a = (out[f.y] = out[f.y] || {})[bu] = out[f.y][bu] || { amt: Array(13).fill(0), qty: Array(13).fill(0) };
          a.amt[m] += (Number(r[9]) || 0) + (Number(r[12]) || 0);
          a.qty[m] += (Number(r[10]) || 0) + (Number(r[13]) || 0);
        }
      }
      setSellRaw({ data: out, loading: false, error: null, warnings: facts.filter(f => f.err).map(f => `${f.c} ${f.y}: ${f.err}`) });
    }).catch(e => { if (!stop) setSellRaw({ data: null, loading: false, error: e.message, warnings: [] }); });
    return () => { stop = true; };
  }, [dashYear, isGmbh, reload]);
  // Sell-in por año × BU en los meses elegidos
  const sellIn = useMemo(() => {
    const out: Record<number, Record<string, { amt: number; qty: number }>> = {};
    for (const [ys, byBu] of Object.entries(sellRaw.data || {})) for (const [bu, a] of Object.entries(byBu)) {
      let amt = 0, qty = 0;
      for (let m = fromM; m <= toM; m++) { amt += a.amt[m]; qty += a.qty[m]; }
      (out[Number(ys)] = out[Number(ys)] || {})[bu] = { amt, qty };
    }
    return out;
  }, [sellRaw.data, fromM, toM]);
  const sellSum = (y: number, bus?: string[]) => {
    let amt = 0, qty = 0;
    for (const [bu, a] of Object.entries(sellIn[y] || {})) if (!bus || bus.includes(bu)) { amt += a.amt; qty += a.qty; }
    return { amt, qty, avg: qty ? amt / qty : null };
  };
  const ppOf = (x: number | null, z: number | null) => (x === null || z === null ? null : (x - z) * 100);
  const sumPp = (...v: (number | null | undefined)[]) => { const xs = v.filter((x): x is number => x != null); return xs.length ? xs.reduce((a, b) => a + b, 0) : null; };
  // Product = compras ÷ HAP (UVP) (tabla de evolución del precio de compra); Import y Storage = % sobre HAP (UVP);
  // fletes = Logistic % of sales (venta neta) de los Shipment Methods DDP y FCA
  const uvpLvl = (y: number, bus: string[]) => { const a = pSum(y, bus); return a.lbV ? a.lV / a.lbV : null; };
  const freightRate = (y: number, bus: string[], code: string) => {
    let sv = 0, cost = 0;
    for (const [m, a] of Object.entries(shipSum(y, bus))) if (m.toUpperCase() === code) { sv += a.sales; cost += a.table; }
    return sv && cost ? cost / sv : null;
  };
  const dash = useMemo(() => {
    const y = dashYear, p = dashYear - 1;
    return Object.fromEntries(DASH_COLS.map(col => {
      const r = (k: T2Key) => ppOf(t2Rate(t2Sum(y, col.bus, 'uvp'), k), t2Rate(t2Sum(p, col.bus, 'uvp'), k));
      const now = {
        product: ppOf(uvpLvl(y, col.bus), uvpLvl(p, col.bus)), import: r('importTotal'), storage: r('storage'),
        ddp: ppOf(freightRate(y, col.bus, 'DDP'), freightRate(p, col.bus, 'DDP')), fca: ppOf(freightRate(y, col.bus, 'FCA'), freightRate(p, col.bus, 'FCA')),
      };
      const a = sellSum(y, col.key === 'ALL' ? undefined : col.bus), b = sellSum(p, col.key === 'ALL' ? undefined : col.bus);
      const totalFca = sumPp(now.product, future.assembly[col.key], now.import, now.storage, future.packing[col.key]);
      const freight = now.fca;   // como en el Excel de Anna: Freight Costs = el flete FCA del bloque NOW
      const totalDdp = sumPp(totalFca, freight);
      const opex = col.key === 'ALL' && future.opexCur != null && future.opexPrev != null ? future.opexCur - future.opexPrev : null;
      return [col.key, {
        ...now, totalDdp: sumPp(now.product, now.import, now.storage, now.ddp), totalFcaNow: sumPp(now.product, now.import, now.storage, now.fca),
        fTotalFca: totalFca, freight, fTotalDdp: totalDdp, opex,
        priceEur: a.avg !== null && b.avg !== null ? a.avg - b.avg : null, pricePct: a.avg !== null && b.avg ? (a.avg / b.avg - 1) * 100 : null,
        priceFca: totalFca === null && opex === null ? null : (opex || 0) + (totalFca || 0),
        priceDdp: totalDdp === null && opex === null ? null : (opex || 0) + (totalDdp || 0),
      }];
    })) as Record<string, Record<string, number | null>>;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dashYear, t2, purchAgg, shipByBu, sellIn, future, storAggUvp, impVal, invCostAgg]);
  const allD = dash.ALL || {};
  const target = {
    fca: allD.fTotalFca == null && allD.opex == null ? null : (allD.fTotalFca || 0) + (allD.opex || 0) * (future.fcaFactor ?? 0),
    ddp: allD.fTotalDdp == null && allD.opex == null ? null : (allD.fTotalDdp || 0) + (allD.opex || 0) * (future.ddpFactor ?? 0),
  };
  const fmtPp = (v: number | null | undefined, digits = 2) => (v == null ? <span className="text-gray-300">–</span>
    : <span className={v > 0.005 ? 'text-[#C0392B]' : v < -0.005 ? 'text-[#2E7D4F]' : 'text-gray-500'}>{v > 0 ? '+' : ''}{num(v, digits)} pp</span>);
  // Tabla del precio medio de venta por BU
  type SellRow = { bu: string };
  const sellBus = useMemo<SellRow[]>(() => [...new Set([...Object.keys(sellIn[dashYear] || {}), ...Object.keys(sellIn[dashYear - 1] || {})])]
    .filter(b => sellSum(dashYear, [b]).amt || sellSum(dashYear - 1, [b]).amt).map(bu => ({ bu })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sellIn, dashYear]);
  const sellT = useSortable(sellBus, {
    bu: r => buLabel(r.bu),
    pa: r => sellSum(dashYear - 1, [r.bu]).amt, pq: r => sellSum(dashYear - 1, [r.bu]).qty, pv: r => sellSum(dashYear - 1, [r.bu]).avg,
    ca: r => sellSum(dashYear, [r.bu]).amt, cq: r => sellSum(dashYear, [r.bu]).qty, cv: r => sellSum(dashYear, [r.bu]).avg,
    d: r => { const a = sellSum(dashYear, [r.bu]).avg, b = sellSum(dashYear - 1, [r.bu]).avg; return a !== null && b ? a / b - 1 : null; },
  });

  // Almacenaje por mes y por producto
  const stMonths = useMemo(() => (stor.data?.months || []).filter(m => inMonths(Number(m.month.substring(5, 7)), Number(m.month.substring(0, 4)))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stor.data, fromM, toM, sales]);
  const stM = useSortable(stMonths, {
    month: m => m.month, cost: m => m.cost, m3: m => m.m3, perM3: m => (m.m3 ? m.cost / m.m3 : null),
    pallets: m => m.pallets ?? null, perPal: m => (m.pallets ? m.cost / m.pallets : null),
    noVol: m => (m.units ? m.unitsNoVol / m.units : null), skus: m => m.skus,
  });
  type StItem = { no: string; desc: string; bu: string; cost: number; m3: number; pal: number | null; sales: number | null };
  const stItems = useMemo<StItem[]>(() => {
    const d = stor.data;
    if (!d) return [];
    const salesOf = sales[stYear]?.data?.items || {};
    return (d.items as [string, number, number, number, number?, number?][]).filter(([no, y]) => y === stYear && sel.has(BUS.includes(d.info[no]?.[1] as any) ? d.info[no][1] : ''))
      .map(([no, , cost, m3, costP, pal]) => ({ no, desc: d.info[no]?.[0] || '', bu: d.info[no]?.[1] || '', cost: byPallet && costP != null ? costP : cost, m3, pal: pal ?? null, sales: salesOf[no] ?? null }))
      .sort((a, b) => b.cost - a.cost);
  }, [stor.data, sales, stYear, sel, byPallet]);
  const stI = useSortable(stItems, {
    no: r => r.no, desc: r => r.desc, bu: r => r.bu, m3: r => r.m3, pal: r => r.pal, cost: r => r.cost, sales: r => r.sales,
    perEur: r => (r.sales && r.sales > 0 ? r.cost / r.sales : null),
  });

  const ymOf = (m: number) => `${thisYear}-${String(m).padStart(2, '0')}`;
  const td = 'py-1.5 px-2 text-right font-mono tabular-nums whitespace-nowrap';
  const th = 'py-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 whitespace-nowrap text-right';
  const cutEnd = lastYear ? (lastM(thisYear) < Number(lastYear.to.substring(5, 7)) ? new Date(Date.UTC(thisYear, lastM(thisYear), 0)).toISOString().substring(0, 10) : lastYear.to) : '';
  const cutMonths = lastYear ? Array.from({ length: Number(lastYear.to.substring(5, 7)) - lastM(thisYear) }, (_, i) => `${thisYear}-${String(lastM(thisYear) + 1 + i).padStart(2, '0')}`) : [];
  const yearLabel = (y: number) => (y === thisYear && lastYear ? `${y} (${lastM(y) < 12 ? `${fmt.monthCode(`${y}-01`).substring(0, 2)}–${fmt.monthCode(ymOf(lastM(y))).substring(0, 2)}` : t('YTD')})` : String(y));

  return (
    <div className="rpt-root min-h-screen bg-[#F3F4F7] pb-24">
      <header className="rpt-header sticky top-0 z-20 bg-white border-b border-gray-200">
        <div className="w-full px-4 md:px-8 py-3 flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="flex items-center gap-4 mr-auto">
            <Image src="/logo.png" alt="Craze Group" width={104} height={50} className="object-contain" />
            <div>
              <p className="font-bold text-gray-900 leading-tight">Costs Increase Revision</p>
              <p className="text-xs text-gray-500">
                {FIRST_YEAR} – {cutEnd ? fmt.date(cutEnd) : thisYear} · CRAZE GmbH
                {lastYear && <> · {t('calculated {date}', { date: new Date(lastYear.computedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) })}</>}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex rounded-lg border border-gray-300 overflow-hidden text-sm">
              {([[false, '€ per € invoiced'], [true, 'Amounts €']] as const).map(([v, l]) => (
                <button key={l} onClick={() => { setAsAmount(v); store.set('costsIncrease:amount', v ? '1' : '0'); }}
                  className={`px-3 py-1.5 font-semibold ${asAmount === v ? 'bg-gray-900 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>{t(l)}</button>
              ))}
            </div>
            <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 hidden sm:inline">{t('Months')}</span>
            <select value={fromM} onChange={e => { const v = Number(e.target.value); setFromM(v); if (v > toM) setToM(v); }} className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm font-semibold bg-white" title={t('From')}>
              {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{fmt.monthCode(ymOf(m)).substring(0, 2)}</option>)}
            </select>
            <span className="text-gray-400">–</span>
            <select value={toM} onChange={e => { const v = Number(e.target.value); setToM(v); if (v < fromM) setFromM(v); }} className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm font-semibold bg-white" title={t('Until')}>
              {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{fmt.monthCode(ymOf(m)).substring(0, 2)}</option>)}
            </select>
            {(fromM !== 1 || toM !== 12) && <button onClick={() => { setFromM(1); setToM(12); }} className="text-xs text-gray-500 underline hover:text-gray-900">{t('Whole year')}</button>}
            <input ref={fileRef} type="file" accept=".xlsx,.xlsm,.xls" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} />
            <button onClick={() => fileRef.current?.click()} disabled={upload.busy || !isGmbh}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-40"
              title={t('Excel COGS (sheet COST OF GOODS) with the import costs per container')}>
              <Upload size={14} className={upload.busy ? 'animate-pulse' : ''} />{t('Upload COGS Excel')}
            </button>
            <button onClick={() => setReload(r => ({ n: r.n + 1, force: true }))} disabled={loadingAny} title={t('Recalculate from BC')}
              className="p-2 rounded-lg border border-gray-300 bg-white text-gray-600 hover:text-gray-900 disabled:opacity-40">
              <RefreshCw size={16} className={loadingAny ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>
        <div className="w-full px-4 md:px-8 pb-3 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 mr-1">Business Unit</span>
          {BUS.map(b => (
            <button key={b || 'none'} onClick={() => toggleBu(b)}
              className={`px-3 py-1 rounded-full border text-xs font-semibold ${sel.has(b) ? 'bg-[#C8186C] border-[#C8186C] text-white' : 'bg-white border-gray-300 text-gray-600 hover:bg-gray-50'}`}>
              {buLabel(b)}
            </button>
          ))}
          <button onClick={() => changeSel(new Set(BUS))} className="text-xs text-gray-500 underline hover:text-gray-900 ml-1">{t('All BUs')}</button>
          {upload.msg && <span className="text-xs text-[#2E7D4F] ml-3">{upload.msg}</span>}
          {upload.error && <span className="text-xs text-red-600 ml-3">{tx(upload.error)}</span>}
        </div>
      </header>

      <main className="w-full px-4 md:px-8 pt-6 space-y-8">
        {!isGmbh ? <p className="text-sm text-gray-600">{t('Costs Increase Revision is only available for CRAZE GmbH: select it in the menu.')}</p>
          : errors.length && !ready ? <ErrorBox message={errors.join(' · ')} />
          : !ready ? <Loading text={t('Calculating the costs per euro invoiced (the first time it can take a couple of minutes)…')} />
          : (
            <>
              {errors.length > 0 && <ErrorBox message={errors.join(' · ')} />}
              {!imp.data?.file && <p className="text-sm bg-amber-50 border border-amber-200 text-amber-800 rounded-lg px-3 py-2">{t('Upload the COGS Excel to see the import costs.')}</p>}

              <Section title={t('Price Increase Analysis YoY')}
                source={t('{year} vs {prev} · differences in percentage points between the % of each year; import and storage on HAP (UVP), freight on net sales, product = purchases ÷ HAP (UVP); detail in the tables below', { year: yearLabel(dashYear), prev: String(dashYear - 1) })}>
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">{t('Year')}</span>
                  <select value={dashYear} onChange={e => { const v = Number(e.target.value); setDashYear(v); store.set('costsIncrease:dashYear', String(v)); }}
                    className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm font-semibold bg-white">
                    {years.slice(1).map(y => <option key={y} value={y}>{y} vs {y - 1}</option>)}
                  </select>
                  {futureMsg.error && <span className="text-xs text-red-600">{tx(futureMsg.error)}</span>}
                  {!futureMsg.error && futureMsg.from != null && futureMsg.from !== dashYear && <span className="text-xs text-amber-700">{t('Manual values taken from {year}: changing one saves them for {current}', { year: String(futureMsg.from), current: String(dashYear) })}</span>}
                </div>
                <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
                  <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                    <table className="w-full text-sm">
                      <thead className="bg-gray-50 border-b border-gray-200">
                        <tr>
                          <th className={`${th} text-left`}>NOW · {t('Cost Type')}</th>
                          {DASH_COLS.map(c => <th key={c.key} className={th}>{c.label}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {([['product', 'Product', 'purchases ÷ HAP (UVP)'], ['import', 'Import', 'on HAP (UVP)'], ['storage', 'Storage', 'on HAP (UVP)'],
                          ['ddp', 'DDP Outgoing Freight', 'on net sales'], ['fca', 'FCA Outgoing Freight', 'on net sales']] as const).map(([k, l, note]) => (
                          <tr key={k} className="border-t border-gray-100">
                            <td className="py-1.5 px-2 whitespace-nowrap font-semibold text-gray-900">{t(l)} <span className="text-[11px] font-normal text-gray-400">{t(note)}</span></td>
                            {DASH_COLS.map(c => <td key={c.key} className={td}>{fmtPp(dash[c.key]?.[k])}</td>)}
                          </tr>
                        ))}
                        {([['totalDdp', 'TOTAL DDP Increase'], ['totalFcaNow', 'TOTAL FCA Increase']] as const).map(([k, l], i) => (
                          <tr key={k} className={`${i === 0 ? 'border-t-2 border-gray-900' : 'border-t border-gray-100'} font-semibold`}>
                            <td className="py-2 px-2 whitespace-nowrap">{t(l)}</td>
                            {DASH_COLS.map(c => <td key={c.key} className={td}>{fmtPp(dash[c.key]?.[k])}</td>)}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                    <table className="w-full text-sm">
                      <thead className="bg-gray-50 border-b border-gray-200">
                        <tr>
                          <th className={`${th} text-left`}>FUTURE · {t('Product cost increase on UVP')}</th>
                          {DASH_COLS.map(c => <th key={c.key} className={th}>{c.label}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {(() => {
                          const line = (k: string, label: string, cell: (c: typeof DASH_COLS[number]) => React.ReactNode, cls = '') => (
                            <tr key={k} className={`border-t border-gray-100 ${cls}`}>
                              <td className="py-1.5 px-2 whitespace-nowrap">{label}</td>
                              {DASH_COLS.map(c => <td key={c.key} className={td}>{cell(c)}</td>)}
                            </tr>
                          );
                          const input = (field: 'assembly' | 'packing') => (c: typeof DASH_COLS[number]) =>
                            <NumCell value={future[field][c.key]} placeholder="pp" onCommit={v => saveFuture({ ...future, [field]: { ...future[field], [c.key]: v } })} />;
                          const v = (k: string) => (c: typeof DASH_COLS[number]) => fmtPp(dash[c.key]?.[k]);
                          return [
                            line('product', t('Product'), v('product')),
                            line('assembly', t('Assembly'), input('assembly')),
                            line('import', t('Import'), v('import')),
                            line('storage', t('Storage'), v('storage')),
                            line('packing', t('Packing Costs'), input('packing')),
                            line('fTotalFca', t('TOTAL INCREASE FCA'), v('fTotalFca'), 'font-semibold border-t-2 border-gray-900'),
                            line('freight', t('Freight Costs (FCA)'), v('freight')),
                            line('fTotalDdp', t('TOTAL INCREASE DDP'), v('fTotalDdp'), 'font-semibold'),
                            <tr key="opex" className="border-t border-gray-200">
                              <td className="py-1.5 px-2 whitespace-nowrap">{t('Operating Expenses')}
                                <span className="ml-2 inline-flex items-center gap-1 text-[11px] text-gray-500">
                                  <NumCell value={future.opexCur} width="w-14" onCommit={x => saveFuture({ ...future, opexCur: x })} />% {dashYear} −
                                  <NumCell value={future.opexPrev} width="w-14" onCommit={x => saveFuture({ ...future, opexPrev: x })} />% {dashYear - 1}
                                </span>
                              </td>
                              {DASH_COLS.map(c => <td key={c.key} className={td}>{fmtPp(dash[c.key]?.opex)}</td>)}
                            </tr>,
                            line('priceEur', t('Average Unit Selling Price €'), c => { const x = dash[c.key]?.priceEur; return x == null ? '–' : `${x > 0 ? '+' : ''}${eur(x, 2)}`; }, 'border-t border-gray-200'),
                            line('pricePct', t('Average Unit Selling Price %'), c => { const x = dash[c.key]?.pricePct; return x == null ? '–' : `${x > 0 ? '+' : ''}${pct(x, 2)}`; }),
                            line('priceFca', t('PRICE INCREASE FCA'), v('priceFca'), 'font-semibold border-t-2 border-gray-900'),
                            line('priceDdp', t('PRICE INCREASE DDP'), v('priceDdp'), 'font-semibold'),
                            line('diff', t('DIFFERENCE'), c => { const a = dash[c.key]?.priceDdp, b = dash[c.key]?.priceFca; return fmtPp(a == null || b == null ? null : a - b); }),
                          ];
                        })()}
                      </tbody>
                    </table>
                    <table className="w-full text-sm border-t-2 border-gray-900">
                      <thead className="bg-gray-50">
                        <tr>
                          <th className={`${th} text-left`}>ALL</th>
                          <th className={th}>{t('Target')}</th>
                          <th className={th}>{t('Starting point')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {([['fca', 'PRICE INCREASE FCA', 'fcaFactor', 'TOTAL INCREASE FCA'], ['ddp', 'PRICE INCREASE DDP', 'ddpFactor', 'TOTAL INCREASE DDP']] as const).map(([k, l, f, base]) => (
                          <tr key={k} className="border-t border-gray-100">
                            <td className="py-1.5 px-2 whitespace-nowrap font-semibold">{t(l)}
                              <span className="ml-2 inline-flex items-center gap-1 text-[11px] font-normal text-gray-500">= {t(base)} + {t('Operating Expenses')} ×
                                <NumCell value={future[f]} width="w-12" onCommit={x => saveFuture({ ...future, [f]: x })} />
                              </span>
                            </td>
                            <td className={`${td} font-semibold`}>{fmtPp(target[k])}</td>
                            <td className={`${td} font-semibold`}>{fmtPp(target[k] == null ? null : target[k]! + (future.startAdd ?? 0))}</td>
                          </tr>
                        ))}
                        <tr className="border-t border-gray-100 text-[11px] text-gray-500">
                          <td colSpan={3} className="py-1.5 px-2">
                            <span className="inline-flex items-center gap-1">{t('Starting point = target +')}
                              <NumCell value={future.startAdd} width="w-12" onCommit={x => saveFuture({ ...future, startAdd: x })} /> pp
                            </span>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
                <p className="text-xs text-gray-500">{t('Yellow cells are entered by hand (not in BC) and saved per year. Product = change of purchases ÷ HAP (UVP) (Purchase price evolution); Import and Storage = change of their % on HAP (UVP) (table Import logistics and storage); freight = change of Logistic % of sales of the shipment methods DDP and FCA; totals = sum of the rows. Months and Business Units of the columns as in the header (the BU filter does not apply to the dashboard).')}</p>

                <p className="text-xs font-semibold uppercase tracking-wider text-gray-500 pt-2">{t('Unit selling price calculation')}</p>
                {sellRaw.error ? <ErrorBox message={tx(sellRaw.error)} /> : sellRaw.loading && !sellRaw.data ? <Loading text={t('Loading the sell-in of Commercial Analysis…')} /> : (
                  <>
                    {sellRaw.warnings.length > 0 && <ErrorBox message={sellRaw.warnings.map(w => tx(w)).join(' · ')} />}
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <sellT.SortTh k="bu" className={`${th} text-left`}>Business Unit</sellT.SortTh>
                            <sellT.SortTh k="pa" className={th} right>{t('Sell-in {year}', { year: String(dashYear - 1) })}</sellT.SortTh>
                            <sellT.SortTh k="pq" className={th} right>{t('Units {year}', { year: String(dashYear - 1) })}</sellT.SortTh>
                            <sellT.SortTh k="pv" className={th} right>{t('Average unit {year}', { year: String(dashYear - 1) })}</sellT.SortTh>
                            <sellT.SortTh k="ca" className={`${th} border-l border-gray-200`} right>{t('Sell-in {year}', { year: String(dashYear) })}</sellT.SortTh>
                            <sellT.SortTh k="cq" className={th} right>{t('Units {year}', { year: String(dashYear) })}</sellT.SortTh>
                            <sellT.SortTh k="cv" className={th} right>{t('Average unit {year}', { year: String(dashYear) })}</sellT.SortTh>
                            <sellT.SortTh k="d" className={`${th} border-l border-gray-200`} right>Δ %</sellT.SortTh>
                          </tr>
                        </thead>
                        <tbody>
                          {[...sellT.sorted.map(r => ({ key: r.bu, label: buLabel(r.bu), bus: [r.bu] as string[] | undefined, total: false })), { key: '__total', label: t('Total'), bus: undefined, total: true }].map(r => {
                            const a = sellSum(dashYear - 1, r.bus), b = sellSum(dashYear, r.bus);
                            const d = b.avg !== null && a.avg ? b.avg / a.avg - 1 : null;
                            return (
                              <tr key={r.key} className={r.total ? 'border-t-2 border-gray-900 font-semibold' : 'border-t border-gray-100'}>
                                <td className="py-1.5 px-2 whitespace-nowrap font-semibold text-gray-900">{r.label}</td>
                                <td className={td}>{eur(a.amt, 0)}</td>
                                <td className={td}>{num(a.qty, 0)}</td>
                                <td className={td}>{a.avg === null ? '–' : eur(a.avg, 2)}</td>
                                <td className={`${td} border-l border-gray-100`}>{eur(b.amt, 0)}</td>
                                <td className={td}>{num(b.qty, 0)}</td>
                                <td className={td}>{b.avg === null ? '–' : eur(b.avg, 2)}</td>
                                <td className={`${td} border-l border-gray-100 ${d === null ? '' : d > 0.0005 ? 'text-[#2E7D4F]' : d < -0.0005 ? 'text-[#C0392B]' : 'text-gray-500'}`}>{d === null ? '–' : `${d > 0 ? '+' : ''}${pct(d * 100, 2)}`}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <p className="text-xs text-gray-500">{t('Sell-in of Commercial Analysis (invoiced + open orders, Raw Article units, without component lines) of the four companies in EUR, selected months; Commercial Analysis leaves out Customer Group 223 (intercompany), items without product line and the Business Unit PUBLISHING. Average unit = sell-in ÷ units.')}</p>
                  </>
                )}
              </Section>

              <Section title={t('Sales and logistic cost by shipment method')}
                source={`${[...sel].map(buLabel).join(' + ')} · ${t('LM without Main Item rows; logistic cost: {list}', { list: t('account 6740 00 split by the Logistic Cost table linked to each invoice') })}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 mr-1">Shipment Method</span>
                  {shipMethods.map(m => (
                    <button key={m} onClick={() => { const n = new Set(shipOff); if (n.has(m)) n.delete(m); else if (shipMethods.filter(x => !n.has(x)).length > 1) n.add(m); changeShipOff(n); }}
                      className={`px-3 py-1 rounded-full border text-xs font-semibold ${!shipOff.has(m) ? 'bg-gray-900 border-gray-900 text-white' : 'bg-white border-gray-300 text-gray-500 hover:bg-gray-50'}`}>
                      {shipLabel(m)}
                    </button>
                  ))}
                  {shipOff.size > 0 && <button onClick={() => changeShipOff(new Set())} className="text-xs text-gray-500 underline hover:text-gray-900 ml-1">{t('All methods')}</button>}
                </div>
                <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr>
                        <th className={`${th} text-left`} />
                        {years.map(y => <th key={y} colSpan={y > years[0] ? 5 : 4} className={`${th} text-center border-l border-gray-200`}>{yearLabel(y)}</th>)}
                      </tr>
                      <tr>
                        <shipT.SortTh k="method" className={`${th} text-left`}>Shipment Method</shipT.SortTh>
                        {years.flatMap(y => [
                          <shipT.SortTh key={`s${y}`} k={`s${y}`} className={`${th} border-l border-gray-200`} right>{t('Net sales')}</shipT.SortTh>,
                          <shipT.SortTh key={`p${y}`} k={`p${y}`} className={th} right>{t('% of sales')}</shipT.SortTh>,
                          <shipT.SortTh key={`c${y}`} k={`c${y}`} className={th} right>{t('Logistic cost')}</shipT.SortTh>,
                          <shipT.SortTh key={`r${y}`} k={`r${y}`} className={th} right>{t('Logistic % of sales')}</shipT.SortTh>,
                          ...(y > years[0] ? [<shipT.SortTh key={`d${y}`} k={`d${y}`} className={th} right>{t('Δ vs {year}', { year: String(y - 1) })}</shipT.SortTh>] : []),
                        ])}
                      </tr>
                    </thead>
                    <tbody>
                      {shipT.sorted.map(m => (
                        <tr key={m} className="border-t border-gray-100">
                          <td className="py-1.5 px-2 font-semibold text-gray-900 whitespace-nowrap">{shipLabel(m)}</td>
                          {years.flatMap(y => {
                            const a = shipAgg[y]?.[m]; const tot = shipAll(y); const c = shipCost(y, a);
                            return [
                              <td key={`s${y}`} className={`${td} border-l border-gray-100`}>{a?.sales ? fmt.short(a.sales) : '–'}</td>,
                              <td key={`p${y}`} className={td}>{a?.sales && tot ? pct((a.sales / tot) * 100, 1) : '–'}</td>,
                              <td key={`c${y}`} className={td}>{c ? fmt.short(c) : '–'}</td>,
                              <td key={`r${y}`} className={`${td} font-semibold`} title={a?.sales && c ? `${eur(c / a.sales, 3)} / €` : ''}>{a?.sales && c ? pct((c / a.sales) * 100, 1) : '–'}</td>,
                              ...(y > years[0] ? [<td key={`d${y}`} className={td}>{shipRateDelta(shipRate(y, a), shipRate(y - 1, shipAgg[y - 1]?.[m]))}</td>] : []),
                            ];
                          })}
                        </tr>
                      ))}
                      <tr className="border-t-2 border-gray-900 font-semibold">
                        <td className="py-2 px-2">{shipOff.size ? t('Total selected methods') : t('Total')}</td>
                        {years.flatMap(y => { const T = shipTotal(y); const all = shipAll(y); return [
                          <td key={`s${y}`} className={`${td} border-l border-gray-100`}>{fmt.short(T.sales)}</td>,
                          <td key={`p${y}`} className={td}>{all ? pct((T.sales / all) * 100, 1) : '–'}</td>,
                          <td key={`c${y}`} className={td}>{fmt.short(T.cost)}</td>,
                          <td key={`r${y}`} className={td} title={T.sales ? `${eur(T.cost / T.sales, 3)} / €` : ''}>{T.sales ? pct((T.cost / T.sales) * 100, 1) : '–'}</td>,
                          ...(y > years[0] ? [<td key={`d${y}`} className={td}>{(() => { const P = shipTotal(y - 1); return shipRateDelta(T.sales ? T.cost / T.sales : null, P.sales ? P.cost / P.sales : null); })()}</td>] : []),
                        ]; })}
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p className="text-xs text-gray-500">{t('Logistic cost = account 6740 00 Ausgangsfrachten of each month, split among the shipment methods like the Total Charges of Logistic Cost linked to each invoice (a month without Total Charges by sales); shipments without invoice and invoices without LM go to "(shipments without invoice)".')}</p>
                <p className="text-xs font-semibold uppercase tracking-wider text-gray-500 pt-2">{t('Average per invoice')}</p>
                <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr>
                        <th className={`${th} text-left`} />
                        {years.map(y => <th key={y} colSpan={7} className={`${th} text-center border-l border-gray-200`}>{yearLabel(y)}</th>)}
                        {prevY && <th colSpan={4} className={`${th} text-center border-l border-gray-200`}>Δ {lastY} vs {prevY}</th>}
                      </tr>
                      <tr>
                        <shipA.SortTh k="method" className={`${th} text-left`}>Shipment Method</shipA.SortTh>
                        {years.flatMap(y => [
                          <shipA.SortTh key={`i${y}`} k={`i${y}`} className={`${th} border-l border-gray-200`} right>{t('Invoices')}</shipA.SortTh>,
                          <shipA.SortTh key={`n${y}`} k={`n${y}`} className={th} right>{t('Without logistic cost')}</shipA.SortTh>,
                          <shipA.SortTh key={`s${y}`} k={`s${y}`} className={th} right>{t('Net sales / invoice')}</shipA.SortTh>,
                          <shipA.SortTh key={`c${y}`} k={`c${y}`} className={th} right>{t('Logistic / invoice')}</shipA.SortTh>,
                          <shipA.SortTh key={`p${y}`} k={`p${y}`} className={th} right>{t('Pallets / invoice')}</shipA.SortTh>,
                          <shipA.SortTh key={`e${y}`} k={`e${y}`} className={th} right>{t('€ / pallet')}</shipA.SortTh>,
                          <shipA.SortTh key={`r${y}`} k={`r${y}`} className={th} right>{t('Logistic % of sales')}</shipA.SortTh>,
                        ])}
                        {prevY && [
                          <shipA.SortTh key="dS" k="dS" className={`${th} border-l border-gray-200`} right>{t('Net sales / invoice')}</shipA.SortTh>,
                          <shipA.SortTh key="dC" k="dC" className={th} right>{t('Logistic / invoice')}</shipA.SortTh>,
                          <shipA.SortTh key="dE" k="dE" className={th} right>{t('€ / pallet')}</shipA.SortTh>,
                          <shipA.SortTh key="dR" k="dR" className={th} right>{t('Logistic % of sales')}</shipA.SortTh>,
                        ]}
                      </tr>
                    </thead>
                    <tbody>
                      {shipA.sorted.map(m => {
                        const color = (v: number | null, up = 'text-[#C0392B]', down = 'text-[#2E7D4F]') => (v == null ? '' : v > 0.005 ? up : v < -0.005 ? down : 'text-gray-500');
                        const rel = (v: number | null) => (v == null ? '–' : `${v > 0 ? '+' : ''}${pct(v * 100, 1)}`);
                        const a = shipAvg(lastY, m), b = prevY ? shipAvg(prevY, m) : null;
                        const dS = relDelta(a?.salesInv, b?.salesInv), dC = relDelta(a?.costInv, b?.costInv), dE = relDelta(a?.costPal, b?.costPal);
                        const dR = a?.rate != null && b?.rate != null ? a.rate - b.rate : null;
                        return (
                          <tr key={m} className="border-t border-gray-100">
                            <td className="py-1.5 px-2 font-semibold text-gray-900 whitespace-nowrap">{shipLabel(m)}</td>
                            {years.flatMap(y => { const v = shipAvg(y, m); return [
                              <td key={`i${y}`} className={`${td} border-l border-gray-100`}>{v?.inv ? num(v.inv, 0) : '–'}</td>,
                              <td key={`n${y}`} className={`${td} ${v && v.inv && v.invNo / v.inv > 0.1 ? 'text-amber-700' : 'text-gray-500'}`} title={v?.inv ? pct((v.invNo / v.inv) * 100, 0) : ''}>{v?.invNo ? num(v.invNo, 0) : '–'}</td>,
                              <td key={`s${y}`} className={td}>{v?.salesInv != null ? eur(v.salesInv) : '–'}</td>,
                              <td key={`c${y}`} className={td}>{v?.costInv ? eur(v.costInv) : '–'}</td>,
                              <td key={`p${y}`} className={td}>{v?.palInv ? num(v.palInv, 1) : '–'}</td>,
                              <td key={`e${y}`} className={td}>{v?.costPal != null ? eur(v.costPal) : '–'}</td>,
                              <td key={`r${y}`} className={`${td} font-semibold`} title={v?.few ? t('Too few invoices with logistic cost for an average') : v?.rate != null ? `${eur(v.rate, 3)} / €` : ''}>{v?.rate != null ? pct(v.rate * 100, 1) : v?.few ? <span className="text-amber-700 font-normal">{t('few data')}</span> : '–'}</td>,
                            ]; })}
                            {prevY && [
                              <td key="dS" className={`${td} border-l border-gray-100 ${color(dS, 'text-[#2E7D4F]', 'text-[#C0392B]')}`}>{rel(dS)}</td>,
                              <td key="dC" className={`${td} ${color(dC)}`}>{rel(dC)}</td>,
                              <td key="dE" className={`${td} ${color(dE)}`}>{rel(dE)}</td>,
                              <td key="dR" className={`${td} font-semibold ${color(dR == null ? null : dR * 10)}`} title={dR != null && b?.rate ? `${dR > 0 ? '+' : ''}${pct((dR / b.rate) * 100, 1)}` : ''}>{dR == null ? '–' : `${dR > 0 ? '+' : ''}${num(dR * 100, 2)} pp`}</td>,
                            ]}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="text-xs text-gray-500">{t('Invoices = sales invoices of the method (credit memos reduce the sales but do not count as invoices; an invoice with several Business Units is split by their sales). Averages and € per € invoiced only with the invoices that have a logistic cost; "Without logistic cost" = invoices with no shipment linked in Logistic Cost (amber when more than 10 %). Pallets and € / pallet from Logistic Cost.')}</p>
              </Section>

              <Section title={t('Import logistics and storage on the value of the goods imported')}
                source={`${[...sel].map(buLabel).join(' + ')} · ${asAmount ? t('amounts in €') : (priceBase === 'uvp' ? t('import logistics: € of cost for each € of the goods imported in the year (CONTAINER DATE) valued at HAP (UVP); storage: € of cost per year for each € of the stock at month end valued at HAP (UVP) (average of the month ends; a year with fewer months is scaled to 12); in % of that value, Δ in percentage points') : t('import logistics: € of cost for each € of goods bought (GOODS of the containers that arrived in each year, CONTAINER DATE), independent of the sales; storage: € of cost per year for each € of the stock at month end at cost (average of the month ends; a year with fewer months is scaled to 12); in % of that value, Δ in percentage points'))}`}>
                {priceSelector(t('Cost in % of the goods valued at {base}', { base: priceBase === 'uvp' ? 'HAP (UVP)' : 'Purchase Value' }) + (priceBase === 'uvp' ? ` · ${t('Σ quantity × HAP (UVP) of the item card of the Goods invoice lines of each container (today\'s value); goods without HAP (UVP) take the ratio of their year and Business Unit')}` : ''))}
                {priceBase === 'uvp' ? (
                  <label className="flex flex-wrap items-center gap-2 text-xs cursor-pointer">
                    <input type="checkbox" checked={hapPallets} onChange={e => { setHapPallets(e.target.checked); store.set('costsIncrease:hapPallets', e.target.checked ? '1' : '0'); }} />
                    <span className="font-semibold uppercase tracking-wider text-gray-500">{t('Split storage by pallet places')}</span>
                    <span className="text-gray-500">{hapPallets
                      ? t('storage split among items and Business Units by pallet places, each item and warehouse rounded up (24.4 → 25 pallets, as the warehouse invoices them); still divided by the HAP (UVP) value of the stock')
                      : t('storage split among items and Business Units by the HAP (UVP) value of their stock at month end: storage cost for each € of HAP (UVP)')}</span>
                  </label>
                ) : (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-semibold uppercase tracking-wider text-gray-500">{t('Storage split among items and Business Units by')}</span>
                  <div className="flex rounded-lg border border-gray-300 overflow-hidden">
                    {([[true, 'Pallet places'], [false, 'm³']] as const).map(([v, l]) => (
                      <button key={l} onClick={() => { setByPallet(v); store.set('costsIncrease:storageBasis', v ? 'pallet' : 'm3'); }}
                        className={`px-3 py-1 font-semibold ${byPallet === v ? 'bg-gray-900 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>{t(l)}</button>
                    ))}
                  </div>
                  <span className="text-gray-500">{byPallet ? t('each item takes at least one pallet place per warehouse (stock ÷ units per pallet, rounded up)') : t('exact volume of the stock')}</span>
                </div>
                )}
                {!imp.data?.file ? <p className="text-sm text-gray-500">{t('Upload the COGS Excel to see the import costs.')}</p> : (
                  <>
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <th className={`${th} text-left`}>{asAmount ? t('Cost') : t('Cost % of {base}', { base: priceBase === 'uvp' ? 'HAP (UVP)' : 'Purchase Value' })}</th>
                            {years.map(y => <th key={y} className={th}>{yearLabel(y)}</th>)}
                            {!asAmount && years.slice(1).map(y => <th key={`d${y}`} className={th}>Δ {y} vs {y - 1}</th>)}
                          </tr>
                        </thead>
                        <tbody>
                          {t2Rows.map(r => (
                            <tr key={r.k} className={`border-t border-gray-100 ${r.sub ? 'text-gray-600' : ''}`}>
                              <td className={`py-1.5 px-2 whitespace-nowrap ${r.sub ? 'pl-6 text-xs' : 'font-semibold text-gray-900'}`}>{r.label}</td>
                              {years.map(y => <td key={y} className={`${td} ${r.sub ? 'text-xs' : ''}`} title={asAmount ? (t2Rate(t2[y], r.k) === null ? '' : pct(t2Rate(t2[y], r.k)! * 100, 2)) : eur(t2Val(t2[y], r.k))}>{t2Show(t2[y], r.k)}</td>)}
                              {!asAmount && years.slice(1).map(y => <td key={`d${y}`} className={`${td} ${r.sub ? 'text-xs' : ''}`}>{t2Delta(t2[y], t2[y - 1], r.k)}</td>)}
                            </tr>
                          ))}
                          <tr className="border-t-2 border-gray-900 font-semibold">
                            <td className="py-2 px-2">{t('Total import + storage')}</td>
                            {years.map(y => <td key={y} className={td} title={eur(t2Val(t2[y], 'total'))}>{t2Show(t2[y], 'total')}</td>)}
                            {!asAmount && years.slice(1).map(y => <td key={`d${y}`} className={td}>{t2Delta(t2[y], t2[y - 1], 'total')}</td>)}
                          </tr>
                          {priceBase === 'uvp' && (
                            <tr className="border-t border-gray-200 text-gray-500">
                              <td className="py-1.5 px-2" title={t('Goods valued at HAP (UVP): share of the goods covered by item lines with HAP (UVP)')}>{t('Goods imported at HAP (UVP)')}</td>
                              {years.map(y => <td key={y} className={td} title={t2[y].goods ? `${t('Covered')} ${pct((t2[y].ucov / t2[y].goods) * 100, 0)}` : ''}>{eur(t2[y].base)}</td>)}
                              {!asAmount && years.slice(1).map(y => <td key={`d${y}`} className={td}>{t2[y - 1].base ? pct(((t2[y].base - t2[y - 1].base) / t2[y - 1].base) * 100, 1) : '–'}</td>)}
                            </tr>
                          )}
                          {priceBase === 'uvp' && (
                            <tr className="border-t border-gray-100 text-gray-500">
                              <td className="py-1.5 px-2" title={t('Stock in M+F and HUETTEMANN at each month end × HAP (UVP) of the item card, average of the month ends of the year (base of the storage cost)')}>{t('Inventory at HAP (UVP) (average month end)')}</td>
                              {years.map(y => <td key={y} className={td}>{t2[y].invHap ? eur(t2[y].invHap) : '–'}</td>)}
                              {!asAmount && years.slice(1).map(y => <td key={`d${y}`} className={td}>{t2[y - 1].invHap ? pct(((t2[y].invHap - t2[y - 1].invHap) / t2[y - 1].invHap) * 100, 1) : '–'}</td>)}
                            </tr>
                          )}
                          {priceBase !== 'uvp' && (
                            <tr className="border-t border-gray-200 text-gray-500">
                              <td className="py-1.5 px-2" title={t('Inventory value at cost (Value Entries) in M+F and HUETTEMANN at each month end, average of the month ends of the year (base of the storage cost)')}>{t('Inventory at cost (average month end)')}</td>
                              {years.map(y => <td key={y} className={td}>{t2[y].invCost ? eur(t2[y].invCost) : '–'}</td>)}
                              {!asAmount && years.slice(1).map(y => <td key={`d${y}`} className={td}>{t2[y - 1].invCost ? pct(((t2[y].invCost - t2[y - 1].invCost) / t2[y - 1].invCost) * 100, 1) : '–'}</td>)}
                            </tr>
                          )}
                          <tr className="border-t border-gray-200 text-gray-500">
                            <td className="py-1.5 px-2">{t('Goods imported (container value)')}</td>
                            {years.map(y => <td key={y} className={td}>{eur(t2[y].goods)}</td>)}
                            {!asAmount && years.slice(1).map(y => <td key={`d${y}`} className={td}>{t2[y - 1].goods ? pct(((t2[y].goods - t2[y - 1].goods) / t2[y - 1].goods) * 100, 1) : '–'}</td>)}
                          </tr>
                          <tr className="border-t border-gray-100 text-gray-500">
                            <td className="py-1.5 px-2">{t('Containers')} · {t('import cost per container')}</td>
                            {years.map(y => <td key={y} className={td}>{num(t2[y].n, 0)} · {t2[y].n ? eur(t2Val(t2[y], 'importTotal') / t2[y].n) : '–'}</td>)}
                            {!asAmount && years.slice(1).map(y => { const a = t2[y], b = t2[y - 1]; const x = a.n ? t2Val(a, 'importTotal') / a.n : 0, z = b.n ? t2Val(b, 'importTotal') / b.n : 0; return <td key={`d${y}`} className={td}>{x && z ? `${x > z ? '+' : ''}${pct(((x - z) / z) * 100, 1)}` : '–'}</td>; })}
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </Section>

              <Section title={t('Purchase price evolution')} source={t('Purchases of each year (selected months and Business Units), independent of the sales: Item Ledger Entries of type Purchase, cost in EUR (with assigned item charges and exchange rate). Price change = average price per unit of each item vs the previous year, same items (or variants with the same base number), weighted by the units of the year; jumps of ×2 or ÷2 are left out as a change of unit.')}>
                {purch.error ? <ErrorBox message={tx(purch.error)} /> : !purch.data ? <Loading text={t('Loading the purchases…')} /> : (
                  <>
                    {priceSelector(priceBase === 'prev'
                      ? t('change of the purchase price vs its own price of the previous year')
                      : t('Purchases ÷ HAP (UVP) = what every purchase of the year costs for each € of HAP (UVP) (purchases ÷ units × HAP (UVP) of the item card), also new items; Δ = difference vs the previous year in percentage points (% change in the tooltip). HAP (UVP) = today\'s value of the card (BC keeps no history); items without it, or whose purchase price is under 5 % or over 60 % of it (HAP (UVP) in another unit), are left out'))}
                    {/* Misma tabla estrecha de 3 columnas con las dos bases; el interruptor solo cambia la base (petición del usuario).
                        HAP (UVP): compras ÷ UVP (+ pp) y su Δ %; Purchase Value: índice (+ puntos) y la subida del precio */}
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll max-w-2xl">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <pt.SortTh k="y" className={`${th} text-left`}>{t('Year')}</pt.SortTh>
                            {priceBase === 'uvp' ? <>
                              <pt.SortTh k="level" className={th} right>{t('Purchases ÷ {base}', { base: baseName })}</pt.SortTh>
                              <pt.SortTh k="lchg" className={th} right>{t('Δ purchases ÷ {base} (all items)', { base: baseName })}</pt.SortTh>
                            </> : <>
                              <pt.SortTh k="index" className={th} right>{t('Index')} ({years[0]} = 100)</pt.SortTh>
                              <pt.SortTh k="change" className={th} right>{t('Price vs previous year')}</pt.SortTh>
                            </>}
                          </tr>
                        </thead>
                        <tbody>
                          {pt.sorted.map(r => {
                            const bus = BUS.filter(x => sel.has(x));
                            const info = `${t('Purchases')} ${eur(r.a.cost)} · ${t('Units')} ${num(r.a.units, 0)} · ${t('Items')} ${num(r.a.items, 0)}`;
                            const color = (v: number | null, eps: number) => (v !== null && v > eps ? 'text-[#C0392B]' : v !== null && v < -eps ? 'text-[#2E7D4F]' : '');
                            const small = (v: number | null, unit: string) => (v === null ? null : <span className={`ml-1 text-[11px] ${color(v, 0.005) || 'text-gray-500'}`}>({v > 0 ? '+' : ''}{num(v, 2)} {unit})</span>);
                            if (priceBase === 'uvp') {
                              const l = pLevel(r.a), lc = pLevelChg(r.y), pp = pPp(r.y, bus);
                              return (
                                <tr key={r.y} className="border-t border-gray-100">
                                  <td className="py-1.5 px-2 font-semibold text-gray-900 whitespace-nowrap">{yearLabel(r.y)}</td>
                                  <td className={td} title={`${info} · ${t('Purchases with {base}', { base: baseName })} ${r.a.cost ? pct((r.a.lV / r.a.cost) * 100, 0) : '–'}${r.a.oddV ? ` · ${t('{amount} of purchases left out: HAP (UVP) of the card in another unit', { amount: eur(r.a.oddV) })}` : ''}`}>
                                    {l === null ? '–' : pct(l * 100, 1)}
                                  </td>
                                  {/* Δ en pp: diferencia entre los % de cada año (regla de Anna, 11/12/2026); % relativo en el tooltip */}
                                  <td className={`${td} font-semibold ${color(pp, 0.005)}`} title={fmtChange(lc)}>{pp === null ? '–' : `${pp > 0 ? '+' : ''}${num(pp, 2)} pp`}</td>
                                </tr>
                              );
                            }
                            const c = pChange(r.a), idx = pIndex(r.y), prevIdx = r.y > years[0] ? pIndex(r.y - 1) : null;
                            return (
                              <tr key={r.y} className="border-t border-gray-100">
                                <td className="py-1.5 px-2 font-semibold text-gray-900 whitespace-nowrap">{yearLabel(r.y)}</td>
                                <td className={td} title={info}>{num(idx, 1)}{prevIdx !== null && small(idx - prevIdx, t('pts'))}</td>
                                <td className={`${td} font-semibold ${color(c, 0.0005)}`} title={`${info} · ${t('Compared purchases')} ${r.a.cost ? pct((pCommon(r.a) / r.a.cost) * 100, 0) : '–'}`}>{fmtChange(c)}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </Section>

            </>
          )}
      </main>
    </div>
  );
}
