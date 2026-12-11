import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext } from '@/lib/bcClient';
import { getSession } from '@/lib/auth';
import { logAction } from '@/lib/logger';
import { COST_PLUS_COMPANY, FIRST_YEAR, costPlusYear, readInputs, setInput } from '@/lib/costPlus';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const company = async () => (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
const badYear = (y: number) => !y || y < FIRST_YEAR || y > new Date().getFullYear();
const ONLY = 'Cost Plus Calculation is only available for Craze Iberia SL.';

// Cálculo cost plus: GET ?year=YYYY[&force=1] → { data, inputs }
export async function GET(req: Request) {
  try {
    const c = await company();
    if (c !== COST_PLUS_COMPANY) return NextResponse.json({ error: ONLY }, { status: 400 });
    const { searchParams } = new URL(req.url);
    const year = Number(searchParams.get('year')) || new Date().getFullYear();
    if (badYear(year)) return NextResponse.json({ error: `Invalid year (from ${FIRST_YEAR})` }, { status: 400 });
    const ctx = await getBcContext(c);
    const [data, inputs] = await Promise.all([costPlusYear(ctx, year, searchParams.get('force') === '1'), readInputs(c, year)]);
    return NextResponse.json({ data, inputs });
  } catch (error: any) {
    console.error('Cost plus:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// PATCH { year, kind: 'month'|'default'|'billing'|'markup', key?, value } → inputs
export async function PATCH(req: Request) {
  try {
    const c = await company();
    if (c !== COST_PLUS_COMPANY) return NextResponse.json({ error: ONLY }, { status: 400 });
    const { year, kind, key, value } = await req.json();
    if (badYear(Number(year))) return NextResponse.json({ error: 'Invalid year' }, { status: 400 });
    const session = (await getSession().catch(() => null)) as any;
    const inputs = await setInput(c, Number(year), String(kind), key, value ?? null, session?.username || '');
    await logAction('Cost plus', `${year} · ${kind}${key ? ` · ${key}` : ''} = ${value === null || value === undefined ? '—' : JSON.stringify(value)}`);
    return NextResponse.json({ inputs });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
