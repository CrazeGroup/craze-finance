import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext } from '@/lib/bcClient';
import { getSession } from '@/lib/auth';
import { logAction } from '@/lib/logger';
import { readSetting, writeSetting } from '@/lib/reporting/cache';
import { COGS_SETTING, CogsFile, CogsRow, FIRST_YEAR, importData, inventoryMonths, purchaseData, salesYear, SHIPPING_FIXED_SETTING, storageData, STORAGE_FIXED_SETTING, StorageFixed } from '@/lib/costsIncrease';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Costs Increase Revision (CRAZE GmbH):
//   GET ?part=sales&year=YYYY[&force=1] → venta, coste del producto y envío por mes × BU (src/lib/costsIncrease.ts)
//   GET ?part=import[&force=1]          → contenedores del Excel COGS con sus costes de importación y reparto por BU
//   GET ?part=storage[&force=1]         → Lagerkosten (6740 01) por mes repartidos por m³ en stock entre artículos y BU
//   GET ?part=purchases[&force=1]       → entradas de compra por mes × artículo (evolución del precio de compra)
//   GET ?part=inventory[&force=1]       → valor del inventario a fin de mes por BU (total y en M+F/HUETTEMANN)
//   POST {name, rows}                   → guarda el Excel COGS ya leído en el navegador
//   POST {storageFixed | shippingFixed: {año: {source, months[12]}}} → 6740 01 / 6740 00 mensual de años cerrados
async function company() {
  return (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
}

export async function GET(req: Request) {
  try {
    const c = await company();
    if (c !== 'CRAZE') return NextResponse.json({ error: 'Costs Increase Revision is only available for CRAZE GmbH.' }, { status: 400 });
    const { searchParams } = new URL(req.url);
    const force = searchParams.get('force') === '1';
    const ctx = await getBcContext(c);
    if (searchParams.get('part') === 'import') return NextResponse.json(await importData(ctx, c, force));
    if (searchParams.get('part') === 'storage') return NextResponse.json(await storageData(ctx, c, force));
    if (searchParams.get('part') === 'purchases') return NextResponse.json(await purchaseData(ctx, c, force));
    if (searchParams.get('part') === 'inventory') return NextResponse.json(await inventoryMonths(ctx, c, force));
    const year = Number(searchParams.get('year')) || new Date().getFullYear();
    if (year < FIRST_YEAR || year > new Date().getFullYear()) return NextResponse.json({ error: `Invalid year (from ${FIRST_YEAR})` }, { status: 400 });
    return NextResponse.json(await salesYear(ctx, c, year, force));
  } catch (error: any) {
    console.error('Costs Increase Revision:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    for (const [field, setting, label] of [['storageFixed', STORAGE_FIXED_SETTING, 'storage'], ['shippingFixed', SHIPPING_FIXED_SETTING, 'shipping']] as const) {
      if (!body?.[field] || typeof body[field] !== 'object') continue;
      const cur = await readSetting<StorageFixed>(setting, {});
      for (const [y, f] of Object.entries<any>(body[field])) {
        if (!/^\d{4}$/.test(y) || !Array.isArray(f?.months) || f.months.length !== 12) return NextResponse.json({ error: `Invalid ${label} year ${y}` }, { status: 400 });
        cur[y] = { source: String(f.source || ''), months: f.months.map((v: any) => Number(v) || 0) };
      }
      await writeSetting(setting, cur);
      await logAction(`Costs Increase Revision: ${label} costs saved`, Object.keys(body[field]).join(', '), 'CRAZE');
      return NextResponse.json({ ok: true, years: Object.keys(cur) });
    }
    const { name, rows } = body;
    if (!Array.isArray(rows) || !rows.length) return NextResponse.json({ error: 'The file has no rows of the COST OF GOODS sheet.' }, { status: 400 });
    const clean: CogsRow[] = rows.map((r: any[]) => [
      ...r.slice(0, 7).map(v => (v == null ? '' : String(v))),
      ...r.slice(7, 12).map(v => Number(v) || 0),
    ] as CogsRow);
    const session = await getSession().catch(() => null);
    const by = (session as any)?.username || '';
    const file: CogsFile = { name: String(name || 'COGS.xlsx'), uploadedAt: new Date().toISOString(), by, rows: clean };
    await writeSetting(COGS_SETTING, file);
    const containers = new Set(clean.map(r => r[5]).filter(Boolean)).size;
    await logAction('Costs Increase Revision: COGS Excel uploaded', `${file.name}: ${clean.length} rows, ${containers} containers`, 'CRAZE');
    return NextResponse.json({ ok: true, rows: clean.length, containers, uploadedAt: file.uploadedAt });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
