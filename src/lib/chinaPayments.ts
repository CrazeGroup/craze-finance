import prisma from '@/lib/prisma';
import { getBcContext, bcFetchAll, odataUrl } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';

// Previsión de pagos a China (pestaña "China" de Cashflow): movimientos de proveedor abiertos con forma de pago
// CHINA TRF (custom vendorLedgerEntries), agrupados en pagos por Scheduled Payment Date (vacía = "To be confirmed").
// Los proveedores del grupo (CRAZE ASIA…) se excluyen. Cambiar la fecha la escribe en BC (scheduledPaymentDateBCT).
export const CHINA_PM = 'CHINA TRF';
const EMPTY_DATE = '0001-01-01';

export type ChinaEntry = {
  entryNo: number; vendorNo: string; vendorName: string; documentType: string; documentNo: string; externalDocumentNo: string;
  postingDate: string; dueDate: string; currencyCode: string; remainingAmount: number; remainingAmtLCY: number; scheduledDate: string | null;
  // Applies-to ID: la factura ya está marcada en una línea de un diario de pagos (el nº de documento de esa línea)
  appliesToId: string;
};

const realDate = (d?: string | null) => (d && d !== EMPTY_DATE ? d : null);
const base = (customApiBase: string) => `${customApiBase}/vendorLedgerEntries`;
const FIELDS = 'entryNo,vendorNo,vendorName,documentType,documentNo,externalDocumentNo,postingDate,dueDate,currencyCode,remainingAmount,remainingAmtLCY,scheduledPaymentDateBCT,appliesToID';
const toEntry = (r: any): ChinaEntry => ({
  entryNo: r.entryNo, vendorNo: r.vendorNo, vendorName: r.vendorName, documentType: r.documentType, documentNo: r.documentNo,
  externalDocumentNo: r.externalDocumentNo || '', postingDate: r.postingDate, dueDate: r.dueDate, currencyCode: r.currencyCode || '',
  remainingAmount: Number(r.remainingAmount) || 0, remainingAmtLCY: Number(r.remainingAmtLCY) || 0, scheduledDate: realDate(r.scheduledPaymentDateBCT),
  appliesToId: r.appliesToID || '',
});

// Caché corta en memoria (la usa también Cashflow en cada carga); se vacía al cambiar una fecha
const cache = new Map<string, { at: number; entries: ChinaEntry[] }>();
export async function chinaPaymentsCached(company: string, maxAgeMs = 2 * 60_000): Promise<ChinaEntry[]> {
  const hit = cache.get(company);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.entries;
  const entries = await chinaPayments(company);
  cache.set(company, { at: Date.now(), entries });
  return entries;
}

export async function chinaPayments(company: string): Promise<ChinaEntry[]> {
  const ctx = await getBcContext(company);
  const rows = await bcFetchAll(odataUrl(base(ctx.customApiBase), { $filter: `open eq true and paymentMethodCode eq '${CHINA_PM}'`, $select: FIELDS }), ctx.token);
  return rows.filter((r: any) => !/^craze/i.test((r.vendorName || '').trim()) && Number(r.remainingAmount)).map(toEntry);
}

// Pone (o vacía con date = null) la Scheduled Payment Date de los movimientos en BC, uno a uno, y la relee.
// También la copia en la tabla local (PurchaseInvoice.schedulePaymentDate) para que Cashflow/Pagos la vean ya.
export async function setScheduledDate(company: string, entryNos: number[], date: string | null) {
  const ctx = await getBcContext(company);
  cache.delete(company);
  const results: { entryNo: number; ok: boolean; error?: string; entry?: ChinaEntry }[] = [];
  for (const entryNo of entryNos) {
    const res = await fetch(`${base(ctx.customApiBase)}(${entryNo})`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json', 'Content-Type': 'application/json', 'If-Match': '*' },
      body: JSON.stringify({ scheduledPaymentDateBCT: date || EMPTY_DATE }),
    });
    if (!res.ok) {
      let msg = await res.text();
      try { msg = JSON.parse(msg).error?.message || msg; } catch { /* texto */ }
      results.push({ entryNo, ok: false, error: msg.substring(0, 300) });
      continue;
    }
    const row = await res.json().catch(() => null);
    const entry = row ? toEntry(row) : undefined;
    results.push({ entryNo, ok: true, entry });
    if (entry?.documentNo) {
      await prisma.purchaseInvoice.updateMany({
        where: { companyId: company, bcId: entry.documentNo },
        data: { schedulePaymentDate: date ? new Date(`${date}T00:00:00Z`) : null },
      }).catch(() => {});
    }
  }
  return results;
}

// Líneas de Cashflow: un pago por proveedor y Scheduled Payment Date (las "To be confirmed" no tienen fecha y no
// entran), en la cuenta de la divisa local de la empresa (importes en LCY)
export async function chinaCashflowLines(company: string) {
  const entries = await chinaPaymentsCached(company);
  const map = new Map<string, { vendorNo: string; vendorName: string; date: string; amount: number; docs: string[] }>();
  for (const e of entries) {
    if (!e.scheduledDate) continue;
    const key = `${e.vendorNo}|${e.scheduledDate}`;
    if (!map.has(key)) map.set(key, { vendorNo: e.vendorNo, vendorName: e.vendorName, date: e.scheduledDate, amount: 0, docs: [] });
    const p = map.get(key)!;
    p.amount += e.remainingAmtLCY;
    p.docs.push(e.externalDocumentNo || e.documentNo);
  }
  return Array.from(map.values()).map(p => ({
    id: `china-${p.vendorNo}-${p.date}`,
    date: new Date(`${p.date}T00:00:00Z`),
    description: `China payment · ${p.vendorName}`,
    amount: p.amount,
    isManual: false,
    isGroup: false,
    isChina: true,
    chinaDocs: p.docs,
  }));
}

// ---------- Envío al Payment Journal (lote CHINA) ----------
// Una línea de pago al proveedor por el total pendiente de las facturas, con contrapartida el banco del lote (1820 00) y
// las facturas marcadas en "Liquidar movimientos" (API v2 vendorPayments + applyVendorEntries: applied = true pone el
// Applies-to ID = nº de documento del pago y el importe a liquidar). Si algo falla, se borra la línea (BC quita también
// el Applies-to ID de las facturas) y no queda nada a medias.
export const CHINA_BATCH = 'CHINA';
const r2 = (v: number) => Math.round(v * 100) / 100;
export async function sendChinaPayment(company: string, entryNos: number[], postingDate: string) {
  const ctx = await getBcContext(company);
  cache.delete(company);
  const filter = entryNos.map(n => `entryNo eq ${n}`).join(' or ');
  const rows = await bcFetchAll(odataUrl(base(ctx.customApiBase), { $filter: filter, $select: `${FIELDS},open` }), ctx.token);
  const list = rows.map(toEntry);
  const missing = entryNos.filter(n => !rows.some((r: any) => r.entryNo === n && r.open));
  if (missing.length) throw new Error(`Entries no longer open in BC: ${missing.join(', ')}. Reload from BC.`);
  const vendors = new Set(list.map(e => e.vendorNo)), currencies = new Set(list.map(e => e.currencyCode));
  if (vendors.size !== 1) throw new Error('A payment is for one vendor only.');
  if (currencies.size !== 1) throw new Error(`The invoices are in different currencies (${[...currencies].map(c => c || 'LCY').join(', ')}): send them separately.`);
  const busy = list.filter(e => e.appliesToId);
  if (busy.length) throw new Error(`Already in a payment journal line (Applies-to ID ${[...new Set(busy.map(e => e.appliesToId))].join(', ')}): ${busy.map(e => e.externalDocumentNo || e.documentNo).join(', ')}.`);
  const amount = r2(-list.reduce((t, e) => t + e.remainingAmount, 0));
  if (amount <= 0) throw new Error('The selected entries do not add up to a payment.');
  const currency = [...currencies][0];
  const vendorName = list[0].vendorName;

  const journals = (await (await fetch(odataUrl(`${ctx.apiBase}/vendorPaymentJournals`, { $filter: `code eq '${CHINA_BATCH}'` }), { headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json' } })).json()).value || [];
  const journal = journals[0];
  if (!journal) throw new Error(`Payment journal batch ${CHINA_BATCH} not found in ${ctx.companyName}.`);
  const linesUrl = `${ctx.apiBase}/vendorPaymentJournals(${journal.id})/vendorPayments`;
  const docs = list.map(e => e.externalDocumentNo || e.documentNo);
  const line = await bcRequest('POST', linesUrl, ctx.token, {
    vendorNumber: list[0].vendorNo, postingDate, amount,
    description: `${vendorName}`.substring(0, 100),
  });
  const lineUrl = `${linesUrl}(${line.id})`;
  const docNo = String(line.documentNumber || '');
  try {
    if (currency) {
      const batch = (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/workflowGenJournalBatches`, { $filter: `id eq ${journal.id}`, $select: 'journalTemplateName' }), ctx.token))[0];
      const key = `${ctx.odataCompanyBase}/General_Journals_Excel(Journal_Template_Name='${encodeURIComponent(batch.journalTemplateName)}',Journal_Batch_Name='${encodeURIComponent(CHINA_BATCH)}',Line_No=${line.lineNumber})`;
      await bcRequest('PATCH', key, ctx.token, { Currency_Code: currency });
      await bcRequest('PATCH', key, ctx.token, { Amount: amount });
    }
    // Facturas en "Liquidar movimientos": la lista de movimientos abiertos del proveedor, por nº de documento
    const open = await bcFetchAll(`${lineUrl}/applyVendorEntries`, ctx.token);
    for (const e of list) {
      const a = open.find((o: any) => o.documentNumber === e.documentNo && (o.documentType || '').replace(/_x0020_/g, ' ') === e.documentType);
      if (!a) throw new Error(`${e.documentNo} is not among the vendor's open entries to apply.`);
      if (!a.applied) await bcRequest('PATCH', `${lineUrl}/applyVendorEntries(${a.id})`, ctx.token, { applied: true });
    }
    // Comprobación: todas con el Applies-to ID del pago
    const check = await bcFetchAll(odataUrl(base(ctx.customApiBase), { $filter: filter, $select: 'entryNo,appliesToID,amountToApply' }), ctx.token);
    const notApplied = check.filter((r: any) => !r.appliesToID);
    if (notApplied.length) throw new Error(`BC did not mark ${notApplied.length} invoices for application.`);
    return { documentNo: docNo || String(check[0]?.appliesToID || ''), amount, currency, invoices: list.length, vendorNo: list[0].vendorNo, vendorName, docs, batch: CHINA_BATCH };
  } catch (e) {
    await bcRequest('DELETE', lineUrl, ctx.token).catch(() => {});
    throw e;
  }
}
