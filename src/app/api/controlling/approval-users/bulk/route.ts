import { NextResponse } from 'next/server';
import { getBcContext, type BcContext } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';
import { logAction } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Cambios en bloque de aprobación de proveedores, por empresa (sin comprobaciones de %: el plan lo decide quien llama).
// body { company, deletes?: [{ vendor, user }], autoApprove?: [{ vendor, amount }], dryRun? }
// - deletes: borra la línea de Approval Users (página 50041 publicada como Approval_Users, clave No + User_ID)
// - autoApprove: pone Auto Approve Maximum Amount en la ficha (Vendor_Card_Excel, -1 = sin límite)
// Una empresa por llamada para no pasar de maxDuration. Devuelve lo hecho y los errores por línea.
const q = (s: string) => encodeURIComponent(s.replace(/'/g, "''"));

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const company = String(body.company || '');
    if (!company) return NextResponse.json({ error: 'company is required' }, { status: 400 });
    const deletes: { vendor: string; user: string }[] = Array.isArray(body.deletes) ? body.deletes : [];
    const autoApprove: { vendor: string; amount: number }[] = Array.isArray(body.autoApprove) ? body.autoApprove : [];
    const dryRun = !!body.dryRun;
    const ctx: BcContext = await getBcContext(company);
    const done = { deleted: [] as string[], autoApprove: [] as string[] };
    const errors: { op: string; vendor: string; user?: string; error: string }[] = [];
    for (const a of autoApprove) {
      if (dryRun) { done.autoApprove.push(a.vendor); continue; }
      try {
        await bcRequest('PATCH', `${ctx.odataCompanyBase}/Vendor_Card_Excel('${q(a.vendor)}')`, ctx.token, { Auto_Approve_Maximum_AmountBCT: Number(a.amount) });
        done.autoApprove.push(a.vendor);
      } catch (e: any) { errors.push({ op: 'autoApprove', vendor: a.vendor, error: e.message }); }
    }
    for (const d of deletes) {
      if (dryRun) { done.deleted.push(`${d.vendor}|${d.user}`); continue; }
      try {
        await bcRequest('DELETE', `${ctx.odataCompanyBase}/Approval_Users(No='${q(d.vendor)}',User_ID='${q(d.user)}')`, ctx.token);
        done.deleted.push(`${d.vendor}|${d.user}`);
      } catch (e: any) { errors.push({ op: 'delete', vendor: d.vendor, user: d.user, error: e.message }); }
    }
    if (!dryRun && (done.deleted.length || done.autoApprove.length)) {
      await logAction('Approval Users: bulk change', `${ctx.companyName} · ${done.autoApprove.length} vendors Auto Approve set · ${done.deleted.length} approver lines removed (${done.deleted.join(', ').substring(0, 3000)})`);
    }
    return NextResponse.json({ company: ctx.companyName, dryRun, done, errors });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
