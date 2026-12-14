import type { BcContext } from '@/lib/bcClient';
import { bcFetchAll, odataUrl } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';

// Facturas cost plus de Craze Iberia SL en BC (sales invoices sin registrar, v2): una a CRAZE GmbH y otra a CRAZE Group AG
// con una línea del artículo SE-00001 "Service Cost Plus" por concepto (como las facturas emitidas hasta 11/2026,
// p. ej. CIB-SI26-00015, que llevaban todo el importe en una línea a la GmbH) y el markup en una línea aparte, más las
// dos líneas de texto de la exención del art. 69 LIVA que llevan esas facturas. Fecha de registro y de documento = último
// día del mes facturado; el vencimiento lo pone BC con la forma de pago del cliente. El grupo de IVA y la ubicación
// salen del artículo y del cliente en BC (GmbH UE inversión sujeto pasivo, Group AG Fuera UE).

export const COST_PLUS_ITEM = 'SE-00001';
export const COST_PLUS_CUSTOMERS = { gmbh: '890988', ag: '300369' } as const;
export type Entity = keyof typeof COST_PLUS_CUSTOMERS;
export const ENTITIES: Entity[] = ['gmbh', 'ag'];
const TEXT_LINES = [
  'Operación de prestación de servicios exenta localizada en sede del destinatario',
  'en virtud del art. 69 de la Ley 37/1992, del IVA',
];
const LOCATION = 'M+F';

export type InvoiceLine = { description: string; amount: number };
export type Existing = { number: string; status: string; date: string; amount: number };

const pad = (n: number) => String(n).padStart(2, '0');
export const monthEnd = (year: number, month: number) => `${year}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}`;

// Abonos (credit = true): mismas líneas en un sales credit memo, p. ej. para devolver lo facturado de más en meses anteriores
const doc = (credit: boolean) => credit
  ? { set: 'salesCreditMemos', lines: 'salesCreditMemoLines', date: 'creditMemoDate' }
  : { set: 'salesInvoices', lines: 'salesInvoiceLines', date: 'invoiceDate' };

// Facturas (o abonos) registrados o borrador, no anulados, de ese cliente con fecha en el mes que tienen una línea SE-00001
export async function existingCostPlus(ctx: BcContext, year: number, month: number, credit = false): Promise<Record<Entity, Existing[]>> {
  const from = `${year}-${pad(month)}-01`, to = monthEnd(year, month);
  const d = doc(credit);
  const out = { gmbh: [] as Existing[], ag: [] as Existing[] };
  await Promise.all(ENTITIES.map(async e => {
    const invs = await bcFetchAll(odataUrl(`${ctx.apiBase}/${d.set}`, {
      $filter: `customerNumber eq '${COST_PLUS_CUSTOMERS[e]}' and postingDate ge ${from} and postingDate le ${to}`,
      $select: 'id,number,status,postingDate,totalAmountExcludingTax',
      $expand: `${d.lines}($select=lineObjectNumber)`,
    }), ctx.token);
    out[e] = invs
      .filter(i => i.status !== 'Canceled' && (i[d.lines] || []).some((l: any) => l.lineObjectNumber === COST_PLUS_ITEM))
      .map(i => ({ number: String(i.number), status: String(i.status), date: String(i.postingDate), amount: Number(i.totalAmountExcludingTax) || 0 }));
  }));
  return out;
}

async function locationId(ctx: BcContext): Promise<string | undefined> {
  const [l] = await bcFetchAll(odataUrl(`${ctx.apiBase}/locations`, { $filter: `code eq '${LOCATION}'`, $select: 'id' }), ctx.token).catch(() => []);
  return l?.id;
}

// Crea la factura (o el abono) de una empresa; si algo falla se borra la factura a medio crear
export async function createCostPlusInvoice(ctx: BcContext, entity: Entity, year: number, month: number, lines: InvoiceLine[], credit = false): Promise<{ number: string; amount: number }> {
  const date = monthEnd(year, month);
  const d = doc(credit);
  const inv = await bcRequest('POST', `${ctx.apiBase}/${d.set}`, ctx.token, { customerNumber: COST_PLUS_CUSTOMERS[entity], [d.date]: date, postingDate: date });
  const base = `${ctx.apiBase}/${d.set}(${inv.id})`;
  try {
    // Líneas estándar que BC pueda añadir al poner el cliente
    const auto = await bcRequest('GET', `${base}/${d.lines}?$select=id`, ctx.token);
    for (const l of auto?.value || []) await bcRequest('DELETE', `${base}/${d.lines}(${l.id})`, ctx.token);
    const loc = await locationId(ctx);
    for (const l of lines) {
      await bcRequest('POST', `${base}/${d.lines}`, ctx.token, {
        lineType: 'Item', lineObjectNumber: COST_PLUS_ITEM, description: l.description.substring(0, 100), quantity: 1, unitPrice: l.amount,
        ...(loc ? { locationId: loc } : {}),
      });
    }
    for (const text of TEXT_LINES) await bcRequest('POST', `${base}/${d.lines}`, ctx.token, { lineType: 'Comment', description: text });
    // BC calcula el importe: tiene que ser la suma de las líneas
    const check = await bcRequest('GET', `${base}?$select=number,totalAmountExcludingTax`, ctx.token);
    const expected = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
    if (Math.abs(Number(check.totalAmountExcludingTax) - expected) > 0.01) throw new Error(`BC calculated ${check.totalAmountExcludingTax} instead of ${expected}`);
    return { number: String(check.number), amount: expected };
  } catch (e) {
    await bcRequest('DELETE', base, ctx.token).catch(() => {});
    throw e;
  }
}
