import { bcFetchAll, BcContext, getBcContext, odataUrl } from '@/lib/bcClient';
import { cached, HOUR, readSetting } from '@/lib/reporting/cache';
import { today } from '@/lib/reporting/period';

// Controlling · Intercompany: cada factura de venta registrada de una empresa del grupo a otra tiene que estar como
// factura de compra registrada en la otra empresa con el mismo nº (Vendor Invoice No.), importe sin IVA, divisa (en
// blanco = divisa local de cada empresa), fecha y artículos/cantidades. En las ventas de CRAZE GmbH a CRAZE Toys (UK)
// y Group AG (drop shipment), el External Document No. es la factura de venta final de esa empresa al cliente, que
// debe tener los mismos artículos y cantidades.
// Cabeceras: API v2 salesInvoices / purchaseInvoices; líneas: API custom salesInvoiceLines / purchInvLines.

export const IC_COMPANIES = [
  { name: 'CRAZE', lcy: 'EUR', re: /^craze\s*gmbh\b(?!.*b2c)/i },
  { name: 'Craze Iberia SL', lcy: 'EUR', re: /iberia/i },
  { name: 'Craze UK', lcy: 'GBP', re: /toys|\buk\b/i },
  { name: 'CRAZE Group AG', lcy: 'CHF', re: /group\s*ag/i },
  { name: 'Craze Entertainment', lcy: 'EUR', re: /entertainment/i },
];
const DROP_SHIP_TARGETS = ['Craze UK', 'CRAZE Group AG'];

const s = (v: any) => (v == null ? '' : String(v).trim());
const n = (v: any) => (typeof v === 'number' ? v : parseFloat(v) || 0);
const q = (v: string) => v.replace(/'/g, "''");
const d10 = (v: any) => { const x = s(v).substring(0, 10); return x && x !== '0001-01-01' ? x : ''; };
const lcyOf = (company: string) => IC_COMPANIES.find(c => c.name === company)?.lcy || 'EUR';
// Empresa del grupo a la que corresponde un cliente / proveedor por su nombre (solo nombres que empiezan por "CRAZE")
export const groupCompanyOf = (name: string) => (/^craze\b/i.test(name.trim()) ? IC_COMPANIES.find(c => c.re.test(name))?.name || null : null);
// Nº de documento normalizado para emparejar (sin espacios ni puntuación final, en mayúsculas)
const norm = (v: any) => s(v).toUpperCase().replace(/[\s.,;]+$/g, '').replace(/^\s+/, '');
const shift = (date: string, days: number) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().substring(0, 10); };
const chunk = <T,>(list: T[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

type Line = { no: string; description: string; quantity: number; amount: number; unitCost?: number; unitPrice?: number };
// Líneas de varios documentos (filtro por nº en bloques), agrupadas por documento
async function linesOf(ctx: BcContext, entity: 'salesInvoiceLines' | 'purchInvLines' | 'salesCrMemoLines', docs: string[]) {
  const out = new Map<string, Line[]>();
  const parts = chunk(Array.from(new Set(docs.filter(Boolean))), 25);
  for (let i = 0; i < parts.length; i += 6) {
    const res = await Promise.all(parts.slice(i, i + 6).map(c => bcFetchAll(odataUrl(`${ctx.customApiBase}/${entity}`, {
      $filter: c.map(d => `documentNo eq '${q(d)}'`).join(' or '),
      $select: entity === 'purchInvLines' ? 'documentNo,type,no,description,quantity,amount' : 'documentNo,type,no,description,quantity,amount,unitCostLCY,unitPrice',
    }), ctx.token)));
    for (const l of res.flat()) {
      if (!s(l.no) || !n(l.quantity)) continue;
      const list = out.get(s(l.documentNo)) || [];
      list.push({ no: s(l.no), description: s(l.description), quantity: n(l.quantity), amount: n(l.amount), unitCost: n(l.unitCostLCY), unitPrice: n(l.unitPrice) });
      out.set(s(l.documentNo), list);
    }
  }
  return out;
}

// Cantidad por artículo (suma de líneas) y diferencias entre dos documentos
const qtyByItem = (lines: Line[] = []) => lines.reduce((m, l) => m.set(l.no, (m.get(l.no) || 0) + l.quantity), new Map<string, number>());
// Equivalencias aceptadas: en la compra de Craze Entertainment el foilbag de GmbH ("PACKAGING - Empty Foilbag …")
// se registra como AA-00049 (Packaging/Foilbag, cantidad 1)
const FOILBAG = /foil\s*bag/i;
const FOILBAG_ITEM = 'AA-00049';
function compareLines(a: Line[] = [], b: Line[] = [], allowFoilbag = false) {
  const qa = qtyByItem(a), qb = qtyByItem(b);
  const amt = (lines: Line[], no: string) => Math.round(lines.filter(l => l.no === no).reduce((t, l) => t + l.amount, 0) * 100) / 100;
  // Unit Cost (LCY) y Unit Price de la venta del origen, media ponderada por cantidad si el artículo va en varias líneas
  const unit = (lines: Line[], no: string, k: 'unitCost' | 'unitPrice') => {
    const ls = lines.filter(l => l.no === no && l[k] !== undefined);
    const q = ls.reduce((t, l) => t + Math.abs(l.quantity), 0);
    return ls.length ? Math.round((q ? ls.reduce((t, l) => t + (l[k] || 0) * Math.abs(l.quantity), 0) / q : ls[0][k] || 0) * 10000) / 10000 : undefined;
  };
  const items = Array.from(new Set([...qa.keys(), ...qb.keys()])).sort();
  const foilbagEquivalent = allowFoilbag && qb.has(FOILBAG_ITEM) && a.some(l => FOILBAG.test(l.description) && !qb.has(l.no));
  const rows = items.map(no => {
    const description = (a.find(l => l.no === no) || b.find(l => l.no === no))?.description || '';
    const equivalent = foilbagEquivalent && (no === FOILBAG_ITEM || (FOILBAG.test(description) && !qb.has(no)));
    return { no, description, a: qa.get(no) || 0, b: qb.get(no) || 0, aAmount: amt(a, no), bAmount: amt(b, no), aUnitCost: unit(a, no, 'unitCost'), aUnitPrice: unit(a, no, 'unitPrice'), ...(equivalent ? { equivalent: `Foilbag = ${FOILBAG_ITEM}` } : {}) };
  });
  return { rows, ok: rows.every(r => r.equivalent || Math.abs(r.a - r.b) < 0.0001) };
}

export type IcRow = {
  // (líneas: equivalent = equivalencia aceptada, p. ej. foilbag = AA-00049)
  source: string; target: string; invoiceNo: string; postingDate: string; invoiceDate: string; customer: string;
  currency: string; amount: number; externalDocNo: string;
  purchase: null | { no: string; vendorInvoiceNo: string; postingDate: string; invoiceDate: string; vendor: string; currency: string; amount: number };
  lines: { no: string; description: string; a: number; b: number; aAmount: number; bAmount: number; aUnitCost?: number; aUnitPrice?: number; equivalent?: string }[];
  final: null | { no: string; customer: string; postingDate: string; currency: string; amount: number; found: boolean; lines: { no: string; description: string; a: number; b: number; aAmount: number; bAmount: number }[] };
  issues: string[];
  // Incidencias ya subsanadas con abonos y facturas nuevas (se mantienen las incidencias como comentario)
  corrected?: string[];
  // Avisos de precio (no cuentan como incidencia): venta final a 0 o por debajo de la compra, IVA distinto, vencimiento…
  priceWarnings?: Msg[];
  // Solución propuesta (no se ejecuta nada): qué hay y qué falta en el destino y los pasos, con las fechas de la factura
  // del origen
  solution?: IcSolution;
};

// Textos en inglés con {parámetros}; la página los traduce con t()
type Msg = { text: string; params?: Record<string, string | number> };
export type IcSolution = {
  dates: { postingDate: string; documentDate: string; dueDate: string };
  found: (Msg & { ok: boolean })[];
  steps: Msg[];
  blockers: Msg[];
  // Factura nueva a crear (sin pedido ni borrador): líneas propuestas
  newLines?: { type: string; no: string; description: string; quantity: number; unitCost: number; amount: number; location: string; project: string; task: string; vat: string }[];
};

export async function intercompanyReport(source: string, from: string, requestedTo: string, force = false) {
  // Caché en la base de datos: periodos que acaban hace más de 2 meses ya no cambian (30 días, sin renovarse cada hora;
  // el botón de actualizar lo fuerza); los recientes se renuevan cada hora en segundo plano. Un periodo que llega a hoy se
  // guarda como "hasta hoy", para que la misma caché sirva de un día para otro (la página abre del 1 de enero a hoy)
  const open = requestedTo >= today();
  const to = open ? today() : requestedTo;
  const old = to < shift(today(), -60);
  const maxAge = old ? 30 * 24 * HOUR : open ? HOUR : 12 * HOUR;
  return cached(`intercompany19:${source}:${from}:${open ? 'hoy' : to}`, maxAge, async () => {
    const ctx = await getBcContext(source);
    const sales = (await bcFetchAll(odataUrl(`${ctx.apiBase}/salesInvoices`, {
      $filter: `postingDate ge ${from} and postingDate le ${to}`,
      $select: 'number,externalDocumentNumber,invoiceDate,postingDate,dueDate,customerNumber,customerName,currencyCode,totalAmountExcludingTax,totalAmountIncludingTax,status',
    }), ctx.token)).filter((x: any) => s(x.status) !== 'Draft');
    const icAll = sales.map((x: any) => ({ x, target: groupCompanyOf(s(x.customerName)) })).filter(r => r.target && r.target !== source) as { x: any; target: string }[];
    // Facturas a importe 0 que luego se han abonado: se excluyen de la lista junto con su abono
    const memos = (await bcFetchAll(odataUrl(`${ctx.apiBase}/salesCreditMemos`, {
      $filter: `postingDate ge ${from} and postingDate le ${shift(to, 120)}`,
      $select: 'number,invoiceNumber,externalDocumentNumber,customerName,postingDate,totalAmountExcludingTax,status',
    }), ctx.token).catch(() => [] as any[])).filter((m: any) => s(m.status) !== 'Draft' && groupCompanyOf(s(m.customerName)));
    // Un abono se relaciona con la factura por su nº (invoiceNumber) o por el mismo External Document No. y empresa
    const creditedBy = new Map<string, any>();
    for (const m of memos) {
      const target = groupCompanyOf(s(m.customerName));
      if (s(m.invoiceNumber)) creditedBy.set(`no:${norm(m.invoiceNumber)}`, m);
      // Por External Document No. solo los abonos que no indican otra factura (los que sí, abonan esa otra factura)
      if (s(m.externalDocumentNumber) && !s(m.invoiceNumber)) creditedBy.set(`ext:${target}|${norm(m.externalDocumentNumber)}`, m);
    }
    const excluded: { invoiceNo: string; creditMemoNo: string; target: string; postingDate: string; externalDocNo: string; creditMemoAmount: number }[] = [];
    const ic = icAll.filter(r => {
      const m = Math.abs(n(r.x.totalAmountExcludingTax)) < 0.005
        ? creditedBy.get(`no:${norm(r.x.number)}`) || (s(r.x.externalDocumentNumber) ? creditedBy.get(`ext:${r.target}|${norm(r.x.externalDocumentNumber)}`) : null)
        : null;
      if (m) excluded.push({ invoiceNo: s(r.x.number), creditMemoNo: s(m.number), target: r.target, postingDate: d10(r.x.postingDate), externalDocNo: s(r.x.externalDocumentNumber), creditMemoAmount: n(m.totalAmountExcludingTax) });
      return !m;
    });
    const warnings: string[] = [];
    // Recargo intercompañía sobre el Unit Cost (el mismo ajuste que usa la página)
    const markupPct = await readSetting<number>('intercompanyMarkupPct', 10);
    const salesLines = await linesOf(ctx, 'salesInvoiceLines', ic.map(r => s(r.x.number)));

    // Drop shipment: facturas del origen al destino con el mismo External Document No. aunque sean de fuera del periodo
    // (un mismo pedido facturado por separado), con sus líneas
    const outside = new Map<string, any[]>();
    if (source === 'CRAZE') {
      const exts = Array.from(new Set(ic.filter(r => DROP_SHIP_TARGETS.includes(r.target) && s(r.x.externalDocumentNumber)).map(r => s(r.x.externalDocumentNumber))));
      const inIc = new Set(ic.map(r => s(r.x.number)));
      for (const part of chunk(exts, 15)) {
        const found = await bcFetchAll(odataUrl(`${ctx.apiBase}/salesInvoices`, {
          $filter: part.map(e => `externalDocumentNumber eq '${q(e)}'`).join(' or '),
          $select: 'number,externalDocumentNumber,postingDate,customerName,totalAmountExcludingTax,status',
        }), ctx.token).catch(() => [] as any[]);
        for (const x of found.filter((x: any) => s(x.status) !== 'Draft' && !inIc.has(s(x.number)) && groupCompanyOf(s(x.customerName)))) {
          const k = `${groupCompanyOf(s(x.customerName))}|${norm(x.externalDocumentNumber)}`;
          outside.set(k, [...(outside.get(k) || []), x]);
        }
      }
      const extraNos = Array.from(outside.values()).flat().map((x: any) => s(x.number));
      if (extraNos.length) for (const [k, v] of await linesOf(ctx, 'salesInvoiceLines', extraNos)) salesLines.set(k, v);
    }
    // Abonos de esas facturas de fuera del periodo (p. ej. la anulada en octubre de una factura de noviembre): sin ellos no
    // se sabría que la factura está anulada
    const outsideNos = Array.from(outside.values()).flat().map((x: any) => s(x.number)).filter(no => !creditedBy.has(`no:${norm(no)}`));
    for (const part of chunk(outsideNos, 15)) {
      const found = await bcFetchAll(odataUrl(`${ctx.apiBase}/salesCreditMemos`, {
        $filter: part.map(no => `invoiceNumber eq '${q(no)}'`).join(' or '),
        $select: 'number,invoiceNumber,externalDocumentNumber,customerName,postingDate,totalAmountExcludingTax,status',
      }), ctx.token).catch(() => [] as any[]);
      for (const m of found.filter((m: any) => s(m.status) !== 'Draft')) creditedBy.set(`no:${norm(m.invoiceNumber)}`, m);
    }

    // Por empresa destino: sus compras al proveedor que es la empresa origen y, en drop shipment, sus ventas finales
    // Todas las demás empresas (también sin ventas: así salen sus compras al origen sin factura de venta)
    const targets = IC_COMPANIES.map(c => c.name).filter(c => c !== source);
    const byTarget = new Map<string, {
      purchases: Map<string, any>; unmatched: any[]; purchLines: Map<string, Line[]>; finals: Map<string, any>; finalLines: Map<string, Line[]>;
      drafts: Map<string, string>; purchMemos: Map<string, any[]>;
      finalGroups: Map<string, any[]>; finalMemos: Map<string, any[]>; finalMemoLines: Map<string, Line[]>;
    }>();
    await Promise.all(targets.map(async t => {
      try {
        const tctx = await getBcContext(t);
        const allPurch = (await bcFetchAll(odataUrl(`${tctx.apiBase}/purchaseInvoices`, {
          $filter: `postingDate ge ${shift(from, -45)} and postingDate le ${shift(to, 90)}`,
          $select: 'number,vendorInvoiceNumber,invoiceDate,postingDate,vendorNumber,vendorName,currencyCode,totalAmountExcludingTax,status',
        }), tctx.token)).filter((p: any) => groupCompanyOf(s(p.vendorName)) === source);
        const mine = ic.filter(r => r.target === t);
        // Compras registradas fuera de la ventana (p. ej. meses antes que la venta): se buscan por Vendor Invoice No.
        const inWindow = new Set(allPurch.map((p: any) => norm(p.vendorInvoiceNumber)));
        const outsideOfT = Array.from(outside.entries()).filter(([k]) => k.startsWith(`${t}|`)).flatMap(([, v]) => v.map((x: any) => s(x.number)));
        for (const part of chunk([...mine.map(r => s(r.x.number)), ...outsideOfT].filter(no => !inWindow.has(norm(no))), 15)) {
          const found = await bcFetchAll(odataUrl(`${tctx.apiBase}/purchaseInvoices`, {
            $filter: part.map(no => `vendorInvoiceNumber eq '${q(no)}'`).join(' or '),
            $select: 'number,vendorInvoiceNumber,invoiceDate,postingDate,vendorNumber,vendorName,currencyCode,totalAmountExcludingTax,status',
          }), tctx.token).catch(() => [] as any[]);
          allPurch.push(...found.filter((p: any) => groupCompanyOf(s(p.vendorName)) === source));
        }
        const purch = allPurch.filter((p: any) => s(p.status) !== 'Draft');
        const earliest = (docs: any[], d: string) => docs.reduce((m: string, x: any) => (d10(x.postingDate) && d10(x.postingDate) < m ? d10(x.postingDate) : m), d);
        // Compras en borrador (sin registrar) por Vendor Invoice No.
        const drafts = new Map<string, string>(allPurch.filter((p: any) => s(p.status) === 'Draft').map((p: any) => [norm(p.vendorInvoiceNumber), s(p.number)]));
        // Abonos de compra al origen, por la factura de compra que abonan
        const purchMemos = new Map<string, any[]>();
        for (const m of (await bcFetchAll(odataUrl(`${tctx.apiBase}/purchaseCreditMemos`, {
          $filter: `postingDate ge ${earliest(purch, shift(from, -45))} and postingDate le ${shift(to, 120)}`,
          $select: 'number,invoiceNumber,vendorName,postingDate,totalAmountExcludingTax,status',
        }), tctx.token).catch(() => [] as any[])).filter((m: any) => s(m.status) !== 'Draft' && s(m.invoiceNumber) && groupCompanyOf(s(m.vendorName)) === source)) {
          purchMemos.set(s(m.invoiceNumber), [...(purchMemos.get(s(m.invoiceNumber)) || []), m]);
        }
        const purchases = new Map(purch.map((p: any) => [norm(p.vendorInvoiceNumber), p]));
        const matchedNos = mine.map(r => purchases.get(norm(r.x.number))?.number).filter(Boolean) as string[];
        const salesNos = new Set(mine.map(r => norm(r.x.number)));
        // Compras al origen dentro del periodo sin factura de venta del origen en el periodo
        const unmatched = purch.filter((p: any) => d10(p.postingDate) >= from && d10(p.postingDate) <= to && !salesNos.has(norm(p.vendorInvoiceNumber)));
        // Drop shipment: la venta final se busca por nº de factura o por su External Document No. (= el de GmbH)
        const finals = new Map<string, any>();
        // Todas las ventas finales de cada External Document No. (repartidas o sustituidas) y sus abonos
        const finalGroups = new Map<string, any[]>();
        const finalMemos = new Map<string, any[]>();
        let finalMemoLines = new Map<string, Line[]>();
        if (DROP_SHIP_TARGETS.includes(t) && source === 'CRAZE' && mine.length) {
          const tSales = (await bcFetchAll(odataUrl(`${tctx.apiBase}/salesInvoices`, {
            $filter: `postingDate ge ${shift(from, -45)} and postingDate le ${shift(to, 90)}`,
            $select: 'number,externalDocumentNumber,postingDate,customerName,currencyCode,totalAmountExcludingTax,status',
          }), tctx.token)).filter((r: any) => s(r.status) !== 'Draft' && !groupCompanyOf(s(r.customerName)));
          // Ventas finales registradas fuera de la ventana: se buscan por nº o External Document No.
          const known = new Set(tSales.flatMap((r: any) => [norm(r.number), norm(r.externalDocumentNumber)]).filter(Boolean));
          const missing = Array.from(new Set(mine.map(r => s(r.x.externalDocumentNumber)).filter(e => e && !known.has(norm(e)))));
          // (BC no admite «or» entre campos distintos: una consulta por campo)
          for (const [field, part] of chunk(missing, 15).flatMap(p => [['externalDocumentNumber', p], ['number', p]] as const)) {
            const found = await bcFetchAll(odataUrl(`${tctx.apiBase}/salesInvoices`, {
              $filter: part.map(e => `${field} eq '${q(e)}'`).join(' or '),
              $select: 'number,externalDocumentNumber,postingDate,customerName,currencyCode,totalAmountExcludingTax,status',
            }), tctx.token).catch(() => [] as any[]);
            tSales.push(...found.filter((r: any) => s(r.status) !== 'Draft' && !groupCompanyOf(s(r.customerName)) && !tSales.some((x: any) => s(x.number) === s(r.number))));
          }
          const byNo = new Map(tSales.map((r: any) => [norm(r.number), r]));
          const byExt = new Map<string, any>();
          for (const r of tSales) if (norm(r.externalDocumentNumber) && !byExt.has(norm(r.externalDocumentNumber))) byExt.set(norm(r.externalDocumentNumber), r);
          for (const r of mine) {
            const ext = norm(r.x.externalDocumentNumber);
            const f = ext ? byNo.get(ext) || byExt.get(ext) : null;
            if (f) finals.set(norm(r.x.number), f);
            if (ext && !finalGroups.has(ext)) finalGroups.set(ext, tSales.filter((x: any) => norm(x.number) === ext || norm(x.externalDocumentNumber) === ext));
          }
          const groupNos = new Set(Array.from(finalGroups.values()).flat().map((x: any) => s(x.number)));
          if (groupNos.size) {
            for (const m of (await bcFetchAll(odataUrl(`${tctx.apiBase}/salesCreditMemos`, {
              $filter: `postingDate ge ${earliest(tSales, shift(from, -45))} and postingDate le ${shift(to, 120)}`,
              $select: 'number,invoiceNumber,customerName,postingDate,totalAmountExcludingTax,status',
            }), tctx.token).catch(() => [] as any[])).filter((m: any) => s(m.status) !== 'Draft' && groupNos.has(s(m.invoiceNumber)))) {
              finalMemos.set(s(m.invoiceNumber), [...(finalMemos.get(s(m.invoiceNumber)) || []), m]);
            }
            if (finalMemos.size) finalMemoLines = await linesOf(tctx, 'salesCrMemoLines', Array.from(finalMemos.values()).flat().map((m: any) => s(m.number)));
          }
        }
        const finalDocs = new Set([...Array.from(finals.values()), ...Array.from(finalGroups.values()).flat()].map((f: any) => s(f.number)));
        const [purchLines, finalLines] = await Promise.all([
          linesOf(tctx, 'purchInvLines', matchedNos),
          finalDocs.size ? linesOf(tctx, 'salesInvoiceLines', Array.from(finalDocs)) : Promise.resolve(new Map<string, Line[]>()),
        ]);
        byTarget.set(t, { purchases, unmatched, purchLines, finals, finalLines, drafts, purchMemos, finalGroups, finalMemos, finalMemoLines });
      } catch (e: any) {
        warnings.push(`${t}: ${String(e.message).substring(0, 200)}`);
      }
    }));

    // Facturas del origen anuladas con un abono por el importe completo, y la factura que las sustituye (mismo destino y
    // External Document No.)
    const cancelledBy = new Map<string, any>();
    for (const x of [...ic.map(r => r.x), ...Array.from(outside.values()).flat()]) {
      const m = creditedBy.get(`no:${norm(x.number)}`);
      if (m && Math.abs(n(m.totalAmountExcludingTax) - n(x.totalAmountExcludingTax)) < 0.05) cancelledBy.set(s(x.number), m);
    }
    const replacementOf = (no: string, target: string, ext: string) => ext
      ? ic.find(r => r.target === target && s(r.x.number) !== no && !cancelledBy.has(s(r.x.number)) && norm(r.x.externalDocumentNumber) === norm(ext))
      : undefined;
    const fmtA = (v: number) => v.toFixed(2);
    // Suma de líneas (cantidad por artículo) de varios documentos, restando los abonos
    const netLines = (plus: (Line[] | undefined)[], minus: (Line[] | undefined)[] = []) =>
      [...plus.flatMap(l => l || []), ...minus.flatMap(l => (l || []).map(x => ({ ...x, quantity: -x.quantity, amount: -x.amount })))];

    const takenFinals = new Set<string>();
    const rows: IcRow[] = ic.map(({ x, target }) => {
      const tg = byTarget.get(target);
      const no = s(x.number);
      const currency = s(x.currencyCode) || lcyOf(source);
      const amount = n(x.totalAmountExcludingTax);
      const issues: string[] = [];
      const corrected: string[] = [];
      const cancel = cancelledBy.get(no);
      const replacement = cancel ? replacementOf(no, target, s(x.externalDocumentNumber)) : undefined;
      if (cancel) corrected.push(`Cancelled with credit memo ${s(cancel.number)}${replacement ? ` and replaced by ${s(replacement.x.number)} (${fmtA(n(replacement.x.totalAmountExcludingTax))})` : ''}`);
      const p = tg?.purchases.get(norm(no));
      let purchase: IcRow['purchase'] = null;
      // Sin compra: solo la venta (con su coste, precio y recargo)
      let lines: IcRow['lines'] = compareLines(salesLines.get(no), []).rows;
      if (!tg) issues.push(`Could not read ${target}`);
      else if (!p) {
        const draft = tg.drafts.get(norm(no));
        issues.push(`No purchase invoice in ${target} with Vendor Invoice No. ${no}${draft ? ` (it is a draft, not posted: ${draft})` : ''}`);
        // Factura que sustituye a otra anulada: la compra puede estar registrada con el nº de la anulada y este importe
        const isOld = (o: any) => cancelledBy.has(s(o.number)) && s(o.number) !== no && norm(o.externalDocumentNumber) === norm(x.externalDocumentNumber) && !!norm(x.externalDocumentNumber);
        const oldX = ic.find(r => r.target === target && isOld(r.x))?.x || (outside.get(`${target}|${norm(x.externalDocumentNumber)}`) || []).find(isOld);
        const old = oldX ? { x: oldX } : undefined;
        const op = old && tg.purchases.get(norm(old.x.number));
        if (old && op && Math.abs(n(op.totalAmountExcludingTax) - amount) < 0.05 && !tg.purchMemos.has(s(op.number))) {
          corrected.push(`Replaces ${s(old.x.number)} (cancelled with ${s(cancelledBy.get(s(old.x.number)).number)}); the purchase is posted under the cancelled invoice number: ${s(op.number)} for ${fmtA(n(op.totalAmountExcludingTax))}${draft ? `. Careful: do not post the draft ${draft}, it would be duplicated` : ''}`);
        }
      } else {
        purchase = {
          no: s(p.number), vendorInvoiceNo: s(p.vendorInvoiceNumber), postingDate: d10(p.postingDate), invoiceDate: d10(p.invoiceDate),
          vendor: s(p.vendorName), currency: s(p.currencyCode) || lcyOf(target), amount: n(p.totalAmountExcludingTax),
        };
        // Un punto final de más (factura corregida al introducirla) se da por bueno
        if (purchase.vendorInvoiceNo.replace(/\.+$/, '') !== no) issues.push(`Vendor Invoice No. written differently (${purchase.vendorInvoiceNo})`);
        if (Math.abs(purchase.amount - amount) > 0.05) {
          issues.push(`Different amount (${amount.toFixed(2)} vs ${purchase.amount.toFixed(2)})`);
          // Compra abonada en el destino
          const pm = tg.purchMemos.get(purchase.no) || [];
          if (pm.length) corrected.push(`Purchase credited with ${pm.map((m: any) => `${s(m.number)} (${fmtA(n(m.totalAmountExcludingTax))})`).join(', ')}`);
        }
        if (purchase.currency !== currency) issues.push(`Different currency (${currency} vs ${purchase.currency})`);
        if (purchase.invoiceDate !== d10(x.invoiceDate)) issues.push(`Different date (${d10(x.invoiceDate)} vs ${purchase.invoiceDate})`);
        const cmp = compareLines(salesLines.get(no), tg.purchLines.get(purchase.no), target === 'Craze Entertainment');
        lines = cmp.rows;
        if (!cmp.ok) issues.push('Items or quantities differ in the purchase');
        // Mismas unidades a otro precio, aunque el total de la factura cuadre
        const other = purchase.currency === currency ? cmp.rows.filter(l => !l.equivalent && l.a && Math.abs(l.a - l.b) < 0.0001 && Math.abs(l.aAmount - l.bAmount) > 0.05) : [];
        if (other.length) issues.push(`Different purchase price (${other.map(l => `${l.no}: ${price(l.aAmount / l.a)} vs ${price(l.bAmount / l.b)}`).join(', ')})`);
      }
      // Precio de venta = Unit Cost × (1 + recargo), con la misma tolerancia que la tabla de la página; sin servicios (SE-, AA-)
      const wrong = currency === lcyOf(source) && !cancel ? lines.filter(l => !/^(SE|AA)-/.test(l.no) && (l.aUnitCost || 0) > 0 && l.aUnitPrice !== undefined && Math.abs(l.aUnitPrice - l.aUnitCost! * (1 + markupPct / 100)) > Math.max(0.01, l.aUnitCost! * (1 + markupPct / 100) * 0.005)) : [];
      if (wrong.length) issues.push(`Sales price is not Unit Cost + markup (${markupPct} %; ${wrong.map(l => `${l.no}: ${price(l.aUnitPrice!)}, expected ${price(l.aUnitCost! * (1 + markupPct / 100))}`).join(', ')})`);
      const priceWarnings: Msg[] = [];
      let final: IcRow['final'] = null;
      if (source === 'CRAZE' && DROP_SHIP_TARGETS.includes(target) && tg) {
        const ext = s(x.externalDocumentNumber);
        let f = tg.finals.get(norm(no));
        let cmp = compareLines(salesLines.get(no), f ? tg.finalLines.get(s(f.number)) : []);
        // Pedido repartido en varias ventas finales con el mismo External Document No. (CRZ-SI26-04453: CGA-SI26-00353 y
        // 00354): la suya es la que coincide en artículos y cantidades, no la primera. Cada una se asigna a una sola
        // factura y las abonadas no cuentan
        if (f && !cmp.ok && !cancel) {
          for (const g of tg.finalGroups.get(norm(ext)) || []) {
            const key = `${target}|${s(g.number)}`;
            if (s(g.number) === s(f.number) || takenFinals.has(key) || tg.finalMemos.has(s(g.number))) continue;
            const c = compareLines(salesLines.get(no), tg.finalLines.get(s(g.number)));
            if (c.ok) { takenFinals.add(key); f = g; cmp = c; break; }
          }
        }
        if (!ext) issues.push('No External Document No. (final invoice of the drop shipment)');
        else if (!f) issues.push(`No final sales invoice in ${target} with no. or External Document No. ${ext}`);
        final = {
          no: f ? s(f.number) : ext, customer: s(f?.customerName), postingDate: d10(f?.postingDate), currency: s(f?.currencyCode) || lcyOf(target),
          amount: n(f?.totalAmountExcludingTax), found: !!f, lines: cmp.rows,
        };
        // Venta final registrada a 0 o por debajo de la compra (solo con la misma divisa)
        if (f && cmp.ok && final.currency === currency) {
          const low = cmp.rows.filter(l => l.b && l.bAmount < l.aAmount - 0.05);
          if (low.length) priceWarnings.push({ text: 'Final sale {doc} is below the purchase price: {items}', params: { doc: final.no, items: low.map(l => `${l.no} (${price(l.bAmount / l.b)} < ${price(l.aAmount / l.a)})`).join(', ') } });
        }
        if (f && !cmp.ok) {
          issues.push('Items or quantities differ in the final sale');
          // Corregido con abonos y facturas nuevas: todas las facturas del origen al destino con ese External Document No.
          // frente a todas las ventas finales con ese nº (menos sus abonos) cuadran en artículos y cantidades
          const group = tg.finalGroups.get(norm(ext)) || [];
          const memos = group.flatMap((g: any) => tg.finalMemos.get(s(g.number)) || []);
          const mineAll = [
            ...ic.filter(r => r.target === target && !cancelledBy.has(s(r.x.number)) && norm(r.x.externalDocumentNumber) === norm(ext)).map(r => r.x),
            ...(outside.get(`${target}|${norm(ext)}`) || []).filter((x: any) => !creditedBy.has(`no:${norm(x.number)}`)),
          ];
          if (group.length > 1 || memos.length || mineAll.length > 1) {
            const net = compareLines(
              netLines(mineAll.map((x: any) => salesLines.get(s(x.number)))),
              netLines(group.map((g: any) => tg.finalLines.get(s(g.number))), memos.map((m: any) => tg.finalMemoLines.get(s(m.number)))),
            );
            const others = mineAll.filter((x: any) => s(x.number) !== no).map((x: any) => s(x.number));
            if (!net.ok) {
              // Facturado por separado pero aún con diferencias: qué artículos no cuadran en el conjunto
              const diff = net.rows.filter(d => Math.abs(d.a - d.b) > 0.0001).map(d => `${d.no} ${d.description} (${source}: ${d.a}, final: ${d.b})`);
              issues[issues.length - 1] = `Items or quantities differ in the final sale: with all invoices for ${ext} (${[no, ...others].join(', ')} from ${source}; ${group.map((g: any) => s(g.number)).join(', ') || '–'}${memos.length ? ` less ${memos.map((m: any) => s(m.number)).join(', ')}` : ''} in ${target}) it does not match: ${diff.join(' · ')}`;
            }
            if (net.ok) {
              corrected.push(`Final sale ${ext} corrected: ${group.map((g: any) => `${s(g.number)} (${fmtA(n(g.totalAmountExcludingTax))})`).join(', ')}${memos.length ? ` less the credit memos ${memos.map((m: any) => `${s(m.number)} (${fmtA(n(m.totalAmountExcludingTax))})`).join(', ')}` : ''}${others.length ? `, together with ${others.join(', ')} from ${source}` : ''}: items and quantities match`);
            }
          }
        }
      }
      return {
        source, target, invoiceNo: no, postingDate: d10(x.postingDate), invoiceDate: d10(x.invoiceDate), customer: s(x.customerName),
        currency, amount, externalDocNo: s(x.externalDocumentNumber), purchase, lines, final, issues, ...(priceWarnings.length ? { priceWarnings } : {}),
        // Subsanada solo si cada incidencia tiene su corrección (anulada: todas)
        ...(corrected.length && (cancel || corrected.length >= issues.length) ? { corrected } : {}),
      };
    });

    // Solución propuesta para las facturas sin compra o sin venta final en el destino
    const grossOf = new Map(ic.map(r => [s(r.x.number), n(r.x.totalAmountIncludingTax)]));
    const dueOf = new Map(ic.map(r => [s(r.x.number), d10(r.x.dueDate)]));
    const needs = rows.filter(r => r.issues.length && !r.corrected && byTarget.has(r.target) && (!r.purchase || (r.final && !r.final.found)));
    await Promise.all(Array.from(new Set(needs.map(r => r.target))).map(async t => {
      try {
        await proposeSolutions(source, t, needs.filter(r => r.target === t), byTarget.get(t)!.purchases, salesLines, dueOf, grossOf);
      } catch (e: any) {
        warnings.push(`${t}: proposed solutions could not be computed: ${String(e.message).substring(0, 200)}`);
      }
    }));

    // Compras al origen en otras empresas sin factura de venta del origen en el periodo
    const orphanPurchases = Array.from(byTarget.entries()).flatMap(([t, tg]) => tg.unmatched.map((p: any) => ({
      target: t, no: s(p.number), vendorInvoiceNo: s(p.vendorInvoiceNumber), postingDate: d10(p.postingDate), invoiceDate: d10(p.invoiceDate),
      vendor: s(p.vendorName), currency: s(p.currencyCode) || lcyOf(t), amount: n(p.totalAmountExcludingTax),
    })));
    return { source, from, to, rows, orphanPurchases, excludedCredited: excluded, warnings };
  }, force, old ? { refreshAfterMs: maxAge } : {});
}

// ---------------------------------------------------------------------------------------------------------------------
// Solución propuesta: busca en la empresa destino los pedidos de compra abiertos al origen (mismos artículos y
// cantidades pendientes de facturar), los pedidos de venta con el External Document No. (drop shipment), los borradores
// de factura de compra (creados por la bandeja IC) y de venta, y propone los pasos. Todas las fechas = las de la factura
// del origen. No ejecuta nada.
const r2 = (v: number) => Math.round(v * 100) / 100;
const fmt2 = (v: number) => v.toFixed(2);
// Precio unitario: de 2 a 4 decimales
const price = (v: number) => v.toFixed(4).replace(/(\.\d\d\d*?)0+$/, '$1');
// Revistas de Craze Entertainment: título del External Document No. ("GALUPY 01/27") → proyecto 05995_2701
const MAGAZINES: [RegExp, string][] = [[/galupy\s*special/i, '05994'], [/galupy/i, '05995'], [/inkee/i, '05993']];
function magazineProject(ext: string) {
  const m = ext.match(/(\d{1,2})\s*\/\s*(\d{2}|\d{4})\b/);
  const code = MAGAZINES.find(([re]) => re.test(ext))?.[1];
  if (!m || !code) return '';
  return `${code}_${m[2].slice(-2)}${m[1].padStart(2, '0')}`;
}

async function proposeSolutions(source: string, target: string, rows: IcRow[], purchases: Map<string, any>, salesLines: Map<string, Line[]>, dueOf: Map<string, string>, grossOf: Map<string, number>) {
  const tctx = await getBcContext(target);
  const get = (url: string) => bcFetchAll(url, tctx.token).catch(() => [] as any[]);
  const minDate = rows.reduce((m, r) => (r.postingDate < m ? r.postingDate : m), today());
  const dropShip = source === 'CRAZE' && DROP_SHIP_TARGETS.includes(target);
  const fromSource = (name: any) => groupCompanyOf(s(name)) === source;

  // Pedidos de compra abiertos al origen y sus líneas
  const poHeads = (await get(odataUrl(`${tctx.customApiBase}/purchaseHeaders`, {
    $filter: `documentType eq 'Order' and orderDate ge ${shift(minDate, -180)}`,
    $select: 'no,buyFromVendorNo,buyFromVendorName,vendorInvoiceNo,orderDate,status,icStatus,amount,amountIncludingVAT,currencyCode,currencyFactor',
  }))).filter((h: any) => fromSource(h.buyFromVendorName));
  const poLines = new Map<string, any[]>();
  for (const part of chunk(poHeads.map((h: any) => s(h.no)), 20)) {
    for (const l of await get(odataUrl(`${tctx.customApiBase}/purchaseLines`, {
      $filter: `documentType eq 'Order' and (${part.map(no => `documentNo eq '${q(no)}'`).join(' or ')})`,
      $select: 'documentNo,type,no,description,quantity,directUnitCost,lineAmount,quantityReceived,quantityInvoiced,dropShipment,salesOrderNo,locationCode',
    }))) if (s(l.no) && n(l.quantity)) poLines.set(s(l.documentNo), [...(poLines.get(s(l.documentNo)) || []), l]);
  }
  // Borradores de factura de compra con el nº de la factura del origen (bandeja IC) y sus líneas
  const draftPI = new Map<string, any[]>();
  for (const part of chunk(rows.filter(r => !r.purchase).map(r => r.invoiceNo), 15)) {
    const found = await get(odataUrl(`${tctx.customApiBase}/purchaseHeaders`, {
      $filter: `documentType eq 'Invoice' and (${part.flatMap(no => [`vendorInvoiceNo eq '${q(no)}'`, `vendorInvoiceNo eq '${q(no)}.'`]).join(' or ')})`,
      $select: 'no,vendorInvoiceNo,postingNo,icStatus,amount,amountIncludingVAT,currencyCode,currencyFactor,buyFromVendorName,buyFromVendorNo',
    }));
    for (const h of found.filter((h: any) => fromSource(h.buyFromVendorName))) draftPI.set(norm(h.vendorInvoiceNo), [...(draftPI.get(norm(h.vendorInvoiceNo)) || []), h]);
  }
  const draftLines = new Map<string, any[]>();
  for (const part of chunk(Array.from(draftPI.values()).flat().map((h: any) => s(h.no)), 20)) {
    for (const l of await get(odataUrl(`${tctx.customApiBase}/purchaseLines`, {
      $filter: `documentType eq 'Invoice' and (${part.map(no => `documentNo eq '${q(no)}'`).join(' or ')})`,
      $select: 'documentNo,type,no,description,quantity,directUnitCost,lineAmount',
    }))) if (s(l.no) && n(l.quantity)) draftLines.set(s(l.documentNo), [...(draftLines.get(s(l.documentNo)) || []), l]);
  }
  // Drop shipment: pedidos de venta y borradores de factura de venta con el External Document No.
  const soByExt = new Map<string, any[]>(), siDrafts = new Map<string, any[]>();
  if (dropShip) {
    const exts = Array.from(new Set(rows.map(r => r.externalDocNo).filter(Boolean)));
    for (const part of chunk(exts, 10)) {
      const filter = part.map(e => `externalDocumentNumber eq '${q(e)}'`).join(' or ');
      const [sos, sis] = await Promise.all([
        get(odataUrl(`${tctx.apiBase}/salesOrders`, { $filter: filter, $expand: 'salesOrderLines' })),
        get(odataUrl(`${tctx.apiBase}/salesInvoices`, { $filter: filter, $select: 'number,externalDocumentNumber,customerName,totalAmountExcludingTax,status' })),
      ]);
      for (const so of sos) soByExt.set(norm(so.externalDocumentNumber), [...(soByExt.get(norm(so.externalDocumentNumber)) || []), so]);
      for (const si of sis.filter((x: any) => s(x.status) === 'Draft')) siDrafts.set(norm(si.externalDocumentNumber), [...(siDrafts.get(norm(si.externalDocumentNumber)) || []), si]);
    }
  }
  // Pedidos de venta enlazados por las líneas de drop shipment del pedido de compra (si no llevan el External Document No.)
  const soByNo = new Map<string, any>();
  const linked = Array.from(new Set(Array.from(poLines.values()).flat().map((l: any) => s(l.salesOrderNo)).filter(Boolean)));
  if (dropShip) for (const part of chunk(linked, 15)) {
    for (const so of await get(odataUrl(`${tctx.apiBase}/salesOrders`, { $filter: part.map(no => `number eq '${q(no)}'`).join(' or '), $expand: 'salesOrderLines' }))) soByNo.set(s(so.number), so);
  }

  // Entertainment: compras anteriores al origen como modelo (factura directa, sin pedido)
  const entertainment = target === 'Craze Entertainment';
  let history: { doc: string; lines: any[] } | null = null;
  const existingProjects = new Set<string>();
  const projectTasks = new Map<string, { no: string; description: string }[]>();
  const vendorNo = s(Array.from(purchases.values()).find((p: any) => s(p.vendorNumber))?.vendorNumber) || s(poHeads[0]?.buyFromVendorNo);
  if (entertainment) {
    const last = Array.from(purchases.values()).sort((a: any, b: any) => s(b.postingDate).localeCompare(s(a.postingDate))).slice(0, 6).map((p: any) => s(p.number));
    if (last.length) {
      const lines = await get(odataUrl(`${tctx.customApiBase}/purchInvLines`, {
        $filter: last.map(no => `documentNo eq '${q(no)}'`).join(' or '),
        $select: 'documentNo,type,no,description,quantity,directUnitCost,locationCode,jobNo,jobTaskNo,vatProdPostingGroup',
      }));
      const doc = last.find(no => lines.some((l: any) => s(l.documentNo) === no && s(l.jobNo)));
      if (doc) history = { doc, lines: lines.filter((l: any) => last.indexOf(s(l.documentNo)) >= 0).sort((a: any, b: any) => last.indexOf(s(a.documentNo)) - last.indexOf(s(b.documentNo))) };
    }
    const projects = Array.from(new Set(rows.map(r => magazineProject(r.externalDocNo)).filter(Boolean)));
    if (projects.length) for (const p of await get(odataUrl(`${tctx.odataCompanyBase}/Project_Card_CRZ`, { $filter: projects.map(p => `No eq '${q(p)}'`).join(' or '), $select: 'No' }))) existingProjects.add(s(p.No));
    // Tareas de los proyectos (Gadget / Foilbag por su descripción: el modelo puede llevar otra tarea por excepción)
    if (existingProjects.size) for (const tk of await get(odataUrl(`${tctx.customApiBase}/jobTasks`, { $filter: Array.from(existingProjects).map(p => `jobNo eq '${q(p)}'`).join(' or '), $select: 'jobNo,jobTaskNo,description' }))) {
      projectTasks.set(s(tk.jobNo), [...(projectTasks.get(s(tk.jobNo)) || []), { no: s(tk.jobTaskNo), description: s(tk.description) }]);
    }
  }
  const taskOf = (project: string, re: RegExp, fallback: string) => projectTasks.get(project)?.find(tk => re.test(tk.description))?.no || fallback;

  // Cantidad y importe por artículo de unas líneas
  const byItem = (lines: { no: string; qty: number; amount: number }[]) => lines.reduce((m, l) => {
    const c = m.get(l.no) || { qty: 0, amount: 0 };
    return m.set(l.no, { qty: c.qty + l.qty, amount: c.amount + l.amount });
  }, new Map<string, { qty: number; amount: number }>());
  // Diferencias de artículos / cantidades / importes (al céntimo) frente a la factura del origen
  const diff = (src: Map<string, { qty: number; amount: number }>, other: Map<string, { qty: number; amount: number }>, amounts: boolean) => {
    const out: string[] = [];
    for (const no of Array.from(new Set([...src.keys(), ...other.keys()])).sort()) {
      const a = src.get(no), b = other.get(no);
      if (Math.abs((a?.qty || 0) - (b?.qty || 0)) > 0.0001) out.push(`${no}: ${a?.qty || 0} vs ${b?.qty || 0}`);
      else if (amounts && Math.abs(r2(a?.amount || 0) - r2(b?.amount || 0)) > 0.005) out.push(`${no}: ${price((a?.amount || 0) / (a?.qty || 1))} vs ${price((b?.amount || 0) / (b?.qty || 1))} per unit`);
    }
    return out;
  };

  for (const r of rows) {
    const src = salesLines.get(r.invoiceNo) || [];
    const srcItems = byItem(src.map(l => ({ no: l.no, qty: l.quantity, amount: l.amount })));
    const dates = { postingDate: r.postingDate, documentDate: r.invoiceDate, dueDate: dueOf.get(r.invoiceNo) || '' };
    const sol: IcSolution = { dates, found: [], steps: [], blockers: [] };
    const D = { posting: dates.postingDate, doc: dates.documentDate, due: dates.dueDate || '–' };
    const step = (text: string, params: Record<string, string | number> = {}) => sol.steps.push({ text, params });
    const found = (ok: boolean, text: string, params: Record<string, string | number> = {}) => sol.found.push({ ok, text, params });
    const block = (text: string, params: Record<string, string | number> = {}) => sol.blockers.push({ text, params });
    const total = fmt2(r2(r.amount));

    // Pedido de compra: primero el que ya lleva el nº de la factura; si no, uno con exactamente lo pendiente de facturar
    let po: any = null, poDiff: string[] = [];
    if (!r.purchase) {
      const ranked = poHeads.map((h: any) => {
        const lines = poLines.get(s(h.no)) || [];
        const open = byItem(lines.map((l: any) => {
          const qty = n(l.quantity) - n(l.quantityInvoiced);
          return { no: s(l.no), qty, amount: n(l.quantity) ? n(l.lineAmount) * qty / n(l.quantity) : 0 };
        }).filter(l => l.qty > 0));
        const d = diff(srcItems, open, true);
        const qtyOk = !diff(srcItems, open, false).length;
        const same = norm(h.vendorInvoiceNo) === norm(r.invoiceNo);
        const overlap = Array.from(srcItems.keys()).filter(k => open.has(k)).length;
        return { h, lines, d, score: (same ? 100 : 0) + (qtyOk ? 50 : 0) + (d.length ? 0 : 10) + overlap };
      }).filter(x => x.score >= 50 || (x.score > 0 && norm(x.h.vendorInvoiceNo) === norm(r.invoiceNo)))
        .sort((a, b) => b.score - a.score);
      if (ranked.length) { po = ranked[0].h; poDiff = ranked[0].d; }
      if (ranked.length > 1 && ranked[1].score === ranked[0].score) block('Several purchase orders fit ({orders}): check which one belongs to {no}', { orders: ranked.filter(x => x.score === ranked[0].score).map(x => s(x.h.no)).join(', '), no: r.invoiceNo });
    }
    const poL = po ? poLines.get(s(po.no)) || [] : [];
    const poDrop = poL.some((l: any) => l.dropShipment === true);
    // Lo que falta por recepcionar del pedido: sin recepción no se puede facturar ni la venta (drop shipment) ni la compra
    const poQty = poL.reduce((a: number, l: any) => a + n(l.quantity), 0);
    const poReceived = poL.reduce((a: number, l: any) => a + n(l.quantityReceived), 0);
    const toReceive = poL.some((l: any) => n(l.quantity) - n(l.quantityReceived) > 0.0001);
    // Pedido de venta (drop shipment)
    let so: any = null;
    if (dropShip && !(r.final?.found)) {
      const byExt = soByExt.get(norm(r.externalDocNo)) || [];
      const linkedNo = poL.map((l: any) => s(l.salesOrderNo)).find(Boolean);
      so = (linkedNo && (byExt.find((x: any) => s(x.number) === linkedNo) || soByNo.get(linkedNo))) || byExt[0] || null;
    }

    // 1) Compra
    if (!r.purchase) {
      const drafts = draftPI.get(norm(r.invoiceNo)) || [];
      if (po) {
        found(!poDiff.length, poDiff.length ? 'Purchase order {po} ({vendor}) differs from {no}: {diff}' : 'Purchase order {po} ({vendor}): same items, quantities and amounts as {no} ({amount})', { po: s(po.no), vendor: s(po.buyFromVendorName), no: r.invoiceNo, diff: poDiff.join(' · '), amount: total });
        if (poDiff.length) block('Purchase order {po} must have exactly the items, quantities and prices of {no} before invoicing it', { po: s(po.no), no: r.invoiceNo });
        found(!toReceive, !toReceive ? 'Purchase order {po} is fully received' : poReceived ? 'Purchase order {po} is only partly received ({got} of {qty} units): post the receipt first' : 'Nothing has been received in purchase order {po} (0 of {qty} units): post the receipt first', { po: s(po.no), got: poReceived, qty: poQty });
        const vin = s(po.vendorInvoiceNo);
        step(vin === r.invoiceNo ? 'In {po}: Posting Date {posting}, Document Date {doc}, Due Date {due} (Vendor Invoice No. {no} already set)' : 'In {po}: Vendor Invoice No. {no}, Posting Date {posting}, Document Date {doc}, Due Date {due}', { po: s(po.no), no: r.invoiceNo, ...D });
        if (toReceive) step('Post the receipt of {po} (Post > Receive): Posting Date {posting}', { po: s(po.no), ...D });
        if (vin && vin !== r.invoiceNo) block('{po} already has Vendor Invoice No. {vin}: check it is not for another invoice', { po: s(po.no), vin });
      }
      for (const d of drafts) {
        const dl = byItem((draftLines.get(s(d.no)) || []).map((l: any) => ({ no: s(l.no), qty: n(l.quantity), amount: n(l.lineAmount) })));
        const dd = diff(srcItems, dl, true);
        if (po) found(true, 'Draft purchase invoice {draft} (IC inbox): not needed, {po} is invoiced instead', { draft: s(d.no), po: s(po.no) });
        else found(!dd.length, dd.length ? 'Draft purchase invoice {draft} (IC inbox) differs from {no}: {diff}' : 'Draft purchase invoice {draft} (IC inbox) with the same items and amounts as {no}', { draft: s(d.no), no: r.invoiceNo, diff: dd.join(' · ') });
      }
      if (!po && drafts.length) {
        // Sin pedido: se registra el borrador que cuadra
        const ok = drafts.find((d: any) => !diff(srcItems, byItem((draftLines.get(s(d.no)) || []).map((l: any) => ({ no: s(l.no), qty: n(l.quantity), amount: n(l.lineAmount) }))), true).length);
        if (ok) {
          step('In draft {draft}: Vendor Invoice No. {no}, Posting Date {posting}, Document Date {doc}, Due Date {due}', { draft: s(ok.no), no: r.invoiceNo, ...D });
          step('Attach the printed PDF of {no} to {draft}', { draft: s(ok.no), no: r.invoiceNo });
          step('Post {draft}', { draft: s(ok.no) });
        } else block('No draft matches {no}: correct the lines of {drafts} to the items, quantities and prices of {no}', { drafts: drafts.map((d: any) => s(d.no)).join(', '), no: r.invoiceNo });
      }
      if (!po && !drafts.length) {
        found(false, 'No purchase order or draft purchase invoice from {source} in {target} for {no}', { source, target, no: r.invoiceNo });
        if (entertainment) {
          // Factura directa como las anteriores: artículo en SEVEROTISK con el proyecto de la revista; foilbag como AA-00049
          const proj = magazineProject(r.externalDocNo);
          const gadget = history?.lines.find((l: any) => s(l.type) === 'Item' && !/^AA-/.test(s(l.no)) && s(l.jobNo));
          const foil = history?.lines.find((l: any) => s(l.no) === FOILBAG_ITEM);
          const vat = s(gadget?.vatProdPostingGroup || foil?.vatProdPostingGroup);
          sol.newLines = src.map(l => FOILBAG.test(l.description) && foil
            ? { type: 'Item', no: FOILBAG_ITEM, description: s(foil.description), quantity: 1, unitCost: r2(l.amount), amount: r2(l.amount), location: s(foil.locationCode), project: proj, task: taskOf(proj, /foil/i, s(foil.jobTaskNo)), vat: s(foil.vatProdPostingGroup) || vat }
            : { type: 'Item', no: l.no, description: l.description, quantity: l.quantity, unitCost: l.unitPrice || (l.quantity ? l.amount / l.quantity : 0), amount: r2(l.amount), location: s(gadget?.locationCode), project: proj, task: taskOf(proj, /gadget/i, s(gadget?.jobTaskNo)), vat });
          found(!!history, history ? 'Purchases from {source} in {target} are direct purchase invoices without order (model: {model}); the proposal follows it' : 'No earlier purchase from {source} in {target} to use as model', { source, target, model: history?.doc || '' });
          if (src.some(l => FOILBAG.test(l.description)) && foil) found(true, 'Foilbag entered as {item} quantity 1 for the amount of the line, as in {model}', { item: FOILBAG_ITEM, model: history!.doc });
          if (!proj) block('The magazine project cannot be deduced from the External Document No. {ext}: enter it by hand', { ext: r.externalDocNo || '–' });
          else if (!existingProjects.has(proj)) block('Project {project} does not exist in {target}: create it with its tasks before posting', { project: proj, target });
          else found(true, 'Project {project} exists', { project: proj });
          step('Create a purchase invoice from {vendor}: Vendor Invoice No. {no}, Posting Date {posting}, Document Date {doc}, Due Date {due}, with the lines below ({amount})', { vendor: vendorNo || source, no: r.invoiceNo, amount: total, ...D });
        } else {
          sol.newLines = src.map(l => ({ type: 'Item', no: l.no, description: l.description, quantity: l.quantity, unitCost: l.unitPrice || (l.quantity ? l.amount / l.quantity : 0), amount: r2(l.amount), location: '', project: '', task: '', vat: '' }));
          step('Create a purchase invoice from {vendor}: Vendor Invoice No. {no}, Posting Date {posting}, Document Date {doc}, Due Date {due}, with the lines below ({amount})', { vendor: vendorNo || source, no: r.invoiceNo, amount: total, ...D });
        }
        step('Attach the printed PDF of {no} to the purchase invoice', { no: r.invoiceNo });
        step('Check that the total is {amount} and post it', { amount: total });
      }
    }

    // 2) Venta final (drop shipment): se factura antes que la compra, pero después de recepcionar el pedido de compra (la recepción envía el pedido de venta enlazado)
    const soLinesSrc = (x: any) => byItem((x?.salesOrderLines || []).filter((l: any) => s(l.lineObjectNumber) && n(l.quantity)).map((l: any) => ({ no: s(l.lineObjectNumber), qty: n(l.quantity) - n(l.invoicedQuantity), amount: 0 })).filter((l: any) => l.qty > 0));
    if (dropShip && !(r.final?.found)) {
      const dSI = siDrafts.get(norm(r.externalDocNo)) || [];
      if (so) {
        const dd = diff(srcItems, soLinesSrc(so), false);
        const shipped = (so.salesOrderLines || []).some((l: any) => n(l.shippedQuantity) > n(l.invoicedQuantity));
        found(!dd.length, dd.length ? 'Sales order {so} ({customer}) differs from {no}: {diff}' : 'Sales order {so} ({customer}) with the same items and quantities as {no}', { so: s(so.number), customer: s(so.customerName), no: r.invoiceNo, diff: dd.join(' · ') });
        if (dd.length) block('Sales order {so} must have exactly the items and quantities of {no} before shipping it', { so: s(so.number), no: r.invoiceNo });
        // La recepción del pedido de compra en drop shipment registra también el envío del pedido de venta enlazado
        const byReceipt = !shipped && toReceive && poL.some((l: any) => l.dropShipment === true && s(l.salesOrderNo) === s(so.number));
        if (byReceipt) step('Check that the receipt has also shipped {so} (linked drop shipment)', { so: s(so.number) });
        sol.steps.push({
          text: shipped || byReceipt ? 'Post {so} with Invoice: Posting Date {posting}, Document Date {doc}' : 'Post {so} with Ship and Invoice: Posting Date {posting}, Document Date {doc}',
          params: { so: s(so.number), ...D },
        });
        for (const d of dSI) step('Delete the draft sales invoice {draft} ({customer}): duplicate of {so}', { draft: s(d.number), customer: s(d.customerName), so: s(so.number) });
      } else if (dSI.length) {
        found(true, 'Draft sales invoice {drafts} with External Document No. {ext}', { drafts: dSI.map((d: any) => s(d.number)).join(', '), ext: r.externalDocNo });
        step('Check the items and quantities of {draft} against {no} and post it: Posting Date {posting}, Document Date {doc}', { draft: s(dSI[0].number), no: r.invoiceNo, ...D });
        if (dSI.length > 1) block('Several draft sales invoices with External Document No. {ext}: {drafts}; post only one', { ext: r.externalDocNo, drafts: dSI.map((d: any) => s(d.number)).join(', ') });
      } else if (r.externalDocNo) {
        found(false, 'No open sales order or draft sales invoice in {target} with External Document No. {ext}', { target, ext: r.externalDocNo });
        block('Create the sales order to the final customer in {target} with External Document No. {ext} and the items of {no}', { target, ext: r.externalDocNo, no: r.invoiceNo });
      }
    }
    // Precios, IVA y divisa del documento de compra que se va a registrar, y precios de la venta final
    const buyDoc = r.purchase ? null : po || (draftPI.get(norm(r.invoiceNo)) || [])[0] || null;
    const warn = (text: string, params: Record<string, string | number>) => { r.priceWarnings = [...(r.priceWarnings || []), { text, params }]; };
    if (buyDoc) {
      const cur = s(buyDoc.currencyCode) || lcyOf(target);
      if (cur !== r.currency) warn('{doc} is in {cur} and {no} in {want}', { doc: s(buyDoc.no), cur, no: r.invoiceNo, want: r.currency });
      // Pedido facturado en parte: su total no es comparable
      const gross = grossOf.get(r.invoiceNo) || 0, whole = Math.abs(n(buyDoc.amount) - r.amount) < 0.05;
      if (whole && gross && Math.abs(n(buyDoc.amountIncludingVAT) - gross) > 0.05) warn('VAT differs: {no} is {want} incl. VAT and {doc} is {got}', { no: r.invoiceNo, want: fmt2(gross), doc: s(buyDoc.no), got: fmt2(n(buyDoc.amountIncludingVAT)) });
    }
    if (so) {
      const list = (so.salesOrderLines || []).filter((l: any) => s(l.lineObjectNumber) && n(l.quantity));
      const zero = list.filter((l: any) => !n(l.amountExcludingTax));
      if (zero.length) warn('{doc} sells at 0.00: {items}', { doc: s(so.number), items: zero.map((l: any) => s(l.lineObjectNumber)).join(', ') });
      if ((s(so.currencyCode) || lcyOf(target)) === r.currency) {
        const low = list.flatMap((l: any) => {
          const buy = srcItems.get(s(l.lineObjectNumber)), sell = n(l.amountExcludingTax) / n(l.quantity), cost = buy?.qty ? buy.amount / buy.qty : 0;
          return sell && sell < cost - 0.0005 ? [`${s(l.lineObjectNumber)} (${price(sell)} < ${price(cost)})`] : [];
        });
        if (low.length) warn('Final sale {doc} is below the purchase price: {items}', { doc: s(so.number), items: low.join(', ') });
      }
    }
    // Compra con pedido: adjuntar el PDF y facturar (después de la venta en drop shipment)
    if (!r.purchase && po) {
      step('Attach the printed PDF of {no} to {po}', { no: r.invoiceNo, po: s(po.no) });
      step('Post {po} with Invoice: Posting Date {posting}, Document Date {doc}', { po: s(po.no), ...D });
      step('Check that the posted purchase invoice is {amount}', { amount: total });
      for (const d of draftPI.get(norm(r.invoiceNo)) || []) {
        step(s(d.postingNo) ? 'Delete the draft purchase invoice {draft} (IC inbox; posting it would duplicate the purchase). It has Posting No. {pn}: BC will leave a posted 0.00 invoice "Gelöschter Beleg"' : 'Delete the draft purchase invoice {draft} (IC inbox; posting it would duplicate the purchase)', { draft: s(d.no), pn: s(d.postingNo) });
      }
    }
    if (sol.found.length || sol.steps.length || sol.blockers.length) r.solution = sol;
  }
}
