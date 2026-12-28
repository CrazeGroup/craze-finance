import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { liveAppliesIds } from '@/lib/bancoApply';
import { bcFetchAll, getBcContext, odataUrl } from '@/lib/bcClient';

export const dynamic = 'force-dynamic';

// Movimientos abiertos de un cliente o proveedor, para liquidarlos (Applies-to) desde una línea de BANCO.
// GET ?side=Customer|Vendor&no=<nº> → { entries: [{ docType, docNo, extDocNo, postingDate, dueDate, description, currency, remaining, appliesToId }] }
export async function GET(req: Request) {
  try {
    const sp = new URL(req.url).searchParams;
    const side = sp.get('side') === 'Customer' ? 'Customer' : sp.get('side') === 'Vendor' ? 'Vendor' : '';
    const no = String(sp.get('no') || '').trim();
    if (!side || !no) return NextResponse.json({ error: 'side and no are required.' }, { status: 400 });
    const company = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
    const ctx = await getBcContext(company === 'ALL' ? 'CRAZE' : company);
    const entity = side === 'Customer' ? 'custLedgerEntries' : 'vendorLedgerEntries';
    const field = side === 'Customer' ? 'customerNo' : 'vendorNo';
    const rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/${entity}`, {
      $filter: `open eq true and ${field} eq '${no.replace(/'/g, "''")}'`,
      $select: 'entryNo,documentType,documentNo,externalDocumentNo,postingDate,dueDate,description,currencyCode,remainingAmount,appliesToID',
    }), ctx.token);
    // Marcas de líneas que ya no existen: no cuentan
    const live = await liveAppliesIds(ctx, rows.map((r: any) => String(r.appliesToID || '')));
    const entries = rows.map((r: any) => ({
      entryNo: r.entryNo, docType: String(r.documentType || '').replace(/_x0020_/g, ' ').trim(), docNo: String(r.documentNo || ''),
      extDocNo: String(r.externalDocumentNo || ''), postingDate: r.postingDate, dueDate: r.dueDate, description: String(r.description || ''),
      currency: String(r.currencyCode || ''), remaining: Number(r.remainingAmount) || 0, appliesToId: live.has(r.appliesToID) ? r.appliesToID : '',
    })).sort((a: any, b: any) => String(a.dueDate).localeCompare(String(b.dueDate)));
    return NextResponse.json({ entries });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
