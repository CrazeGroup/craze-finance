import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext } from '@/lib/bcClient';
import { assemble, containersRaw, CONTAINERS_COMPANY, readManual, readNotExpected, writeManual, writeNotExpected } from '@/lib/containers';
import { getSession } from '@/lib/auth';
import { logAction } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const wrongCompany = async () => ((await cookies()).get('craze_selected_company')?.value || CONTAINERS_COMPANY) !== CONTAINERS_COMPANY;
const refuse = () => NextResponse.json({ error: 'Containers is only available for CRAZE GmbH.' }, { status: 400 });

// Contenedores comprados en China y las facturas de cada uno ya registradas en BC. ?year=[&force=1]
// `pending` = facturas cuyo PDF aún no se ha leído (se vuelve a llamar con force=1 hasta que sea 0)
export async function GET(req: Request) {
  try {
    if (await wrongCompany()) return refuse();
    const { searchParams } = new URL(req.url);
    const year = Number(searchParams.get('year')) || new Date().getFullYear();
    if (year < 2026 || year > new Date().getFullYear() + 1) return NextResponse.json({ error: 'Invalid year' }, { status: 400 });
    const ctx = await getBcContext(CONTAINERS_COMPANY);
    const [raw, manual, notExpected] = await Promise.all([
      containersRaw(ctx, year, searchParams.get('force') === '1'), readManual(CONTAINERS_COMPANY), readNotExpected(CONTAINERS_COMPANY),
    ]);
    const { rows, unassigned } = assemble(raw, manual);
    return NextResponse.json({ year, computedAt: raw.computedAt, pending: raw.pending, rows, unassigned, notExpected, manual });
  } catch (error: any) {
    console.error('Containers:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// { action: 'notExpected', id, kind, value } → esa factura no se espera en ese contenedor
// { action: 'assign', doc, container } → factura a un contenedor a mano ('-' = no es de ninguno; '' = quitar)
export async function POST(req: Request) {
  try {
    if (await wrongCompany()) return refuse();
    const body = await req.json();
    const by = (await getSession())?.username as string | undefined;
    const at = new Date().toISOString();
    if (body.action === 'notExpected') {
      const id = String(body.id || ''), kind = String(body.kind || '');
      if (!id || !['goods', 'china', 'freight', 'import', 'zoll', 'eust'].includes(kind)) return NextResponse.json({ error: 'Invalid data' }, { status: 400 });
      const all = await readNotExpected(CONTAINERS_COMPANY);
      if (body.value) all[`${id}|${kind}`] = { by, at }; else delete all[`${id}|${kind}`];
      await writeNotExpected(CONTAINERS_COMPANY, all);
      await logAction(body.value ? 'Containers: invoice not expected' : 'Containers: invoice expected again', `${id} | ${kind}`);
      return NextResponse.json({ notExpected: all });
    }
    if (body.action === 'assign') {
      const doc = String(body.doc || '').trim(), container = String(body.container || '').replace(/\s/g, '').toUpperCase();
      if (!doc || (container && container !== '-' && !/^[A-Z0-9]{6,20}$/.test(container))) return NextResponse.json({ error: 'Invalid container number' }, { status: 400 });
      const all = await readManual(CONTAINERS_COMPANY);
      if (container) all[doc] = { container, by, at }; else delete all[doc];
      await writeManual(CONTAINERS_COMPANY, all);
      await logAction('Containers: invoice assigned by hand', `${doc} → ${container || '(removed)'}`);
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
