import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import prisma from '@/lib/prisma';

export const dynamic = 'force-dynamic';

// Orden manual de las líneas dentro de un mismo día (arrastrar y soltar en Cashflow), por empresa y cuenta (divisa):
// ApiConfig cashflow:order:<empresa>:<divisa> = { 'YYYY-MM-DD': [id de línea, …] }. Los días ya pasados se borran al guardar.
const key = async (currency: string) =>
  `cashflow:order:${(await cookies()).get('craze_selected_company')?.value || 'CRAZE'}:${currency || 'EUR'}`;

const read = async (k: string): Promise<Record<string, string[]>> => {
  const row = await prisma.apiConfig.findUnique({ where: { key: k } });
  try { return JSON.parse(row?.config || '{}') || {}; } catch { return {}; }
};

export async function GET(req: Request) {
  const currency = new URL(req.url).searchParams.get('currency') || 'EUR';
  return NextResponse.json(await read(await key(currency)));
}

// PUT {currency, date: 'YYYY-MM-DD', ids: [...]}: el orden de ese día
export async function PUT(req: Request) {
  try {
    const { currency, date, ids } = await req.json();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || !Array.isArray(ids)) return NextResponse.json({ error: 'Missing date or ids' }, { status: 400 });
    const k = await key(currency);
    const order = await read(k);
    order[date] = ids.map(String);
    const cutoff = new Date(Date.now() - 7 * 86400000).toISOString().substring(0, 10);
    for (const d of Object.keys(order)) if (d < cutoff) delete order[d];
    const config = JSON.stringify(order);
    await prisma.apiConfig.upsert({ where: { key: k }, update: { config }, create: { key: k, url: '', config } });
    return NextResponse.json(order);
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
