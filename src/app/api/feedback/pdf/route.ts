import { getFeedback, readPdf } from '@/lib/feedback';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// El fichero de un caso de feedback (?id=): PDF / XML de la factura o extracto del banco; ?download=1 lo descarga
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const id = sp.get('id') || '';
  const [f, data] = await Promise.all([getFeedback(id), readPdf(id)]);
  if (!f || !data) return new Response('No hay fichero', { status: 404 });
  const name = f.pdfName || 'factura.pdf';
  const type = f.fileType || 'application/pdf';
  // Solo se ve en el navegador lo que sabe mostrar; Excel y demás se descargan siempre
  const inline = !sp.get('download') && /^(application\/pdf|application\/xml|text\/|image\/)/.test(type);
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  return new Response(new Uint8Array(data), {
    headers: {
      'Content-Type': /^(application\/xml|text\/)/.test(type) ? `${type}; charset=utf-8` : type,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    },
  });
}
