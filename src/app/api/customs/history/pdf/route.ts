import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext } from '@/lib/bcClient';
import { positionPdf } from '@/lib/customsHistory';
import { serverT } from '@/lib/i18nServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Abre el PDF de la declaración en la página de una posición (parte Beleg): busca la página y redirige al adjunto
// (/api/purchase-attachments/pdf) con #page=N. Sin página encontrada, abre el PDF desde el principio.
// ?no=<factura Zoll>&atc=<AT/C>&pos=<N>
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const no = (searchParams.get('no') || '').trim();
  const atc = (searchParams.get('atc') || '').trim();
  const pos = Number(searchParams.get('pos'));
  const company = searchParams.get('company') || (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
  if (!no || !pos) return NextResponse.json({ error: 'no and pos are required' }, { status: 400 });
  try {
    const ctx = await getBcContext(company === 'ALL' ? 'CRAZE' : company);
    const { id, page } = await positionPdf(ctx, no, atc, pos);
    const p = new URLSearchParams({ no, type: 'purchInv', company: ctx.companyName, id });
    const url = new URL(`/api/purchase-attachments/pdf?${p}`, req.url);
    if (page) url.hash = `page=${page}`;
    return NextResponse.redirect(url, 302);
  } catch (error: any) {
    const t = await serverT();
    const msg = String(error.message || error).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
    return new NextResponse(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:32px"><h2>${t('Could not read the attachment from BC')}</h2><pre style="white-space:pre-wrap">${msg}</pre>`,
      { status: 500, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}
