import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext } from '@/lib/bcClient';
import { getSession } from '@/lib/auth';
import { logAction } from '@/lib/logger';
import { FIRST_YEAR, kamYear, readInputs, setInput } from '@/lib/kamCommissions';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const company = async () => (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
const badYear = (y: number) => !y || y < FIRST_YEAR || y > new Date().getFullYear();

// KAM Commissions: GET ?year=YYYY[&force=1] → { data, inputs }
export async function GET(req: Request) {
  try {
    const c = await company();
    if (c !== 'CRAZE') return NextResponse.json({ error: 'KAM Commissions is only available for CRAZE GmbH.' }, { status: 400 });
    const { searchParams } = new URL(req.url);
    const year = Number(searchParams.get('year')) || new Date().getFullYear();
    if (badYear(year)) return NextResponse.json({ error: `Invalid year (from ${FIRST_YEAR})` }, { status: 400 });
    const ctx = await getBcContext(c);
    const [data, inputs] = await Promise.all([kamYear(ctx, c, year, searchParams.get('force') === '1'), readInputs(c, year)]);
    return NextResponse.json({ data, inputs });
  } catch (error: any) {
    console.error('KAM Commissions:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// PATCH { year, kind: 'rate'|'rateG'|'extra'|'excluded', key, value } → inputs (un solo valor; null = borrar)
export async function PATCH(req: Request) {
  try {
    const c = await company();
    const { year, kind, key, value } = await req.json();
    if (badYear(Number(year))) return NextResponse.json({ error: 'Invalid year' }, { status: 400 });
    if (!['rate', 'rateG', 'extra', 'excluded'].includes(kind) || typeof key !== 'string') return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    const session = (await getSession().catch(() => null)) as any;
    const inputs = await setInput(c, Number(year), kind, key, value ?? null, session?.username || '');
    await logAction('KAM Commissions', `${year} · ${kind} · ${key} = ${value ?? '—'}`);
    return NextResponse.json({ inputs });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
