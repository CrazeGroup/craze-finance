import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext } from '@/lib/bcClient';
import { getSession } from '@/lib/auth';
import { logAction } from '@/lib/logger';
import { writeSetting } from '@/lib/reporting/cache';
import { COGS_SETTING, CogsFile, CogsRow, FIRST_YEAR, importData, salesYear } from '@/lib/costsIncrease';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Costs Increase Revision (CRAZE GmbH):
//   GET ?part=sales&year=YYYY[&force=1] → venta, coste del producto y envío por mes × BU (src/lib/costsIncrease.ts)
//   GET ?part=import[&force=1]          → contenedores del Excel COGS con sus costes de importación y reparto por BU
//   POST {name, rows}                   → guarda el Excel COGS ya leído en el navegador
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
    const { name, rows } = await req.json();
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
