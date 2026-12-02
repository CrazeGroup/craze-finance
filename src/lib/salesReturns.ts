import prisma from '@/lib/prisma';
import { bcFetchAll, getBcContext, odataUrl, BcContext } from '@/lib/bcClient';
import { readSetting } from '@/lib/reporting/cache';
import { sroReminderLog } from '@/lib/sroReminders';

// Sales Return Orders (SRO): todas las abiertas de BC (API custom salesHeaders, documentType Return Order) con
// Assigned User ID, Campaign No. y XML Status (campo AIT), más sus comentarios:
// - BC: las Notes de la SRO (Record Links, API custom recordLinks, ver bcComments). Si BC no las publica, el informe
//   lo avisa (commentsError) y sigue con los de la app.
// - App: CashflowComment con clave "sro:<no>" (añadidos desde este informe).

export type SroComment = { source: 'bc' | 'app'; id?: number; date: string; text: string; author: string; lineNo?: number };
export type SalesReturn = {
  company: string; no: string; customerNo: string; customerName: string; externalDocumentNo: string;
  documentDate: string; postingDate: string; orderDate: string; status: string;
  assignedUserId: string; campaignNo: string; salespersonCode: string; typeOfReturn: string; xmlStatus: string;
  amount: number; amountInclVat: number; currency: string; comments: SroComment[];
  lastReminder?: { at: string; by: string; user: string } | null;
  duplicates: SroDuplicate[];
};
// Otro documento con el mismo External Document No. que una SRO abierta (para no crear una SRO de más):
// otra SRO abierta, una SRO archivada (Sales Header Archive) o un abono de venta (borrador o registrado).
export type SroDuplicate = {
  kind: 'openSro' | 'archivedSro' | 'creditMemo' | 'postedCreditMemo';
  no: string; customerNo: string; customerName: string; date: string; status: string; amount: number | null;
};

const s = (v: any) => (v == null ? '' : String(v).trim());
const pick = (r: any, ...keys: string[]) => { for (const k of keys) if (r[k] != null && r[k] !== '') return r[k]; return ''; };
// BC devuelve los enum vacíos como "_x0020_"
const enumText = (v: any) => s(v).replace(/_x0020_/g, ' ').trim();
const dateOnly = (v: any) => { const d = s(v).slice(0, 10); return d.startsWith('0001') ? '' : d; };

const SELECT = 'no,sellToCustomerNo,sellToCustomerName,externalDocumentNo,documentDate,postingDate,orderDate,status,assignedUserID,campaignNo,salespersonCode,aitTypeOfReturn,aitXMLStatus,amount,amountIncludingVAT,currencyCode';

async function headers(ctx: BcContext): Promise<Omit<SalesReturn, 'company' | 'comments' | 'duplicates'>[]> {
  const rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/salesHeaders`, {
    $filter: "documentType eq 'Return Order'", $select: SELECT,
  }), ctx.token);
  return rows.map(r => ({
    no: s(r.no), customerNo: s(r.sellToCustomerNo), customerName: s(r.sellToCustomerName), externalDocumentNo: s(r.externalDocumentNo),
    documentDate: dateOnly(r.documentDate), postingDate: dateOnly(r.postingDate), orderDate: dateOnly(r.orderDate), status: enumText(r.status),
    assignedUserId: s(r.assignedUserID), campaignNo: s(r.campaignNo), salespersonCode: s(r.salespersonCode),
    typeOfReturn: s(r.aitTypeOfReturn), xmlStatus: enumText(r.aitXMLStatus),
    amount: Number(r.amount) || 0, amountInclVat: Number(r.amountIncludingVAT) || 0, currency: s(r.currencyCode),
  }));
}

// Notes de BC de las Return Orders (FactBox "Notes" = Record Links de tipo Note, tabla 2000000068, texto en un BLOB):
// la misma entidad de la API custom que Notas de compra (recordLinks, setting purchaseNotesEntity). Record ID
// "Sales Header: Return Order,CRZ-RO26-00026" (tableNo no es filtrable; recordId sí, por rango). Map no → notas. Lanza un error legible si BC no la publica.
async function bcComments(ctx: BcContext): Promise<Map<string, SroComment[]>> {
  const entity = await readSetting('purchaseNotesEntity', 'recordLinks');
  let rows: any[];
  try {
    rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/${entity}`, { $filter: "recordId ge 'Sales Header: Return Order,' and recordId le 'Sales Header: Return Order,ZZZZZZZZZZZZZZZZZZZZ'" }), ctx.token);
  } catch (e: any) {
    if (/404|not found|ResourceNotFound|No HTTP resource/i.test(e.message || '')) {
      throw new Error(`BC does not publish the Notes (Record Links) yet: they must be published in the custom API as "${entity}".`);
    }
    throw e;
  }
  const out = new Map<string, SroComment[]>();
  for (const r of rows) {
    const type = enumText(pick(r, 'type', 'linkType'));
    if (type && !/note/i.test(type)) continue;
    const company = s(r.company);
    if (company && company.toLowerCase() !== ctx.companyName.toLowerCase()) continue;
    const m = s(pick(r, 'recordIdText', 'recordId', 'recordID')).match(/^sales header:\s*return order,\s*(.+)$/i);
    if (!m) continue;
    const text = s(pick(r, 'noteText', 'note', 'description'));
    if (!text) continue;
    const no = m[1].trim();
    out.set(no, [...(out.get(no) || []), { source: 'bc', date: s(pick(r, 'created', 'createdAt')), text, author: s(pick(r, 'userId', 'createdBy')) }]);
  }
  return out;
}

const extKey = (v: string) => v.trim().toUpperCase();
const q = (v: string) => v.replace(/'/g, "''");
// Los External Document No. demasiado cortos ("RET", "1") darían falsos avisos
const usableExt = (v: string) => extKey(v).length >= 4;

// Lee una entidad filtrando por una lista de External Document No. (en trozos, el filtro OData tiene un límite de longitud)
async function byExtDocs(urlFor: (filter: string) => string, field: string, exts: string[], token: string): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < exts.length; i += 15) {
    const chunk = exts.slice(i, i + 15);
    out.push(...await bcFetchAll(urlFor(`(${chunk.map(e => `${field} eq '${q(e)}'`).join(' or ')})`), token));
  }
  return out;
}

// Abonos de venta (v2 salesCreditMemos: los Draft son abonos sin registrar, el resto registrados)
async function creditMemos(ctx: BcContext, exts: string[]): Promise<{ ext: string; d: SroDuplicate }[]> {
  const rows = await byExtDocs(f => odataUrl(`${ctx.apiBase}/salesCreditMemos`, {
    $filter: f, $select: 'number,externalDocumentNumber,customerNumber,customerName,creditMemoDate,postingDate,status,totalAmountExcludingTax',
  }), 'externalDocumentNumber', exts, ctx.token);
  return rows.map(r => {
    const draft = s(r.status) === 'Draft';
    return { ext: s(r.externalDocumentNumber), d: {
      kind: draft ? 'creditMemo' : 'postedCreditMemo', no: s(r.number), customerNo: s(r.customerNumber), customerName: s(r.customerName),
      date: dateOnly(draft ? r.creditMemoDate : (r.postingDate || r.creditMemoDate)), status: s(r.status), amount: Number(r.totalAmountExcludingTax) || 0,
    } as SroDuplicate };
  });
}

// SRO archivadas: Sales Header Archive por OData. BC no lo trae en la API, hay que publicar en Web Services la página
// 6627 "Sales Return Order Archive" (setting sroArchiveService para otro nombre). Varias versiones por SRO → la última.
export const SRO_ARCHIVE_HINT = 'To also check archived return orders, publish page 6627 "Sales Return Order Archive" in Web Services as Sales_Return_Order_Archive.';
async function archivedSros(ctx: BcContext, exts: string[]): Promise<{ ext: string; d: SroDuplicate }[]> {
  const configured = await readSetting<string>('sroArchiveService', '');
  const services = configured ? [configured] : ['Sales_Return_Order_Archive', 'SalesReturnOrderArchive', 'Sales_Return_List_Archive'];
  let rows: any[] | null = null;
  let lastErr = '';
  for (const svc of services) {
    try {
      rows = await byExtDocs(f => odataUrl(`${ctx.odataCompanyBase}/${svc}`, {
        $filter: f, $select: 'No,Version_No,Sell_to_Customer_No,Sell_to_Customer_Name,External_Document_No,Date_Archived,Status,Document_Type',
      }), 'External_Document_No', exts, ctx.token);
      break;
    } catch (e: any) { lastErr = String(e.message || e); }
  }
  if (!rows) throw new Error(/404|not found|No HTTP resource|BadRequest_NotFound/i.test(lastErr) ? SRO_ARCHIVE_HINT : `Archived return orders: ${lastErr}`);
  const last = new Map<string, any>();
  for (const r of rows) {
    if (r.Document_Type && !/return/i.test(s(r.Document_Type))) continue;
    const prev = last.get(s(r.No));
    if (!prev || Number(r.Version_No) > Number(prev.Version_No)) last.set(s(r.No), r);
  }
  return Array.from(last.values()).map(r => ({ ext: s(r.External_Document_No), d: {
    kind: 'archivedSro', no: s(r.No), customerNo: s(r.Sell_to_Customer_No), customerName: s(r.Sell_to_Customer_Name),
    date: dateOnly(r.Date_Archived), status: enumText(r.Status), amount: null,
  } as SroDuplicate }));
}

// Para cada SRO abierta, los demás documentos con su External Document No.
async function duplicates(ctx: BcContext, heads: Omit<SalesReturn, 'company' | 'comments' | 'duplicates'>[]) {
  const exts = Array.from(new Set(heads.map(h => h.externalDocumentNo.trim()).filter(usableExt)));
  const errors: string[] = [];
  const [cms, arch] = exts.length ? await Promise.all([
    creditMemos(ctx, exts).catch((e: any) => { errors.push(`Credit memos: ${e.message || e}`); return []; }),
    archivedSros(ctx, exts).catch((e: any) => { errors.push(String(e.message || e)); return []; }),
  ]) : [[], []];
  const others = [
    ...heads.map(h => ({ ext: h.externalDocumentNo, d: {
      kind: 'openSro', no: h.no, customerNo: h.customerNo, customerName: h.customerName, date: h.documentDate, status: h.status, amount: h.amount,
    } as SroDuplicate })),
    ...arch, ...cms,
  ].filter(x => usableExt(x.ext));
  const byExt = new Map<string, SroDuplicate[]>();
  for (const x of others) byExt.set(extKey(x.ext), [...(byExt.get(extKey(x.ext)) || []), x.d]);
  // Una SRO abierta también puede tener versiones archivadas de sí misma (BC archiva al imprimir/lanzar): no cuentan
  const map = new Map(heads.map(h => [h.no, usableExt(h.externalDocumentNo) ? (byExt.get(extKey(h.externalDocumentNo)) || []).filter(d => d.no !== h.no) : []]));
  return { map, error: errors.length ? errors.join(' · ') : null };
}

export async function salesReturns(company: string, withDuplicates = true): Promise<{ rows: SalesReturn[]; commentsError: string | null; duplicatesError: string | null }> {
  const ctx = await getBcContext(company);
  const [heads, bc, app, log] = await Promise.all([
    headers(ctx),
    bcComments(ctx).then(m => ({ m, error: null as string | null })).catch((e: any) => ({ m: new Map<string, SroComment[]>(), error: String(e.message || e) })),
    prisma.cashflowComment.findMany({ where: { companyId: company, targetKey: { startsWith: 'sro:' } }, orderBy: { createdAt: 'asc' } }),
    sroReminderLog(company).catch(() => ({ users: {}, sros: {} } as Awaited<ReturnType<typeof sroReminderLog>>)),
  ]);
  const dup = withDuplicates ? await duplicates(ctx, heads) : { map: new Map<string, SroDuplicate[]>(), error: null };
  const appBy = new Map<string, SroComment[]>();
  for (const c of app) {
    const no = c.targetKey.slice(4);
    appBy.set(no, [...(appBy.get(no) || []), { source: 'app', id: c.id, date: c.createdAt.toISOString(), text: c.text, author: c.author || '' }]);
  }
  const rows = heads.map(h => ({
    ...h, company, lastReminder: log.sros?.[h.no] || null, duplicates: dup.map.get(h.no) || [],
    comments: [...(bc.m.get(h.no) || []), ...(appBy.get(h.no) || [])].sort((a, b) => a.date.localeCompare(b.date)),
  }));
  return { rows, commentsError: bc.error, duplicatesError: dup.error };
}
