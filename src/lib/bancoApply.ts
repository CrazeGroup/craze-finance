import { bcFetchAll, odataUrl, type BcContext } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';
import type { AppliedDoc, SuggestedLine } from '@/lib/banco';

// BANCO: una sola línea de pago que liquida varios documentos (petición del usuario, 28.12.2026), como "Apply Entries" de
// BC: la línea del diario lleva un Applies-to ID y cada movimiento abierto el mismo ID y su Amount to Apply.
// - Proveedores: custom API vendorLedgerEntries (appliesToID, amountToApply).
// - Clientes: custLedgerEntries es de solo lectura en la custom API; hace falta la página 232 "Apply Customer Entries"
//   publicada como servicio web. Mientras no lo esté, se envía una línea por documento, como antes.
export const APPLY_CUSTOMER_SERVICE = 'Apply_Customer_Entries';

type Side = 'Customer' | 'Vendor';
export type EntryToApply = { entryNo: number; docNo: string; remaining: number };
type CustomerService = { idField: string; amountField: string };

const cents = (v: number) => Math.round(v * 100);
const q = (s: string) => s.replace(/'/g, "''");
const entity = (side: Side) => (side === 'Customer' ? 'custLedgerEntries' : 'vendorLedgerEntries');
const docKey = (type: string, no: string) => `${String(type || '').replace(/_x0020_/g, ' ').trim()}|${no}`;

export const isMulti = (l: SuggestedLine) => (l.accountType === 'Customer' || l.accountType === 'Vendor') && (l.applies?.length || 0) > 1;

// De estos Applies-to ID, los que siguen en uso: BC no quita la marca de las facturas al borrar la línea del diario
// (comprobado el 28.12.2026), así que solo cuenta la que aún tiene su línea (cualquier diario) o su documento sin registrar.
// Si algo no se puede leer, se dan todos por usados
export async function liveAppliesIds(ctx: BcContext, ids: string[]): Promise<Set<string>> {
  const all = [...new Set(ids.filter(Boolean))];
  const live = new Set<string>();
  try {
    for (let i = 0; i < all.length; i += 20) {
      const part = all.slice(i, i + 20);
      const filter = (f: string) => part.map(id => `${f} eq '${q(id)}'`).join(' or ');
      const found = await Promise.all([
        bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/workflowGenJournalLines`, { $filter: filter('appliesToId'), $select: 'appliesToId' }), ctx.token),
        bcFetchAll(odataUrl(`${ctx.customApiBase}/purchaseHeaders`, { $filter: filter('appliesToID'), $select: 'appliesToID' }), ctx.token),
        bcFetchAll(odataUrl(`${ctx.customApiBase}/salesHeaders`, { $filter: filter('appliesToID'), $select: 'appliesToID' }), ctx.token),
      ]);
      for (const r of found.flat()) live.add(String(r.appliesToId || r.appliesToID || ''));
    }
    return live;
  } catch {
    return new Set(all);
  }
}

// Movimientos de cada línea, leídos en directo: abiertos y sin Applies-to ID de otra línea. Se comprueba antes de crear nada
export async function entriesToApply(ctx: BcContext, lines: SuggestedLine[]): Promise<{ entries: Map<SuggestedLine, EntryToApply[]>; taken: Set<string> }> {
  const out = new Map<SuggestedLine, EntryToApply[]>();
  const cache = new Map<string, any[]>();
  const used = new Set<string>();
  // IDs que ya llevan movimientos abiertos de la cuenta (también sueltos): no se reutilizan, BC los liquidaría juntos
  const taken = new Set<string>();
  let live = new Set<string>();
  for (const l of lines.filter(isMulti)) {
    const side = l.accountType as Side, no = l.accountNo.trim(), key = `${side}|${no}`;
    let rows = cache.get(key);
    if (!rows) {
      rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/${entity(side)}`, {
        $filter: `open eq true and ${side === 'Customer' ? 'customerNo' : 'vendorNo'} eq '${q(no)}'`,
        $select: 'entryNo,documentType,documentNo,remainingAmount,appliesToID',
      }), ctx.token);
      cache.set(key, rows);
      const marks = rows.map(r => String(r.appliesToID || '')).filter(Boolean);
      for (const id of marks) taken.add(`${key}|${id}`);
      live = new Set([...live, ...await liveAppliesIds(ctx, marks)]);
    }
    out.set(l, l.applies!.map(d => {
      const r = rows!.find(e => docKey(e.documentType, e.documentNo) === docKey(d.docType, d.docNo));
      if (!r) throw new Error(`${d.docNo} is no longer open on ${side} ${no}. Nothing has been sent.`);
      if (r.appliesToID && live.has(r.appliesToID)) throw new Error(`${d.docNo} (${side} ${no}) is already being applied by another journal line (Applies-to ID ${r.appliesToID}). Nothing has been sent.`);
      if (used.has(`${side}|${r.entryNo}`)) throw new Error(`${d.docNo} (${side} ${no}) is applied twice in the selected transactions. Nothing has been sent.`);
      used.add(`${side}|${r.entryNo}`);
      return { entryNo: Number(r.entryNo), docNo: d.docNo, remaining: Number(r.remainingAmount) || 0 };
    }));
  }
  return { entries: out, taken };
}

// La página 232 publicada, con los nombres que OData da a sus campos. null = no está
export async function customerApplyService(ctx: BcContext): Promise<CustomerService | null> {
  try {
    const row = (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${APPLY_CUSTOMER_SERVICE}`, { $top: '1' }), ctx.token))[0];
    const field = (re: RegExp) => Object.keys(row || {}).find(k => re.test(k));
    const idField = field(/^applies_?to_?id$/i), amountField = field(/^amount_?to_?apply$/i);
    return idField && amountField ? { idField, amountField } : null;
  } catch {
    return null;
  }
}

// Una línea por documento (sin el servicio de clientes). La diferencia con el importe de la línea va a la última; si eso
// la dejara a cero o con el signo cambiado, null
export function splitByDocument(l: SuggestedLine): SuggestedLine[] | null {
  const docs = l.applies!;
  const lines = docs.map((d): SuggestedLine => ({ ...l, applies: undefined, appliesToDocType: d.docType, appliesToDocNo: d.docNo, amount: d.amount }));
  const last = lines[lines.length - 1];
  const amount = (cents(last.amount) + cents(l.amount) - docs.reduce((t, d) => t + cents(d.amount), 0)) / 100;
  if (!amount || Math.sign(amount) !== Math.sign(last.amount)) return null;
  last.amount = amount;
  return lines;
}

// Marca los movimientos con el ID de la línea y lo comprueba leyéndolos otra vez; si algo falla, los desmarca y da el error
export async function markEntries(ctx: BcContext, side: Side, entries: EntryToApply[], id: string, service: CustomerService | null) {
  const write = async (e: EntryToApply, appliesTo: string, amount: number) => {
    if (side === 'Vendor') return bcRequest('PATCH', `${ctx.customApiBase}/vendorLedgerEntries(${e.entryNo})`, ctx.token, { appliesToID: appliesTo, amountToApply: amount });
    if (!service) throw new Error(`the web service ${APPLY_CUSTOMER_SERVICE} is not published`);
    return bcRequest('PATCH', `${ctx.odataCompanyBase}/${APPLY_CUSTOMER_SERVICE}(${e.entryNo})`, ctx.token, { [service.idField]: appliesTo, [service.amountField]: amount });
  };
  const touched: EntryToApply[] = [];
  try {
    for (const e of entries) { touched.push(e); await write(e, id, e.remaining); }
    for (let i = 0; i < entries.length; i += 40) {
      const part = entries.slice(i, i + 40);
      const rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/${entity(side)}`, {
        $filter: part.map(e => `entryNo eq ${e.entryNo}`).join(' or '), $select: 'entryNo,appliesToID,amountToApply',
      }), ctx.token);
      const wrong = part.find(e => { const r = rows.find(x => Number(x.entryNo) === e.entryNo); return !r || r.appliesToID !== id || cents(Number(r.amountToApply)) !== cents(e.remaining); });
      if (wrong) throw new Error(`BC did not mark ${wrong.docNo}`);
    }
  } catch (err) {
    const left: string[] = [];
    for (const e of touched) await write(e, '', 0).catch(() => { left.push(e.docNo); });
    const msg = String((err as any)?.message || err).substring(0, 160);
    throw new Error(left.length ? `${msg}; check the Applies-to ID ${id} on ${left.join(', ')}` : msg);
  }
}

// Las líneas propuestas del mismo cliente / proveedor que liquidan un documento cada una, en una sola que los liquida todos
export function mergeApplied(lines: SuggestedLine[], description: string): SuggestedLine[] {
  const party = (l: SuggestedLine) => ((l.accountType === 'Customer' || l.accountType === 'Vendor') && l.appliesToDocNo ? `${l.accountType}|${l.accountNo}` : '');
  const out: SuggestedLine[] = [];
  const done = new Set<string>();
  for (const l of lines) {
    const k = party(l);
    const same = k ? lines.filter(x => party(x) === k) : [];
    const total = same.reduce((t, x) => t + cents(x.amount), 0);
    if (same.length < 2 || !total) { out.push(l); continue; }
    if (done.has(k)) continue;
    done.add(k);
    const applies: AppliedDoc[] = same.map(x => ({ docType: x.appliesToDocType || 'Invoice', docNo: x.appliesToDocNo!, amount: x.amount }));
    out.push({ ...l, amount: total / 100, applies, appliesToDocType: undefined, appliesToDocNo: undefined, description: (description || applies.map(a => a.docNo).join(', ')).substring(0, 100) });
  }
  return out;
}
