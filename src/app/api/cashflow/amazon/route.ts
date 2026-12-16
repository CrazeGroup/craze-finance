import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import prisma from '@/lib/prisma';
import { logAction } from '@/lib/logger';
import { amazonCompany } from '@/lib/amazonVendor';
import { amazonForecastData } from '@/lib/amazonInvoices';
import { cached, readSetting, writeSetting, HOUR } from '@/lib/reporting/cache';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Previsión de cobros de Amazon Vendor para el Cashflow (botón "Amazon" de CRAZE GmbH y Craze UK).
// GET [?force=1]: facturas pendientes de Amazon + deducción media (caché 1 h, stale-while-revalidate) y los ajustes
// guardados (% de lo no confirmado que se espera cobrar, último usado).
// POST {currency, inProgressPct, create:[{date, amount}], update:[{id, date, amount}], archive:[id]}: crea, actualiza o
// archiva las líneas manuales "Amazon" de la cuenta. Solo toca líneas manuales de la empresa y cuenta cuya descripción
// empieza por "Amazon" y con importe positivo.
const company = async () => (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
const settingsKey = (c: string) => `cashflow:amazon:${c}`;
const AMAZON_LINE = 'Amazon';
const isAmazonLine = (e: { description: string; amount: number }) => /^amazon\b/i.test(e.description.trim()) && e.amount > 0;

export async function GET(req: Request) {
  try {
    const c = await company();
    if (!amazonCompany(c)) return NextResponse.json({ error: `${c} does not sell to Amazon Vendor.` }, { status: 400 });
    const force = new URL(req.url).searchParams.get('force') === '1';
    const cacheKey = `amazonForecast1:${c}`;
    const data = await cached(cacheKey, HOUR, () => amazonForecastData(c), force);
    const settings = await readSetting<{ inProgressPct?: number }>(settingsKey(c), {});
    return NextResponse.json({ ...data, settings: { inProgressPct: settings.inProgressPct ?? 60 } });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const c = await company();
    if (!amazonCompany(c)) return NextResponse.json({ error: `${c} does not sell to Amazon Vendor.` }, { status: 400 });
    const body = await req.json();
    const currency = String(body.currency || 'EUR');
    const pct = Number(body.inProgressPct);
    if (isFinite(pct) && pct >= 0 && pct <= 100) await writeSetting(settingsKey(c), { inProgressPct: pct });

    const validDate = (d: any) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
    const create = (Array.isArray(body.create) ? body.create : []).filter((l: any) => validDate(l.date) && isFinite(Number(l.amount)) && Number(l.amount) > 0);
    const update = (Array.isArray(body.update) ? body.update : []).filter((l: any) => validDate(l.date) && isFinite(Number(l.amount)) && Number(l.amount) > 0);
    const archive: number[] = (Array.isArray(body.archive) ? body.archive : []).map(Number).filter(Number.isFinite);

    // Solo líneas "Amazon" activas de esta empresa y cuenta
    const ids = [...update.map((l: any) => Number(l.id)), ...archive];
    const own = ids.length ? await prisma.cashflowManualEntry.findMany({ where: { id: { in: ids }, companyId: c, currencyCode: currency, isArchived: false } }) : [];
    const allowed = new Set(own.filter(isAmazonLine).map(e => e.id));
    const refused = ids.filter(id => !allowed.has(id));
    if (refused.length) return NextResponse.json({ error: `These lines are not active Amazon lines of ${c} (${currency}): ${refused.join(', ')}` }, { status: 400 });

    await prisma.$transaction([
      ...create.map((l: any) => prisma.cashflowManualEntry.create({
        data: { companyId: c, currencyCode: currency, date: new Date(l.date), description: AMAZON_LINE, amount: Math.round(Number(l.amount) * 100) / 100 },
      })),
      ...update.map((l: any) => prisma.cashflowManualEntry.update({
        where: { id: Number(l.id) }, data: { date: new Date(l.date), amount: Math.round(Number(l.amount) * 100) / 100 },
      })),
      ...(archive.length ? [prisma.cashflowManualEntry.updateMany({ where: { id: { in: archive } }, data: { isArchived: true } })] : []),
    ]);
    const fmt = (l: any) => `${l.date} ${Number(l.amount).toFixed(2)}`;
    await logAction('Cashflow: Amazon lines updated from Amazon Vendor',
      `${currency}, in progress ${pct}%, deduction ${body.deductionPct ?? '-'}% · created: ${create.map(fmt).join(', ') || '-'} · updated: ${update.map(fmt).join(', ') || '-'} · archived: ${archive.join(', ') || '-'}`, c);
    return NextResponse.json({ created: create.length, updated: update.length, archived: archive.length });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
