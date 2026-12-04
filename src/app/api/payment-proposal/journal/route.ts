import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext, bcFetchAll, odataUrl } from '@/lib/bcClient';
import { APPROVED_PCT } from '@/lib/paymentProposal';
import { checkPayable, createVendorPayment, paymentBatch, paymentBatches, payDocs, type PayDoc } from '@/lib/vendorPaymentJournal';
import { logAction } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const companyOf = async () => (await cookies()).get('craze_selected_company')?.value || 'CRAZE';

// Lotes del Payment Journal de la empresa seleccionada (para elegir a cuál enviar)
export async function GET() {
  try {
    const company = await companyOf();
    if (company === 'ALL') return NextResponse.json({ error: 'Select a specific company.' }, { status: 400 });
    return NextResponse.json({ company, batches: await paymentBatches(await getBcContext(company)) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// { entryNos, batch, postingDate } → una línea de pago por proveedor y divisa en ese lote del Payment Journal, con los
// documentos marcados para liquidar (Applies-to ID). Solo documentos abiertos, aprobados al 100 % y sin Applies-to ID.
// Cada pago se crea por separado: si uno falla, los demás se quedan y se devuelve el error de ese.
export async function POST(request: Request) {
  try {
    const company = await companyOf();
    if (company === 'ALL') return NextResponse.json({ error: 'Select a specific company.' }, { status: 400 });
    const { entryNos, batch: batchCode, postingDate } = await request.json();
    const ids: number[] = Array.from(new Set<number>((Array.isArray(entryNos) ? entryNos : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0)));
    if (!ids.length) return NextResponse.json({ error: 'No entries' }, { status: 400 });
    if (!batchCode || typeof batchCode !== 'string') return NextResponse.json({ error: 'Choose a payment journal batch.' }, { status: 400 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(postingDate))) return NextResponse.json({ error: 'Invalid date' }, { status: 400 });

    const ctx = await getBcContext(company);
    const batch = await paymentBatch(ctx, batchCode);
    const list = await payDocs(ctx, ids);
    checkPayable(ids, list);
    // % Payment Approval, releído de BC: solo lo aprobado para pago
    const pct = new Map<number, number>();
    for (let i = 0; i < ids.length; i += 40) {
      const rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/vendorLedgerEntries`, { $filter: ids.slice(i, i + 40).map(n => `entryNo eq ${n}`).join(' or ') }), ctx.token);
      rows.forEach((r: any) => pct.set(Number(r.entryNo), Number(r.paymentApprovalCRZ ?? r.percentagePaymentApproval) || 0));
    }
    const notApproved = list.filter(e => (pct.get(e.entryNo) || 0) < APPROVED_PCT);
    if (notApproved.length) throw new Error(`Not approved for payment (% Payment Approval < ${APPROVED_PCT}): ${notApproved.map(e => e.externalDocumentNo || e.documentNo).join(', ')}.`);

    const groups = new Map<string, PayDoc[]>();
    list.forEach(e => { const k = `${e.vendorNo}|${e.currencyCode}`; groups.set(k, [...(groups.get(k) || []), e]); });
    const payments: Awaited<ReturnType<typeof createVendorPayment>>[] = [];
    const errors: { vendorNo: string; vendorName: string; currency: string; entryNos: number[]; error: string }[] = [];
    for (const docs of Array.from(groups.values()).sort((a, b) => a[0].vendorName.localeCompare(b[0].vendorName))) {
      try { payments.push(await createVendorPayment(ctx, batch, docs, postingDate)); }
      catch (e: any) { errors.push({ vendorNo: docs[0].vendorNo, vendorName: docs[0].vendorName, currency: docs[0].currencyCode, entryNos: docs.map(d => d.entryNo), error: String(e.message || e) }); }
    }
    await logAction('Payment Proposal sent to the Payment Journal',
      `${batch.code} · ${postingDate} · ${payments.length} payments${payments.map(p => `\n${p.documentNo} · ${p.vendorNo} ${p.vendorName} · ${p.amount} ${p.currency || 'LCY'} · ${p.docs.join(', ')}`).join('')}${errors.map(e => `\nERROR ${e.vendorNo} ${e.vendorName}: ${e.error}`).join('')}`);
    return NextResponse.json({ batch: batch.code, payments, errors });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
