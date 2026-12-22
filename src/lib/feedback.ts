import prisma from '@/lib/prisma';
import { sendAsMailbox } from '@/lib/graphMail';

// Feedback de OCR y BANCO: cada caso en ApiConfig feedback:<id> (JSON) y su PDF, si lo hay, en feedback-pdf:<id>
// (base64) y las capturas de pantalla en feedback-img:<id>:<n> ({ type, data } en base64). kind auto = lo que el usuario cambió de la propuesta al enviarla a BC; manual = botón "Algo está mal".
// Claude los lee con GET /api/feedback y los marca como aplicados con PATCH al corregir las reglas.
export type FeedbackStatus = 'pending' | 'applied' | 'dismissed';
export type Feedback = {
  id: string; at: string; by: string; company: string; area: 'ocr' | 'banco'; kind: 'auto' | 'manual';
  title: string; message: string; changes: string[]; context: unknown; hasPdf: boolean; pdfName?: string; fileType?: string;
  // Cuándo se avisó por correo a quien lo envió de que está resuelto
  notifiedAt?: string;
  images?: { name: string; type: string }[];
  status: FeedbackStatus; resolution?: string; resolvedBy?: string; resolvedAt?: string;
};
export const PREFIX = 'feedback:';
export const PDF_PREFIX = 'feedback-pdf:';
export const IMG_PREFIX = 'feedback-img:';

export async function listFeedback(): Promise<Feedback[]> {
  const rows = await prisma.apiConfig.findMany({ where: { key: { startsWith: PREFIX } } });
  return rows.map(r => { try { return JSON.parse(r.config || '') as Feedback; } catch { return null; } })
    .filter((f): f is Feedback => !!f).sort((a, b) => b.at.localeCompare(a.at));
}
export async function getFeedback(id: string) {
  const row = await prisma.apiConfig.findUnique({ where: { key: PREFIX + id } });
  try { return row?.config ? (JSON.parse(row.config) as Feedback) : null; } catch { return null; }
}
export async function saveFeedback(f: Feedback) {
  const config = JSON.stringify(f);
  await prisma.apiConfig.upsert({ where: { key: PREFIX + f.id }, update: { config }, create: { key: PREFIX + f.id, url: '', config } });
}
export async function savePdf(id: string, data: Buffer) {
  const config = data.toString('base64');
  await prisma.apiConfig.upsert({ where: { key: PDF_PREFIX + id }, update: { config }, create: { key: PDF_PREFIX + id, url: '', config } });
}
export async function saveImage(id: string, n: number, type: string, data: Buffer) {
  const key = `${IMG_PREFIX}${id}:${n}`;
  const config = JSON.stringify({ type, data: data.toString('base64') });
  await prisma.apiConfig.upsert({ where: { key }, update: { config }, create: { key, url: '', config } });
}
export async function readImage(id: string, n: number) {
  const row = await prisma.apiConfig.findUnique({ where: { key: `${IMG_PREFIX}${id}:${n}` } });
  try { const x = JSON.parse(row?.config || ''); return { type: String(x.type || 'image/jpeg'), data: Buffer.from(x.data, 'base64') }; } catch { return null; }
}
export async function readPdf(id: string) {
  const row = await prisma.apiConfig.findUnique({ where: { key: PDF_PREFIX + id } });
  return row?.config ? Buffer.from(row.config, 'base64') : null;
}

const esc = (t: string) => t.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const COMPANY_NAMES: Record<string, string> = { CRAZE: 'CRAZE GmbH' };
// Aviso a quien envió el feedback de que está resuelto: qué se ha corregido y su fichero (PDF / extracto) adjunto
// para volver a subirlo. Desde el buzón común (invoice@), siempre en inglés
// Aviso al recibir un caso de feedback manual (POST /api/feedback): correo desde el buzón común a FEEDBACK_NOTIFY_TO
// (por defecto FEEDBACK_REMIND_TO / Christian) con el texto, el enlace y, si caben (< 3 MB), el fichero y las capturas
export async function notifyNew(f: Feedback, appUrl: string, files: { name: string; type: string; data: Buffer }[]) {
  const to = process.env.FEEDBACK_NOTIFY_TO || process.env.FEEDBACK_REMIND_TO || 'christian.ostermann@craze-group.com';
  const area = f.area === 'ocr' ? 'OCR' : 'Bank';
  const company = COMPANY_NAMES[f.company] || f.company;
  const changes = f.changes.slice(0, 10).map(x => `<li>${esc(x)}</li>`).join('');
  let size = 0;
  const attachments = files.filter(x => (size += x.data.length) < 3_000_000).map(x => ({ name: x.name, contentType: x.type, content: x.data }));
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111">
<p><b>${esc(f.by.split('@')[0] || 'Someone')}</b> sent feedback from <b>${area}</b> (${esc(company)}):</p>
<p style="margin-left:12px"><b>${esc(f.title)}</b></p>
${f.message ? `<p style="border-left:3px solid #f59e0b;padding-left:10px;white-space:pre-wrap">${esc(f.message)}</p>` : ''}
${changes ? `<p>Changes to the proposal:</p><ul>${changes}</ul>` : ''}
${files.length ? `<p>${attachments.length === files.length ? 'Attachments' : `Attachments ${attachments.length} of ${files.length} (the rest in the app)`}: ${files.map(x => esc(x.name)).join(', ')}</p>` : ''}
<p><a href="${appUrl}">Open Feedback in the app</a></p>
</div>`;
  await sendAsMailbox({ to, subject: `New feedback (${area} · ${f.company}): ${f.title}`.slice(0, 200), html, attachments });
}

export async function notifyResolved(f: Feedback) {
  const stored = f.hasPdf ? await readPdf(f.id) : null;
  // Más de 3 MB no se puede adjuntar (el envío grande por borrador necesita Mail.ReadWrite, sin conceder): sin adjunto
  // y se dice (Spesenabrechnung escaneada de 3,9 MB, 22.12.2026)
  const tooBig = !!stored && stored.length > 2.9 * 1024 * 1024;
  const file = tooBig ? null : stored;
  const area = f.area === 'ocr' ? 'OCR' : 'Bank';
  const when = new Date(f.at).toLocaleDateString('en-GB');
  const company = COMPANY_NAMES[f.company] || f.company;
  const what = [f.message, ...f.changes].filter(Boolean).slice(0, 8).map(x => `<li>${esc(x)}</li>`).join('');
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111">
<p>Hello,</p>
<p>The feedback you sent on ${when} from <b>${area}</b> (${esc(company)}) has been fixed:</p>
<p style="margin-left:12px"><b>${esc(f.title)}</b></p>
${what ? `<p>What you reported:</p><ul>${what}</ul>` : ''}
<p><b>Solution:</b></p>
<p style="border-left:3px solid #10b981;padding-left:10px;white-space:pre-wrap">${esc(f.resolution || 'Fixed in the logic of the app.')}</p>
${file ? `<p>The file (${esc(f.pdfName || 'file')}) is attached so you can upload it again in ${area} and check the new proposal.</p>` : tooBig ? `<p>The file (${esc(f.pdfName || 'file')}) is too large to attach here: upload it again in ${area} to check the new proposal.</p>` : '<p>You can upload the document again in the app to check the new proposal.</p>'}
<p>Thank you for reporting it!</p>
</div>`;
  await sendAsMailbox({
    to: f.by,
    subject: `Feedback fixed: ${f.title}`.slice(0, 200),
    html,
    attachments: file ? [{ name: f.pdfName || 'file.pdf', contentType: f.fileType || 'application/pdf', content: file }] : [],
  });
}
