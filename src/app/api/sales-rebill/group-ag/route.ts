import { NextResponse } from 'next/server';
import { deleteGroupAgDrafts, mirrorToGroupAg, GROUP_AG } from '@/lib/icGroupAg';
import { logAction } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Compra espejo en CRAZE Group AG de un documento de venta registrado en GmbH:
// POST { gmbhDoc: 'CRZ-SI26-…' | 'CRZ-SC26-…', applyTo?: factura de compra a liquidar (abonos), replace?, dryRun?,
// fixDueDate? (solo pone el vencimiento de GmbH en el borrador que ya existe) }
export async function POST(req: Request) {
  try {
    const b = await req.json();
    // { deleteDrafts: ['PI-…', 'PC-…'] }: borra esos borradores de VE-00009 (nunca uno registrado)
    if (Array.isArray(b?.deleteDrafts)) {
      const r = await deleteGroupAgDrafts(b.deleteDrafts.map((x: any) => String(x).trim()).filter(Boolean));
      for (const d of r.filter(x => x.deleted)) await logAction('Intercompany purchase draft deleted in CRAZE Group AG', `${d.no} (${d.vendorDoc}, ${d.total})`, GROUP_AG);
      return NextResponse.json({ deleted: r });
    }
    const gmbhDoc = String(b?.gmbhDoc || '').trim();
    if (!/^CRZ-S[IC]\d{2}-\d+$/i.test(gmbhDoc)) return NextResponse.json({ error: 'Invalid parameters' }, { status: 400 });
    const r: any = await mirrorToGroupAg({ gmbhDoc, applyTo: b.applyTo ? String(b.applyTo).trim() : undefined, replace: !!b.replace, dryRun: !!b.dryRun, fixDueDate: !!b.fixDueDate });
    if (r.created) await logAction('Intercompany purchase in CRAZE Group AG', `${gmbhDoc} → ${r.created}${r.deleted?.length ? ` (replaces drafts ${r.deleted.join(', ')})` : ''}`, GROUP_AG);
    return NextResponse.json(r);
  } catch (error: any) {
    console.error('Compra intercompany Group AG:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
