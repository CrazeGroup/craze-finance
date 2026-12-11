import { bcFetchAll, BcContext, getBcContext, odataUrl } from '@/lib/bcClient';
import { attachFile, bcRequest } from '@/lib/bcWrite';

// Compra espejo en CRAZE Group AG (sin registrar) de un documento de venta registrado en CRAZE GmbH a Group AG
// (corrección de las facturas emitidas sin IVA, 11/12/2026):
//  - factura de venta → Purchase Invoice (Vendor Invoice No. = nº de GmbH), VAT Bus. NAC-DE × 19% GOODS (= 19 %);
//  - abono de venta → Purchase Credit Memo (Vendor Cr. Memo No. = nº de GmbH) con el IVA de la compra que anula
//    (NO UE / M81, 0 %), liquidado contra esa factura de compra registrada (applyTo) si sigue abierta.
// Mismas fechas (registro y documento), artículos, cantidades, precios (Direct Unit Cost = precio neto de GmbH) y
// comentarios; almacén M+F; PDF impreso del documento de GmbH adjunto. Los borradores que ya hubiera en Group AG con
// ese número se borran (replace); si ya hay uno registrado no se crea nada.

const s = (v: any) => (v == null ? '' : String(v).trim());
const n = (v: any) => Number(v) || 0;
const q = (v: string) => v.replace(/'/g, "''");
const r2 = (v: number) => Math.round(v * 100) / 100;

export const GROUP_AG = 'CRAZE Group AG';
export const GMBH_VENDOR = 'VE-00009';
export const GROUP_AG_LOCATION = 'M+F';
const VAT = { inv: { bus: 'NAC-DE', prod: '19% GOODS' }, cm: { bus: 'NO UE', prod: 'M81' } };

export type GroupAgInput = { gmbhDoc: string; applyTo?: string; replace?: boolean; dryRun?: boolean; fixDueDate?: boolean };

export async function mirrorToGroupAg(input: GroupAgInput) {
  const kind: 'inv' | 'cm' = /-SC\d/i.test(input.gmbhDoc) ? 'cm' : 'inv';
  const [ag, gm] = await Promise.all([getBcContext(GROUP_AG), getBcContext('CRAZE')]);
  const sales = kind === 'cm' ? 'salesCreditMemos' : 'salesInvoices';
  const [src] = await bcFetchAll(odataUrl(`${gm.apiBase}/${sales}`, { $filter: `number eq '${q(input.gmbhDoc)}'` }), gm.token);
  if (!src || /draft/i.test(s(src.status))) throw new Error(`${input.gmbhDoc} is not posted in CRAZE GmbH`);
  const srcLines = (await bcFetchAll(`${gm.apiBase}/${sales}(${src.id})/${kind === 'cm' ? 'salesCreditMemoLines' : 'salesInvoiceLines'}`, gm.token))
    .sort((a: any, b: any) => n(a.sequence) - n(b.sequence));
  const postingDate = s(src.postingDate).substring(0, 10);
  const docDate = s(kind === 'cm' ? src.creditMemoDate : src.invoiceDate).substring(0, 10) || postingDate;
  const dueDate = s(src.dueDate).substring(0, 10);

  const entity = kind === 'cm' ? 'purchaseCreditMemos' : 'purchaseInvoices';
  const linesEntity = kind === 'cm' ? 'purchaseCreditMemoLines' : 'purchaseInvoiceLines';
  const noField = kind === 'cm' ? 'vendorCreditMemoNumber' : 'vendorInvoiceNumber';
  const dateField = kind === 'cm' ? 'creditMemoDate' : 'invoiceDate';

  // Compras que ya hay en Group AG con ese número
  const existing = await bcFetchAll(odataUrl(`${ag.apiBase}/${entity}`, { $filter: `${noField} eq '${q(input.gmbhDoc)}'`, $select: 'id,number,status,vendorNumber' }), ag.token);
  const posted = existing.filter((x: any) => !/draft/i.test(s(x.status)));
  if (posted.length) throw new Error(`${input.gmbhDoc} is already posted in ${GROUP_AG}: ${posted.map((x: any) => x.number).join(', ')}`);
  const drafts = existing.map((x: any) => s(x.number));
  // Vencimiento de GmbH en el borrador ya creado (los términos de pago de VE-00009 en Group AG lo dejan = fecha)
  if (input.fixDueDate) {
    const out: string[] = [];
    for (const d of existing) {
      const h = await bcRequest('GET', `${ag.apiBase}/${entity}(${d.id})`, ag.token);
      if (dueDate && s(h.dueDate).substring(0, 10) !== dueDate) await bcRequest('PATCH', `${ag.apiBase}/${entity}(${d.id})`, ag.token, { dueDate });
      out.push(`${d.number}: ${s(h.dueDate).substring(0, 10)} → ${dueDate}`);
    }
    return { fixedDueDate: out };
  }
  if (drafts.length && !input.replace) throw new Error(`${input.gmbhDoc} already has drafts in ${GROUP_AG}: ${drafts.join(', ')}`);

  let applyId = '';
  if (kind === 'cm' && input.applyTo) {
    const [pi] = await bcFetchAll(odataUrl(`${ag.apiBase}/purchaseInvoices`, { $filter: `number eq '${q(input.applyTo)}'`, $select: 'id,status,vendorNumber,totalAmountIncludingTax' }), ag.token);
    if (!pi) throw new Error(`${input.applyTo} does not exist in ${GROUP_AG}`);
    if (s(pi.vendorNumber) !== GMBH_VENDOR) throw new Error(`${input.applyTo} is not from ${GMBH_VENDOR}`);
    if (s(pi.status) === 'Open') applyId = s(pi.id);
  }
  const plan = {
    kind, gmbhDoc: input.gmbhDoc, postingDate, docDate, drafts, applyTo: input.applyTo, applied: !!applyId, vat: VAT[kind],
    expected: { net: n(src.totalAmountExcludingTax), vat: n(src.totalTaxAmount), total: n(src.totalAmountIncludingTax) },
    lines: srcLines.map((l: any) => ({ type: s(l.lineType), no: s(l.lineObjectNumber), qty: n(l.quantity), price: n(l.unitPrice), discount: n(l.discountPercent) })),
  };
  if (input.dryRun) return { plan };

  for (const d of existing) await bcRequest('DELETE', `${ag.apiBase}/${entity}(${d.id})`, ag.token);

  const head = await bcRequest('POST', `${ag.apiBase}/${entity}`, ag.token, {
    vendorNumber: GMBH_VENDOR, [noField]: input.gmbhDoc, [dateField]: docDate, postingDate, ...(applyId ? { invoiceId: applyId } : {}),
  });
  const base = `${ag.apiBase}/${entity}(${head.id})`;
  const warnings: string[] = [];
  try {
    const auto = await bcRequest('GET', `${base}/${linesEntity}?$select=id`, ag.token);
    for (const l of auto?.value || []) await bcRequest('DELETE', `${base}/${linesEntity}(${l.id})`, ag.token);
    // VAT Bus. Posting Group de la cabecera (no está en v2), antes de las líneas
    const cur = await bcRequest('GET', `${ag.odataCompanyBase}/purchaseDocuments(${head.id})`, ag.token);
    if (s(cur?.vatBusPostingGroup) !== VAT[kind].bus)
      await bcRequest('PATCH', `${ag.odataCompanyBase}/purchaseDocuments(${head.id})`, ag.token, { vatBusPostingGroup: VAT[kind].bus });
    const [loc] = await bcFetchAll(odataUrl(`${ag.apiBase}/locations`, { $filter: `code eq '${q(GROUP_AG_LOCATION)}'`, $select: 'id' }), ag.token);
    if (!loc) throw new Error(`Location ${GROUP_AG_LOCATION} does not exist in ${GROUP_AG}`);
    for (const l of srcLines) {
      const type = s(l.lineType);
      if (!type || type === 'Comment') {
        if (s(l.description)) await bcRequest('POST', `${base}/${linesEntity}`, ag.token, { lineType: 'Comment', description: s(l.description).substring(0, 100) });
        continue;
      }
      if (type !== 'Item') throw new Error(`${input.gmbhDoc} line ${l.sequence}: type ${type} is not supported`);
      const row = await bcRequest('POST', `${base}/${linesEntity}`, ag.token, {
        lineType: 'Item', lineObjectNumber: s(l.lineObjectNumber), description: s(l.description).substring(0, 100),
        quantity: n(l.quantity), taxCode: VAT[kind].prod, locationId: loc.id,
        ...(s(l.unitOfMeasureCode) ? { unitOfMeasureCode: s(l.unitOfMeasureCode) } : {}),
      });
      // Coste después de cantidad/almacén (BC lo recalcula al validarlos)
      await bcRequest('PATCH', `${base}/${linesEntity}(${row.id})`, ag.token, { unitCost: n(l.unitPrice), discountPercent: n(l.discountPercent) });
    }
    // Fechas: BC iguala la del documento a la de registro al validarla
    const h = await bcRequest('GET', base, ag.token);
    if (s(h.postingDate).substring(0, 10) !== postingDate) await bcRequest('PATCH', base, ag.token, { postingDate });
    const h2 = await bcRequest('GET', base, ag.token);
    if (s(h2[dateField]).substring(0, 10) !== docDate) await bcRequest('PATCH', base, ag.token, { [dateField]: docDate });
    if (dueDate) await bcRequest('PATCH', base, ag.token, { dueDate });
  } catch (e) {
    await bcRequest('DELETE', base, ag.token).catch(() => {});
    throw e;
  }

  // PDF impreso del documento de GmbH
  let pdf = '';
  try {
    const res = await fetch(`${gm.apiBase}/${sales}(${src.id})/pdfDocument/pdfDocumentContent`, { headers: { Authorization: `Bearer ${gm.token}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).substring(0, 160)}`);
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.length < 500 || String.fromCharCode(...data.slice(0, 4)) !== '%PDF') throw new Error(`not a valid PDF (${data.length} bytes)`);
    pdf = `${input.gmbhDoc}.pdf`;
    await attachFile(ag, head.id, { name: pdf, data }, kind === 'cm' ? 'Purchase Credit Memo' : 'Purchase Invoice');
  } catch (e: any) { pdf = ''; warnings.push(`PDF of ${input.gmbhDoc} not attached: ${String(e?.message).substring(0, 200)}`); }

  const after = await bcRequest('GET', base, ag.token);
  const got = { net: n(after.totalAmountExcludingTax), vat: n(after.totalTaxAmount), total: n(after.totalAmountIncludingTax) };
  if (r2(got.net) !== r2(plan.expected.net) || Math.abs(got.vat - plan.expected.vat) > 0.02)
    warnings.push(`Totals differ from ${input.gmbhDoc}: net ${got.net} vs ${plan.expected.net}, VAT ${got.vat} vs ${plan.expected.vat}`);
  return {
    plan, created: s(after.number), deleted: drafts, pdf, warnings,
    header: { postingDate: s(after.postingDate), [dateField]: s(after[dateField]), dueDate: s(after.dueDate), invoiceNumber: s(after.invoiceNumber) }, totals: got,
  };
}

// Borra borradores de compra de VE-00009 en Group AG por número (PI-… / PC-…); nunca un documento registrado
export async function deleteGroupAgDrafts(numbers: string[]) {
  const ag = await getBcContext(GROUP_AG);
  const out: { no: string; deleted?: boolean; error?: string; vendorDoc?: string; total?: number }[] = [];
  for (const no of numbers) {
    const entity = /^PC-/i.test(no) ? 'purchaseCreditMemos' : 'purchaseInvoices';
    const [d] = await bcFetchAll(odataUrl(`${ag.apiBase}/${entity}`, { $filter: `number eq '${q(no)}'` }), ag.token);
    if (!d) { out.push({ no, error: 'not found' }); continue; }
    const vendorDoc = s(d.vendorInvoiceNumber || d.vendorCreditMemoNumber), total = n(d.totalAmountIncludingTax);
    if (!/draft/i.test(s(d.status))) { out.push({ no, vendorDoc, error: `status ${d.status}, not a draft` }); continue; }
    if (s(d.vendorNumber) !== GMBH_VENDOR) { out.push({ no, vendorDoc, error: `vendor ${d.vendorNumber}, not ${GMBH_VENDOR}` }); continue; }
    await bcRequest('DELETE', `${ag.apiBase}/${entity}(${d.id})`, ag.token);
    out.push({ no, vendorDoc, total, deleted: true });
  }
  return out;
}
