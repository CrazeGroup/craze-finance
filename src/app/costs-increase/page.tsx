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
const COMPS = ['container', 'import', 'zoll', 'serviceLog'] as const;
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
  bu: Record<string, number>; alloc: 'items' | 'mix'; invoices: number; matched: number; dutyCalc?: number | null;
};
type ImportData = { computedAt: string; file: { name: string; uploadedAt: string; by: string } | null; containers: Container[]; unmatchedInvoices: string[]; zollFactor?: number | null };
type Load<T> = { data: T | null; loading: boolean; error: string | null };
type PurchaseData = { computedAt: string; rows: (string | number)[][]; info: Record<string, [string, string]> };
type InventoryMonths = { computedAt: string; rows: (string | number)[][] };
// Tabla 1 (sobre la venta): envío y producto. Importación y almacenaje van en la tabla 2, sobre el valor de lo importado
type Agg = { sales: number; shipping: number; product: number };
const KINDS = [['shipping', 'Shipping logistics'], ['product', 'Product cost']] as const;
type Kind = typeof KINDS[number][0];
const compLabel: Record<Comp, string> = { container: 'Container', import: 'Import', zoll: 'Zoll', serviceLog: 'Service Log' };
const zero = (): Agg => ({ sales: 0, shipping: 0, product: 0 });
const total = (a: Agg) => a.shipping + a.product;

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
    const missing = Object.entries(need).filter(([k, i]) => i < 0 && !['bt', 'slR', 'ctR', 'supplier'].includes(k)).map(([k]) => k);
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
    zoll: c => c.costs.zoll, serviceLog: c => c.costs.serviceLog, total: c => ctot(c), pct: c => (c.goods ? ctot(c) / c.goods : null),
    bu: c => Object.entries(c.bu).sort((a, b) => b[1] - a[1])[0]?.[0] || '', matched: c => (c.invoices ? c.matched / c.invoices : null),
  });
  // Coste de importación sobre el valor del contenedor: por año de llegada (CONTAINER DATE) y BU, con el desglose
  type ImpVal = { goods: number; n: number } & Record<Comp, number>;
  const impVal = useMemo(() => {
    const out: Record<number, Record<string, ImpVal>> = {};
    for (const c of imp.data?.containers || []) {
      const y = Number(c.month.substring(0, 4)), m = Number(c.month.substring(5, 7));
      if (y < FIRST_YEAR || !inMonths(m, y)) continue;
      for (const [b0, x] of Object.entries(c.bu)) {
        const bu = BUS.includes(b0 as any) ? b0 : '';
        out[y] = out[y] || {};
        const a = out[y][bu] = out[y][bu] || { goods: 0, n: 0, container: 0, import: 0, zoll: 0, serviceLog: 0 };
        a.goods += Math.max(0, c.goods) * x; a.n += x;
        for (const k of COMPS) a[k] += c.costs[k] * x;
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imp.data, fromM, toM, sales]);
  // Almacenaje (6740 01, repartido por m³) por año y BU
  const storAgg = useMemo(() => {
    const out: Record<number, Record<string, number>> = {};
    for (const r of (stor.data?.rows || []) as [string, string, number, number][]) {
      const [ym, b0] = r; const v = storCost(r);
      const y = Number(ym.substring(0, 4));
      if (y < FIRST_YEAR || !inMonths(Number(ym.substring(5, 7)), y)) continue;
      const bu = BUS.includes(b0 as any) ? b0 : '';
      out[y] = out[y] || {};
      out[y][bu] = (out[y][bu] || 0) + v;
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stor.data, fromM, toM, sales, byPallet]);
  type T2 = ImpVal & { storage: number };
  const t2Sum = (y: number, bus: string[]): T2 => {
    const a: T2 = { goods: 0, n: 0, container: 0, import: 0, zoll: 0, serviceLog: 0, storage: 0 };
    for (const b of bus) {
      const v = impVal[y]?.[b];
      if (v) { a.goods += v.goods; a.n += v.n; for (const k of COMPS) a[k] += v[k]; }
      a.storage += storAgg[y]?.[b] || 0;
    }
    return a;
  };
  const selBus = BUS.filter(b => sel.has(b));
  const t2 = Object.fromEntries(years.map(y => [y, t2Sum(y, selBus)])) as Record<number, T2>;
  type T2Key = Comp | 'importTotal' | 'storage' | 'total';
  const t2Val = (a: T2, k: T2Key) => (k === 'importTotal' ? COMPS.reduce((t, c) => t + a[c], 0) : k === 'total' ? COMPS.reduce((t, c) => t + a[c], 0) + a.storage : a[k]);
  const t2Rate = (a: T2, k: T2Key) => (a.goods ? t2Val(a, k) / a.goods : null);
  const t2Show = (a: T2, k: T2Key) => (asAmount ? eur(t2Val(a, k)) : t2Rate(a, k) === null ? '–' : eur(t2Rate(a, k)!, 3));
  const t2Delta = (a: T2, b: T2, k: T2Key) => {
    const x = t2Rate(a, k), y = t2Rate(b, k);
    if (x === null || y === null) return <span className="text-gray-300">–</span>;
    const d = (x - y) * 100;
    const rel = y ? ((x - y) / y) * 100 : null;
    return (
      <span className={d > 0.05 ? 'text-[#C0392B]' : d < -0.05 ? 'text-[#2E7D4F]' : 'text-gray-500'}>
        {d > 0 ? '+' : ''}{num(d, 2)} ct{rel !== null && <span className="text-[11px] text-gray-500"> ({rel > 0 ? '+' : ''}{num(rel, 0)} %)</span>}
      </span>
    );
  };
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
  type PAgg = { cost: number; units: number; items: number; common: number; p1: number; p0: number; outliers: number };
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
      const a = out[y][bu] = out[y][bu] || { cost: 0, units: 0, items: 0, common: 0, p1: 0, p0: 0, outliers: 0 };
      a.cost += x.c; a.units += x.q; a.items++;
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
    const a: PAgg = { cost: 0, units: 0, items: 0, common: 0, p1: 0, p0: 0, outliers: 0 };
    for (const b of bus) { const x = purchAgg[y]?.[b]; if (!x) continue; for (const k of Object.keys(a) as (keyof PAgg)[]) a[k] += x[k]; }
    return a;
  };
  const pChange = (a: PAgg) => (a.p0 ? a.p1 / a.p0 - 1 : null);
  type PRow = { y: number; a: PAgg };
  const pRows: PRow[] = years.map(y => ({ y, a: pSum(y, BUS.filter(b => sel.has(b))) }));
  const pt = useSortable(pRows, {
    y: r => r.y, cost: r => r.a.cost, units: r => r.a.units, items: r => r.a.items,
    change: r => pChange(r.a), coverage: r => (r.a.cost ? r.a.common / r.a.cost : null),
  });
  const ptBu = useSortable(BUS.filter(b => sel.has(b)), {
    bu: b => buLabel(b), ...Object.fromEntries(years.map(y => [`y${y}`, (b: string) => { const x = purchAgg[y]?.[b]; return x ? pChange(x) : null; }])),
  } as Record<string, (b: string) => string | number | null>);
  const pIndex = (upTo: number) => {   // índice acumulado desde el primer año (base 100)
    let idx = 100;
    for (const y of years) { if (y === years[0] || y > upTo) continue; const c = pChange(pSum(y, BUS.filter(b => sel.has(b)))); if (c !== null) idx *= 1 + c; }
    return idx;
  };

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

  // Venta y coste logístico por Shipment Method (LM, sin Main Item): coste de la LM (Logistic_Cost) si viene informado,
  // si no el de Logistic Cost enlazado a cada factura
  type ShipAgg = { sales: number; table: number; lm: number; inv: number; pal: number; shp: number; invNo: number; salesNo: number };
  const shipAgg = useMemo(() => {
    const out: Record<number, Record<string, ShipAgg>> = {};
    for (const y of years) {
      out[y] = {};
      for (const [m, b0, method, sv, tb, lm, iv, pl, sh, ino, sno] of (sales[y]?.data?.byShipment || []) as [number, string, string, number, number, number, number?, number?, number?, number?, number?][]) {
        const bu = BUS.includes(b0 as any) ? b0 : '';
        if (!sel.has(bu) || !inMonths(m, y)) continue;
        const a = out[y][method] = out[y][method] || { sales: 0, table: 0, lm: 0, inv: 0, pal: 0, shp: 0, invNo: 0, salesNo: 0 };
        a.sales += sv; a.table += tb; a.lm += lm; a.inv += iv || 0; a.pal += pl || 0; a.shp += sh || 0; a.invNo += ino || 0; a.salesNo += sno || 0;
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sales, sel, years, fromM, toM]);
  // Filtro de shipment methods (vacío = todos); se recuerda en el navegador
  const [shipOff, setShipOff] = useState<Set<string>>(new Set());
  useEffect(() => { try { const a = JSON.parse(store.get('costsIncrease:shipOff') || '[]'); if (Array.isArray(a)) setShipOff(new Set(a)); } catch { /* ignorar */ } }, []);
  const changeShipOff = (n: Set<string>) => { setShipOff(n); store.set('costsIncrease:shipOff', JSON.stringify([...n])); };
  const shipFromLm = (y: number) => Object.values(shipAgg[y] || {}).some(a => Math.abs(a.lm) > 0.5);
  const shipCost = (y: number, a?: ShipAgg) => (a ? (shipFromLm(y) ? a.lm : a.table) : 0);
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
  const shipLabel = (m: string) => (m === '(not linked)' ? t('(shipments without invoice)') : m === '(blank)' ? t('(no shipment method)') : m);
  const shipT = useSortable(shipMethods.filter(m => !shipOff.has(m)), {
    method: m => m,
    ...Object.fromEntries(years.flatMap(y => [
      [`s${y}`, (m: string) => shipAgg[y]?.[m]?.sales ?? null],
      [`p${y}`, (m: string) => { const t = shipAll(y); return t ? (shipAgg[y]?.[m]?.sales || 0) / t : null; }],
      [`c${y}`, (m: string) => shipCost(y, shipAgg[y]?.[m]) || null],
      [`r${y}`, (m: string) => { const a = shipAgg[y]?.[m]; return a?.sales ? shipCost(y, a) / a.sales : null; }],
    ])),
  } as Record<string, (m: string) => string | number | null>);

  const estCount = useMemo(() => {
    let n = 0, prev = 0, mix = 0, tariff = 0;
    for (const c of imp.data?.containers || []) {
      for (const k of COMPS) if (c.est[k]) { if (c.est[k] === 'tariff') { tariff++; continue; } n++; if (c.est[k] !== 'month') prev++; }
      if (c.alloc === 'mix') mix++;
    }
    return { n, prev, mix, tariff };
  }, [imp.data]);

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

              <Section title={t('Cost per euro invoiced')}
                source={`${[...sel].map(buLabel).join(' + ')} · ${t('shipping and product cost on the sales')} · ${asAmount ? t('amounts in €') : t('€ of cost for each € invoiced; Δ in euro cents')}${fromM !== 1 || toM !== 12 ? ` · ${t('months {from}–{to}', { from: fromM, to: toM })}` : ''}`}>
                <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr>
                        <main.SortTh k="name" className={`${th} text-left`}>{t('Cost')}</main.SortTh>
                        {years.map(y => <main.SortTh key={y} k={`y${y}`} className={th} right>{yearLabel(y)}</main.SortTh>)}
                        {!asAmount && years.slice(1).map(y => <th key={`d${y}`} className={th}>Δ {y} vs {y - 1}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {main.sorted.map(r => (
                        <tr key={r.k} className="border-t border-gray-100">
                          <td className="py-1.5 px-2 font-semibold text-gray-900 whitespace-nowrap">{r.label}</td>
                          {years.map(y => <td key={y} className={td} title={asAmount ? (selAgg[y].sales ? pct(((r.k === 'total' ? total(selAgg[y]) : selAgg[y][r.k as Kind]) / selAgg[y].sales) * 100, 2) : '') : eur(r.k === 'total' ? total(selAgg[y]) : selAgg[y][r.k as Kind])}>{showVal(selAgg[y], r.k)}</td>)}
                          {!asAmount && years.slice(1).map(y => <td key={`d${y}`} className={td}>{delta(selAgg[y], selAgg[y - 1], r.k)}</td>)}
                        </tr>
                      ))}
                      <tr className="border-t-2 border-gray-900 font-semibold">
                        <td className="py-2 px-2">{t('Total costs')}</td>
                        {years.map(y => <td key={y} className={td}>{showVal(selAgg[y], 'total')}</td>)}
                        {!asAmount && years.slice(1).map(y => <td key={`d${y}`} className={td}>{delta(selAgg[y], selAgg[y - 1], 'total')}</td>)}
                      </tr>
                      <tr className="border-t border-gray-200 text-gray-500">
                        <td className="py-1.5 px-2">{t('Net sales')}</td>
                        {years.map(y => <td key={y} className={td}>{eur(selAgg[y].sales)}</td>)}
                        {!asAmount && years.slice(1).map(y => <td key={`d${y}`} className={td}>{selAgg[y - 1].sales ? pct(((selAgg[y].sales - selAgg[y - 1].sales) / Math.abs(selAgg[y - 1].sales)) * 100, 1) : '–'}</td>)}
                      </tr>
                    </tbody>
                  </table>
                </div>
              </Section>

              <Section title={t('Sales and logistic cost by shipment method')}
                source={`${[...sel].map(buLabel).join(' + ')} · ${t('LM without Main Item rows; logistic cost: {list}', { list: years.map(y => `${y} ${shipFromLm(y) ? t('Logistic Cost of the LM') : t('Logistic Cost table linked to each invoice')}`).join(', ') })}`}>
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
                        {years.map(y => <th key={y} colSpan={4} className={`${th} text-center border-l border-gray-200`}>{yearLabel(y)}</th>)}
                      </tr>
                      <tr>
                        <shipT.SortTh k="method" className={`${th} text-left`}>Shipment Method</shipT.SortTh>
                        {years.flatMap(y => [
                          <shipT.SortTh key={`s${y}`} k={`s${y}`} className={`${th} border-l border-gray-200`} right>{t('Net sales')}</shipT.SortTh>,
                          <shipT.SortTh key={`p${y}`} k={`p${y}`} className={th} right>{t('% of sales')}</shipT.SortTh>,
                          <shipT.SortTh key={`c${y}`} k={`c${y}`} className={th} right>{t('Logistic cost')}</shipT.SortTh>,
                          <shipT.SortTh key={`r${y}`} k={`r${y}`} className={th} right>{t('Logistic % of sales')}</shipT.SortTh>,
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
                        ]; })}
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p className="text-xs text-gray-500">{t('Logistic cost as charged by the carriers (Total Charges), without the scaling to account 6740 00 of the table above; shipments without invoice and invoices without LM go to "(shipments without invoice)".')}</p>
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
                          <shipA.SortTh key={`r${y}`} k={`r${y}`} className={th} right>{t('€ per € invoiced')}</shipA.SortTh>,
                        ])}
                        {prevY && [
                          <shipA.SortTh key="dS" k="dS" className={`${th} border-l border-gray-200`} right>{t('Net sales / invoice')}</shipA.SortTh>,
                          <shipA.SortTh key="dC" k="dC" className={th} right>{t('Logistic / invoice')}</shipA.SortTh>,
                          <shipA.SortTh key="dE" k="dE" className={th} right>{t('€ / pallet')}</shipA.SortTh>,
                          <shipA.SortTh key="dR" k="dR" className={th} right>{t('€ per € invoiced')}</shipA.SortTh>,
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
                              <td key={`r${y}`} className={`${td} font-semibold`} title={v?.few ? t('Too few invoices with logistic cost for an average') : v?.rate != null ? pct(v.rate * 100, 1) : ''}>{v?.rate != null ? eur(v.rate, 3) : v?.few ? <span className="text-amber-700 font-normal">{t('few data')}</span> : '–'}</td>,
                            ]; })}
                            {prevY && [
                              <td key="dS" className={`${td} border-l border-gray-100 ${color(dS, 'text-[#2E7D4F]', 'text-[#C0392B]')}`}>{rel(dS)}</td>,
                              <td key="dC" className={`${td} ${color(dC)}`}>{rel(dC)}</td>,
                              <td key="dE" className={`${td} ${color(dE)}`}>{rel(dE)}</td>,
                              <td key="dR" className={`${td} font-semibold ${color(dR == null ? null : dR * 10)}`} title={dR != null && b?.rate ? `${dR > 0 ? '+' : ''}${pct((dR / b.rate) * 100, 0)}` : ''}>{dR == null ? '–' : `${dR > 0 ? '+' : ''}${num(dR * 100, 2)} ct`}</td>,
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
                source={`${[...sel].map(buLabel).join(' + ')} · ${asAmount ? t('amounts in €') : t('€ of cost for each € of goods bought (GOODS of the containers that arrived in each year, CONTAINER DATE), independent of the sales; Δ in euro cents')}`}>
                {!imp.data?.file ? <p className="text-sm text-gray-500">{t('Upload the COGS Excel to see the import costs.')}</p> : (
                  <>
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <th className={`${th} text-left`}>{t('Cost')}</th>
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

              <Section title={t('Storage cost on the inventory value')} source={`${[...sel].map(buLabel).join(' + ')} · ${t('Lagerkosten (6740 01) of each month ÷ value of the stock in M+F and HUETTEMANN at the end of the month (BC Value Entries, as Inventory Value); Δ in percentage points')}`}>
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
                {inv.error ? <ErrorBox message={tx(inv.error)} /> : !inv.data || !stor.data ? <Loading text={t('Loading the inventory value…')} /> : (
                  <>
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <th className={`${th} text-left`} />
                            {years.map(y => <th key={y} className={th}>{yearLabel(y)}</th>)}
                            {years.slice(1).map(y => <th key={`d${y}`} className={th}>Δ {y} vs {y - 1}</th>)}
                          </tr>
                        </thead>
                        <tbody>
                          <tr className="border-t border-gray-100">
                            <td className="py-1.5 px-2 text-gray-700">{t('Storage cost')}</td>
                            {years.map(y => <td key={y} className={td}>{eur(invYear(y).cost)}</td>)}
                            {years.slice(1).map(y => { const a = invYear(y).cost / Math.max(1, invYear(y).n), b = invYear(y - 1).cost / Math.max(1, invYear(y - 1).n); return <td key={`d${y}`} className={td} title={t('per month')}>{b ? `${a > b ? '+' : ''}${pct(((a - b) / b) * 100, 1)} ${t('per month')}` : '–'}</td>; })}
                          </tr>
                          <tr className="border-t border-gray-100">
                            <td className="py-1.5 px-2 text-gray-700">{t('Average inventory value at month end')}</td>
                            {years.map(y => <td key={y} className={td}>{eur(invYear(y).avgValue)}</td>)}
                            {years.slice(1).map(y => { const a = invYear(y).avgValue, b = invYear(y - 1).avgValue; return <td key={`d${y}`} className={td}>{b ? `${a > b ? '+' : ''}${pct(((a - b) / b) * 100, 1)}` : '–'}</td>; })}
                          </tr>
                          <tr className="border-t border-gray-100">
                            <td className="py-1.5 px-2 text-gray-700">{t('Average m³ in stock at month end')}</td>
                            {years.map(y => <td key={y} className={td}>{num(m3Year(y).avgM3, 0)} m³</td>)}
                            {years.slice(1).map(y => { const a = m3Year(y).avgM3, b = m3Year(y - 1).avgM3; return <td key={`d${y}`} className={td}>{b ? `${a > b ? '+' : ''}${pct(((a - b) / b) * 100, 1)}` : '–'}</td>; })}
                          </tr>
                          <tr className="border-t border-gray-100 font-semibold">
                            <td className="py-1.5 px-2" title={t('All the warehouse: the cost is split by m³, so it is the same for every Business Unit')}>{t('Storage cost per m³ per month')}</td>
                            {years.map(y => { const r = m3Year(y).perM3; return <td key={y} className={td}>{r === null ? '–' : eur(r, 2)}</td>; })}
                            {years.slice(1).map(y => { const a = m3Year(y).perM3, b = m3Year(y - 1).perM3; return <td key={`d${y}`} className={td}>{a !== null && b ? <span className={a > b ? 'text-[#C0392B]' : 'text-[#2E7D4F]'}>{a > b ? '+' : ''}{eur(a - b, 2)} ({a > b ? '+' : ''}{pct(((a - b) / b) * 100, 1)})</span> : '–'}</td>; })}
                          </tr>
                          <tr className="border-t border-gray-100">
                            <td className="py-1.5 px-2 text-gray-700">{t('Average pallet places at month end')}</td>
                            {years.map(y => <td key={y} className={td}>{num(m3Year(y).avgPal, 0)}</td>)}
                            {years.slice(1).map(y => { const a = m3Year(y).avgPal, b = m3Year(y - 1).avgPal; return <td key={`d${y}`} className={td}>{b ? `${a > b ? '+' : ''}${pct(((a - b) / b) * 100, 1)}` : '–'}</td>; })}
                          </tr>
                          <tr className="border-t border-gray-100 font-semibold">
                            <td className="py-1.5 px-2">{t('Storage cost per pallet place per month')}</td>
                            {years.map(y => { const r = m3Year(y).perPal; return <td key={y} className={td}>{r === null ? '–' : eur(r, 2)}</td>; })}
                            {years.slice(1).map(y => { const a = m3Year(y).perPal, b = m3Year(y - 1).perPal; return <td key={`d${y}`} className={td}>{a !== null && b ? <span className={a > b ? 'text-[#C0392B]' : 'text-[#2E7D4F]'}>{a > b ? '+' : ''}{eur(a - b, 2)} ({a > b ? '+' : ''}{pct(((a - b) / b) * 100, 1)})</span> : '–'}</td>; })}
                          </tr>
                          <tr className="border-t border-gray-100 font-semibold">
                            <td className="py-1.5 px-2">{t('Storage cost per month on the inventory value')}</td>
                            {years.map(y => { const r = invYear(y).monthly; return <td key={y} className={td}>{r === null ? '–' : pct(r * 100, 2)}</td>; })}
                            {years.slice(1).map(y => <td key={`d${y}`} className={td}>{pctDelta(invYear(y).monthly, invYear(y - 1).monthly)}</td>)}
                          </tr>
                          <tr className="border-t border-gray-100 text-gray-600">
                            <td className="py-1.5 px-2">{t('Annualised (× 12)')}</td>
                            {years.map(y => { const r = invYear(y).annual; return <td key={y} className={td}>{r === null ? '–' : pct(r * 100, 1)}</td>; })}
                            {years.slice(1).map(y => <td key={`d${y}`} className={td}>{pctDelta(invYear(y).annual, invYear(y - 1).annual, 1)}</td>)}
                          </tr>
                        </tbody>
                      </table>
                    </div>
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <th className={`${th} text-left`}>{t('Month')}</th>
                            {years.map(y => <th key={y} className={th}>{y}</th>)}
                            {years.slice(1).map(y => <th key={`d${y}`} className={th}>Δ {y} vs {y - 1}</th>)}
                          </tr>
                        </thead>
                        <tbody>
                          {invMonths.map(m => (
                            <tr key={m} className="border-t border-gray-100">
                              <td className="py-1 px-2 text-xs whitespace-nowrap">{fmt.monthCode(ymY(thisYear, m)).substring(0, 2)}</td>
                              {years.map(y => { const r = invPct(y, m); const c = invByMonth.cost.get(ymY(y, m)), v = invByMonth.value.get(ymY(y, m)); return <td key={y} className={td} title={r === null ? '' : `${eur(c || 0)} / ${eur(v || 0)}`}>{r === null ? '–' : pct(r * 100, 2)}</td>; })}
                              {years.slice(1).map(y => <td key={`d${y}`} className={td}>{pctDelta(invPct(y, m), invPct(y - 1, m))}</td>)}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </Section>

              <Section title={t('Purchase price evolution')} source={t('Purchases of each year (selected months and Business Units), independent of the sales: Item Ledger Entries of type Purchase, cost in EUR (with assigned item charges and exchange rate). Price change = average price per unit of each item vs the previous year, same items (or variants with the same base number), weighted by the units of the year; jumps of ×2 or ÷2 are left out as a change of unit.')}>
                {purch.error ? <ErrorBox message={tx(purch.error)} /> : !purch.data ? <Loading text={t('Loading the purchases…')} /> : (
                  <>
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <pt.SortTh k="y" className={`${th} text-left`}>{t('Year')}</pt.SortTh>
                            <pt.SortTh k="cost" className={th} right>{t('Purchases')}</pt.SortTh>
                            <pt.SortTh k="units" className={th} right>{t('Units')}</pt.SortTh>
                            <pt.SortTh k="items" className={th} right>{t('Items')}</pt.SortTh>
                            <pt.SortTh k="change" className={th} right>{t('Price vs previous year')}</pt.SortTh>
                            <th className={th}>{t('Index')} ({years[0]} = 100)</th>
                            <pt.SortTh k="coverage" className={th} right>{t('Compared purchases')}</pt.SortTh>
                          </tr>
                        </thead>
                        <tbody>
                          {pt.sorted.map(r => {
                            const c = pChange(r.a);
                            return (
                              <tr key={r.y} className="border-t border-gray-100">
                                <td className="py-1.5 px-2 font-semibold text-gray-900 whitespace-nowrap">{yearLabel(r.y)}</td>
                                <td className={td}>{eur(r.a.cost)}</td>
                                <td className={td}>{num(r.a.units, 0)}</td>
                                <td className={td}>{num(r.a.items, 0)}</td>
                                <td className={`${td} font-semibold ${c !== null && c > 0.0005 ? 'text-[#C0392B]' : c !== null && c < -0.0005 ? 'text-[#2E7D4F]' : ''}`}>{c === null ? '–' : `${c > 0 ? '+' : ''}${pct(c * 100, 1)}`}</td>
                                <td className={td}>{num(pIndex(r.y), 1)}</td>
                                <td className={td} title={t('Share of the purchases of the year in items also bought the previous year')}>{r.a.cost ? pct((r.a.common / r.a.cost) * 100, 0) : '–'}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <ptBu.SortTh k="bu" className={`${th} text-left`}>{t('Price vs previous year')} · Business Unit</ptBu.SortTh>
                            {years.map(y => <ptBu.SortTh key={y} k={`y${y}`} className={th} right>{yearLabel(y)}</ptBu.SortTh>)}
                          </tr>
                        </thead>
                        <tbody>
                          {ptBu.sorted.map(b => (
                            <tr key={b || 'none'} className="border-t border-gray-100">
                              <td className="py-1.5 px-2 font-semibold text-gray-900 whitespace-nowrap">{buLabel(b)}</td>
                              {years.map(y => {
                                const x = purchAgg[y]?.[b]; const c = x ? pChange(x) : null;
                                return <td key={y} className={`${td} ${c !== null && c > 0.0005 ? 'text-[#C0392B]' : c !== null && c < -0.0005 ? 'text-[#2E7D4F]' : ''}`}
                                  title={x ? `${t('Purchases')} ${eur(x.cost)} · ${t('Compared purchases')} ${x.cost ? pct((x.common / x.cost) * 100, 0) : '–'}` : ''}>{c === null ? '–' : `${c > 0 ? '+' : ''}${pct(c * 100, 1)}`}</td>;
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </Section>

              <Section title={t('How it is calculated')}>
                <ul className="text-xs text-gray-600 space-y-1 list-disc pl-5 bg-white rounded-xl border border-gray-200 p-4">
                  {cutMonths.length > 0 && <li className="text-amber-800">{t('{months} excluded from every cost and from the sales: the shipping costs of those months are not loaded yet in Logistic Cost (only {pct} of the sales invoiced from M+F have them). They come back automatically once at least half is loaded.', {
                    months: cutMonths.map(m => fmt.monthCode(m)).join(', '),
                    pct: cutMonths.map(m => pct((lastYear?.coverage?.[Number(m.substring(5, 7)) - 1] || 0) * 100, 0)).join(' / '),
                  })}</li>}
                  <li>{t('Net sales and product cost: every line of the sales invoices and credit memos (Documents LM Components; Main Item rows replaced by their components): Net Turnover (sales after bonus, rebates and skonto) and Total Product Cost; Business Unit of the line item. Intercompany customers are excluded (payment method INTERGROUP, name "CRAZE …", dimension Craze Intercompany or VAT group INTERCOMPANY), with their product cost and shipping: {list}.', {
                      list: years.map(y => { const i = sales[y]?.data?.intercompany; return i ? `${y} ${eur(i.sales)}` : ''; }).filter(Boolean).join(', '),
                    })}
                    {' '}{t('Item lines with sales but without product cost in the LM get quantity × the average unit cost of the item in its other lines of the year; else the Unit Cost of the item card; else its average purchase price; else (no cost anywhere in BC) the sales × the product cost % of its Business Unit in the year: {list}.', {
                      list: years.map(y => { const e = sales[y]?.data?.productEstimated; return e ? `${y} ${eur(e.amount)} ${t('on {sales} of sales', { sales: eur(e.sales) })}${e.byRatio ? ` (${t('{amount} with the Business Unit %', { amount: eur(e.byRatio) })})` : ''}` : ''; }).filter(Boolean).join(', '),
                    })}</li>
                  <li>{t('Shipping logistics: account 6740 00 Ausgangsfrachten of each month (2024: DATEV BWA; 2025: DATEV January–November and the JAB 2025 closing in December; from 2026: BC), split among the Business Units like the Total Charges of Logistic Cost of that month (each invoice by the sales of each Business Unit on it). The Logistic Cost table does not have all the freight (Amazon, REWE Logistics, other carriers, M+F credit memos): it covers {list}.', {
                      list: years.map(y => { const d = sales[y]?.data; if (!d?.shippingGl) return ''; const L = lastM(y); let tb = 0, gl = 0; for (const r of d.rows as [number, string, number, number, number][]) if (r[0] <= L) tb += r[4]; for (let i = 0; i < L; i++) gl += d.shippingGl[i]; return gl ? `${y} ${pct((tb / gl) * 100, 0)}` : ''; }).filter(Boolean).join(', '),
                    })}
                    {years.some(y => sales[y]?.data?.logisticUnassigned) && <> {t('Charges of invoices not found in the LM go to "No BU": {list}.', { list: years.filter(y => sales[y]?.data?.logisticUnassigned).map(y => `${y} ${eur(sales[y].data!.logisticUnassigned)}`).join(', ') })}</>}
                  </li>
                  <li>{t('Import logistics (table 2): Container + Import + Zoll + Service Log of each container in the COGS Excel (with the reassigned amounts, without the rows of container "Reassigned"), in the year of its CONTAINER DATE, divided by the GOODS of those containers: what importing costs on the value of what was bought, whether it has been sold or not. Business Unit of the container: items of its goods invoices (INVOICE NUMBER = Vendor Invoice No. in BC), weighted by GOODS.')}</li>
                  <li>{t('Storage (table 2, on the value of the goods imported in the year): account 6740 01 Lagerkosten of each month (2024: DATEV BWA; 2025: DATEV January–November and the JAB 2025 closing in December; from 2026: BC), split among the items in stock at the end of that month by their volume: stock in locations M+F and HUETTEMANN × m³ per unit (Cubage / Qty per Unit of Measure of the OUTER, INNER or PAL unit in BC).')}
                    {stor.data && stor.data.noVolume.length > 0 && <> {t('Items in stock without volume in BC are not charged ({n} at the end of the last month):', { n: stor.data.noVolume.length })} <span className="font-mono">{stor.data.noVolume.slice(0, 25).map(([no, q]) => `${no} (${num(q, 0)})`).join(', ')}{stor.data.noVolume.length > 25 ? '…' : ''}</span></>}
                  </li>
                  <li>{t('Sea containers with a missing cost take the average of that cost in the containers of the same month ({n} values; {prev} with the average of the 3 nearest earlier months with data because no container of the month had it). Missing Zoll is calculated from the items: GOODS of each invoice × the customs tariff % of its items (Tariff on the item card in BC) × {factor} (real Zoll ÷ calculated tariff of the containers that have Zoll, because customs charges on the CIF value) ({tariff} containers). Containers whose invoices were not found in BC and costs without container are spread with the Business Unit mix of the month ({mix} groups).', { n: estCount.n, prev: estCount.prev, mix: estCount.mix, tariff: estCount.tariff, factor: num(imp.data?.zollFactor || 0, 2) })}</li>
                  {imp.data?.file && <li>{t('COGS Excel: {name}, uploaded {date}{by}.', { name: imp.data.file.name, date: new Date(imp.data.file.uploadedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }), by: imp.data.file.by ? ` ${t('by {user}', { user: imp.data.file.by })}` : '' })}
                    {imp.data.unmatchedInvoices.length > 0 && <> {t('Goods invoices not found in BC ({n}):', { n: imp.data.unmatchedInvoices.length })} <span className="font-mono">{imp.data.unmatchedInvoices.slice(0, 40).join(', ')}{imp.data.unmatchedInvoices.length > 40 ? '…' : ''}</span></>}
                  </li>}
                </ul>
              </Section>

              {imp.data?.file && (
                <Section title={`${t('Containers')} (${contRows.length})`} source={t('Import costs per container (month of arrival) of the selected months and Business Units · amber = estimated')}>
                  <button onClick={() => setShowCont(v => !v)} className="inline-flex items-center gap-1 text-sm font-semibold text-gray-700 hover:text-gray-900">
                    {showCont ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{showCont ? t('Hide containers') : t('Show containers')}
                  </button>
                  {showCont && (
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <cont.SortTh k="id" className={`${th} text-left`}>{t('Container')}</cont.SortTh>
                            <cont.SortTh k="month" className={`${th} text-left`}>{t('Month')}</cont.SortTh>
                            <cont.SortTh k="goods" className={th} right>Goods</cont.SortTh>
                            {COMPS.map(k => <cont.SortTh key={k} k={k} className={th} right>{compLabel[k]}</cont.SortTh>)}
                            <cont.SortTh k="total" className={th} right>{t('Import cost')}</cont.SortTh>
                            <cont.SortTh k="pct" className={th} right>{t('% of goods')}</cont.SortTh>
                            <cont.SortTh k="bu" className={`${th} text-left`}>Business Unit</cont.SortTh>
                            <cont.SortTh k="matched" className={th} right>{t('Invoices in BC')}</cont.SortTh>
                          </tr>
                        </thead>
                        <tbody>
                          {cont.sorted.map(c => (
                            <tr key={c.id} className="border-t border-gray-100">
                              <td className="py-1 px-2 font-mono text-xs whitespace-nowrap">{c.id.startsWith('—|') ? t('(no container)') : c.id}</td>
                              <td className="py-1 px-2 text-xs whitespace-nowrap">{fmt.monthCode(c.month)}</td>
                              <td className={td}>{eur(c.goods)}</td>
                              {COMPS.map(k => (
                                <td key={k} className={`${td} ${c.est[k] ? 'bg-amber-50 text-amber-800' : ''}`}
                                  title={c.est[k] ? (c.est[k] === 'tariff' ? t('Estimated: customs tariff of its items ({duty}) × {factor}', { duty: eur(c.dutyCalc || 0), factor: num(imp.data?.zollFactor || 0, 2) }) : c.est[k] === 'month' ? t('Estimated: average of the month') : t('Estimated: average of the 3 months with data up to {month}', { month: fmt.monthCode(c.est[k]!) })) : undefined}>
                                  {c.costs[k] ? eur(c.costs[k]) : '–'}
                                </td>
                              ))}
                              <td className={`${td} font-semibold`}>{eur(ctot(c))}</td>
                              <td className={td}>{c.goods ? pct((ctot(c) / c.goods) * 100, 1) : '–'}</td>
                              <td className="py-1 px-2 text-xs whitespace-nowrap">
                                {Object.entries(c.bu).sort((a, b) => b[1] - a[1]).map(([b, x]) => `${buLabel(b)} ${num(x * 100, 0)} %`).join(' · ')}
                                {c.alloc === 'mix' && <span className="text-gray-400"> ({t('month mix')})</span>}
                              </td>
                              <td className={td}>{c.invoices ? `${c.matched}/${c.invoices}` : '–'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Section>
              )}
              {stor.data && stor.data.months.length > 0 && (
                <Section title={t('Storage by month')} source={t('Lagerkosten (6740 01) of each month and the volume in stock at the end of the month')}>
                  <button onClick={() => setShowStM(v => !v)} className="inline-flex items-center gap-1 text-sm font-semibold text-gray-700 hover:text-gray-900">
                    {showStM ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{showStM ? t('Hide months') : t('Show months')}
                  </button>
                  {showStM && (
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <stM.SortTh k="month" className={`${th} text-left`}>{t('Month')}</stM.SortTh>
                            <stM.SortTh k="cost" className={th} right>Lagerkosten</stM.SortTh>
                            <th className={`${th} text-left`}>{t('Source')}</th>
                            <stM.SortTh k="m3" className={th} right>{t('m³ in stock')}</stM.SortTh>
                            <stM.SortTh k="perM3" className={th} right>{t('€ per m³')}</stM.SortTh>
                            <stM.SortTh k="pallets" className={th} right>{t('Pallet places')}</stM.SortTh>
                            <stM.SortTh k="perPal" className={th} right>{t('€ per pallet')}</stM.SortTh>
                            <stM.SortTh k="skus" className={th} right>{t('Items in stock')}</stM.SortTh>
                            <stM.SortTh k="noVol" className={th} right>{t('Units without volume')}</stM.SortTh>
                          </tr>
                        </thead>
                        <tbody>
                          {stM.sorted.map(m => (
                            <tr key={m.month} className="border-t border-gray-100">
                              <td className="py-1 px-2 text-xs whitespace-nowrap">{fmt.monthCode(m.month)}</td>
                              <td className={td}>{eur(m.cost)}</td>
                              <td className="py-1 px-2 text-xs text-gray-500 whitespace-nowrap">{m.source}</td>
                              <td className={td}>{num(m.m3, 0)}</td>
                              <td className={td}>{m.m3 ? eur(m.cost / m.m3, 2) : '–'}</td>
                              <td className={td} title={m.palletsEst ? t('{n} of them estimated from the m³ (items without PAL unit)', { n: num(m.palletsEst, 0) }) : undefined}>{m.pallets ? num(m.pallets, 0) : '–'}</td>
                              <td className={td}>{m.pallets ? eur(m.cost / m.pallets, 2) : '–'}</td>
                              <td className={td}>{num(m.skus, 0)}</td>
                              <td className={`${td} ${m.units && m.unitsNoVol / m.units > 0.1 ? 'text-amber-700' : ''}`} title={t('{n} items', { n: m.skusNoVol })}>
                                {m.units ? pct((m.unitsNoVol / m.units) * 100, 1) : '–'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Section>
              )}

              {stor.data && stor.data.items.length > 0 && (
                <Section title={t('Storage by product')} source={t('Storage cost of each item in the whole year and its net sales · selected Business Units')}>
                  <div className="flex flex-wrap items-center gap-3">
                    <button onClick={() => setShowStI(v => !v)} className="inline-flex items-center gap-1 text-sm font-semibold text-gray-700 hover:text-gray-900">
                      {showStI ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{showStI ? t('Hide products') : t('Show products')}
                    </button>
                    {showStI && years.map(y => (
                      <button key={y} onClick={() => setStYear(y)}
                        className={`px-3 py-1 rounded-full border text-xs font-semibold ${stYear === y ? 'bg-gray-900 border-gray-900 text-white' : 'bg-white border-gray-300 text-gray-600 hover:bg-gray-50'}`}>{y}</button>
                    ))}
                  </div>
                  {showStI && (
                    <div className="bg-white rounded-xl border border-gray-200 table-scroll max-h-[70vh]">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 border-b border-gray-200">
                          <tr>
                            <stI.SortTh k="no" className={`${th} text-left`}>{t('Item')}</stI.SortTh>
                            <stI.SortTh k="desc" className={`${th} text-left`}>{t('Description')}</stI.SortTh>
                            <stI.SortTh k="bu" className={`${th} text-left`}>Business Unit</stI.SortTh>
                            <stI.SortTh k="m3" className={th} right>{t('Average m³')}</stI.SortTh>
                            <stI.SortTh k="pal" className={th} right>{t('Average pallets')}</stI.SortTh>
                            <stI.SortTh k="cost" className={th} right>{t('Storage cost')}</stI.SortTh>
                            <stI.SortTh k="sales" className={th} right>{t('Net sales')}</stI.SortTh>
                            <stI.SortTh k="perEur" className={th} right>{t('Storage per €')}</stI.SortTh>
                          </tr>
                        </thead>
                        <tbody>
                          {stI.sorted.map(r => (
                            <tr key={r.no} className="border-t border-gray-100">
                              <td className="py-1 px-2 font-mono text-xs whitespace-nowrap">{r.no}</td>
                              <td className="py-1 px-2 text-xs max-w-[360px] truncate" title={r.desc}>{r.desc}</td>
                              <td className="py-1 px-2 text-xs whitespace-nowrap">{buLabel(r.bu)}</td>
                              <td className={td}>{num(r.m3, 2)}</td>
                              <td className={td}>{r.pal === null ? '–' : num(r.pal, 1)}</td>
                              <td className={`${td} font-semibold`}>{eur(r.cost)}</td>
                              <td className={td}>{r.sales === null ? '–' : eur(r.sales)}</td>
                              <td className={td}>{r.sales && r.sales > 0 ? eur(r.cost / r.sales, 3) : '–'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Section>
              )}
              <Section title={t('By Business Unit')} source={t('Each selected Business Unit on its own; hover over a value to see the amount (or the other way round)')}>
                <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr>
                        <th className={`${th} text-left`} />
                        <th colSpan={years.length} className={`${th} text-center border-l border-gray-200`}>{t('Net sales')}</th>
                        {[...KINDS, ['total', 'Total costs'] as const].map(([k, l]) => <th key={k} colSpan={years.length} className={`${th} text-center border-l border-gray-200`}>{t(l)}</th>)}
                      </tr>
                      <tr>
                        <byBu.SortTh k="name" className={`${th} text-left`}>Business Unit</byBu.SortTh>
                        {(['sales', ...KINDS.map(x => x[0]), 'total'] as string[]).flatMap(k => years.map((y, i) => (
                          <byBu.SortTh key={`${k}${y}`} k={`${k}${y}`} className={`${th} ${i === 0 ? 'border-l border-gray-200' : ''}`} right>{y === thisYear ? `${y}*` : y}</byBu.SortTh>
                        )))}
                      </tr>
                    </thead>
                    <tbody>
                      {byBu.sorted.map(r => (
                        <tr key={r.bu || 'none'} className="border-t border-gray-100">
                          <td className="py-1.5 px-2 font-semibold text-gray-900 whitespace-nowrap">{buLabel(r.bu)}</td>
                          {years.map((y, i) => <td key={`s${y}`} className={`${td} ${i === 0 ? 'border-l border-gray-100' : ''}`}>{fmt.short(r.a[y].sales)}</td>)}
                          {[...KINDS.map(x => x[0]), 'total' as const].flatMap(k => years.map((y, i) => {
                            const v = k === 'total' ? total(r.a[y]) : r.a[y][k];
                            return <td key={`${k}${y}`} className={`${td} ${i === 0 ? 'border-l border-gray-100' : ''} ${k === 'total' ? 'font-semibold' : ''}`}
                              title={asAmount ? (r.a[y].sales ? `${eur(v / r.a[y].sales, 3)} / €` : '') : eur(v)}>{asAmount ? fmt.short(v) : showVal(r.a[y], k)}</td>;
                          }))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="text-xs text-gray-500">* {t('{year} up to {date}.', { year: thisYear, date: cutEnd ? fmt.date(cutEnd) : '' })} {t('"No BU" = lines without item or items without Business Unit in BC.')}</p>
                <p className="text-xs font-semibold uppercase tracking-wider text-gray-500 pt-2">{t('Import logistics and storage on the value of the goods imported')}</p>
                <div className="bg-white rounded-xl border border-gray-200 table-scroll">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr>
                        <th className={`${th} text-left`} />
                        <th colSpan={years.length} className={`${th} text-center border-l border-gray-200`}>{t('Goods imported')}</th>
                        {(['importTotal', 'storage', 'total'] as const).map(k => <th key={k} colSpan={years.length} className={`${th} text-center border-l border-gray-200`}>{k === 'importTotal' ? t('Import logistics') : k === 'storage' ? t('Storage') : t('Total import + storage')}</th>)}
                      </tr>
                      <tr>
                        <t2Bu.SortTh k="bu" className={`${th} text-left`}>Business Unit</t2Bu.SortTh>
                        {(['goods', 'importTotal', 'storage', 'total'] as const).flatMap(k => years.map((y, i) => (
                          <t2Bu.SortTh key={`${k}${y}`} k={`${k}${y}`} className={`${th} ${i === 0 ? 'border-l border-gray-200' : ''}`} right>{y === thisYear ? `${y}*` : y}</t2Bu.SortTh>
                        )))}
                      </tr>
                    </thead>
                    <tbody>
                      {t2Bu.sorted.map(b => (
                        <tr key={b || 'none'} className="border-t border-gray-100">
                          <td className="py-1.5 px-2 font-semibold text-gray-900 whitespace-nowrap">{buLabel(b)}</td>
                          {years.map((y, i) => <td key={`g${y}`} className={`${td} ${i === 0 ? 'border-l border-gray-100' : ''}`}>{fmt.short(t2Sum(y, [b]).goods)}</td>)}
                          {(['importTotal', 'storage', 'total'] as const).flatMap(k => years.map((y, i) => {
                            const a = t2Sum(y, [b]);
                            return <td key={`${k}${y}`} className={`${td} ${i === 0 ? 'border-l border-gray-100' : ''} ${k === 'total' ? 'font-semibold' : ''}`} title={eur(t2Val(a, k))}>{asAmount ? fmt.short(t2Val(a, k)) : t2Show(a, k)}</td>;
                          }))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Section>

            </>
          )}
      </main>
    </div>
  );
}
