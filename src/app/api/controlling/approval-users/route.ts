import { NextResponse } from 'next/server';
import { getBcContext, bcFetchAll, odataUrl } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';
import { SYNC_COMPANIES } from '@/lib/syncSteps';
import { logAction } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Quita un usuario de los Approval Users de los proveedores (página 50041 publicada como Approval_Users, clave
// No + User_ID): body { user, companies?: string[], vendors?: { [company]: string[] }, dryRun?: boolean }. Por defecto
// en todas las empresas y todos sus proveedores; con `vendors`, solo esos proveedores de esas empresas. Los % de los
// demás aprobadores no se tocan, y un proveedor cuyos aprobadores restantes no suman 100 % no se toca (`skipped`),
// para que sus facturas se puedan seguir aprobando. Devuelve por empresa lo borrado (o que se borraría) y los errores.
const PAGE = 'Approval_Users';
const q = (s: string) => s.replace(/'/g, "''");

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const user = String(body.user || '').trim().toUpperCase();
    if (!user) return NextResponse.json({ error: 'user is required' }, { status: 400 });
    const only: Record<string, string[]> | null = body.vendors && typeof body.vendors === 'object' ? body.vendors : null;
    const companies: string[] = only ? Object.keys(only) : Array.isArray(body.companies) && body.companies.length ? body.companies : SYNC_COMPANIES;
    const dryRun = !!body.dryRun;
    const results = [];
    for (const company of companies) {
      const ctx = await getBcContext(company);
      const all = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${PAGE}`, { $select: 'No,User_ID,Purchase_Orders_Percent_Weight_CRZ' }), ctx.token);
      const want = only ? new Set(only[company].map(v => String(v).trim())) : null;
      const rows = all.filter((r: any) => String(r.User_ID).toUpperCase() === user && (!want || want.has(String(r.No))));
      const notFound = want ? [...want].filter(v => !rows.some((r: any) => String(r.No) === v)) : [];
      const removed: { vendor: string; weight: number }[] = [];
      const errors: { vendor: string; error: string }[] = [];
      const skipped: { vendor: string; remaining: string }[] = [];
      for (const r of rows) {
        const vendor = String(r.No);
        const others = all.filter((o: any) => String(o.No) === vendor && String(o.User_ID).toUpperCase() !== user && o.User_ID);
        if (others.reduce((s: number, o: any) => s + (Number(o.Purchase_Orders_Percent_Weight_CRZ) || 0), 0) < 100) {
          skipped.push({ vendor, remaining: others.map((o: any) => `${o.User_ID} ${o.Purchase_Orders_Percent_Weight_CRZ}%`).join(', ') || '(none)' });
          continue;
        }
        if (!dryRun) {
          try { await bcRequest('DELETE', `${ctx.odataCompanyBase}/${PAGE}(No='${encodeURIComponent(q(vendor))}',User_ID='${encodeURIComponent(q(user))}')`, ctx.token); }
          catch (e: any) { errors.push({ vendor, error: e.message }); continue; }
        }
        removed.push({ vendor, weight: Number(r.Purchase_Orders_Percent_Weight_CRZ) || 0 });
      }
      const after = dryRun ? rows : (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${PAGE}`, { $filter: `User_ID eq '${q(user)}'` }), ctx.token))
        .filter((r: any) => !want || want.has(String(r.No)));
      const left = dryRun ? rows.length - skipped.length : after.length;
      if (!dryRun && removed.length) await logAction('Approval Users: user removed', `${user} · ${company} · ${removed.length} vendors (${removed.map(r => r.vendor).join(', ')})`);
      results.push({ company: ctx.companyName, removed, skipped, notFound, errors, left });
    }
    return NextResponse.json({ user, dryRun, results });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
