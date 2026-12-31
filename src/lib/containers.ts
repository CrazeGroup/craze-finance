import * as XLSX from 'xlsx';
import { bcFetchAll, BcContext, odataUrl } from '@/lib/bcClient';
import { cached, HOUR, readSetting, writeSetting } from '@/lib/reporting/cache';
import { vendorCancelPairs } from '@/lib/controlling/cancelledDocs';
import { parseCustomsPdf } from '@/lib/customs';
import { pdfText } from '@/lib/ocr';
import { stockAtRevaluation, StockAtRevaluation } from '@/lib/containersRevaluation';

// Containers (/containers, CRAZE GmbH): cada contenedor comprado en China y qué facturas suyas están ya registradas en BC:
// mercancía, handling de Macao, flete de China (Meyers Shenzhen), importación (Meyer's Sohn), Zoll y EUSt.
// El contenedor, el BL, el barco y las fechas salen del PDF adjunto de la factura de mercancía. Cada factura de coste se une
// por el nº de pedido de China ("2280-MRM-269"), el BL o el contenedor: primero con los textos de BC y, si no los traen, con
// su PDF, que se lee una sola vez y se guarda. Las notas mensuales de Macao citan un rango de facturas: se reparten a partes iguales.

export const CONTAINERS_COMPANY = 'CRAZE';
export const COST_KINDS = ['china', 'freight', 'import', 'zoll', 'eust'] as const;
export type Kind = 'goods' | typeof COST_KINDS[number];

// Magic Rainbow y Golden Wire; hasta 2025, sus antecesoras Senses (SML) y Biztech (BT). Ajuste containersGoodsVendors
const GOODS_VENDORS = ['VE-00226', 'VE-00227', 'K00020', 'K00030'];
// Proveedores cuyas facturas son siempre de contenedores: se lee su PDF y, sin contenedor, salen como "sin asignar"
const VENDOR_KIND: Record<string, Kind> = { '7300863': 'freight', '7300012': 'import', '7300184': 'zoll', '7300185': 'eust' };
const FREIGHT_VENDOR = '7300863';   // su PDF se lee siempre: trae barco, ETS y ETA
const ITEM_KIND: Record<string, Kind> = { 'AA-00087': 'china', 'AA-00064': 'freight', 'AA-00076': 'import', 'AA-00008': 'zoll', 'AA-00093': 'eust' };

const s = (v: any) => (v == null ? '' : String(v).trim());
const n = (v: any) => (typeof v === 'number' ? v : parseFloat(v) || 0);
const r2 = (v: number) => Math.round(v * 100) / 100;
const uniq = <T,>(a: T[]) => [...new Set(a)];
const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

// Lo que dice un documento sobre su contenedor
export type Facts = {
  refs: string[]; containers: string[]; bls: string[];
  range?: { letters: string; from: number; to: number; part: 1 | 2 };   // part: 1 = serie del proveedor, 2 = nº de pedido
  vessel?: string; etd?: string; eta?: string; forwarder?: string;
  problem?: 'noFile' | 'noText' | 'nothing';
};
export type ContainerDoc = {
  no: string; type: 'invoice' | 'creditMemo'; kind: Kind; vendorNo: string; vendor: string; extNo: string; date: string;
  amount: number;       // en EUR; en EUSt, el impuesto (no es coste)
  facts: Facts; core: boolean;
};
export type ContainersRaw = { year: number; computedAt: string; pending: number; docs: ContainerDoc[]; receipts: [string, string, string][]; links: Link[] };
// Contenedor de un pedido o BL según las Transfer Orders, sus envíos y los pedidos de compra: [ref, contenedor, BL, barco, transitario, fecha]
export type Link = [string, string, string, string, string, string];

// ---------- Referencias ----------

const REF = /(?<![A-Z0-9])(?:([A-Z]{2,3})\s?-\s?(\d{3,6})\s?-\s?(\d{3,6})|(\d{3,6})\s?-\s?([A-Z]{2,3})\s?-\s?(\d{3,6}))(?!\d)/gi;
const LETTERS = /^(MRM|GWM|SML|BT|GT)$/i;
const CONT = /(?<![A-Z0-9])([A-Z]{3}U)\s?(\d{7})(?!\d)/g;
const BL = /(?<![A-Z0-9])(CN\d{7}|DC\d{10})(?!\d)/g;

// "2280-MRM-269" = "MRM-269-2280" → "MRM|269|2280" (serie del proveedor | nº de pedido de China)
export function refsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(REF)) {
    const letters = (m[1] || m[5]).toUpperCase();
    if (!LETTERS.test(letters)) continue;
    const [a, b] = [m[2] || m[4], m[3] || m[6]].sort((x, y) => x.length - y.length || Number(x) - Number(y));
    out.push(`${letters}|${a}|${b}`);
  }
  return uniq(out);
}
const contsIn = (text: string) => uniq([...text.matchAll(CONT)].map(m => m[1] + m[2]));
const blsIn = (text: string) => uniq([...text.matchAll(BL)].map(m => m[1]));
const factsOf = (text: string): Facts => ({ refs: refsIn(text), containers: contsIn(text), bls: blsIn(text) });
const found = (f?: Facts) => !!f && (f.refs.length + f.containers.length + f.bls.length > 0 || !!f.range);

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const shipDate = (v: string) => {
  const m = v.match(/^(\d{1,2})[\/\- ]([A-Za-z]{3})[a-z]*[\/\- ](\d{2,4})$/);
  const i = m ? MONTHS.indexOf(m[2].toLowerCase()) : -1;
  return m && i >= 0 ? `${m[3].length === 2 ? '20' + m[3] : m[3]}-${String(i + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
};

// Factura de mercancía: "VESSEL NAME & VOYAGE NO. CONTAINER NO. BOL NO. SEAL NO. ETD ETA POD FORWARDER ⏎ GDANSK EXPRESS/651W
// FCIU9230107 CN2674746 HLK8339195 29/Dec/26 2/Feb/27 HAM FMS". En los envíos aéreos el contenedor es el AWB.
export function goodsFacts(text: string, extNo: string): Facts {
  const refs = refsIn(extNo);
  const head = text.match(/POD\s+FORWARDER\s+([\s\S]{5,400}?)(?:China Order|CUSTOMERS|CR ORDER)/i)?.[1]?.replace(/\s+/g, ' ').trim() || '';
  const area = head || text.substring(0, 1500);
  const dates = [...area.matchAll(/\b\d{1,2}[\/-][A-Za-z]{3,9}[\/-]\d{2,4}\b/g)].map(m => ({ d: shipDate(m[0]), end: m.index! + m[0].length, at: m.index! })).filter(x => x.d);
  let containers = contsIn(area);
  let bls = blsIn(area);
  let vessel = '';
  if (head) {
    const before = dates.length ? head.substring(0, dates[0].at).trim() : head;
    const at = containers.length ? before.search(new RegExp(containers[0].replace(/^(....)/, '$1\\s?'))) : -1;
    if (at >= 0) {
      vessel = before.substring(0, at).trim();
      const next = before.substring(at).replace(CONT, ' ').trim().split(' ')[0] || '';
      if (!bls.length && /^[A-Z0-9]{8,}$/.test(next)) bls = [next];
    } else {
      // Aéreo: el AWB (8 cifras o más, con o sin guion o letras delante) hace de contenedor
      const awb = before.match(/\b(?:[A-Z]{2,3})?\d{3}[- ]?\d{7,8}\b|\b[A-Z]{0,4}\d{8,}\b/)?.[0];
      if (awb) { containers = [awb.replace(/[\s-]/g, '')]; vessel = before.substring(0, before.indexOf(awb)).trim(); }
    }
  }
  const tail = head && dates.length ? head.substring(dates[Math.min(1, dates.length - 1)].end).trim().split(' ') : [];
  return {
    refs, containers, bls, vessel: vessel.substring(0, 60) || undefined, etd: head ? dates[0]?.d : undefined, eta: head ? dates[1]?.d : undefined,
    forwarder: tail.length > 1 ? tail.slice(1).join(' ').substring(0, 30) : undefined,
    ...(containers.length || refs.length ? {} : { problem: 'nothing' as const }),
  };
}

// Nota mensual de Macao: "the corresponding Invoice numbers are GWM-404-2409 to GWM-409-2420 … For total 5 invoices" (a
// veces "and" en vez de "to", con más facturas en el total que las dos citadas: también es un rango)
export function handlingFacts(text: string): Facts {
  const none: Facts = { refs: [], containers: [], bls: [] };
  const sentence = text.match(/Invoice numbers? (?:are|is)\s+([\s\S]{5,900}?)Total turnover([\s\S]{0,160}?)(\d+)\s+invoices/i);
  const refs = refsIn(sentence?.[1] || text);
  if (refs.length === 2 && sentence && Number(sentence[3]) > 2 || refs.length === 2 && /\bto\b/i.test(sentence?.[1] || '')) {
    const [a, b] = refs.map(r => r.split('|'));
    const part = a[1].length <= 3 && b[1].length <= 3 ? 1 : 2;
    const num = (r: string[]) => Math.min(...(part === 1 ? [Number(r[1])] : [r[1], r[2]].filter(x => x.length === 4).map(Number)));
    const from = Math.min(num(a), num(b)), to = Math.max(num(a), num(b));
    if (a[0] === b[0] && to - from < 80) return { ...none, range: { letters: a[0], from, to, part } };
  }
  return refs.length ? { ...none, refs } : { ...none, problem: 'nothing' };
}

// Flete de Meyers: "ETS: 04 Sep 2026 ETA: 20 Oct 2026 by BERLIN EXPRESS" / "B/L Date: 17 Aug 2026 ETA: 23 Sep 2026 ⏎ by MANILA EXPRESS"
export function freightFacts(text: string): Facts {
  const f = factsOf(text);
  const m = text.match(/(?:ETS|ATS|ETD|ATD|B\/L Date):\s*(\d{1,2} [A-Za-z]{3,9} \d{4})(?:\s+ET?A:\s*(\d{1,2} [A-Za-z]{3,9} \d{4}))?/i);
  const vessel = text.match(/\bby\s+([A-Z0-9][A-Z0-9 .\/-]{3,40}?)(?=\s*(?:\n|from:))/)?.[1]?.trim();
  return { ...f, etd: (m && shipDate(m[1])) || undefined, eta: (m?.[2] && shipDate(m[2])) || undefined, vessel, ...(found(f) ? {} : { problem: 'nothing' as const }) };
}

// ---------- Lectura de los adjuntos ----------

async function readFacts(ctx: BcContext, d: ContainerDoc, id: string): Promise<Facts> {
  const none: Facts = { refs: [], containers: [], bls: [] };
  const get = async (url: string) => {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${ctx.token}` }, cache: 'no-store', signal: AbortSignal.timeout(45_000) });
    if (!res.ok) throw new Error(`BC ${res.status}`);
    return res;
  };
  const parentType = d.type === 'invoice' ? 'Purchase Invoice' : 'Purchase Credit Memo';
  const atts: any[] = (await (await get(odataUrl(`${ctx.apiBase}/documentAttachments`, {
    $filter: `parentType eq '${parentType}' and parentId eq ${id}`, $select: 'id,fileName',
  }))).json()).value || [];
  const files = atts.filter(a => /\.(pdf|xlsx?)$/i.test(a.fileName || ''));
  if (!files.length) return { ...none, problem: 'noFile' };
  let text = false;
  let best: Facts | null = null;
  for (const a of files.slice(0, 6)) {
    const data = new Uint8Array(await (await get(`${ctx.apiBase}/documentAttachments(${a.id})/attachmentContent`)).arrayBuffer());
    try {
      let f: Facts;
      if (/\.xlsx?$/i.test(a.fileName)) {
        const wb = XLSX.read(data);
        const t = wb.SheetNames.map(x => XLSX.utils.sheet_to_csv(wb.Sheets[x], { FS: ' ' })).join('\n');
        text = text || t.trim().length > 40;
        f = d.kind === 'china' ? handlingFacts(t) : factsOf(t);
      } else if (d.kind === 'zoll' || d.kind === 'eust') {
        const c = await parseCustomsPdf(a.fileName, data);
        if (c.kind === 'scanned') continue;
        text = true;
        f = factsOf([...c.orders, ...c.transport].join(' ; '));
        // AWB u otro documento de transporte sin formato de contenedor
        if (!f.containers.length && c.transport.length) f.containers = c.transport.map(x => x.replace(/[\s-]/g, '')).slice(0, 3);
      } else {
        const t = await pdfText(data);
        if (t.length < 40) continue;
        text = true;
        f = d.kind === 'goods' ? goodsFacts(t, d.extNo) : d.kind === 'china' ? handlingFacts(t) : d.kind === 'freight' ? freightFacts(t) : factsOf(t);
      }
      if (d.kind === 'goods' ? f.containers.length : found(f)) return f;
      best = best || f;
    } catch { /* fichero ilegible: se prueba el siguiente */ }
  }
  return { ...(best || none), problem: text ? 'nothing' : 'noText' };
}

// Lee los adjuntos que faltan mientras quede tiempo; devuelve cuántos quedan. `known` se completa
export async function readMissing(ctx: BcContext, docs: ContainerDoc[], known: Record<string, Facts>, budgetMs: number): Promise<number> {
  const end = Date.now() + budgetMs;
  // Sin adjunto o ilegible: se vuelve a mirar los documentos de los últimos 30 días (el PDF puede adjuntarse después)
  const recent = new Date(Date.now() - 30 * 86400000).toISOString().substring(0, 10);
  const todo = docs.filter(d => !known[d.no] || (known[d.no].problem && d.date >= recent));
  const fresh = todo.filter(d => !known[d.no]);
  const queue = [...fresh, ...todo.filter(d => known[d.no])];
  let left = fresh.length;
  let i = 0;
  const batches: ContainerDoc[][] = [];
  for (let k = 0; k < queue.length; k += 15) batches.push(queue.slice(k, k + 15));
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < batches.length && Date.now() < end) {
      const b = batches[i++];
      const ids = new Map<string, string>();
      for (const type of ['invoice', 'creditMemo'] as const) {
        const nos = b.filter(d => d.type === type);
        if (!nos.length) continue;
        const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/${type === 'invoice' ? 'purchaseInvoices' : 'purchaseCreditMemos'}`, {
          $filter: nos.map(d => `number eq '${d.no}'`).join(' or '), $select: 'id,number',
        }), ctx.token).catch(() => []);
        for (const r of rows) ids.set(s(r.number), s(r.id));
      }
      for (let k = 0; k < b.length; k += 3) {
        if (Date.now() >= end) break;
        await Promise.all(b.slice(k, k + 3).map(async d => {
          const id = ids.get(d.no);
          if (!id) return;                         // error de BC: se reintenta la próxima vez
          const isNew = !known[d.no];
          try { known[d.no] = await readFacts(ctx, d, id); if (isNew) left--; } catch { /* idem */ }
        }));
      }
    }
  }));
  return left;
}

// ---------- Datos de BC ----------

const LINE_FIELDS = 'documentNo,type,no,description,description2,amount,buyFromVendorNo,postingDate';

export async function containerDocs(ctx: BcContext, year: number): Promise<{ docs: ContainerDoc[]; receipts: [string, string, string][]; links: Link[] }> {
  // Desde julio del año anterior: contenedores que salieron a final de año y se facturan en éste (y al revés)
  const from = `${year - 1}-07-01`, to = `${year + 1}-06-30`;
  const goodsVendors = await readSetting<string[]>('containersGoodsVendors', GOODS_VENDORS);
  const period = `postingDate ge ${from} and postingDate le ${to}`;
  const items = Object.keys(ITEM_KIND).map(i => `no eq '${i}'`).join(' or ');
  const read = (entity: string, filter: string, select: string) => bcFetchAll(odataUrl(`${ctx.customApiBase}/${entity}`, { $filter: filter, $select: select }), ctx.token, 120_000);
  const vendors = uniq([...goodsVendors, ...Object.keys(VENDOR_KIND)]);
  const [inv, invGoods, memo, memoGoods, vle, pairs, receipts, shipments, transfers, orders] = await Promise.all([
    read('purchInvLines', `${period} and (${items})`, LINE_FIELDS),
    read('purchInvLines', `${period} and (${goodsVendors.map(v => `buyFromVendorNo eq '${v}'`).join(' or ')})`, LINE_FIELDS),
    read('purchCrMemoLines', `${period} and (${items})`, LINE_FIELDS),
    read('purchCrMemoLines', `${period} and (${goodsVendors.map(v => `buyFromVendorNo eq '${v}'`).join(' or ')})`, LINE_FIELDS),
    read('vendorLedgerEntries', `${period} and (documentType eq 'Invoice' or documentType eq 'Credit Memo')`, 'documentNo,vendorNo,vendorName,description,externalDocumentNo,amount,amountLCY'),
    vendorCancelPairs(ctx, from, to),
    read('transferReceiptHeaders', `postingDate ge ${from} and postingDate le ${to} and aitContainerNo ne ''`, 'transferFromCode,transferToCode,postingDate,aitContainerNo').catch(() => []),
    read('transferShipmentHeaders', `postingDate ge ${from} and postingDate le ${to} and aitContainerNo ne ''`, 'transferFromCode,postingDate,aitContainerNo,bolN0HawbNoCRZ,vesselNameFlightNoCRZ,forwarderAgentCRZ').catch(() => []),
    bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Transfer_Orders`, { $select: 'No,Transfer_from_Code,AIT_Container_No,Vendor_Invoice_No_BCT,Forwarder_Agent_CRZ' }), ctx.token, 60_000).catch(() => []),
    read('purchaseHeaders', `contrNoMawbNoCRZ ne ''`, 'vendorInvoiceNo,contrNoMawbNoCRZ,bolN0HawbNoCRZ,vesselNameFlightNoCRZ,forwarderAgentCRZ').catch(() => []),
  ]);
  const ledger = new Map(vle.map((e: any) => [s(e.documentNo), e]));
  const cancelled = new Set(pairs.flatMap(p => [p.invoice, p.creditMemo]));
  const docs = new Map<string, ContainerDoc & { text: string }>();
  const add = (l: any, type: ContainerDoc['type'], goods: boolean) => {
    const no = s(l.documentNo), item = s(l.no), vendorNo = s(l.buyFromVendorNo);
    if (cancelled.has(no)) return;
    const isItem = /item/i.test(s(l.type)) && item !== '';
    let kind: Kind | undefined = goods ? (isItem && !/^(AA|SE)-/.test(item) ? 'goods' : undefined) : (VENDOR_KIND[vendorNo] || ITEM_KIND[item]);
    // Nota de Macao que además lleva mercancía, o al revés: cada parte por su lado
    if (!kind && !(goods && !isItem)) return;
    const e: any = ledger.get(no);
    const key = `${no}|${kind || 'text'}`;
    if (!kind) return;
    let d = docs.get(key);
    if (!d) {
      d = {
        no, type, kind, vendorNo, vendor: s(e?.vendorName) || vendorNo, extNo: s(e?.externalDocumentNo), date: s(l.postingDate).substring(0, 10), amount: 0,
        facts: { refs: [], containers: [], bls: [] }, core: vendors.includes(vendorNo), text: `${s(e?.description)} ; `,
      };
      docs.set(key, d);
    }
    d.text += `${s(l.description)} ; ${s(l.description2)} ; `;
    const fx = e && n(e.amount) ? n(e.amountLCY) / n(e.amount) : 1;
    const a = n(l.amount);
    // EUSt: dos líneas +base y −base con y sin IVA; el impuesto es la positiva
    if (kind === 'eust' && a < 0) return;
    d.amount += a * (Number.isFinite(fx) && fx > 0 ? fx : 1) * (type === 'invoice' ? 1 : -1);
  };
  inv.forEach(l => add(l, 'invoice', false)); invGoods.forEach(l => add(l, 'invoice', true));
  memo.forEach(l => add(l, 'creditMemo', false)); memoGoods.forEach(l => add(l, 'creditMemo', true));
  const out = [...docs.values()].filter(d => Math.abs(d.amount) >= 0.005).map(({ text, ...d }) => ({
    ...d, amount: r2(d.amount), facts: d.kind === 'goods' ? { ...factsOf(d.extNo), containers: [], bls: [] } : factsOf(text),
  }));
  const code = (v: any) => s(v).replace(/[\s-]/g, '').toUpperCase();
  const links: Link[] = [
    ...orders.map((o: any): Link => [refsIn(s(o.vendorInvoiceNo))[0] || '', code(o.contrNoMawbNoCRZ), code(o.bolN0HawbNoCRZ), s(o.vesselNameFlightNoCRZ), s(o.forwarderAgentCRZ), '']),
    ...transfers.filter((o: any) => /^CON/.test(s(o.Transfer_from_Code))).map((o: any): Link => [refsIn(s(o.Vendor_Invoice_No_BCT))[0] || '', code(o.AIT_Container_No), '', '', s(o.Forwarder_Agent_CRZ), '']),
    ...shipments.filter((o: any) => /^CON/.test(s(o.transferFromCode))).map((o: any): Link => ['', code(o.aitContainerNo), code(o.bolN0HawbNoCRZ), s(o.vesselNameFlightNoCRZ), s(o.forwarderAgentCRZ), s(o.postingDate).substring(0, 10)]),
  ].filter(l => l[1] && (l[0] || l[2] || l[3]));
  return {
    links: [...new Map(links.map(l => [l.join('|'), l])).values()],
    docs: out,
    receipts: receipts.filter((r: any) => /^CON/.test(s(r.transferFromCode))).map((r: any) => [s(r.aitContainerNo).replace(/[\s-]/g, '').toUpperCase(), s(r.postingDate).substring(0, 10), s(r.transferToCode)] as [string, string, string]),
  };
}

export const needsFile = (d: ContainerDoc) => d.core && (d.kind === 'goods' || d.vendorNo === FREIGHT_VENDOR || !found(d.facts));

// Une lo leído de los adjuntos a los documentos; la EUSt sin datos toma los de la factura Zoll del mismo AT/C
export function withFacts(docs: ContainerDoc[], known: Record<string, Facts>): ContainerDoc[] {
  const out = docs.map(d => {
    const k = needsFile(d) ? known[d.no] : undefined;
    if (!k) return d;
    // Los textos de BC mandan; del PDF, lo que no dicen (en el flete, el barco y las fechas)
    if (d.kind !== 'goods' && found(d.facts)) return { ...d, facts: { ...k, refs: d.facts.refs.length ? d.facts.refs : k.refs, bls: d.facts.bls.length ? d.facts.bls : k.bls, containers: d.facts.containers.length ? d.facts.containers : k.containers, problem: undefined } };
    return { ...d, facts: { ...k, refs: uniq([...d.facts.refs, ...k.refs]) } };
  });
  const atc = (v: string) => v.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  for (const kind of ['zoll', 'eust'] as const) {
    const twin = new Map(out.filter(d => d.kind === kind && found(d.facts) && d.extNo).map(d => [atc(d.extNo), d.facts]));
    for (const d of out) if ((d.kind === 'zoll' || d.kind === 'eust') && d.kind !== kind && !found(d.facts) && twin.has(atc(d.extNo))) d.facts = twin.get(atc(d.extNo))!;
  }
  return out;
}

const STORE = (company: string) => `containers:docs:${company}`;

async function compute(ctx: BcContext, year: number): Promise<ContainersRaw> {
  const [{ docs, receipts, links }, known] = await Promise.all([containerDocs(ctx, year), readSetting<Record<string, Facts>>(STORE(ctx.companyName), {})]);
  const before = JSON.stringify(known);
  const pending = await readMissing(ctx, docs.filter(needsFile).sort((a, b) => b.date.localeCompare(a.date)), known, 100_000);
  if (JSON.stringify(known) !== before) await writeSetting(STORE(ctx.companyName), known);
  return { year, computedAt: new Date().toISOString(), pending, docs: withFacts(docs, known), receipts, links };
}

export const containersRaw = (ctx: BcContext, year: number, force = false) =>
  cached(`containers1:${ctx.companyName}:${year}`, 24 * HOUR, () => compute(ctx, year), force, { refreshAfterMs: HOUR });

// ---------- Contenedores ----------

export type DocShare = { no: string; type: ContainerDoc['type']; vendor: string; extNo: string; date: string; amount: number; total: number; of: number };
export type ContainerRow = {
  id: string; container: string; refs: string[]; bl: string; vessel: string; forwarder: string; etd: string; eta: string; month: string;
  received: string; receivedAt: string;
  stock: StockAtRevaluation;   // revalorización del 31/12/2026: containersRevaluation.ts
  docs: Partial<Record<Kind, DocShare[]>>;
};
export type Manual = Record<string, { container: string; by?: string; at: string }>;     // nº documento → contenedor ('-' = de ninguno)
export type NotExpected = Record<string, { by?: string; at: string }>;                    // `${id}|${kind}`

export const showRef = (r: string) => { const [l, a, b] = r.split('|'); return `${b}-${l}-${a}`; };

export function assemble(raw: ContainersRaw, manual: Manual): { rows: ContainerRow[]; unassigned: (ContainerDoc & { problem?: string })[] } {
  type G = ContainerRow & { base: string; bls: Set<string>; refset: Set<string> };
  const groups: G[] = [];
  const make = (d: ContainerDoc, container: string): G => {
    const g: G = {
      id: '', container, refs: [], bl: '', vessel: '', forwarder: '', etd: '', eta: '', month: '', received: '', receivedAt: '', stock: '', docs: {},
      base: d.date, bls: new Set(), refset: new Set(),
    };
    groups.push(g);
    return g;
  };
  const absorb = (g: G, f: Facts) => {
    f.refs.forEach(r => g.refset.add(r)); f.bls.forEach(b => g.bls.add(b));
    g.vessel = g.vessel || f.vessel || ''; g.forwarder = g.forwarder || f.forwarder || ''; g.etd = g.etd || f.etd || ''; g.eta = g.eta || f.eta || '';
    // Errata de la factura en el cambio de año: sale el 03/12/26 y llega el "05/01/26"
    if (g.etd && g.eta && g.eta < g.etd) { const next = `${Number(g.eta.substring(0, 4)) + 1}${g.eta.substring(4)}`; if (days(g.etd, next) < 120) g.eta = next; }
  };
  const put = (g: G, d: ContainerDoc, share: number, of: number) =>
    (g.docs[d.kind] = g.docs[d.kind] || []).push({ no: d.no, type: d.type, vendor: d.vendor, extNo: d.extNo, date: d.date, amount: r2(d.amount * share), total: d.amount, of });
  // Mismo contenedor en otro viaje: solo vale el de fecha cercana (los costes llegan hasta ~5 meses después de salir)
  const near = (c: string, date: string, max: number) => groups.filter(g => g.container === c && days(g.etd || g.base, date) <= max).sort((a, b) => days(a.etd || a.base, date) - days(b.etd || b.base, date))[0];

  // Contenedor de cada pedido según las demás facturas, para la mercancía cuyo PDF no lo dice
  const contOfRef = new Map<string, string>();
  for (const d of raw.docs) if (d.kind !== 'goods' && d.facts.refs.length === 1 && d.facts.containers.length === 1) contOfRef.set(d.facts.refs[0], d.facts.containers[0]);
  // …y según las Transfer Orders y los pedidos de compra, o por el BL del flete
  const contOfBl = new Map(raw.links.filter(l => l[2]).map(l => [l[2], l[1]]));
  for (const l of raw.links) if (l[0] && !contOfRef.has(l[0])) contOfRef.set(l[0], l[1]);
  for (const d of raw.docs) if (d.kind === 'freight' && d.facts.refs.length === 1 && !contOfRef.has(d.facts.refs[0])) { const c = d.facts.bls.map(b => contOfBl.get(b)).find(Boolean); if (c) contOfRef.set(d.facts.refs[0], c); }

  const goods = raw.docs.filter(d => d.kind === 'goods').sort((a, b) => a.type.localeCompare(b.type) * -1 || a.date.localeCompare(b.date));
  const rest: ContainerDoc[] = [];
  for (const d of goods) {
    const m = manual[d.no]?.container;
    if (m === '-') continue;
    if (d.type === 'creditMemo') { rest.push(d); continue; }
    const conts = m ? [m] : d.facts.containers.length ? d.facts.containers : uniq(d.facts.refs.map(r => contOfRef.get(r) || '').filter(Boolean));
    const list = conts.length ? conts : [''];
    for (const c of list) {
      const sameRef = groups.find(g => d.facts.refs.some(r => g.refset.has(r)) && (!c || !g.container || g.container === c));
      const g = sameRef || (c ? near(c, d.facts.etd || d.date, 45) : undefined) || make(d, c);
      g.container = g.container || c;
      absorb(g, d.facts);
      put(g, d, 1 / list.length, list.length);
    }
  }
  // Barco, BL y transitario de la Transfer Order (el envío más cercano a la factura)
  for (const g of groups) {
    const l = raw.links.filter(x => g.container && x[1] === g.container && (!x[5] || days(x[5], g.base) < 120)).sort((a, b) => (a[5] ? days(a[5], g.base) : 0) - (b[5] ? days(b[5], g.base) : 0));
    for (const x of l) { if (x[2] && !g.bls.size) g.bls.add(x[2]); g.vessel = g.vessel || x[3]; g.forwarder = g.forwarder || x[4]; }
  }
  // Nota de Macao de cada factura de mercancía: la que la cita en su rango; si los rangos se solapan, la del mes más cercano
  const notes = raw.docs.filter(d => d.kind === 'china' && d.facts.range);
  const inRange = (g: G, d: ContainerDoc) => [...g.refset].some(r => { const [l, a, b] = r.split('|'); const x = d.facts.range!; return l === x.letters && [x.part === 1 ? a : b, ...(x.part === 2 && a.length === 4 ? [a] : [])].some(v => Number(v) >= x.from && Number(v) <= x.to); });
  const noteOf = new Map<G, string>();
  for (const g of groups) {
    const c = notes.filter(d => inRange(g, d)).sort((a, b) => days(a.date, g.base) - days(b.date, g.base));
    if (c.length) noteOf.set(g, c[0].no);
  }
  const unassigned: ContainerDoc[] = [];
  const assign = (d: ContainerDoc): boolean => {
    const f = d.facts;
    let hit: G[] = [];
    const m = manual[d.no]?.container;
    if (m) { const g = near(m, d.date, 400); if (g) hit = [g]; }
    else if (f.range) hit = groups.filter(g => noteOf.get(g) === d.no);
    else {
      hit = groups.filter(g => f.refs.some(r => g.refset.has(r)));
      // Errata en una de las dos partes del pedido: el nº de pedido de China (el largo) es único
      if (!hit.length) { const long = (r: string) => r.split('|').slice(1).filter(x => x.length === 4); const nums = new Set(f.refs.flatMap(long)); hit = groups.filter(g => [...g.refset].some(x => long(x).some(v => nums.has(v)))); }
      if (hit.length > 1 && f.containers.length) { const h = hit.filter(g => f.containers.includes(g.container)); if (h.length) hit = h; }
      if (!hit.length) hit = groups.filter(g => f.bls.some(b => g.bls.has(b)));
      if (!hit.length) hit = uniq(f.containers.map(c => near(c, d.date, 200)).filter(Boolean) as G[]);
    }
    if (!hit.length) return false;
    for (const g of hit) { put(g, d, 1 / hit.length, hit.length); if (hit.length === 1 && d.kind !== 'goods') absorb(g, { ...f, refs: [] }); }
    return true;
  };
  for (const d of [...rest, ...raw.docs.filter(x => x.kind !== 'goods')]) {
    if (manual[d.no]?.container === '-') continue;
    if (assign(d)) continue;
    // Contenedor con costes y sin factura de mercancía en BC: también se ve
    const c = manual[d.no]?.container || d.facts.containers[0];
    if (d.core && d.kind !== 'china' && c && (d.facts.refs.length || manual[d.no])) { const g = make(d, c); absorb(g, d.facts); put(g, d, 1, 1); continue; }
    // Envíos exprés de muestras (aduana de Leipzig, oficina 5604): no son contenedores
    if (d.core && !/5604$/.test(d.extNo.replace(/\W+$/, ''))) unassigned.push(d);
  }

  const rows = groups.map(g => {
    const start = g.etd || g.base;
    const rec = raw.receipts.filter(r => g.container && r[0] === g.container && r[1] >= start && days(r[1], start) < 200).sort((a, b) => a[1].localeCompare(b[1]))[0];
    const refs = [...g.refset].map(showRef).sort();
    const { base: _b, bls, refset: _r, ...x } = g;
    return { ...x, refs, bl: [...bls].join(', '), id: g.container ? `${g.container}|${refs[0] || start.substring(0, 7)}` : refs[0] || s(g.docs.goods?.[0]?.no), month: start.substring(0, 7), received: rec?.[1] || '', receivedAt: rec?.[2] || '', stock: stockAtRevaluation(refs, (g.docs.goods || []).map(d => d.date), rec?.[1] || '') };
  });
  const y = String(raw.year);
  return { rows: rows.filter(r => r.month.startsWith(y)).sort((a, b) => (b.etd || b.month).localeCompare(a.etd || a.month)), unassigned: unassigned.filter(d => d.date.startsWith(y)).sort((a, b) => b.date.localeCompare(a.date)) };
}

export const readManual = (company: string) => readSetting<Manual>(`containers:manual:${company}`, {});
export const readNotExpected = (company: string) => readSetting<NotExpected>(`containers:notExpected:${company}`, {});
export const writeManual = (company: string, v: Manual) => writeSetting(`containers:manual:${company}`, v);
export const writeNotExpected = (company: string, v: NotExpected) => writeSetting(`containers:notExpected:${company}`, v);
