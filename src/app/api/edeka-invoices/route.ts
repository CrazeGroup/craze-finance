import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { edekaAudit, listEdekaInvoices, buildEdekaInvoice, sendEdekaInvoice, markEdekaManual, sendPendingEdeka, lastQueueRun, setEdekaHold, holdKey } from '@/lib/edekaInvoice';
import { getSession } from '@/lib/auth';
import { logAction } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const company = async () => {
  const c = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
  return c === 'ALL' ? 'CRAZE' : c;
};

// GET ?from=&to=            facturas a EDEKA del periodo (con su estado de envío)
// GET ?no=<factura>[&test=1] mensaje TRANSUSXML de esa factura (vista previa, nada se envía)
export async function GET(req: Request) {
  try {
    const sp = new URL(req.url).searchParams;
    const co = await company();
    const no = sp.get('no');
    if (no) return NextResponse.json(await buildEdekaInvoice(co, no, { test: sp.get('test') === '1' }));
    if (sp.get('audit')) return NextResponse.json(await edekaAudit(co, sp.get('from') || '2026-09-01', sp.get('to') || new Date().toISOString().substring(0, 10)));
    const today = new Date().toISOString().substring(0, 10);
    const from = sp.get('from') || `${today.substring(0, 8)}01`;
    const to = sp.get('to') || today;
    const prisma = (await import('@/lib/prisma')).default;
    const held = (await prisma.apiConfig.findMany({ where: { key: { startsWith: holdKey(co, '') } }, select: { key: true } })).map(r => r.key.slice(holdKey(co, '').length));
    return NextResponse.json({ company: co, from, to, invoices: await listEdekaInvoices(co, from, to), queue: await lastQueueRun(co).catch(() => null), held });
  } catch (e: any) {
    return NextResponse.json({ error: e.message || String(e) }, { status: 500 });
  }
}

// POST {no, test, confirm: true}: envía el mensaje a Transus (WebConnect M10100). Sin confirm no hace nada.
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { no, test, confirm } = body;
    // {action: 'markManual', invoices: [{no, at, messageId}]}: facturas ya enviadas a mano en Transus Online
    // {action: 'sendPending'}: cola automática (GitHub Actions cada 2 h): envía las no enviadas sin avisos
    if (body.action === 'sendPending') {
      const co = await company();
      const r = await sendPendingEdeka(co, 'Automatic queue');
      if (r.sent.length || r.failed.length) {
        await logAction('EDEKA queue: invoices sent to Transus', `${r.sent.length} sent${r.sent.length ? ` (${r.sent.map(s => `${s.no} · ${s.transactionId}`).join(', ')})` : ''} · ${r.skipped.length} with warnings left for manual review · ${r.failed.length} failed${r.failed.length ? ` (${r.failed.map(f => `${f.no}: ${f.error}`).join(' | ')})` : ''}`.substring(0, 2000));
      }
      return NextResponse.json(r);
    }
    // {action: 'hold', no, hold: boolean}: retiene una factura para que la cola no la envíe (se está validando)
    if (body.action === 'hold') {
      if (!body.no) return NextResponse.json({ error: 'Missing invoice' }, { status: 400 });
      const co = await company();
      await setEdekaHold(co, String(body.no), body.hold !== false, (await getSession())?.username || '');
      await logAction(body.hold !== false ? 'EDEKA invoice held from the queue' : 'EDEKA invoice released to the queue', String(body.no));
      return NextResponse.json({ ok: true });
    }
    if (body.action === 'markManual') {
      if (!Array.isArray(body.invoices)) return NextResponse.json({ error: 'Missing invoices' }, { status: 400 });
      const co = await company();
      const r = await markEdekaManual(co, body.invoices, (await getSession())?.username || '');
      await logAction('EDEKA invoices marked as sent by hand in Transus', `${r.marked} marked, ${r.skipped} already sent from the app`);
      return NextResponse.json(r);
    }
    if (!no || confirm !== true) return NextResponse.json({ error: 'Missing invoice or confirmation' }, { status: 400 });
    const co = await company();
    const by = (await getSession())?.username || '';
    const result = await sendEdekaInvoice(co, no, !!test, by);
    await logAction('EDEKA invoice sent to Transus', `${no}${test ? ' (test message)' : ''} · TransactionID ${result.transactionId}`);
    return NextResponse.json(result);
  } catch (e: any) {
    await logAction('EDEKA invoice NOT sent to Transus', String(e.message || e).substring(0, 500));
    return NextResponse.json({ error: e.message || String(e) }, { status: 500 });
  }
}
