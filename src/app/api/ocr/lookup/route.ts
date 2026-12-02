import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { bcFetchAll, getBcContext, odataUrl } from '@/lib/bcClient';
import { cached, HOUR } from '@/lib/reporting/cache';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Listas para elegir el Nº de las líneas del OCR (6 h): ?kind=items → artículos de tipo Service (no bloqueados);
// ?kind=accounts → cuentas contables de registro (no bloqueadas)
export async function GET(req: Request) {
  try {
    const company = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
    const kind = new URL(req.url).searchParams.get('kind') === 'accounts' ? 'accounts' : 'items';
    const list = await cached(`ocr:lookup:${kind}:${company}`, 6 * HOUR, async () => {
      const ctx = await getBcContext(company);
      if (kind === 'items') {
        const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/items`, { $filter: `type eq 'Service'`, $select: 'number,displayName,blocked' }), ctx.token);
        return rows.filter((r: any) => !r.blocked).map((r: any) => ({ no: String(r.number), name: String(r.displayName || '') }));
      }
      const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/accounts`, { $select: 'number,displayName,accountType,blocked' }), ctx.token);
      return rows.filter((r: any) => r.accountType === 'Posting' && !r.blocked).map((r: any) => ({ no: String(r.number), name: String(r.displayName || '') }));
    });
    return NextResponse.json({ list: [...list].sort((a, b) => a.no.localeCompare(b.no)) });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
