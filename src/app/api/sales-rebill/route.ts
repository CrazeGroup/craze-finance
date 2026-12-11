import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { bcFetchAll, getBcContext, odataUrl } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';
import { planRebill, restorePrices, runRebill, setApplFrom, setOriginalCosts, setOriginalDates, setOriginalDueDate } from '@/lib/salesRebill';
import { readSetting } from '@/lib/reporting/cache';
import { logAction } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Refacturación por precio de una factura de venta: POST { invoice, markup (0.10 = +10 %), dryRun }
// currency = cambio de divisa (mismo precio, importes idénticos). vatCode = cambio de IVA (mismo precio, líneas con ese VAT Prod. Posting Group, cabecera vatBus, por defecto NAC).
// dryRun = solo el plan (líneas con coste y precio nuevo); si no, crea el abono corrector y la factura nueva sin registrar.
export async function POST(req: Request) {
  try {
    const company = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
    if (company === 'ALL') return NextResponse.json({ error: 'Select a specific company.' }, { status: 400 });
    const body = await req.json();
    const invoice = String(body?.invoice || '').trim();
    const vatCode = body?.vatCode ? String(body.vatCode).trim() : '';
    const currency = body?.currency ? String(body.currency).trim().toUpperCase() : '';
    const opts = vatCode ? { taxCode: vatCode, vatBus: String(body?.vatBus || 'NAC').trim(), key: 'rebillVat' }
      : currency ? { currency, key: 'rebillCur' } : {};
    const markup = vatCode || currency ? 0 : Number(body?.markup);
    if (!invoice && !Array.isArray(body?.deleteDrafts) ? true : false) return NextResponse.json({ error: 'Invalid parameters' }, { status: 400 });
    if (!Array.isArray(body?.deleteDrafts) && (!invoice || !Number.isFinite(markup) || markup < 0 || markup > 5) return NextResponse.json({ error: 'Invalid parameters' }, { status: 400 });
    const ctx = await getBcContext(company);
    // { deleteDrafts: ['SI-…'] }: borra esos borradores de factura de venta de la empresa (nunca una registrada)
    if (Array.isArray(body?.deleteDrafts)) {
      const out: { no: string; deleted?: boolean; error?: string; customer?: string; ext?: string; total?: number }[] = [];
      for (const no of body.deleteDrafts.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 150)) {
        try {
          const [d] = await bcFetchAll(odataUrl(`${ctx.apiBase}/salesInvoices`, { $filter: `number eq '${no.replace(/'/g, "''")}'`, $select: 'id,number,status,customerNumber,externalDocumentNumber,totalAmountIncludingTax' }), ctx.token);
          if (!d) { out.push({ no, error: 'not found' }); continue; }
          const info = { customer: String(d.customerNumber || ''), ext: String(d.externalDocumentNumber || ''), total: Number(d.totalAmountIncludingTax) || 0 };
          if (!/draft/i.test(String(d.status))) { out.push({ no, ...info, error: `status ${d.status}, not a draft` }); continue; }
          await bcRequest('DELETE', `${ctx.apiBase}/salesInvoices(${d.id})`, ctx.token);
          out.push({ no, ...info, deleted: true });
        } catch (e: any) { out.push({ no, error: String(e?.message).substring(0, 200) }); }
      }
      const del = out.filter(x => x.deleted);
      if (del.length) await logAction('Sales invoice drafts deleted', `${del.length}: ${del.map(x => `${x.no} (${x.customer} ${x.ext} ${x.total})`).join(', ')}`.substring(0, 4000), company);
      return NextResponse.json({ deleted: del.length, results: out });
    }
    // Repara un abono ya creado: precio y descuento de la factura original
    if (body.fixCreditMemo) {
      const [inv] = await bcFetchAll(odataUrl(`${ctx.apiBase}/salesInvoices`, { $filter: `number eq '${invoice.replace(/'/g, "''")}'`, $select: 'id' }), ctx.token);
      const [cm] = await bcFetchAll(odataUrl(`${ctx.apiBase}/salesCreditMemos`, { $filter: `number eq '${String(body.fixCreditMemo).replace(/'/g, "''")}'`, $select: 'id,totalAmountExcludingTax' }), ctx.token);
      if (!inv || !cm) return NextResponse.json({ error: 'Invoice or credit memo not found' }, { status: 404 });
      await restorePrices(ctx, inv.id, cm.id);
      const [after] = await bcFetchAll(odataUrl(`${ctx.apiBase}/salesCreditMemos`, { $filter: `number eq '${String(body.fixCreditMemo).replace(/'/g, "''")}'`, $select: 'number,totalAmountExcludingTax' }), ctx.token);
      return NextResponse.json({ fixed: after });
    }
    // Fechas de la factura original en el abono y la factura nueva ya creados
    if (body.fixAppl) {
      const done = await readSetting<{ creditMemo?: string; invoice?: string }>(`rebill:${company}:${invoice}`, {});
      const appl = await setApplFrom(ctx, invoice, done.creditMemo);
      return NextResponse.json({ appl, costs: await setOriginalCosts(ctx, invoice, done) });
    }
    if (body.fixCosts) {
      const done = await readSetting<{ creditMemo?: string; invoice?: string }>(`rebill:${company}:${invoice}`, {});
      return NextResponse.json({ costs: await setOriginalCosts(ctx, invoice, done) });
    }
    if (body.fixDueDate) {
      const done = await readSetting<{ creditMemo?: string; invoice?: string }>(`${currency ? 'rebillCur' : vatCode ? 'rebillVat' : 'rebill'}:${company}:${invoice}`, {});
      await setOriginalDueDate(ctx, invoice, done);
      return NextResponse.json({ dueDate: done });
    }
    if (body.fixDates) {
      const done = await readSetting<{ creditMemo?: string; invoice?: string }>(`rebill:${company}:${invoice}`, {});
      return NextResponse.json({ dates: await setOriginalDates(ctx, invoice, done) });
    }
    if (body.dryRun) return NextResponse.json(await planRebill(ctx, company, invoice, markup, opts));
    const result = await runRebill(ctx, company, invoice, markup, opts);
    if (currency) await logAction('Currency re-invoicing', `${invoice} → credit memo ${result.done.creditMemo || result.cancelledBy || '—'} · invoice ${result.done.invoice || '—'} (currency ${currency})`, company);
    else if (vatCode) await logAction('VAT re-invoicing', `${invoice} → credit memo ${result.done.creditMemo || result.cancelledBy || '—'} · invoice ${result.done.invoice || '—'} (VAT ${vatCode})`, company);
    else await logAction('Price re-invoicing', `${invoice} → credit memo ${result.done.creditMemo || '—'} · invoice ${result.done.invoice || '—'} (price = cost +${Math.round(markup * 100)} %)`, company);
    return NextResponse.json(result);
  } catch (error: any) {
    console.error('Refacturación:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
