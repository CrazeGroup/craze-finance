import { bcFetchAll, odataUrl, type BcContext } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';

// Pagos a proveedor en el Payment Journal de BC (API v2 vendorPaymentJournals / vendorPayments): una línea al proveedor
// por el total pendiente de sus facturas (− abonos), contrapartida la del lote, y las facturas marcadas en "Liquidar
// movimientos" (applyVendorEntries: applied = true pone el Applies-to ID = nº de documento del pago y el importe a
// liquidar). Si algo falla, se borra la línea (BC quita también el Applies-to ID de las facturas) y no queda nada a medias.
// Lo usan Cashflow → China (lote CHINA) y Payment Proposal (lote a elegir).

export type PaymentBatch = { id: string; code: string; name: string; balAccountNo: string };
export type PayDoc = {
  entryNo: number; vendorNo: string; vendorName: string; documentType: string; documentNo: string; externalDocumentNo: string;
  currencyCode: string; remainingAmount: number; appliesToId: string; open: boolean;
};

const r2 = (v: number) => Math.round(v * 100) / 100;
const q = (s: string) => s.replace(/'/g, "''");
const docType = (v: any) => String(v || '').replace(/_x0020_/g, ' ');

export async function paymentBatches(ctx: BcContext): Promise<PaymentBatch[]> {
  const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/vendorPaymentJournals`, { $select: 'id,code,displayName,balancingAccountNumber' }), ctx.token);
  return rows.map((r: any) => ({ id: r.id, code: r.code, name: r.displayName || '', balAccountNo: r.balancingAccountNumber || '' }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

export async function paymentBatch(ctx: BcContext, code: string): Promise<PaymentBatch> {
  const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/vendorPaymentJournals`, { $filter: `code eq '${q(code)}'`, $select: 'id,code,displayName,balancingAccountNumber' }), ctx.token);
  const r = rows[0];
  if (!r) throw new Error(`Payment journal batch ${code} not found in ${ctx.companyName}.`);
  return { id: r.id, code: r.code, name: r.displayName || '', balAccountNo: r.balancingAccountNumber || '' };
}

// Movimientos de proveedor por nº de movimiento, en directo (custom vendorLedgerEntries)
export async function payDocs(ctx: BcContext, entryNos: number[]): Promise<PayDoc[]> {
  const out: PayDoc[] = [];
  for (let i = 0; i < entryNos.length; i += 40) {
    const filter = entryNos.slice(i, i + 40).map(n => `entryNo eq ${n}`).join(' or ');
    const rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/vendorLedgerEntries`, {
      $filter: filter, $select: 'entryNo,vendorNo,vendorName,documentType,documentNo,externalDocumentNo,currencyCode,remainingAmount,appliesToID,open',
    }), ctx.token);
    out.push(...rows.map((r: any) => ({
      entryNo: Number(r.entryNo), vendorNo: String(r.vendorNo || ''), vendorName: String(r.vendorName || ''), documentType: docType(r.documentType),
      documentNo: String(r.documentNo || ''), externalDocumentNo: String(r.externalDocumentNo || ''), currencyCode: String(r.currencyCode || ''),
      remainingAmount: Number(r.remainingAmount) || 0, appliesToId: String(r.appliesToID || ''), open: r.open === true,
    })));
  }
  return out;
}

// Comprobaciones comunes antes de crear pagos: abiertos y sin Applies-to ID
export function checkPayable(entryNos: number[], list: PayDoc[]) {
  const missing = entryNos.filter(n => !list.some(e => e.entryNo === n && e.open));
  if (missing.length) throw new Error(`Entries no longer open in BC: ${missing.join(', ')}. Reload from BC.`);
  const busy = list.filter(e => e.appliesToId);
  if (busy.length) throw new Error(`Already in a payment journal line (Applies-to ID ${[...new Set(busy.map(e => e.appliesToId))].join(', ')}): ${busy.map(e => e.externalDocumentNo || e.documentNo).join(', ')}.`);
}

// Una línea de pago para un proveedor y una divisa, con sus documentos liquidados
export async function createVendorPayment(ctx: BcContext, batch: PaymentBatch, list: PayDoc[], postingDate: string) {
  const vendors = new Set(list.map(e => e.vendorNo)), currencies = new Set(list.map(e => e.currencyCode));
  if (vendors.size !== 1) throw new Error('A payment is for one vendor only.');
  if (currencies.size !== 1) throw new Error(`The invoices are in different currencies (${[...currencies].map(c => c || 'LCY').join(', ')}): send them separately.`);
  const amount = r2(-list.reduce((t, e) => t + e.remainingAmount, 0));
  if (amount <= 0) throw new Error(`${list[0].vendorName}: the selected entries do not add up to a payment (${amount}).`);
  const currency = [...currencies][0];
  const vendorName = list[0].vendorName;
  const docs = list.map(e => e.externalDocumentNo || e.documentNo);

  const linesUrl = `${ctx.apiBase}/vendorPaymentJournals(${batch.id})/vendorPayments`;
  const line = await bcRequest('POST', linesUrl, ctx.token, { vendorNumber: list[0].vendorNo, postingDate, amount, description: vendorName.substring(0, 100) });
  const lineUrl = `${linesUrl}(${line.id})`;
  const docNo = String(line.documentNumber || '');
  try {
    if (currency) {
      const tpl = (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/workflowGenJournalBatches`, { $filter: `id eq ${batch.id}`, $select: 'journalTemplateName' }), ctx.token))[0];
      const key = `${ctx.odataCompanyBase}/General_Journals_Excel(Journal_Template_Name='${encodeURIComponent(q(tpl.journalTemplateName))}',Journal_Batch_Name='${encodeURIComponent(q(batch.code))}',Line_No=${line.lineNumber})`;
      await bcRequest('PATCH', key, ctx.token, { Currency_Code: currency });
      await bcRequest('PATCH', key, ctx.token, { Amount: amount });
    }
    // Documentos en "Liquidar movimientos": la lista de movimientos abiertos del proveedor, por tipo y nº de documento
    const open = await bcFetchAll(`${lineUrl}/applyVendorEntries`, ctx.token);
    for (const e of list) {
      const a = open.find((o: any) => o.documentNumber === e.documentNo && docType(o.documentType) === e.documentType);
      if (!a) throw new Error(`${e.documentNo} is not among the vendor's open entries to apply.`);
      if (!a.applied) await bcRequest('PATCH', `${lineUrl}/applyVendorEntries(${a.id})`, ctx.token, { applied: true });
    }
    // Comprobación: todas con el Applies-to ID del pago
    const check = await bcFetchAll(odataUrl(`${ctx.customApiBase}/vendorLedgerEntries`, {
      $filter: list.map(e => `entryNo eq ${e.entryNo}`).join(' or '), $select: 'entryNo,appliesToID',
    }), ctx.token);
    const notApplied = check.filter((r: any) => !r.appliesToID);
    if (notApplied.length) throw new Error(`BC did not mark ${notApplied.length} documents for application.`);
    return { documentNo: docNo || String(check[0]?.appliesToID || ''), amount, currency, invoices: list.length, vendorNo: list[0].vendorNo, vendorName, docs, entryNos: list.map(e => e.entryNo), batch: batch.code };
  } catch (e) {
    await bcRequest('DELETE', lineUrl, ctx.token).catch(() => {});
    throw e;
  }
}
