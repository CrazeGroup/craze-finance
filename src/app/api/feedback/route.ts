import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getSession } from '@/lib/auth';
import { getFeedback, listFeedback, notifyNew, notifyResolved, saveFeedback, saveImage, savePdf, type Feedback, type FeedbackStatus } from '@/lib/feedback';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Tipo del fichero adjunto (PDF / XML de la factura, extracto CSV / Excel del banco), por el tipo o la extensión
const fileTypeOf = (f: File) => {
  const ext = f.name.toLowerCase().split('.').pop() || '';
  const byExt: Record<string, string> = { pdf: 'application/pdf', xml: 'application/xml', csv: 'text/csv', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', txt: 'text/plain' };
  return byExt[ext] || f.type || 'application/octet-stream';
};
const user = async () => ((await getSession().catch(() => null)) as any)?.username || '';

// GET: todos los casos (?status=pending para los pendientes; ?area=ocr|banco); ?count=1 → { pending } (menú)
export async function GET(req: Request) {
  try {
    const p = new URL(req.url).searchParams;
    let items = await listFeedback();
    if (p.get('count')) return NextResponse.json({ pending: items.filter(f => f.status === 'pending').length });
    if (p.get('status')) items = items.filter(f => f.status === p.get('status'));
    if (p.get('area')) items = items.filter(f => f.area === p.get('area'));
    return NextResponse.json({ items });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// POST multipart: data = { area, kind, title, message, changes, context }, pdf = el fichero del caso (opcional, ≤ 4 MB:
// PDF / XML de la factura o el extracto del banco),
// images = capturas de pantalla (opcional, hasta 6, ≤ 2 MB cada una; la página las reduce antes de enviarlas)
export async function POST(req: Request) {
  try {
    const form = await req.formData();
    const data = JSON.parse(String(form.get('data') || '{}'));
    const area = data.area === 'banco' ? 'banco' : data.area === 'ocr' ? 'ocr' : null;
    if (!area) return NextResponse.json({ error: 'Invalid area' }, { status: 400 });
    const kind = data.kind === 'auto' ? 'auto' : 'manual';
    const message = String(data.message || '').trim().slice(0, 4000);
    if (kind === 'manual' && !message && !form.getAll('images').length) return NextResponse.json({ error: 'Describe what is wrong or attach a screenshot.' }, { status: 400 });
    const pdf = form.get('pdf');
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const hasPdf = pdf instanceof File && pdf.size > 0 && pdf.size <= 4 * 1024 * 1024;
    const files: { name: string; type: string; data: Buffer }[] = [];
    if (hasPdf) {
      const data = Buffer.from(await (pdf as File).arrayBuffer());
      await savePdf(id, data);
      files.push({ name: (pdf as File).name, type: fileTypeOf(pdf as File), data });
    }
    const imgs = form.getAll('images').filter((x): x is File => x instanceof File && x.size > 0 && x.size <= 2 * 1024 * 1024 && /^image\//.test(x.type)).slice(0, 6);
    for (let n = 0; n < imgs.length; n++) {
      const data = Buffer.from(await imgs[n].arrayBuffer());
      await saveImage(id, n, imgs[n].type, data);
      files.push({ name: imgs[n].name || `captura-${n + 1}.png`, type: imgs[n].type, data });
    }
    const f: Feedback = {
      id, at: new Date().toISOString(), by: await user(), company: (await cookies()).get('craze_selected_company')?.value || 'CRAZE',
      area, kind, title: String(data.title || '').slice(0, 300), message,
      changes: Array.isArray(data.changes) ? data.changes.map(String).slice(0, 50) : [],
      context: data.context ?? null, hasPdf, pdfName: hasPdf ? (pdf as File).name : undefined, fileType: hasPdf ? fileTypeOf(pdf as File) : undefined,
      images: imgs.length ? imgs.map(x => ({ name: x.name, type: x.type })) : undefined, status: 'pending',
    };
    await saveFeedback(f);
    // Aviso por correo de cada feedback manual (las correcciones automáticas al enviar solo van al resumen diario)
    let notifyError = '';
    if (kind === 'manual') await notifyNew(f, new URL('/feedback', req.url).toString(), files).catch(e => { notifyError = e.message; console.error('Feedback notify:', e.message); });
    return NextResponse.json({ ok: true, id, ...(notifyError ? { notifyError } : {}) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// PATCH { id, status?, resolution?, resend? }: estado del caso y nota de lo que se ha corregido; resend reenvía el aviso
export async function PATCH(req: Request) {
  try {
    const body = await req.json();
    const f = await getFeedback(String(body?.id || ''));
    if (!f) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const wasApplied = f.status === 'applied';
    if (['pending', 'applied', 'dismissed'].includes(body.status)) {
      f.status = body.status as FeedbackStatus;
      if (f.status === 'pending') { delete f.resolvedBy; delete f.resolvedAt; }
      else { f.resolvedBy = String(body.by || (await user()) || ''); f.resolvedAt = new Date().toISOString(); }
    }
    if (typeof body.resolution === 'string') f.resolution = body.resolution.slice(0, 4000);
    // Al marcarlo como aplicado: correo a quien lo envió con la solución y su fichero (una vez; notify: false lo evita).
    // Solo el feedback escrito por alguien (manual); las correcciones al enviar (auto) se resuelven sin correo
    // (regla del usuario 21.12.2026)
    let notifyError = '';
    // resend: true vuelve a enviar el correo de un caso ya aplicado (p. ej. por duplicado, a petición del usuario)
    const resend = body.resend === true && f.status === 'applied' && /@/.test(f.by);
    if (f.kind === 'manual' && (resend || (f.status === 'applied' && !wasApplied && body.notify !== false && !f.notifiedAt && /@/.test(f.by)))) {
      try { await notifyResolved(f); f.notifiedAt = new Date().toISOString(); } catch (e: any) { notifyError = e.message; }
    }
    await saveFeedback(f);
    return NextResponse.json({ item: f, ...(notifyError ? { notifyError } : {}) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// DELETE ?id=: borra un caso y su PDF (pruebas)
export async function DELETE(req: Request) {
  try {
    const id = new URL(req.url).searchParams.get('id') || '';
    const prisma = (await import('@/lib/prisma')).default;
    await prisma.apiConfig.deleteMany({ where: { OR: [{ key: { in: [`feedback:${id}`, `feedback-pdf:${id}`] } }, { key: { startsWith: `feedback-img:${id}:` } }] } });
    return NextResponse.json({ ok: true });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
