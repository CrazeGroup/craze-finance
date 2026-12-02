import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { getBcContext } from '@/lib/bcClient';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Lectura de BC para revisar datos y metadatos al construir funciones (solo administradores, solo GET):
// ?company=&base=api|odata|custom&path=/vendors?$top=1  ·  base=odata&path=/$metadata&grep=Vendor (filtra líneas)
export async function GET(req: Request) {
  const s = (await getSession().catch(() => null)) as any;
  if (!s || !(s.permissions || []).includes('admin')) return NextResponse.json({ error: 'Admins only.' }, { status: 403 });
  try {
    const sp = new URL(req.url).searchParams;
    const ctx = await getBcContext(sp.get('company') || 'CRAZE');
    const base = sp.get('base') || 'api';
    let path = sp.get('path') || '';
    const root = base === 'odata' ? ctx.odataCompanyBase : base === 'custom' ? ctx.customApiBase : ctx.apiBase;
    // $metadata cuelga de la raíz del servicio, no de la empresa
    const url = path.startsWith('/$metadata') ? root.replace(/\/(Company\('[^']*'\)|companies\([^)]*\))$/, '') + path : root + path;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json' } });
    const text = await res.text();
    const grep = sp.get('grep');
    if (grep) {
      const re = new RegExp(grep, 'i');
      const lines = text.split(/(?=<EntityType|<Property|<\/EntityType)/).filter(l => re.test(l));
      return new Response(lines.join('\n').slice(0, 200000), { status: res.status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    return new Response(text.slice(0, 500000), { status: res.status, headers: { 'Content-Type': res.headers.get('content-type') || 'application/json' } });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
