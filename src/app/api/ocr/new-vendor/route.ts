import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { bcFetchAll, getBcContext, odataUrl } from '@/lib/bcClient';
import { docText } from '@/lib/ocr';
import { completeNewVendor, createNewVendor, suggestNewVendor, vendorIn, type NewVendorDraft } from '@/lib/newVendor';
import { logAction } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const company = async () => (await cookies()).get('craze_selected_company')?.value || 'CRAZE';

// GET ?check=<nº>: ¿está ya el proveedor (creado en CRAZE GmbH) en la empresa de la factura?
export async function GET(req: Request) {
  try {
    const no = new URL(req.url).searchParams.get('check') || '';
    if (!no) return NextResponse.json({ error: 'Missing vendor no.' }, { status: 400 });
    return NextResponse.json(await vendorIn(await company(), no));
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}

// POST multipart file (+ text de un PDF escaneado): propuesta del proveedor nuevo leída del PDF.
// POST JSON {draft, ids}: lo crea en CRAZE GmbH y dice si ya está en la empresa de la factura
export async function POST(req: Request) {
  try {
    const co = await company();
    if ((req.headers.get('content-type') || '').includes('application/json')) {
      const json = await req.json();
      // {action: 'complete', number, country?, approvalUsers?}: completa los pasos que fallaron de un proveedor creado
      if (json.action === 'complete') {
        const r = await completeNewVendor(String(json.number || ''), { country: json.country, approvalUsers: json.approvalUsers });
        await logAction('OCR: new vendor completed in CRAZE GmbH', `${json.number}: country ${json.country || '-'}, approvers ${(json.approvalUsers || []).map((u: any) => u.userId).join(', ') || '-'}${r.warnings.length ? ` · ${r.warnings.join(' | ')}` : ''}`.slice(0, 2000), 'CRAZE');
        return NextResponse.json(r);
      }
      const { draft, ids } = json as { draft: NewVendorDraft; ids?: string[] };
      const r = await createNewVendor(draft, { company: co, ids: Array.isArray(ids) ? ids : [] });
      await logAction('OCR: new vendor created in CRAZE GmbH', `${r.number} ${draft.name} (${draft.country}, ${draft.vatNo || 'no VAT ID'}) for an invoice of ${co}${r.warnings.length ? ` · ${r.warnings.join(' | ')}` : ''}`.slice(0, 2000), 'CRAZE');
      return NextResponse.json(r);
    }
    const form = await req.formData();
    const file = form.get('file');
    let text = String(form.get('text') || '');
    if (!text && file instanceof File) text = await docText(file.name, new Uint8Array(await file.arrayBuffer())).catch(() => '');
    if (!text.trim()) return NextResponse.json({ error: 'The PDF has no text to read the vendor from: fill in the data by hand.' }, { status: 400 });
    // Nuestro NIF (el de la empresa de la factura) sale en el PDF como "Ihre USt-ID": no es el del proveedor
    const ctx = await getBcContext(co);
    const info = await bcFetchAll(odataUrl(`${ctx.apiBase}/companyInformation`, { $select: 'taxRegistrationNumber' }), ctx.token).catch(() => [] as any[]);
    const own = String(info[0]?.taxRegistrationNumber || '').replace(/[\s.-]/g, '').toUpperCase();
    // Artículos / cuentas de las líneas de la factura en pantalla: los aprobadores salen de sus últimas facturas
    let items: string[] = [];
    try { items = JSON.parse(String(form.get('items') || '[]')).map(String); } catch { /* sin artículos */ }
    return NextResponse.json(await suggestNewVendor(text, own, { company: co, items }));
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
