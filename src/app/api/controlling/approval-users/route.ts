import { NextResponse } from 'next/server';
import { getBcContext, bcFetchAll, odataUrl } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';
import { SYNC_COMPANIES } from '@/lib/syncSteps';
import { logAction } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Quita un usuario de los Approval Users de los proveedores (página 50041 publicada como Approval_Users, clave
// No + User_ID): body { user, companies?: string[], dryRun?: boolean }. Por defecto en todas las empresas. Los % de
// los demás aprobadores no se tocan. Devuelve por empresa las líneas borradas (o que se borrarían) y los errores.
const PAGE = 'Approval_Users';
const q = (s: string) => s.replace(/'/g, "''");

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const user = String(body.user || '').trim().toUpperCase();
    if (!user) return NextResponse.json({ error: 'user is required' }, { status: 400 });
    const companies: string[] = Array.isArray(body.companies) && body.companies.length ? body.companies : SYNC_COMPANIES;
    const dryRun = !!body.dryRun;
    const results = [];
    for (const company of companies) {
      const ctx = await getBcContext(company);
      const rows = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${PAGE}`, { $filter: `User_ID eq '${q(user)}'` }), ctx.token);
      const removed: { vendor: string; weight: number }[] = [];
      const errors: { vendor: string; error: string }[] = [];
      for (const r of rows) {
        const vendor = String(r.No);
        if (!dryRun) {
          try { await bcRequest('DELETE', `${ctx.odataCompanyBase}/${PAGE}(No='${encodeURIComponent(q(vendor))}',User_ID='${encodeURIComponent(q(user))}')`, ctx.token); }
          catch (e: any) { errors.push({ vendor, error: e.message }); continue; }
        }
        removed.push({ vendor, weight: Number(r.Purchase_Orders_Percent_Weight_CRZ) || 0 });
      }
      const left = dryRun ? rows.length : (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${PAGE}`, { $filter: `User_ID eq '${q(user)}'` }), ctx.token)).length;
      if (!dryRun && removed.length) await logAction('Approval Users: user removed', `${user} · ${company} · ${removed.length} vendors (${removed.map(r => r.vendor).join(', ')})`);
      results.push({ company: ctx.companyName, removed, errors, left });
    }
    return NextResponse.json({ user, dryRun, results });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
