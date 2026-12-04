import { bcFetchAll, getBcContext, odataUrl, type BcContext } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';
import { cached, readSetting, writeSetting, HOUR } from '@/lib/reporting/cache';
import { identifiers, learnVendor, refreshVendorIndex } from '@/lib/ocr';

// Proveedor nuevo desde el OCR: cuando el PDF no es de ningún proveedor de BC, se propone la ficha con los datos del
// emisor (cabecera / pie: nombre, dirección, NIF, IBAN, correo) y se crea SIEMPRE en CRAZE GmbH, aunque la factura sea
// de otra empresa: los grupos contables van desde el punto de vista alemán (DE → NAC, UE → UE, resto → NO UE) y BC los
// pasa a cada empresa al replicar el proveedor. Además: Payment Terms / Method, cuenta bancaria preferida "1" con el
// IBAN del PDF (página 425 publicada) y los Approval Users (página 50041 "Users Entity Posted Doc CRZ" publicada); la
// cuenta bancaria y los Approval Users se ponen también en la empresa de la factura en cuanto BC replica el proveedor.
export const VENDOR_COMPANY = 'CRAZE';

export type ApprovalUser = { userId: string; weight: number };
export type NewVendorDraft = {
  number: string; name: string; address: string; address2: string; postCode: string; city: string; country: string;
  vatNo: string; email: string; website: string; currency: string;
  genBusPostingGroup: string; vatBusPostingGroup: string; vendorPostingGroup: string;
  paymentTermsCode: string; paymentMethodCode: string;
  iban: string; swift: string; bankName: string; bankCode: string;
  approvalUsers: ApprovalUser[];
  // Nº de la serie VENDOR de BC (VE-…): al crear se deja que BC lo asigne; false = nº escrito a mano
  autoNumber?: boolean;
};
export type NewVendorOptions = {
  paymentTerms: { code: string; name: string }[]; paymentMethods: { code: string; name: string }[];
  countries: { code: string; name: string }[]; postingGroups: string[]; users: string[];
  bankPage: string | null; approvalPage: string | null; reasons: Record<string, string>;
  approverSets?: { users: { userId: string; weight: number }[]; vendors: number; examples: string[] }[];
};

const EU = new Set('AT BE BG CY CZ DK EE ES FI FR GR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK'.split(' '));
// Grupo contable desde el punto de vista de CRAZE GmbH (Alemania)
export const groupForCountry = (country: string) => (!country || country === 'DE' ? 'NAC' : EU.has(country) ? 'UE' : 'NO UE');

// Páginas publicadas en Web Services (cualquiera de estos nombres)
const BANK_PAGES = ['Vendor_Bank_Account_Card', 'VendorBankAccountCard', 'Vendor_Bank_Account_List', 'VendorBankAccounts'];
const APPROVAL_PAGES = ['Approval_Users', 'ApprovalUsers', 'Users_Entity_Posted_Doc_CRZ', 'UsersEntityPostedDocCRZ', 'Vendor_Approval_Users'];
async function publishedPage(ctx: BcContext, names: string[]) {
  for (const n of names) {
    const r = await fetch(`${ctx.odataCompanyBase}/${n}?$top=1`, { headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json' } });
    if (r.ok) return { name: n, sample: ((await r.json()).value || [])[0] as Record<string, unknown> | undefined };
  }
  return null;
}
// Campos de la página de Approval Users (los nombres de OData salen de los controles de la página)
async function approvalFields(ctx: BcContext, page: string) {
  const meta = await fetch(`${ctx.odataCompanyBase.replace(/\/Company\('[^']*'\)$/, '')}/$metadata`, { headers: { Authorization: `Bearer ${ctx.token}` } }).then(r => r.text());
  const block = meta.match(new RegExp(`<EntityType Name="${page}">([\\s\\S]*?)</EntityType>`))?.[1] || '';
  const props = [...block.matchAll(/Property Name="([^"]+)"/g)].map(m => m[1]);
  return {
    no: props.find(p => /^(No|Vendor_No|No_)$/i.test(p)) || props.find(p => /^no/i.test(p)) || 'No',
    user: props.find(p => /user_?id/i.test(p)) || props.find(p => /user/i.test(p)) || 'User_ID',
    weight: props.find(p => /weight/i.test(p)) || '',
  };
}

const gmbh = () => getBcContext(VENDOR_COMPANY);

// Listas para el formulario (6 h) y qué páginas están publicadas
export async function newVendorOptions(): Promise<NewVendorOptions> {
  const ctx = await gmbh();
  // Las páginas publicadas se miran siempre (en cuanto se publican en Web Services se usan); las listas, 6 h
  const [bank, approval] = await Promise.all([publishedPage(ctx, BANK_PAGES), publishedPage(ctx, APPROVAL_PAGES)]);
  const lists = await cached(`ocr:newvendor-options:v2`, 6 * HOUR, async () => {
    const [terms, methods, countries, vendors, users] = await Promise.all([
      bcFetchAll(odataUrl(`${ctx.apiBase}/paymentTerms`, { $select: 'code,displayName' }), ctx.token),
      bcFetchAll(odataUrl(`${ctx.apiBase}/paymentMethods`, { $select: 'code,displayName' }), ctx.token),
      bcFetchAll(odataUrl(`${ctx.apiBase}/countriesRegions`, { $select: 'code,displayName' }), ctx.token),
      bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Vendor_Card_Excel`, { $select: 'Gen_Bus_Posting_Group,VAT_Bus_Posting_Group,Vendor_Posting_Group' }), ctx.token),
      bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/UserCard`, { $select: 'User_Name,State' }), ctx.token).catch(() => [] as any[]),
    ]);
    const groups = new Set<string>();
    for (const v of vendors) for (const g of [v.Gen_Bus_Posting_Group, v.VAT_Bus_Posting_Group, v.Vendor_Posting_Group]) if (g) groups.add(g);
    return {
      paymentTerms: terms.map((t: any) => ({ code: t.code, name: t.displayName || '' })),
      paymentMethods: methods.map((t: any) => ({ code: t.code, name: t.displayName || '' })),
      countries: countries.map((t: any) => ({ code: t.code, name: t.displayName || '' })).sort((a: any, b: any) => a.code.localeCompare(b.code)),
      postingGroups: [...groups].sort(),
      users: users.filter((u: any) => u.State !== 'Disabled').map((u: any) => String(u.User_Name || '').toUpperCase()).filter(u => u && !/^(ADMIN|ACOUNTING|ACCOUNTING|BC_APP)$/.test(u) && !u.includes('#EXT#')).sort(),
    };
  });
  return { ...lists, bankPage: bank?.name || null, approvalPage: approval?.name || null, reasons: {} };
}

// Siguiente nº libre de la serie de proveedores nuevos de GmbH (7301xxx)
// Siguiente nº de la serie VENDOR (VE-00001…, Last No. Used de No_Series_Excel), solo para mostrarlo: al crear, BC lo
// asigna de la serie (así dos altas a la vez no chocan)
const incNo = (no: string) => no.replace(/(\d+)(?!.*\d)/, d => String(Number(d) + 1).padStart(d.length, '0'));
async function nextVendorNo(ctx: BcContext) {
  const series = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/No_Series_Excel`, { $filter: `Code eq 'VENDOR'`, $select: 'Code,LastNoUsed,StartNo' }), ctx.token).catch(() => [] as any[]);
  let no = series[0]?.LastNoUsed ? incNo(series[0].LastNoUsed) : series[0]?.StartNo || '';
  if (!no) {
    const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/vendors`, { $filter: `startswith(number,'VE-')`, $select: 'number' }), ctx.token);
    no = incNo(rows.map((r: any) => String(r.number)).sort().pop() || 'VE-00000');
  }
  return no;
}

// Approval Users según las últimas facturas registradas con los artículos de la factura (en su empresa): el grupo de
// aprobadores de los proveedores de esas facturas que más se repite (las 20 más recientes, por factura)
async function approversForItems(company: string, items: string[], page: string) {
  const list = [...new Set(items.map(x => x.trim()).filter(Boolean))].slice(0, 5);
  if (!list.length) return null;
  const ictx = await getBcContext(company);
  const lines = (await Promise.all(list.map(it => bcFetchAll(odataUrl(`${ictx.customApiBase}/purchInvLines`, {
    $filter: `no eq '${it.replace(/'/g, "''")}'`, $select: 'documentNo,buyFromVendorNo,no',
  }), ictx.token).catch(() => [] as any[])))).flat();
  const docs = new Map<string, { vendor: string; item: string }>();
  for (const l of lines.sort((a: any, b: any) => String(b.documentNo).localeCompare(String(a.documentNo)))) {
    if (!docs.has(l.documentNo) && docs.size < 20) docs.set(l.documentNo, { vendor: l.buyFromVendorNo, item: l.no });
  }
  if (!docs.size) return null;
  const ctx = await gmbh();
  const f = await approvalFields(ctx, page);
  const vendors = [...new Set([...docs.values()].map(d => d.vendor))];
  const rows = (await Promise.all(vendors.map(v => bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${page}`, { $filter: `${f.no} eq '${v.replace(/'/g, "''")}'` }), ctx.token).catch(() => [] as any[])))).flat();
  const byVendor = new Map<string, ApprovalUser[]>();
  for (const r of rows) byVendor.set(String(r[f.no]), [...(byVendor.get(String(r[f.no])) || []), { userId: String(r[f.user] || ''), weight: Number(f.weight ? r[f.weight] : 0) || 0 }]);
  const count = new Map<string, { users: ApprovalUser[]; n: number; docs: string[] }>();
  for (const [doc, d] of docs) {
    const users = [...(byVendor.get(d.vendor) || [])].sort((a, b) => b.weight - a.weight || a.userId.localeCompare(b.userId));
    if (!users.length) continue;
    const key = users.map(u => `${u.userId}:${u.weight}`).join('|');
    const c = count.get(key) || { users, n: 0, docs: [] };
    c.n++; if (c.docs.length < 3) c.docs.push(doc);
    count.set(key, c);
  }
  const best = [...count.values()].sort((a, b) => b.n - a.n)[0];
  if (!best) return null;
  const names = new Map<string, string>((await bcFetchAll(odataUrl(`${ictx.apiBase}/vendors`, { $filter: vendors.map(v => `number eq '${v.replace(/'/g, "''")}'`).join(' or '), $select: 'number,displayName' }), ictx.token).catch(() => [] as any[])).map((v: any) => [v.number, v.displayName]));
  const vendorOf = (doc: string) => names.get(docs.get(doc)!.vendor) || docs.get(doc)!.vendor;
  return { users: best.users, reason: `as ${best.n} of the last ${docs.size} invoices with ${list.join(', ')}: ${best.docs.map(d => `${d} (${vendorOf(d)})`).join(', ')}` };
}

// Grupos de Approval Users más usados en los proveedores de GmbH (dependen de quién gestiona el gasto, así que no se
// elige uno: se ofrecen para aplicarlos con un clic), con algunos proveedores de ejemplo
export type ApproverSet = { users: ApprovalUser[]; vendors: number; examples: string[] };
async function approverSets(ctx: BcContext, page: string): Promise<ApproverSet[]> {
  const f = await approvalFields(ctx, page);
  const rows = await bcFetchAll(`${ctx.odataCompanyBase}/${page}`, ctx.token).catch(() => [] as any[]);
  const byVendor = new Map<string, ApprovalUser[]>();
  for (const r of rows) {
    const k = String(r[f.no] || '');
    if (!k) continue;
    byVendor.set(k, [...(byVendor.get(k) || []), { userId: String(r[f.user] || ''), weight: Number(f.weight ? r[f.weight] : 0) || 0 }]);
  }
  const names = new Map<string, string>((await bcFetchAll(odataUrl(`${ctx.apiBase}/vendors`, { $select: 'number,displayName' }), ctx.token).catch(() => [] as any[])).map((v: any) => [v.number, v.displayName]));
  const count = new Map<string, ApproverSet>();
  for (const [vendor, users] of byVendor) {
    const sorted = [...users].sort((a, b) => b.weight - a.weight || a.userId.localeCompare(b.userId));
    const key = sorted.map(u => `${u.userId}:${u.weight}`).join('|');
    const set = count.get(key) || { users: sorted, vendors: 0, examples: [] };
    set.vendors++;
    if (set.examples.length < 3 && names.get(vendor)) set.examples.push(names.get(vendor)!);
    count.set(key, set);
  }
  return [...count.values()].sort((a, b) => b.vendors - a.vendors).slice(0, 6);
}

const COUNTRY_WORDS: [RegExp, string][] = [
  [/\b(deutschland|germany|alemania)\b/i, 'DE'], [/\b(österreich|austria)\b/i, 'AT'], [/\b(schweiz|switzerland|suiza)\b/i, 'CH'],
  [/\b(españa|spain|spanien)\b/i, 'ES'], [/\b(france|frankreich|francia)\b/i, 'FR'], [/\b(italia|italy|italien)\b/i, 'IT'],
  [/\b(nederland|netherlands|niederlande)\b/i, 'NL'], [/\b(united kingdom|großbritannien|reino unido|england)\b/i, 'GB'],
  [/\b(polska|poland|polen)\b/i, 'PL'], [/\b(china|hong kong|macau)\b/i, 'CN'], [/\b(usa|united states)\b/i, 'US'],
];
const LEGAL = /(GmbH|AG|KG|OHG|e\.?K\.?|S\.?L\.?U?\.?|S\.?A\.?U?\.?|Ltd\.?|Limited|LLC|Inc\.?|SARL|SAS|S\.?r\.?l\.?|S\.?p\.?A\.?|B\.?V\.?|N\.?V\.?|sp\. ?z ?o\.?o\.?|ApS|AB|Oy|GmbH & Co\.? KG)\b/;

// Datos del emisor leídos en el PDF (sin pedir nada a BC)
export function issuerFromText(text: string, ownNames = /craze/i) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const zone = text.length > 5000 ? [...lines.slice(0, 80), ...lines.slice(-60)] : lines;
  const nameIdx = zone.findIndex(l => LEGAL.test(l) && !ownNames.test(l) && l.length <= 80 && !/[:@]/.test(l.replace(/^[^:]*GmbH.*$/, '')));
  const name = nameIdx >= 0 ? zone[nameIdx].replace(/\s+[-|·]\s+.*$/, '').replace(/\s{2,}.*$/, '').trim() : '';
  // Dirección: en la misma línea tras el nombre ("Kaufland Marketplace GmbH - Stiftsbergstraße 1 - 74172 Neckarsulm") o en las siguientes
  let address = '', postCode = '', city = '';
  const near = nameIdx >= 0 ? [zone[nameIdx].slice(name.length), ...zone.slice(nameIdx + 1, nameIdx + 5)].join('\n') : '';
  const pc = near.match(/(?:^|[\n,|·-]\s*)(?:([A-Z]{1,2})-)?(\d{4,5})\s+([A-ZÄÖÜa-zäöüßéèàáíóúñç][\wÄÖÜäöüßéèàáíóúñç .'-]{1,40}?)(?=\s*(?:$|\n|,|\||·| - ))/m);
  if (pc) { postCode = pc[2]; city = pc[3].trim(); }
  const street = near.match(/([A-ZÄÖÜa-zäöüß][\wÄÖÜäöüßéèàáíóúñç.' -]{2,50}?(?:straße|strasse|str\.|weg|platz|allee|gasse|ring|damm|ufer|calle|c\/|avda\.?|avenida|plaza|paseo|road|street|st\.|avenue|lane|rue|via)\s*\d+[a-z]?(?:\s*[-/]\s*\d+[a-z]?)?)/i)
    || near.match(/([A-ZÄÖÜ][\wÄÖÜäöüß.' -]{3,40}\s\d{1,4}[a-z]?)(?=\s*(?:,|\n|$| - ))/);
  if (street) address = street[1].replace(/^[\s,|·-]+/, '').trim();
  const ids = identifiers(text);
  const vats = [...ids].filter(i => i.startsWith('vat:')).map(i => i.slice(4));
  const ibans = [...ids].filter(i => i.startsWith('iban:')).map(i => i.slice(5));
  // BIC del país del IBAN ("BIC: RBOS GB 2L" con espacios; M+F trae un IBAN GB y otros DE)
  const bics = [...text.matchAll(/\b(?:BIC|SWIFT)(?:[-\s]?Code)?\s*[:.]?\s*((?:[A-Z]\s?){4}(?:[A-Z]{2})\s?[A-Z0-9]{2}(?:\s?[A-Z0-9]{3})?)\b/g)].map(m => m[1].replace(/\s/g, ''));
  const swift = bics.find(b => ibans[0] && b.slice(4, 6) === ibans[0].slice(0, 2)) || bics[0] || '';
  const bankName = text.match(/(?:Bankverbindung|Bank|Banco|Bank name)\s*:?\s*\n?\s*([^\n:]{3,40}?(?:Bank|Sparkasse|Volksbank|Banco|Banque|Caixa|Kasse)[^\n]{0,20})/i)?.[1]?.trim() || '';
  const mails = [...text.matchAll(/[\w.+-]+@((?:[\w-]+\.)+[a-z]{2,})/gi)].map(m => m[0]).filter(m => !/craze/i.test(m));
  const email = mails.find(m => /rechnung|invoice|billing|account|buchhaltung|abrechnung|factur|accounts|finance/i.test(m)) || mails[0] || '';
  const website = text.match(/\b(?:https?:\/\/)?(www\.[\w-]+(?:\.[\w-]+)+)/i)?.[1] || '';
  return { name, address, postCode, city, vats, ibans, swift, bankName, email, website };
}

// Borrador del proveedor nuevo a partir del PDF (la empresa de la factura solo sirve para quitar nuestro propio NIF)
export async function suggestNewVendor(text: string, ownVat = '', invoice?: { company: string; items: string[] }): Promise<{ draft: NewVendorDraft; options: NewVendorOptions; reasons: Record<string, string> }> {
  const ctx = await gmbh();
  const options = await newVendorOptions();
  const i = issuerFromText(text);
  const reasons: Record<string, string> = {};
  const vat = i.vats.find(v => v !== ownVat && v !== 'DE281461152') || '';
  const iban = i.ibans[0] || '';
  let country = vat ? vat.slice(0, 2).replace('EL', 'GR').replace('CH', 'CH') : iban ? iban.slice(0, 2) : '';
  if (vat.startsWith('CHE')) country = 'CH';
  if (!country) country = COUNTRY_WORDS.find(([re]) => re.test(text.slice(0, 3000) + text.slice(-1500)))?.[1] || 'DE';
  reasons.country = vat ? `VAT ID ${vat}` : iban ? `IBAN ${iban.slice(0, 2)}…` : 'address';
  const group = groupForCountry(country);
  reasons.postingGroups = `${country} from CRAZE GmbH (Germany): ${group}`;
  const has = (list: { code: string }[], code: string) => list.some(x => x.code === code);
  // Forma de pago: tarjeta / domiciliación / transferencia según el PDF
  let paymentMethodCode = 'TRANSFER';
  if (/kreditkarte|credit ?card|tarjeta de cr[eé]dito|bezahlt mit|paid (?:by|with)|amex|mastercard|visa\b/i.test(text)) { paymentMethodCode = 'CREDITCARD'; reasons.paymentMethod = 'the PDF says it was paid by card'; }
  else if (/lastschrift|direct debit|domiciliaci|sepa[- ]mandat|mandatsreferenz|gläubiger-id|creditor id/i.test(text)) { paymentMethodCode = 'SEPA'; reasons.paymentMethod = 'the PDF mentions a direct debit / SEPA mandate'; }
  else reasons.paymentMethod = iban ? 'bank transfer to the IBAN of the PDF' : 'most common';
  if (!has(options.paymentMethods, paymentMethodCode)) paymentMethodCode = '';
  // Términos: "innerhalb von 30 Tagen", "within 14 days", "a 30 días" → NETn si existe; tarjeta → NET0
  let paymentTermsCode = 'NET0';
  const days = paymentMethodCode === 'CREDITCARD' ? null : text.match(/(?:innerhalb|binnen|within|zahlbar|payable|plazo|a)\D{0,25}?(\d{1,3})\s*(?:Tage|Tagen|days|d[ií]as)/i)?.[1];
  if (days && has(options.paymentTerms, `NET${Number(days)}`)) { paymentTermsCode = `NET${Number(days)}`; reasons.paymentTerms = `the PDF says ${days} days`; }
  else reasons.paymentTerms = days ? `the PDF says ${days} days, but NET${days} does not exist: NET0` : 'no payment term in the PDF: NET0 (most common)';
  if (!has(options.paymentTerms, paymentTermsCode)) paymentTermsCode = '';
  const sets = options.approvalPage ? await approverSets(ctx, options.approvalPage).catch(() => [] as ApproverSet[]) : [];
  let approvalUsers: ApprovalUser[] = [];
  const byItems = options.approvalPage && invoice?.items.length ? await approversForItems(invoice.company, invoice.items, options.approvalPage).catch(() => null) : null;
  if (byItems) { approvalUsers = byItems.users.map(u => ({ ...u })); reasons.approvalUsers = byItems.reason; }
  else if (options.approvalPage) reasons.approvalUsers = invoice?.items.length ? `no posted invoices with ${invoice.items.join(', ')}: pick a group below` : 'choose the item of the invoice lines to propose the approvers of its latest invoices, or pick a group below';
  const currency = /\bUSD\b|\$\s?\d/.test(text) ? 'USD' : /\bGBP\b|£/.test(text) ? 'GBP' : /\bCHF\b/.test(text) ? 'CHF' : '';
  return {
    draft: {
      number: await nextVendorNo(ctx), autoNumber: true, name: i.name, address: i.address, address2: '', postCode: i.postCode, city: i.city, country,
      vatNo: vat, email: i.email, website: i.website, currency,
      genBusPostingGroup: group, vatBusPostingGroup: group, vendorPostingGroup: group, paymentTermsCode, paymentMethodCode,
      iban, swift: i.swift, bankName: i.bankName, bankCode: iban ? '1' : '', approvalUsers,
    },
    options: { ...options, approverSets: sets }, reasons,
  };
}

// Crea el proveedor en CRAZE GmbH: ficha (API v2), grupos y pagos (Vendor_Card_Excel), cuenta bancaria preferida y
// Approval Users. Si falla la ficha no se crea nada; si falla un paso posterior, el proveedor queda creado y se avisa.
export async function createNewVendor(d: NewVendorDraft, invoice?: { company: string; ids: string[] }) {
  const ctx = await gmbh();
  let number = d.autoNumber ? '' : d.number.trim();
  if ((!d.autoNumber && !number) || !d.name.trim()) throw new Error('The vendor no. and name are required.');
  if (number) {
    const exists = await bcFetchAll(odataUrl(`${ctx.apiBase}/vendors`, { $filter: `number eq '${number.replace(/'/g, "''")}'`, $select: 'number,displayName' }), ctx.token);
    if (exists.length) throw new Error(`Vendor ${number} already exists in CRAZE GmbH (${exists[0].displayName}).`);
  }
  if (d.vatNo) {
    // (v2 no deja filtrar por taxRegistrationNumber: se mira en la ficha, Vendor_Card_Excel)
    const same = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Vendor_Card_Excel`, { $filter: `VAT_Registration_No eq '${d.vatNo.replace(/'/g, "''")}'`, $select: 'No,Name' }), ctx.token)
      .catch(async () => (await bcFetchAll(odataUrl(`${ctx.apiBase}/vendors`, { $select: 'number,displayName,taxRegistrationNumber' }), ctx.token))
        .filter((v: any) => String(v.taxRegistrationNumber || '').replace(/[\s.-]/g, '').toUpperCase() === d.vatNo.replace(/[\s.-]/g, '').toUpperCase())
        .map((v: any) => ({ No: v.number, Name: v.displayName })));
    if (same.length) throw new Error(`There is already a vendor with VAT ID ${d.vatNo}: ${same[0].No} ${same[0].Name}.`);
  }
  // Se crea en la ficha (Vendor_Card_Excel) con los grupos y pagos ya puestos: la API v2 aplica una plantilla de
  // proveedor con el grupo INLAND, que en GmbH no existe (02.12.2026). Sin nº: BC lo toma de la serie VENDOR (VE-…).
  // Si la ficha no admite altas, la API v2 y después los grupos
  const fields = {
    ...(number ? { No: number } : {}), Name: d.name.trim().slice(0, 100), Address: d.address.slice(0, 100), Address_2: d.address2.slice(0, 50),
    Country_Region_Code: d.country, Post_Code: d.postCode.slice(0, 20), City: d.city.slice(0, 30), E_Mail: d.email.slice(0, 80), Home_Page: d.website.slice(0, 80),
    VAT_Registration_No: d.vatNo.slice(0, 20), ...(d.currency ? { Currency_Code: d.currency } : {}),
    Gen_Bus_Posting_Group: d.genBusPostingGroup, VAT_Bus_Posting_Group: d.vatBusPostingGroup, Vendor_Posting_Group: d.vendorPostingGroup,
    Payment_Terms_Code: d.paymentTermsCode, Payment_Method_Code: d.paymentMethodCode,
  };
  let created: any = null, viaCard = true;
  try {
    const r = await bcRequest('POST', `${ctx.odataCompanyBase}/Vendor_Card_Excel`, ctx.token, fields);
    created = { number: r?.No };
  } catch (e: any) {
    viaCard = false;
    if (!/insert|not support|nicht unterst/i.test(e.message)) throw e;
    created = await bcRequest('POST', `${ctx.apiBase}/vendors`, ctx.token, {
      ...(number ? { number } : {}), displayName: d.name.trim().slice(0, 100), addressLine1: d.address.slice(0, 100), addressLine2: d.address2.slice(0, 50),
      city: d.city.slice(0, 30), postalCode: d.postCode.slice(0, 20), country: d.country, email: d.email.slice(0, 80),
      website: d.website.slice(0, 80), taxRegistrationNumber: d.vatNo.slice(0, 20), ...(d.currency ? { currencyCode: d.currency } : {}),
    });
  }
  number = String(created?.number || number);
  const warnings: string[] = [];
  const card = `${ctx.odataCompanyBase}/Vendor_Card_Excel('${encodeURIComponent(number.replace(/'/g, "''"))}')`;
  // Grupos y pagos: en la ficha ya van; con la API v2 se ponen después (y se comprueba que la plantilla no los cambió)
  try {
    const now = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Vendor_Card_Excel`, { $filter: `No eq '${number.replace(/'/g, "''")}'`, $select: 'No,Country_Region_Code,Gen_Bus_Posting_Group,VAT_Bus_Posting_Group,Vendor_Posting_Group,Payment_Terms_Code,Payment_Method_Code' }), ctx.token);
    const c = now[0] || {};
    // (el código postal borra el país al validarse: se vuelve a poner)
    const want = { Country_Region_Code: d.country, Gen_Bus_Posting_Group: d.genBusPostingGroup, VAT_Bus_Posting_Group: d.vatBusPostingGroup, Vendor_Posting_Group: d.vendorPostingGroup, Payment_Terms_Code: d.paymentTermsCode, Payment_Method_Code: d.paymentMethodCode };
    const diff = Object.fromEntries(Object.entries(want).filter(([k, v]) => (c as any)[k] !== v));
    if (!viaCard || Object.keys(diff).length) await bcRequest('PATCH', card, ctx.token, diff);
    // Poner el país puede borrar código postal / ciudad: se vuelven a poner los del PDF
    if ('Country_Region_Code' in diff && (d.postCode || d.city)) {
      const again = (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Vendor_Card_Excel`, { $filter: `No eq '${number.replace(/'/g, "''")}'`, $select: 'No,Post_Code,City' }), ctx.token))[0];
      if (again && (again.Post_Code !== d.postCode || again.City !== d.city)) await bcRequest('PATCH', card, ctx.token, { Post_Code: d.postCode, City: d.city });
    }
  } catch (e: any) { warnings.push(`Posting groups / payment: ${e.message}`); }
  const options = await newVendorOptions();
  if (d.iban) {
    if (!options.bankPage) warnings.push('The bank account was not created: publish page 425 "Vendor Bank Account Card" in Web Services as Vendor_Bank_Account_Card, or add it by hand.');
    else {
      try {
        const code = d.bankCode || '1';
        await bcRequest('POST', `${ctx.odataCompanyBase}/${options.bankPage}`, ctx.token, {
          Vendor_No: number, Code: code, Name: (d.bankName || 'Bank').slice(0, 100), IBAN: d.iban.replace(/\s/g, ''), ...(d.swift ? { SWIFT_Code: d.swift } : {}),
        });
        await bcRequest('PATCH', card, ctx.token, { Preferred_Bank_Account_Code: code });
      } catch (e: any) { warnings.push(`Bank account: ${e.message}`); }
    }
  }
  if (d.approvalUsers.length) {
    if (!options.approvalPage) warnings.push('The Approval Users were not created: publish page 50041 "Users Entity Posted Doc CRZ" in Web Services as Approval_Users, or add them by hand.');
    else warnings.push(...await addApprovers(ctx, options.approvalPage, number, d.approvalUsers));
  }
  // Para que el OCR lo reconozca: sus identificadores apuntan al proveedor nuevo (GmbH y la empresa de la factura)
  const ids = invoice?.ids || [];
  await learnVendor(VENDOR_COMPANY, ids, number).catch(() => {});
  if (invoice?.company && invoice.company !== VENDOR_COMPANY) await learnVendor(invoice.company, ids, number).catch(() => {});
  await refreshVendorIndex(ctx).catch(() => {});
  if (!invoice?.company || invoice.company === VENDOR_COMPANY) return { number, warnings, available: true };
  const users = d.approvalUsers.map(u => u.userId.trim().toUpperCase()).filter(Boolean);
  // Hasta que esté en la empresa de la factura, sus aprobadores y su cuenta bancaria quedan pendientes (se ponen al
  // comprobar o al enviar)
  if (users.length || d.iban) await setPending(invoice.company, number, users).catch(() => {});
  const there = await vendorIn(invoice.company, number, d.approvalUsers);
  return { number, available: there.available, warnings: [...warnings, ...there.warnings] };
}

// Approval Users (y cuenta bancaria) pendientes de poner en la empresa de la factura: "<empresa>|<proveedor>" → usuarios
// (vacío = solo la cuenta bancaria). Si se cierra el diálogo antes de que BC replique el proveedor, se ponen al enviar
// su factura (applyPendingApprovers)
const PENDING_KEY = 'ocr:pendingApprovers';
type Pending = Record<string, string[]>;
async function setPending(company: string, number: string, users: string[] | null) {
  const all = await readSetting<Pending>(PENDING_KEY, {});
  const k = `${company}|${number}`;
  if (users) all[k] = users;
  else if (k in all) delete all[k];
  else return;
  await writeSetting(PENDING_KEY, all);
}
// Al enviar una factura: si su proveedor tiene aprobadores pendientes en esa empresa, se ponen. Devuelve los avisos
export async function applyPendingApprovers(company: string, number: string) {
  const users = (await readSetting<Pending>(PENDING_KEY, {}))[`${company}|${number}`];
  if (!users) return [];
  const r = await vendorIn(company, number, users.map(userId => ({ userId, weight: 0 })));
  return r.warnings;
}

// Approval Users del proveedor en una empresa (los que ya tiene no se repiten). Devuelve los avisos de los que fallan
// (el % Weight es de solo lectura en la página: lo pone BC; solo se envían el proveedor y el usuario)
async function addApprovers(ctx: BcContext, page: string, number: string, users: ApprovalUser[]) {
  const f = await approvalFields(ctx, page);
  const have = new Set((await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${page}`, { $filter: `${f.no} eq '${number.replace(/'/g, "''")}'` }), ctx.token).catch(() => []))
    .map((r: any) => String(r[f.user] || '').toUpperCase()));
  const warnings: string[] = [];
  for (const u of users.filter(u => u.userId.trim() && !have.has(u.userId.trim().toUpperCase()))) {
    try { await bcRequest('POST', `${ctx.odataCompanyBase}/${page}`, ctx.token, { [f.no]: number, [f.user]: u.userId.trim().toUpperCase() }); }
    catch (e: any) { warnings.push(`Approval user ${u.userId} (${ctx.companyName}): ${e.message}`); }
  }
  return warnings;
}

// Cuentas bancarias del proveedor en GmbH → en otra empresa (las que ya tiene no se repiten), y la preferida igual que
// en GmbH: BC replica el proveedor sin ellas y el pago se hace desde la empresa de la factura
async function copyBankAccounts(ctx: BcContext, number: string) {
  const g = await gmbh();
  const page = await publishedPage(g, BANK_PAGES);
  if (!page) return [`The bank account was not added in ${ctx.companyName}: publish page 425 "Vendor Bank Account Card" in Web Services as Vendor_Bank_Account_Card, or add it by hand.`];
  const f = `Vendor_No eq '${number.replace(/'/g, "''")}'`;
  const card = (c: BcContext) => `${c.odataCompanyBase}/Vendor_Card_Excel('${encodeURIComponent(number.replace(/'/g, "''"))}')`;
  const [src, have, gCard, card0] = await Promise.all([
    bcFetchAll(odataUrl(`${g.odataCompanyBase}/${page.name}`, { $filter: f }), g.token),
    bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${page.name}`, { $filter: f }), ctx.token),
    bcFetchAll(odataUrl(`${g.odataCompanyBase}/Vendor_Card_Excel`, { $filter: `No eq '${number.replace(/'/g, "''")}'`, $select: 'No,Preferred_Bank_Account_Code' }), g.token),
    bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Vendor_Card_Excel`, { $filter: `No eq '${number.replace(/'/g, "''")}'`, $select: 'No,Preferred_Bank_Account_Code' }), ctx.token),
  ]);
  const codes = new Set(have.map((r: any) => String(r.Code || '')));
  const warnings: string[] = [];
  for (const b of src.filter((r: any) => !codes.has(String(r.Code || '')))) {
    const body: Record<string, unknown> = { Vendor_No: number, Code: b.Code };
    for (const k of ['Name', 'IBAN', 'SWIFT_Code', 'Bank_Account_No', 'Bank_Branch_No', 'Country_Region_Code', 'Currency_Code']) if (b[k]) body[k] = b[k];
    try { await bcRequest('POST', `${ctx.odataCompanyBase}/${page.name}`, ctx.token, body); codes.add(String(b.Code)); }
    catch (e: any) { warnings.push(`Bank account ${b.Code} (${ctx.companyName}): ${e.message}`); }
  }
  const preferred = String(gCard[0]?.Preferred_Bank_Account_Code || '');
  if (preferred && codes.has(preferred) && String(card0[0]?.Preferred_Bank_Account_Code || '') !== preferred) {
    try { await bcRequest('PATCH', card(ctx), ctx.token, { Preferred_Bank_Account_Code: preferred }); }
    catch (e: any) { warnings.push(`Preferred bank account (${ctx.companyName}): ${e.message}`); }
  }
  return warnings;
}

// ¿Está ya el proveedor en la empresa de la factura? (BC lo replica desde GmbH, sin los Approval Users ni la cuenta
// bancaria: cuando ya está, se le ponen allí los mismos que en GmbH, porque la factura se aprueba y se paga en su empresa)
export async function vendorIn(company: string, number: string, approvalUsers: ApprovalUser[] = []) {
  const ctx = await getBcContext(company);
  const rows = await bcFetchAll(odataUrl(`${ctx.apiBase}/vendors`, { $filter: `number eq '${number.replace(/'/g, "''")}'`, $select: 'number' }), ctx.token).catch(() => []);
  const warnings: string[] = [];
  if (rows.length) {
    await refreshVendorIndex(ctx).catch(() => {});
    if (company !== VENDOR_COMPANY) warnings.push(...await copyBankAccounts(ctx, number).catch((e: any) => [`Bank account (${company}): ${e.message}`]));
    if (company !== VENDOR_COMPANY && approvalUsers.some(u => u.userId.trim())) {
      const page = await publishedPage(ctx, APPROVAL_PAGES).catch(() => null);
      if (!page) warnings.push(`The Approval Users were not added in ${company}: publish page 50041 "Users Entity Posted Doc CRZ" in Web Services as Approval_Users, or add them by hand.`);
      else warnings.push(...await addApprovers(ctx, page.name, number, approvalUsers).catch((e: any) => [`Approval users (${company}): ${e.message}`]));
    }
    // Puestos todos: ya no quedan pendientes
    if (company !== VENDOR_COMPANY && !warnings.length) await setPending(company, number, null).catch(() => {});
  }
  return { available: rows.length > 0, warnings };
}

// Completa un proveedor ya creado: el país (si el código postal lo borró) y los Approval Users que faltan
export async function completeNewVendor(number: string, d: { country?: string; approvalUsers?: ApprovalUser[] }) {
  const ctx = await gmbh();
  const warnings: string[] = [];
  const card = `${ctx.odataCompanyBase}/Vendor_Card_Excel('${encodeURIComponent(number.replace(/'/g, "''"))}')`;
  const read = async () => (await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Vendor_Card_Excel`, { $filter: `No eq '${number.replace(/'/g, "''")}'`, $select: 'No,Country_Region_Code,Post_Code,City' }), ctx.token))[0];
  const before = await read();
  if (!before) throw new Error(`Vendor ${number} does not exist in CRAZE GmbH.`);
  if (d.country && before.Country_Region_Code !== d.country) {
    await bcRequest('PATCH', card, ctx.token, { Country_Region_Code: d.country });
    // Si al poner el país BC borró el código postal / la ciudad, se vuelven a poner
    const after = await read();
    if (after && (after.Post_Code !== before.Post_Code || after.City !== before.City)) await bcRequest('PATCH', card, ctx.token, { Post_Code: before.Post_Code, City: before.City });
  }
  const options = await newVendorOptions();
  if (d.approvalUsers?.length && options.approvalPage) {
    warnings.push(...await addApprovers(ctx, options.approvalPage, number, d.approvalUsers));
  }
  const final = await read();
  const approvers = options.approvalPage ? await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${options.approvalPage}`, { $filter: `No eq '${number.replace(/'/g, "''")}'` }), ctx.token).catch(() => []) : [];
  return { vendor: final, approvers, warnings };
}
