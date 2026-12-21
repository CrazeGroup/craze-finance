import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext } from '@/lib/bcClient';
import { createOcrInvoice, existingFor, learnFields, learnItemWords, learnVendor, docText, pdfText, type OcrCreateInput } from '@/lib/ocr';
import { logAction } from '@/lib/logger';
import { applyPendingApprovers } from '@/lib/newVendor';
import { recordOcr, type OcrFields } from '@/lib/learningStats';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const isDate = (d: string) => !d || /^\d{4}-\d{2}-\d{2}$/.test(d);

// Crea en BC (sin registrar) la Purchase Invoice revisada en la página. Multipart: data = OcrCreateInput y pdf = la
// factura, que se adjunta. Guarda los identificadores del PDF con el proveedor para reconocerlo la próxima vez
export async function POST(req: Request) {
  try {
    const company = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
    if (company === 'ALL') return NextResponse.json({ error: 'Select a specific company.' }, { status: 400 });
    const form = await req.formData();
    const body = JSON.parse(String(form.get('data') || '{}')) as OcrCreateInput;
    const pdfFile = form.get('pdf');
    const pdf = pdfFile instanceof File ? { name: pdfFile.name, data: new Uint8Array(await pdfFile.arrayBuffer()) } : undefined;
    if (!body.vendor || !body.invoiceNo?.trim()) return NextResponse.json({ error: 'The vendor or the invoice no. is missing.' }, { status: 400 });
    if (![body.invoiceDate, body.postingDate, body.dueDate].every(isDate)) return NextResponse.json({ error: 'Invalid date.' }, { status: 400 });
    if (!Array.isArray(body.lines) || !body.lines.length) return NextResponse.json({ error: 'The invoice has no lines.' }, { status: 400 });
    const missing = body.lines.find(l => l.lineType !== 'Comment' && !l.number);
    if (missing) return NextResponse.json({ error: `The item/account no. is missing on line "${missing.description}".` }, { status: 400 });

    const ctx = await getBcContext(company);
    const invoiceNo = body.invoiceNo.trim();
    const credit = body.documentType === 'credit_note';
    const existing = await existingFor(ctx, body.vendor, invoiceNo, credit);
    // Con estado y fecha: un borrador recién creado desde el OCR por otro usuario (Anne Tadsen 034-2026, borrador 1333 creado
    // 7 minutos antes) parecía un aviso falso con solo el nº del borrador (feedback 17.12.2026)
    if (existing.length && !body.force) return NextResponse.json({ error: `Already exists in BC: ${existing.map(e => `${e.no} (${e.status === 'Draft' ? 'draft' : 'posted'}, ${e.vendorNo}, ${e.date})`).join(', ')}`, existing }, { status: 409 });

    // Proveedor creado desde el OCR cuyo diálogo se cerró antes de que BC lo replicara: sus Approval Users de GmbH se
    // ponen ahora en esta empresa (antes de crear la factura, para que ya los tenga)
    const approverWarnings = await applyPendingApprovers(company, body.vendor).catch((e: any) => [`Approval users: ${e.message}`]);
    const result = await createOcrInvoice(ctx, { ...body, invoiceNo }, pdf);
    result.warnings = [...approverWarnings, ...result.warnings];
    await learnVendor(ctx.companyName, body.ids || [], body.vendor).catch(() => {});
    // Dónde estaban en el PDF el nº y la fecha enviados (confirmados por el usuario): la próxima vez se leen ahí
    const sentText = form.get('text');
    const text = typeof sentText === 'string' && sentText ? sentText : pdf && /\.(pdf|xlsx|xlsm|xls|csv)$/i.test(pdf.name) ? await docText(pdf.name, pdf.data).catch(() => '') : '';
    await learnFields(ctx.companyName, body.vendor, text, invoiceNo, body.invoiceDate).catch(() => {});
    // Palabras del PDF → artículo de la línea principal, para sugerirlo con cualquier proveedor (también nuevos)
    await learnItemWords(ctx.companyName, text, body.lines).catch(() => {});
    // Acierto de la propuesta (qué se envió sin cambiar), para /feedback › Accuracy
    const stats = form.get('stats');
    if (typeof stats === 'string' && stats) await recordOcr(ctx.companyName, { no: body.vendor, name: String(form.get('vendorName') || '') }, JSON.parse(stats) as OcrFields).catch(() => {});
    await logAction(credit ? 'OCR: purchase credit memo created in BC' : 'OCR: purchase invoice created in BC', `${result.no} · vendor ${body.vendor}, ${credit ? 'credit memo' : 'invoice'} ${invoiceNo} · ${result.net ?? ''} ${result.currency}${body.force ? ' (already existed)' : ''}`);
    return NextResponse.json(result);
  } catch (error: any) {
    console.error('OCR create:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
