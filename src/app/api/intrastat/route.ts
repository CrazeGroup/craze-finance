import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { FIRST_YEAR, intrastatReport } from '@/lib/intrastat';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Intrastat (CRAZE GmbH): /api/intrastat?year=YYYY[&month=1-12][&force=1]; sin month = el año entero
export async function GET(req: Request) {
  try {
    const company = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
    if (company !== 'CRAZE') return NextResponse.json({ error: 'Intrastat is only available for CRAZE GmbH.' }, { status: 400 });
    const { searchParams } = new URL(req.url);
    const year = Number(searchParams.get('year')) || new Date().getFullYear();
    const month = Number(searchParams.get('month')) || null;
    if (year < FIRST_YEAR || year > new Date().getFullYear()) return NextResponse.json({ error: `Invalid year (from ${FIRST_YEAR})` }, { status: 400 });
    if (month !== null && (month < 1 || month > 12)) return NextResponse.json({ error: 'Invalid month' }, { status: 400 });
    return NextResponse.json(await intrastatReport(year, month, searchParams.get('force') === '1'));
  } catch (error: any) {
    console.error('Intrastat:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
