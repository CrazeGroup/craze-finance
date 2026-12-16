// Previsión de cobros de Amazon Vendor para el Cashflow (CRAZE GmbH y Craze UK), sustituye al Excel "Amazon Cashflow"
// (exportación de facturas de Vendor Central + tabla dinámica). Fuente: Invoices API 2026-06-25 de la SP-API
// (GET /finances/invoices/2026-06-25/invoices, 0,25 rps por marketplace, máximo 90 días por consulta: se hacen dos
// búsquedas, 180–90 y 90–0 días). Por factura: invoiceStatus (IN_PROGRESS / PARTIALLY_PAID / PAID…), dueDate,
// invoiceAmount e invoiceSettlementBreakdowns (AmountPaid, QueuedForPayment, QuantityVarianceAmount, PriceVariance,
// QuickPayDiscount). El "Queued For Payment" del Excel = QueuedForPayment (pago confirmado) y el "In Progress"
// = importe − pagado − en cola − diferencias − pronto pago (sin confirmar). Solo cuenta lo pendiente (no PAID).
// Deducción media: Amazon paga cada remesa neta de sus deducciones (co-op, promociones, daños…). Para los pagos de los
// últimos 90 días (Finance Remittance API) = Σ (pagado de las facturas de ese pago) − importe del pago, sobre lo pagado.
import { MARKETPLACES, spGet, vendorMarketplaces, vendorRemittances } from '@/lib/amazonVendor';

const PATH = '/finances/invoices/2026-06-25/invoices';
const DAY = 86400000;

export type AmazonInvoice = {
  marketplace: string; number: string; issueDate: string; dueDate: string; currency: string; status: string;
  amount: number; paid: number; queued: number; inProgress: number;
};
export type AmazonForecastData = {
  company: string; readAt: string; from: string;
  invoices: AmazonInvoice[];                       // pendientes (sin las PAID)
  deduction: { pct: number | null; payments: number; invoicesPaid: number; deducted: number; currency: string; from: string; error?: string };
  errors: string[];
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const day = (s: any) => String(s || '').substring(0, 10);
const breakdown = (i: any, type: string) =>
  (i.invoiceSettlementBreakdowns || []).filter((b: any) => b.breakdownType === type).reduce((a: number, b: any) => a + (Number(b.breakdownAmount?.currencyAmount) || 0), 0);
const related = (i: any, name: string): string[] =>
  (i.relatedIdentifiers || []).find((r: any) => r.relatedIdentifierName === name)?.relatedIdentifierValue || [];

// Todas las facturas (también las pagadas) emitidas entre from y to de un marketplace
async function invoicesOf(mk: string, from: Date, to: Date): Promise<any[]> {
  const out: any[] = [];
  let next = '';
  for (let page = 0; page < 60; page++) {
    const q = `marketplaceId=${MARKETPLACES[mk]}&fromIssueDate=${from.toISOString().substring(0, 19)}Z&toIssueDate=${to.toISOString().substring(0, 19)}Z`;
    const j = await spGet(mk, `${PATH}?${q}${next ? `&nextToken=${encodeURIComponent(next)}` : ''}`, { gapMs: 4100, key: `invoices:${mk}` });
    out.push(...(j.invoices || []));
    next = j.nextToken || '';
    if (!next) break;
  }
  return out;
}

export async function amazonForecastData(company: string): Promise<AmazonForecastData> {
  const markets = vendorMarketplaces(company);
  if (!markets.length) throw new Error(`${company} has no Amazon Vendor marketplace.`);
  const now = new Date();
  const mid = new Date(now.getTime() - 90 * DAY + 60000);   // un minuto de margen: el rango no puede pasar de 90 días
  const start = new Date(mid.getTime() - 90 * DAY + 60000);
  const errors: string[] = [];
  // Los marketplaces van en paralelo (cada uno con su propio límite); dentro de cada uno, las dos búsquedas seguidas
  const all = new Map<string, { mk: string; raw: any }>();
  await Promise.all(markets.map(async mk => {
    try {
      for (const [a, b] of [[mid, now], [start, mid]] as const)
        for (const raw of await invoicesOf(mk, a, b)) {
          const id = String(raw.invoiceIdentifier || raw.invoiceNumber);
          if (!all.has(id)) all.set(id, { mk, raw });
        }
    } catch (e: any) {
      errors.push(`Amazon ${mk}: ${e.message}`);
    }
  }));
  if (!all.size && errors.length) throw new Error(errors.join(' · '));

  const invoices: AmazonInvoice[] = [];
  // Pagado por pago (UNIQUE_PAYMENT_IDS), para la deducción media
  const paidByPayment = new Map<string, number>();
  for (const { mk, raw } of all.values()) {
    const amount = Number(raw.invoiceAmount?.currencyAmount) || 0;
    const paid = breakdown(raw, 'AmountPaid');
    const payments = related(raw, 'UNIQUE_PAYMENT_IDS');
    if (paid && payments.length === 1) paidByPayment.set(payments[0], (paidByPayment.get(payments[0]) || 0) + paid);
    if (raw.invoiceStatus === 'PAID') continue;
    const queued = breakdown(raw, 'QueuedForPayment');
    const inProgress = amount - paid - queued - breakdown(raw, 'QuantityVarianceAmount') - breakdown(raw, 'PriceVariance') - breakdown(raw, 'QuickPayDiscount');
    if (Math.abs(queued) < 0.005 && inProgress < 0.005) continue;
    invoices.push({
      marketplace: mk, number: String(raw.invoiceNumber || ''), issueDate: day(raw.issueDate), dueDate: day(raw.dueDate || raw.issueDate),
      currency: String(raw.invoiceAmount?.currencyCode || ''), status: String(raw.invoiceStatus || ''),
      amount: round2(amount), paid: round2(paid), queued: round2(queued), inProgress: round2(Math.max(0, inProgress)),
    });
  }
  invoices.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.number.localeCompare(b.number));

  // Deducción media de los pagos de los últimos 90 días cuyas facturas tenemos
  const currency = invoices[0]?.currency || (company === 'Craze UK' ? 'GBP' : 'EUR');
  const dedFrom = day(new Date(now.getTime() - 90 * DAY).toISOString());
  const deduction: AmazonForecastData['deduction'] = { pct: null, payments: 0, invoicesPaid: 0, deducted: 0, currency, from: dedFrom };
  try {
    const remittances = await vendorRemittances(dedFrom, day(now.toISOString()), company);
    for (const r of remittances) {
      const paid = paidByPayment.get(r.uniquePaymentId);
      if (!paid || r.currency !== currency || r.amount <= 0) continue;
      deduction.payments++;
      deduction.invoicesPaid += paid;
      deduction.deducted += paid - r.amount;
    }
    deduction.invoicesPaid = round2(deduction.invoicesPaid);
    deduction.deducted = round2(deduction.deducted);
    if (deduction.invoicesPaid > 0) deduction.pct = Math.round((deduction.deducted / deduction.invoicesPaid) * 10000) / 100;
  } catch (e: any) {
    deduction.error = e.message;
  }

  return { company, readAt: now.toISOString(), from: day(start.toISOString()), invoices, deduction, errors };
}
