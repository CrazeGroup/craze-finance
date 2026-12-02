import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { readStats } from '@/lib/learningStats';

export const dynamic = 'force-dynamic';

// GET ?months=3: acierto de las propuestas OCR / Banco de la empresa, por mes
export async function GET(req: Request) {
  try {
    const company = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
    const months = Math.min(12, Math.max(1, Number(new URL(req.url).searchParams.get('months')) || 3));
    return NextResponse.json({ company, months: await readStats(company, months) });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
