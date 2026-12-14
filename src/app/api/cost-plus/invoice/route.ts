import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext } from '@/lib/bcClient';
import { logAction } from '@/lib/logger';
import { COST_PLUS_COMPANY, FIRST_YEAR } from '@/lib/costPlus';
import { COST_PLUS_CUSTOMERS, ENTITIES, type Entity, type InvoiceLine, createCostPlusInvoice, existingCostPlus } from '@/lib/costPlusInvoice';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const company = async () => (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
const validMonth = (year: number, month: number) => year >= FIRST_YEAR && year <= new Date().getFullYear() && month >= 1 && month <= 12;

// GET ?year=&month= → facturas cost plus que ya hay en BC para ese mes { gmbh: [...], ag: [...] }
export async function GET(req: Request) {
  try {
    const c = await company();
    if (c !== COST_PLUS_COMPANY) return NextResponse.json({ error: 'Cost Plus Calculation is only available for Craze Iberia SL.' }, { status: 400 });
    const sp = new URL(req.url).searchParams;
    const year = Number(sp.get('year')), month = Number(sp.get('month'));
    if (!validMonth(year, month)) return NextResponse.json({ error: 'Invalid month' }, { status: 400 });
    const ctx = await getBcContext(c);
    return NextResponse.json({ existing: await existingCostPlus(ctx, year, month), customers: COST_PLUS_CUSTOMERS });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// POST { year, month, invoices: { gmbh: [{description, amount}], ag: [...] }, force: { gmbh?, ag? }, credit? }
// credit = true: sales credit memos con las mismas líneas (devolver lo facturado de más), mismo control de duplicados en abonos
// → { results: { gmbh: { number, amount } | { error } | { skipped, existing } , ag: … } }
// Una empresa con factura cost plus en ese mes solo se crea con force (la otra sigue adelante).
export async function POST(req: Request) {
  try {
    const c = await company();
    if (c !== COST_PLUS_COMPANY) return NextResponse.json({ error: 'Cost Plus Calculation is only available for Craze Iberia SL.' }, { status: 400 });
    const { year, month, invoices, force, credit } = await req.json();
    const isCredit = credit === true;
    if (!validMonth(Number(year), Number(month))) return NextResponse.json({ error: 'Invalid month' }, { status: 400 });
    const lines: Partial<Record<Entity, InvoiceLine[]>> = {};
    for (const e of ENTITIES) {
      const ls = (invoices?.[e] || []) as InvoiceLine[];
      if (!Array.isArray(ls) || ls.some(l => typeof l?.description !== 'string' || !l.description.trim() || typeof l.amount !== 'number' || !Number.isFinite(l.amount)))
        return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
      const kept = ls.filter(l => Math.abs(l.amount) >= 0.005).map(l => ({ description: l.description.trim(), amount: Math.round(l.amount * 100) / 100 }));
      if (kept.length) lines[e] = kept;
    }
    if (!Object.keys(lines).length) return NextResponse.json({ error: 'Nothing to invoice' }, { status: 400 });
    const ctx = await getBcContext(c);
    const existing = await existingCostPlus(ctx, Number(year), Number(month), isCredit);
    const results: Record<string, unknown> = {};
    for (const e of ENTITIES) {
      if (!lines[e]) continue;
      if (existing[e].length && !force?.[e]) { results[e] = { skipped: true, existing: existing[e] }; continue; }
      try {
        const r = await createCostPlusInvoice(ctx, e, Number(year), Number(month), lines[e]!, isCredit);
        results[e] = r;
        await logAction(isCredit ? 'Cost plus credit memo' : 'Cost plus invoice', `${r.number} · ${e === 'gmbh' ? 'CRAZE GmbH' : 'CRAZE Group AG'} (${COST_PLUS_CUSTOMERS[e]}) · ${String(month).padStart(2, '0')}/${year} · ${r.amount.toFixed(2)}${existing[e].length ? ` · created although ${existing[e].map(x => x.number).join(', ')} exists` : ''}`);
      } catch (err: any) {
        results[e] = { error: String(err?.message || err) };
      }
    }
    return NextResponse.json({ results });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
