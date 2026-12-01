import { NextResponse } from 'next/server';
import { listFeedback } from '@/lib/feedback';
import { sendAsMailbox } from '@/lib/graphMail';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Recordatorio de cada mañana (GitHub Actions, .github/workflows/feedback-reminder.yml): si hay casos de feedback
// pendientes, un correo desde el buzón común con la lista para pedir a Claude que los revise. Sin pendientes, nada.
// Destinatario: FEEDBACK_REMIND_TO (varios separados por comas)
const TO = process.env.FEEDBACK_REMIND_TO || 'christian.ostermann@craze-group.com';
const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export async function POST(req: Request) {
  try {
    const pending = (await listFeedback()).filter(f => f.status === 'pending');
    if (!pending.length) return NextResponse.json({ sent: false, pending: 0 });
    const groups = new Map<string, number>();
    for (const f of pending) groups.set(`${f.company} · ${f.area === 'banco' ? 'Banco' : 'OCR'}`, (groups.get(`${f.company} · ${f.area === 'banco' ? 'Banco' : 'OCR'}`) || 0) + 1);
    const url = new URL('/feedback', req.url).toString();
    const rows = pending.slice(0, 40).map(f => `<tr><td style="padding:3px 8px;color:#666;white-space:nowrap">${f.at.slice(0, 10).split('-').reverse().join('.')}</td><td style="padding:3px 8px;white-space:nowrap">${esc(f.company)} · ${f.area === 'banco' ? 'Banco' : 'OCR'}</td><td style="padding:3px 8px">${esc(f.title.slice(0, 90))}${f.message ? `<br><span style="color:#666">${esc(f.message.slice(0, 160))}</span>` : ''}</td><td style="padding:3px 8px;color:#666">${esc(f.by.split('@')[0])}</td></tr>`).join('');
    const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px">
<p>Hay <b>${pending.length}</b> caso${pending.length === 1 ? '' : 's'} de feedback pendiente${pending.length === 1 ? '' : 's'} de revisar:</p>
<ul>${[...groups].map(([k, n]) => `<li>${esc(k)}: ${n}</li>`).join('')}</ul>
<p>Para revisarlos, pide a Claude Code: <i>«revisa el feedback en todas las empresas»</i>.</p>
<table style="border-collapse:collapse;font-size:13px">${rows}</table>
${pending.length > 40 ? `<p>… y ${pending.length - 40} más.</p>` : ''}
<p><a href="${url}">Abrir Feedback en la app</a></p></div>`;
    await sendAsMailbox({ to: TO, subject: `Feedback pendiente: ${pending.length} caso${pending.length === 1 ? '' : 's'}`, html, attachments: [] });
    return NextResponse.json({ sent: true, pending: pending.length, to: TO });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
