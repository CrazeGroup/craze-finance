import { getDocumentProxy, extractText } from 'unpdf';
import { bcFetchAll, BcContext, odataUrl } from '@/lib/bcClient';
import { readSetting } from '@/lib/reporting/cache';
import { attachFile, bcRequest } from '@/lib/bcWrite';

// Aduanas: el Einfuhrabgabenbescheid (PDF de ATLAS, "FMSG-SYS_TAX_ASSESSMENT-…") de cada declaración genera dos
// facturas de compra en BC, como se registran a mano:
// - ZOLL: proveedor 7300184 "ZOLL Aufschubkonto", artículo AA-00008 (Custom Duties), 1 × importe del Zoll, OHNE MWST.
// - EUST: proveedor 7300185 "EUST Aufschubkonto", artículo AA-00093 (Import Tax), dos líneas: +1 × EUSt con IVA EUST
//   (100 %, el IVA de importación deducible) y −1 × EUSt sin IVA, así la factura suma el importe de la EUSt.
// En las dos: Vendor Invoice No. = nº AT/C, fechas de registro/documento = "Erstellt am", vencimiento = Fällig (A-Frist)
// y Posting Description = Description 2 de las líneas = "<pedido N380> / <contenedor o AWB>".
// Proveedores y artículos se pueden cambiar con la setting customsConfig.

export type CustomsConfig = {
  zollVendor: string; eustVendor: string; zollItem: string; eustItem: string;
  zollVat: string; eustVat: string; noVat: string;
};
const DEFAULT_CONFIG: CustomsConfig = {
  zollVendor: '7300184', eustVendor: '7300185', zollItem: 'AA-00008', eustItem: 'AA-00093',
  zollVat: 'OHNE MWST', eustVat: 'EUST', noVat: 'OHNE MWST',
};
export const customsConfig = async () => ({ ...DEFAULT_CONFIG, ...(await readSetting<Partial<CustomsConfig>>('customsConfig', {})) });

export type Duty = { type: string; code: string; amount: number; due: string };
// Posición de la declaración (parte "Beleg"): código arancelario aplicado, descripción y nº de artículo si los ponen
export type CustomsPosition = {
  pos: number; tariff: string; description: string; articles: string[];
  packages: number | null; value: number | null; dutyRate: number | null; duty: number | null;
  // Abschließend festgesetzt (X) = definitiva; Nicht abschließend festgesetzt (X) = no definitiva; null = no consta
  final?: boolean | null;
  // "Positionsbefund" del Bescheid (resultado de la inspección): describe lo que han visto (p. ej. "Sticky Hand")
  findings?: string;
};
export type CustomsDoc = {
  file: string; atc: string; registration: string; lrn: string; date: string;
  orders: string[]; transport: string[]; duties: Duty[]; positions: CustomsPosition[];
  zoll: number; zollDue: string; eust: number; eustDue: string; total: number | null;
  description: string; warnings: string[];
  // Despacho de DHL Express (Hub Leipzig); nizza = "Registrierkz. für NIZZA" (AT/C/0040/M02Q6N/06/2026/5604), con el que a
  // veces se registra la factura Zoll en vez del AT/C
  dhl?: boolean; nizza?: string;
  // No es un Bescheid: statement = extracto mensual de la Bundeskasse (Kontoauszug ZA-120, cuenta de aplazamiento);
  // scanned = PDF sin texto
  kind?: 'statement' | 'scanned';
};

const iso = (d: string) => { const m = d.match(/(\d\d)\.(\d\d)\.(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : ''; };
const amount = (s: string) => parseFloat(s.replace(/\./g, '').replace(',', '.')) || 0;
const between = (t: string, from: string, to: RegExp) => {
  const i = t.indexOf(from);
  if (i < 0) return '';
  const rest = t.slice(i + from.length);
  const j = rest.search(to);
  return j < 0 ? rest : rest.slice(0, j);
};

export async function parseCustomsPdf(file: string, data: Uint8Array): Promise<CustomsDoc> {
  const pdf = await getDocumentProxy(data);
  const { text } = await extractText(pdf, { mergePages: true });
  const t = text.replace(/\s+/g, ' ');
  const warnings: string[] = [];

  // AT/C con barras o, en el formato de M+F Spedition, junto: ATC400001240420265351 = AT/C/40/000124/04/2026/5351
  const compactAtc = t.match(/\bATC(\d{2})(\d{6})(\d{2})(\d{4})(\d{4})\b/);
  const atc = t.match(/(AT\/C\/[\w/]+\/\d{4})/)?.[1] || (compactAtc ? `AT/C/${compactAtc.slice(1).join('/')}` : '');
  // Dos formatos: el de los agentes (Meyer's: "Erstellt am", tabla Abgaben, parte "Beleg") y el de DHL Express
  // (Leipzig, 5604: "Datum der Erstellung:", "Art der Abgabe: …", "Position 1 von 1 … Warentarifnummer:")
  const registration = t.match(/Einfuhrabgabenbescheid (\d{2}[A-Z]{2}\w{14})/)?.[1] || t.match(/MRN: (\d{2}[A-Z]{2}\w{14})/)?.[1] || '';
  const lrn = t.match(/Bezugsnr\.\/LRN\*? (\S+)/)?.[1] || t.match(/Bezugsnummer \(LRN\): (\S+)/)?.[1] || t.match(/\bLRN (\d\S*)/)?.[1] || '';
  const date = iso(t.match(/Erstellt am (\d\d\.\d\d\.\d{4})/)?.[1] || t.match(/CUSTAX\w+ (\d\d\.\d\d\.\d{4})/)?.[1] || t.match(/Datum der Erstellung: (\d\d\.\d\d\.\d{4})/)?.[1] || t.match(/Registrierdatum (\d\d\.\d\d\.\d{4})/)?.[1] || '');

  // Tabla "Abgaben" (la primera): Abgabenart, Buch-Schl., Betrag in EUR, … Fällig (A-Frist)
  const abgaben = between(t, 'Abgaben Abgabenart Buch-Schl.', /Gesamtabgabensumme/);
  const duties: Duty[] = [];
  for (const m of abgaben.matchAll(/([A-Za-zÄÖÜäöü]+) ([A-Z]\d{4}) ([\d.]*\d,\d{2}) .*?(\d\d\.\d\d\.\d{4})/g)) {
    duties.push({ type: m[1], code: m[2], amount: amount(m[3]), due: iso(m[4]) });
  }
  // DHL: "Art der Abgabe: A0000 - Zölle (…) (ZOLLEU) Abgabenbetrag je Art der Abgabe: 5,44 EUR … Fälligkeit: 16.08.2026"
  if (!duties.length) {
    const head = t.split(/Positionsnummer: 1 /)[0];
    for (const m of head.matchAll(/Art der Abgabe: ([A-Z]\d{4}) - .*?\((\w+)\) Abgabenbetrag je Art der Abgabe: ([\d.]*\d,\d{2}) EUR.*?Fälligkeit: (\d\d\.\d\d\.\d{4})/g)) {
      duties.push({ type: m[2], code: m[1], amount: amount(m[3]), due: iso(m[4]) });
    }
  }
  // M+F: "Aufstellung der Abgaben … ZOLLEU E S 094875 16.05.2026 (DE2159864) Craze GmbH A0000 E 6.609,16 EUST E KA … B0000 E 20.574,82"
  if (!duties.length) {
    for (const m of between(t, 'Aufstellung der Abgaben', /Gesamtabgabenbetrag/).matchAll(/([A-Z]{3,8}) [EF] \S+ \d+ (\d\d\.\d\d\.\d{4}) .*?([A-Z]\d{4}) [EF] ([\d.]*\d,\d{2})/g)) {
      duties.push({ type: m[1] === 'EUST' ? 'EUSt' : m[1], code: m[3], amount: amount(m[4]), due: iso(m[2]) });
    }
  }
  const totalMatch = t.match(/Gesamtabgabensumme in EUR ([\d.]*\d,\d{2})/) || t.match(/Abgabensumme \/ WKZ: ([\d.]*\d,\d{2}) \/ EUR/) || t.match(/Gesamtabgabenbetrag ([\d.]*\d,\d{2})/);
  const total = totalMatch ? amount(totalMatch[1]) : null;
  const isEust = (d: Duty) => /^eust$/i.test(d.type);
  const zollDuties = duties.filter(d => !isEust(d)), eustDuties = duties.filter(isEust);
  const round = (v: number) => Math.round(v * 100) / 100;
  const zoll = round(zollDuties.reduce((s, d) => s + d.amount, 0));
  const eust = round(eustDuties.reduce((s, d) => s + d.amount, 0));
  if (!duties.length) warnings.push('The Abgaben table (Zoll and EUSt amounts) was not found.');
  if (total != null && Math.abs(total - zoll - eust) > 0.01) warnings.push(`Zoll + EUSt (${zoll + eust}) does not match the Gesamtabgabensumme (${total}).`);
  if (zollDuties.length > 1) warnings.push(`Several duty types go to the Zoll invoice: ${zollDuties.map(d => d.type).join(', ')}.`);

  // Pedido (Unterlagen N380) y transporte: contenedor(es) o, en aéreo, el AWB (N740/N741). Solo están en la parte "Beleg".
  const unterlagen = between(t, 'Unterlagen** Bereich Art Nummer Datum', /Beendigung SumA|Dieses Dokument/);
  const docs = Array.from(unterlagen.matchAll(/\d ([A-Z0-9]{4}) (\S+) \d\d\.\d\d\.\d{4}/g)).map(m => ({ type: m[1], no: m[2] }));
  // DHL: "Art der Unterlage: N380 - Handelsrechnung Nummer der Unterlage: NEUE RG DE20260071101 Kz. …"; el AWB es la Sendungsnummer
  const dhlOrders = Array.from(t.matchAll(/Art der Unterlage: N380 - Handelsrechnung Nummer der Unterlage: (.+?) Kz\./g)).map(m => m[1].trim()).filter(x => !/^(ohne|siehe)/i.test(x));
  const orders = Array.from(new Set([...docs.filter(d => d.type === 'N380').map(d => d.no), ...dhlOrders]));
  const containers = Array.from(new Set(between(t, 'Container**', /Unterlagen\*\*|Beendigung SumA/).match(/[A-Z]{4}\d{7}/g) || []));
  const awb = t.match(/Sendungsnummer: (\d{8,12})/)?.[1];
  // M+F: el contenedor en la referencia interna ("Interne Ref. * Craze MSKU1769567")
  const mfContainer = t.match(/Interne Ref\.\s*\*?[^|]{0,60}?\b([A-Z]{4}\d{7})\b/)?.[1];
  if (mfContainer && !containers.includes(mfContainer)) containers.push(mfContainer);
  const transport = containers.length ? containers : Array.from(new Set([...docs.filter(d => d.type === 'N740' || d.type === 'N741').map(d => d.no), ...(awb ? [awb] : [])]));
  if (!orders.length) warnings.push('The PDF does not include the order (Unterlagen N380): enter the description manually.');
  if (!transport.length) warnings.push('The PDF includes no container or AWB: add it to the description.');
  if (!atc) warnings.push('The AT/C no. was not found.');

  // Sin parte "Beleg" (algunos PDF solo traen el Bescheid): las posiciones del Bescheid, sin descripción ni Artikel Nr.
  const fromBeleg = parsePositions(t);
  const fromDhl = fromBeleg.length ? [] : parseDhlPositions(t);
  const fromMf = fromBeleg.length || fromDhl.length ? [] : parseMfPositions(t);
  const positions = fromBeleg.length ? fromBeleg : fromDhl.length ? fromDhl : fromMf.length ? fromMf : parseBescheidPositions(t);
  // Por posición: definitiva o no ("Abschließend festgesetzt (X) Nicht abschließend festgesetzt ( ) Position 2") y el
  // Positionsbefund del Bescheid
  const finals = new Map<number, boolean>();
  for (const m of t.matchAll(/Abschließend festgesetzt \((.?)\) Nicht abschließend festgesetzt \((.?)\) Position (\d+)/g)) {
    const pos = Number(m[3]);
    if (!finals.has(pos) && (m[1] === 'X' || m[2] === 'X')) finals.set(pos, m[1] === 'X');
  }
  // DHL: "Positionsnummer: 1 … Kz. Erledigung (Position): 5 - Abschließende Festsetzung …"
  for (const m of t.matchAll(/Positionsnummer: (\d+) .{0,200}?Kz\. Erledigung \(Position\): \d+ - (\S+)/g)) {
    if (!finals.has(Number(m[1]))) finals.set(Number(m[1]), /^abschlie/i.test(m[2]));
  }
  const findings = new Map<number, string>();
  // Solo en el Bescheid (antes de la parte "Beleg", que repite el texto)
  const blocks = t.split('Beleg für den Beteiligten')[0].split(/Position (\d+) Berechnungsgrundlage/);
  for (let i = 1; i < blocks.length; i += 2) {
    const f = blocks[i + 1].match(/Positionsbefund (.*?) (?:Beschau Mitteilung|Erledigung Mitteilung|Vorgelegte Unterlagen|Angewandte Begünstigung|ZODIAK)/)?.[1];
    if (f) findings.set(Number(blocks[i]), f.trim());
  }
  for (const p of positions) {
    if (finals.has(p.pos)) p.final = finals.get(p.pos)!; else if (p.final === undefined) p.final = null;
    if (findings.has(p.pos)) p.findings = findings.get(p.pos);
  }
  const dhl = /DHL Hub Leipzig|DHL Express/i.test(t);
  const nizza = t.match(/Registrierkz\. für NIZZA: (AT\/C\/\S+)/)?.[1] || '';
  if (!positions.length) warnings.push(dhl ? 'DHL Express clearance: the PDF does not include the tariff codes of the positions.' : 'The positions (Warennummer) were not found in the PDF.');
  else if (positions.some(p => p.final === false)) warnings.push(`Provisional positions (Nicht abschließend festgesetzt): ${positions.filter(p => p.final === false).map(p => p.pos).join(', ')}.`);
  else if (!fromBeleg.length && !fromDhl.length && !fromMf.length) warnings.push('The PDF does not include the "Beleg" part: positions read from the Bescheid (code, Zollwert and Zoll %, without description or Artikel Nr.).');

  const description = [orders.join(', '), transport.join(', ')].filter(Boolean).join(' / ');
  return {
    file, atc, registration, lrn, date, orders, transport, duties, positions, dhl, ...(nizza ? { nizza } : {}),
    ...(t.trim().length < 30 ? { kind: 'scanned' as const } : /Kontoauszug \(ZA-120\)/.test(t) ? { kind: 'statement' as const } : {}),
    zoll, zollDue: zollDuties[0]?.due || '', eust, eustDue: eustDuties[0]?.due || '', total, description, warnings,
  };
}

// Posiciones del formato de M+F Spedition ("Position 1 Erledigung 5 … Abschließend festgesetzt ( ● ) Nicht abschließend
// festgesetzt ( ) … Zollwert * 101.679,39 EUR … Warennummer * 33073000000 Warenbeschreibung * Badebomben … Eigenmasse …
// Packstückanzahl * 3873 CT … Abgabengruppe Zoll … Abgabenbetrag 6.609,16 … Grad/Prozent 6,50 Zollwert")
function parseMfPositions(t: string): CustomsPosition[] {
  const parts = t.split(/Position (\d+) Erledigung /);
  const out: CustomsPosition[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const b = parts[i + 1].split(/Position \d+ Erledigung |Zollwertberechnung/)[0];
    const tariff = b.match(/Warennummer \*? ?(\d{8,11})/)?.[1] || '';
    if (!tariff) continue;
    const description = (b.match(/Warenbeschreibung \*? ?(.*?) (Eigenmasse|Packstückanzahl|Rohmasse)/)?.[1] || '').trim();
    const zoll = b.match(/Abgabengruppe Zoll .*?Abgabenbetrag ([\d.]*\d,\d{2}) .*?Grad\/Prozent ([\d.]*\d(?:,\d+)?)/);
    const fin = b.match(/Abschließend festgesetzt \( ?(\S?) ?\) Nicht abschließend festgesetzt \( ?(\S?) ?\)/);
    const articles = new Set<string>();
    for (const m of description.replace(/ /g, '').matchAll(/Artikel-?Nr\.?:?((?:\d{3,7}[\/,;]?)+)/gi)) for (const a of m[1].split(/[\/,;]/)) if (a) articles.add(a);
    out.push({
      pos: Number(parts[i]), tariff, description, articles: Array.from(articles),
      packages: b.match(/Packstückanzahl \*? ?(\d+)/) ? Number(b.match(/Packstückanzahl \*? ?(\d+)/)![1]) : null,
      value: b.match(/Zollwert \*? ?([\d.]*\d,\d{2}) EUR/) ? amount(b.match(/Zollwert \*? ?([\d.]*\d,\d{2}) EUR/)![1]) : null,
      dutyRate: zoll ? amount(zoll[2]) : null, duty: zoll ? amount(zoll[1]) : null,
      final: fin ? (fin[1] && fin[1] !== ')' ? true : fin[2] && fin[2] !== ')' ? false : null) : null,
    });
  }
  return out;
}

// Posiciones del formato DHL ("Position 1 von 1 … Warentarifnummer: 33073000000 Warenbezeichnung: BADESALZ … Rechnungswert:
// … Zollwert: 83,70 EUR 6,5% 5,44 Zölle")
function parseDhlPositions(t: string): CustomsPosition[] {
  const parts = t.split(/Position (\d+) von \d+ /);
  const out: CustomsPosition[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const b = parts[i + 1].split(/Position \d+ von \d+ /)[0];
    const tariff = b.match(/Warentarifnummer: (\d{8,11})/)?.[1] || '';
    if (!tariff) continue;
    const description = (b.match(/Warenbezeichnung: (.*?) (Rechnungswert|Ursprungsland|Beschreibung des Wertes):/)?.[1] || '').trim();
    const z = b.match(/\(ZOLLEU\) Zollwert: ([\d.]*\d,\d{2}) EUR ([\d.]*\d(?:,\d+)?)% ([\d.]*\d,\d{2})/);
    const articles = new Set<string>();
    for (const m of description.replace(/ /g, '').matchAll(/Artikel-?Nr\.?:?((?:\d{3,7}[\/,;]?)+)/gi)) for (const a of m[1].split(/[\/,;]/)) if (a) articles.add(a);
    out.push({
      pos: Number(parts[i]), tariff, description, articles: Array.from(articles), packages: null,
      value: z ? amount(z[1]) : null, dutyRate: z ? amount(z[2]) : null, duty: z ? amount(z[3]) : null,
    });
  }
  return out;
}

// Posiciones del Bescheid ("Position 1 Berechnungsgrundlage Zollwert 79388,74 Warennummer** 3307 3000 000 …
// 01 ZOLLEU 5160,27 5160,27 EUR … ZOLLEU 6,50 00"), cuando el PDF no trae la parte "Beleg"
function parseBescheidPositions(t: string): CustomsPosition[] {
  const parts = t.split(/Position (\d+) Berechnungsgrundlage/);
  const out: CustomsPosition[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const b = parts[i + 1].split(/Position \d+ Berechnungsgrundlage|ZODIAK/)[0];
    const tariff = b.match(/Warennummer\*\* (\d{4} ?\d{4} ?\d{0,3})/)?.[1].replace(/ /g, '') || '';
    if (!tariff) continue;
    const value = b.match(/Zollwert ([\d.]*\d,\d{2})/)?.[1];
    const duty = b.match(/\d{2} ZOLLEU ([\d.]*\d,\d{2}) ([\d.]*\d,\d{2}) EUR/)?.[2];
    const rate = b.match(/ZOLLEU ([\d.]*\d,\d+) \d{2} /)?.[1];
    out.push({
      pos: Number(parts[i]), tariff, description: '', articles: [], packages: null,
      value: value ? amount(value) : null, dutyRate: rate ? amount(rate) : null, duty: duty ? amount(duty) : null,
    });
  }
  return out;
}

// Posiciones de la parte "Beleg für den Beteiligten" (la primera parte, el Bescheid, solo trae Warennummer y Zollwert).
// Se quitan la cabecera y el pie que se repiten en cada página, que pueden caer en medio de una posición.
function parsePositions(t: string): CustomsPosition[] {
  const start = t.indexOf('Beleg für den Beteiligten');
  if (start < 0) return [];
  const beleg = t.slice(start)
    .replace(/Hauptzollamt .{0,200}?Beleg für den Beteiligten Zollanmeldung \/ Einfuhrabgabenbescheid \S+ AT\/C\/\S+ CUSTAX\w+ \d\d\.\d\d\.\d{4}( \d{14}( [A-Z0-9]{1,6}(?= ))?)?/g, ' ')
    .replace(/ZODIAK\S* \/ ATLAS [\d.]+ \d\d\.\d\d\.\d{4} \/ \d\d:\d\d:\d\d Seite: \d+/g, ' ')
    .replace(/\s+/g, ' ');
  const parts = beleg.split(/Abschließend festgesetzt \(.?\) Nicht abschließend festgesetzt \(.?\) Position (\d+)/);
  const positions: CustomsPosition[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const b = parts[i + 1];
    const tariff = b.match(/Warennummer\*\* (\d{4} ?\d{4} ?\d{0,3})/)?.[1].replace(/ /g, '') || '';
    if (!tariff) continue;
    const description = (b.match(/Warenbezeichnung\*\* (.*?) Packstücke/)?.[1] || '').trim();
    // "Artikel Nr.: 80207/80665", "Artikel Nr: 76880,76798", "Artikel Nr.: 35597;39854" (en la descripción o en Positionszusatz)
    // Los saltos de línea parten palabras y números ("Artike l Nr.: 81 914"): se buscan en el texto sin espacios
    const articles = new Set<string>();
    for (const m of b.replace(/ /g, '').matchAll(/Artikel-?Nr\.?:?((?:\d{3,7}[\/,;]?)+)/gi)) {
      for (const a of m[1].split(/[\/,;]/)) if (a) articles.add(a);
    }
    const zoll = b.match(/ZOLLEU [\d.]*\d,\d{2} EUR ([\d.]*\d,\d+) Prozent( [A-Z0-9]+)? ([\d.]*\d,\d{2})/);
    positions.push({
      pos: Number(parts[i]), tariff, description, articles: Array.from(articles),
      packages: b.match(/Packstücke, Art\*\* (\d+)/) ? Number(b.match(/Packstücke, Art\*\* (\d+)/)![1]) : null,
      value: b.match(/Zollwert ([\d.]*\d,\d{2}) EUR/) ? amount(b.match(/Zollwert ([\d.]*\d,\d{2}) EUR/)![1]) : null,
      dutyRate: zoll ? amount(zoll[1]) : null,
      duty: zoll ? amount(zoll[3]) : null,
    });
  }
  return positions;
}

// ---------- BC ----------

const q = (s: string) => s.replace(/'/g, "''");

// Facturas ya existentes con ese nº AT/C (registradas o pendientes), para no duplicarlas
export async function existingInvoices(ctx: BcContext, atc: string, cfg: CustomsConfig) {
  const variants = [atc, `${atc}.`].map(v => `'${q(v)}'`);
  const [posted, open] = await Promise.all([
    bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Posted_Purchase_Invoice_Excel`, {
      $filter: variants.map(v => `Vendor_Invoice_No eq ${v}`).join(' or '),
      $select: 'No,Buy_from_Vendor_No,Posting_Date',
    }), ctx.token).catch(() => [] as any[]),
    bcFetchAll(odataUrl(`${ctx.customApiBase}/purchaseHeaders`, {
      $filter: `documentType eq 'Invoice' and (${variants.map(v => `vendorInvoiceNo eq ${v}`).join(' or ')})`,
      $select: 'no,buyFromVendorNo,postingDate',
    }), ctx.token).catch(() => [] as any[]),
  ]);
  const kind = (vendor: string) => (vendor === cfg.zollVendor ? 'zoll' : vendor === cfg.eustVendor ? 'eust' : 'otro');
  return [
    ...posted.map((r: any) => ({ no: r.No, kind: kind(r.Buy_from_Vendor_No), posted: true, date: r.Posting_Date })),
    ...open.map((r: any) => ({ no: r.no, kind: kind(r.buyFromVendorNo), posted: false, date: r.postingDate })),
  ];
}

export type InvoiceInput = { kind: 'zoll' | 'eust'; amount: number; dueDate: string };
export type CreateInput = { atc: string; date: string; description: string; invoices: InvoiceInput[]; force?: boolean };

const bc = bcRequest;

// Crea en BC (sin registrar) una factura de compra por importe. La API custom (purchaseHeaders/purchaseLines) es
// de solo lectura: cabecera y líneas por la API v2 (purchaseInvoices + purchaseInvoiceLines: Description 2 y taxCode =
// VAT Prod. Posting Group) y la Posting Description, que v2 no tiene, por la página OData purchaseDocuments (por SystemId).
// Devuelve las creadas, avisos y, si una falla, el error (las anteriores se quedan creadas)
// pdf: el Einfuhrabgabenbescheid, que se adjunta a cada factura (Attachments de BC, v2 documentAttachments)
export async function createInvoices(ctx: BcContext, input: CreateInput, cfg: CustomsConfig, pdf?: { name: string; data: Uint8Array }) {
  const created: { kind: string; no: string; amount: number }[] = [];
  const warnings: string[] = [];
  const description = input.description.substring(0, 100);
  const description2 = input.description.substring(0, 50);
  try {
    for (const inv of input.invoices) {
      if (!(inv.amount > 0)) continue;
      const zoll = inv.kind === 'zoll';
      const head = await bc('POST', `${ctx.apiBase}/purchaseInvoices`, ctx.token, {
        vendorNumber: zoll ? cfg.zollVendor : cfg.eustVendor, invoiceDate: input.date, postingDate: input.date, vendorInvoiceNumber: input.atc,
      });
      const id: string = head.id, no: string = head.number;
      const headUrl = `${ctx.apiBase}/purchaseInvoices(${id})`;
      try {
        // Vencimiento después de la fecha (la fecha de factura lo recalcula con los términos de pago del proveedor)
        if (inv.dueDate) await bc('PATCH', headUrl, ctx.token, { dueDate: inv.dueDate });
        // Al poner el proveedor, BC añade sus líneas estándar (códigos de compra estándar del proveedor: 3,90 en ZOLL,
        // ±21,64 en EUST); en las facturas registradas no están, así que se quitan antes de añadir las nuestras
        const auto = await bc('GET', `${headUrl}/purchaseInvoiceLines?$select=id`, ctx.token);
        for (const l of auto?.value || []) await bc('DELETE', `${headUrl}/purchaseInvoiceLines(${l.id})`, ctx.token);
        const lines = zoll
          ? [{ quantity: 1, vat: cfg.zollVat }]
          : [{ quantity: 1, vat: cfg.eustVat }, { quantity: -1, vat: cfg.noVat }];
        for (const l of lines) {
          await bc('POST', `${headUrl}/purchaseInvoiceLines`, ctx.token, {
            lineType: 'Item', lineObjectNumber: zoll ? cfg.zollItem : cfg.eustItem,
            quantity: l.quantity, unitCost: inv.amount, description2, taxCode: l.vat,
          });
        }
      } catch (e) {
        // No dejar una factura a medias
        await bc('DELETE', headUrl, ctx.token).catch(() => {});
        throw e;
      }
      created.push({ kind: inv.kind, no, amount: inv.amount });
      if (pdf) {
        try {
          await attachFile(ctx, id, pdf);
        } catch (e: any) {
          warnings.push(`${no}: could not attach the PDF (${String(e.message).substring(0, 160)}), attach it in BC.`);
        }
      }
      try {
        await bc('PATCH', `${ctx.odataCompanyBase}/purchaseDocuments(${id})`, ctx.token, { postingDescription: description });
      } catch (e: any) {
        warnings.push(`${no}: could not set the Posting Description (${String(e.message).substring(0, 160)}), enter it in BC.`);
      }
    }
  } catch (e: any) {
    return { created, warnings, error: e.message as string };
  }
  return { created, warnings, error: null };
}

// ---------- Códigos arancelarios ----------
// Compara el código arancelario aplicado en cada posición con el Tariff No. de la ficha de los artículos importados.
// Los artículos salen de la factura de China del pedido (Unterlagen N380 = Vendor Invoice No. de la factura con forma de
// pago CHINA TRF, mismas tres partes en cualquier orden: "MRM-254-2248" = "2248-MRM-254"), registrada o pendiente, con los
// componentes de los displays (BOM de ensamblado: el FSDU se declara desglosado en su contenido). Cada artículo se
// asigna a una posición por el "Artikel Nr." que trae la posición, si solo hay una posición a esa, y si no por descripción.

export type TariffItem = {
  no: string; description: string; qty: number; parent?: string; inInvoice: boolean; display: boolean;
  bcTariff: string; bcRate: number | null; via: 'artikel' | 'unica' | 'descripcion' | 'display' | ''; score?: number;
  status: 'ok' | 'ok8' | 'distinto' | 'sin_codigo' | 'sin_ficha';
  note?: string;
  // Diferencia aceptada automáticamente (p. ej. display declarado como packaging)
  accepted?: string;
};
export type TariffPosition = CustomsPosition & { items: TariffItem[]; qty: number };
export type TariffCheck = {
  invoices: { no: string; vendorInvoiceNo: string; vendor: string; posted: boolean; paymentMethod: string }[];
  positions: TariffPosition[]; unassigned: TariffItem[]; warnings: string[];
};

const orderKey = (s: string) => {
  const letters = s.match(/[A-Z]{2,4}/i)?.[0]?.toUpperCase(), n3 = s.match(/(?<!\d)\d{3}(?!\d)/)?.[0], n4 = s.match(/(?<!\d)\d{4}(?!\d)/)?.[0];
  return letters && n3 && n4 ? `${letters}-${n3}-${n4}` : s.trim().toUpperCase();
};
const digits = (s: string) => (s || '').replace(/\D/g, '');
// Tariff No. de la ficha: uno, o dos para los artículos con figuras dentro ("950590000/950300499": el artículo y sus
// figuras, que aduanas declara en dos posiciones: la del artículo y la siguiente "Figur(en) zu Position N" al 0 %)
export const bcCode = (raw: unknown) => String(raw ?? '').split('/').map(digits).filter(Boolean).join('/');
const matchCode = (bc: string, t: string): 'ok' | 'ok8' | null =>
  bc === t || (bc.length < t.length && t.startsWith(bc)) ? 'ok' : bc.slice(0, 8) === t.slice(0, 8) ? 'ok8' : null;
// Posiciones "Figuren zu Position 2" / "Figur zu Positiom 2": posición principal → código declarado para sus figuras
export function figureTariffs(positions: { pos: number; tariff: string; description: string }[]) {
  const out = new Map<number, string>();
  for (const p of positions) {
    const m = p.description.match(/Figur\w*\s*zu\s*Posit\w*\s*(\d+)/i);
    if (m) out.set(Number(m[1]), p.tariff);
  }
  return out;
}
// Estado de un artículo: su Tariff No. en BC frente al código declarado en la posición ('' = sin posición) y, si en BC
// lleva figuras, frente al de la posición de sus figuras. Con un solo código en BC no hace falta posición de figuras;
// con los dos, sí
export function tariffStatus(hasCard: boolean, bcTariff: string, tariff: string, figure?: string | null): { status: TariffItem['status']; note?: string } {
  if (!hasCard) return { status: 'sin_ficha' };
  if (!bcTariff) return { status: 'sin_codigo' };
  if (!tariff) return { status: 'ok' };
  const [main, fig] = bcTariff.split('/');
  const st = matchCode(main, tariff);
  if (!fig || !st) return { status: st || 'distinto' };
  if (!figure) return { status: 'distinto', note: 'In BC it has figures (two codes), but customs has not declared the "Figuren zu Position" position for them' };
  const fs = matchCode(fig, figure);
  if (!fs) return { status: 'distinto', note: `Figures declared with ${figure}, in BC ${fig}` };
  return { status: st === 'ok' && fs === 'ok' ? 'ok' : 'ok8' };
}
// Display (FSDU) con su contenido en el BOM: aduanas declara los artículos de dentro y el display solo como packaging al
// 0 %, así que su Tariff No. (genérico) no coincide. Con la posición al 0 % se da por bueno
export const DISPLAY_PACKAGING = 'Display (FSDU): customs declares its contents (BOM) separately, the difference is due to the packaging, declared at 0 %';
export function acceptDisplay(st: { status: TariffItem['status']; note?: string }, display: boolean, dutyRate: number | null | undefined) {
  return display && st.status === 'distinto' && dutyRate === 0 ? { status: 'ok' as const, accepted: DISPLAY_PACKAGING } : st;
}
// Ficha de un artículo para el control de códigos (Tariff No., % arancel, descripción)
export async function itemTariffCard(ctx: BcContext, no: string) {
  const rows = await bcFetchAll(odataUrl(`${ctx.customApiBase}/items`, {
    $filter: `no eq '${q(no)}'`, $select: 'no,description,tariffNo,tariff',
  }), ctx.token);
  const c = rows[0];
  return c ? { description: String(c.description || ''), bcTariff: bcCode(c.tariffNo), bcRate: c.tariff != null && c.tariff !== '' ? Number(c.tariff) : null } : null;
}
const baseNo = (no: string) => no.match(/^\d+/)?.[0] || no;
const inFilter = (field: string, values: string[]) => values.map(v => `${field} eq '${q(v)}'`).join(' or ');
async function chunked<T>(values: string[], size: number, fn: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const parts: string[][] = [];
  for (let i = 0; i < values.length; i += size) parts.push(values.slice(i, i + size));
  return (await Promise.all(parts.map(fn))).flat();
}

// Palabras de la descripción del artículo que aparecen en la de la posición (sin espacios: el PDF parte palabras)
const GENERIC = new Set(['inkee', 'top', 'fashion', 'craze', 'the', 'and', 'for', 'with', 'mit', 'und', 'der', 'die', 'das', 'pcs', 'set', 'new']);
const squash = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
function descScore(texts: string[], target: string) {
  let best = 0;
  for (const text of texts) {
    const words = Array.from(new Set(text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/)))
      .filter(w => w.length >= 3 && !GENERIC.has(w) && !/^\d+$/.test(w));
    if (!words.length) continue;
    const total = words.reduce((s, w) => s + w.length, 0);
    const found = words.filter(w => target.includes(w)).reduce((s, w) => s + w.length, 0);
    best = Math.max(best, found / total);
  }
  return best;
}

export async function checkTariffs(ctx: BcContext, orders: string[], positions: CustomsPosition[]): Promise<TariffCheck> {
  const warnings: string[] = [];
  const keys = new Set(orders.map(orderKey));
  const n4s = Array.from(new Set(orders.map(o => o.match(/(?<!\d)\d{4}(?!\d)/)?.[0]).filter(Boolean) as string[]));

  // Facturas de China del pedido: registradas y pendientes de registrar
  const [posted, open] = await Promise.all([
    chunked(n4s, 5, part => bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/Posted_Purchase_Invoice_Excel`, {
      $filter: part.map(n => `contains(Vendor_Invoice_No,'${n}')`).join(' or '),
      $select: 'No,Vendor_Invoice_No,Buy_from_Vendor_Name,Payment_Method_Code',
    }), ctx.token)),
    chunked(n4s, 5, part => bcFetchAll(odataUrl(`${ctx.customApiBase}/purchaseHeaders`, {
      $filter: `documentType eq 'Invoice' and (${part.map(n => `contains(vendorInvoiceNo,'${n}')`).join(' or ')})`,
      $select: 'no,vendorInvoiceNo,buyFromVendorName,paymentMethodCode',
    }), ctx.token).catch(() => [] as any[])),
  ]);
  let invoices = [
    ...posted.map((r: any) => ({ no: r.No, vendorInvoiceNo: r.Vendor_Invoice_No, vendor: r.Buy_from_Vendor_Name, posted: true, paymentMethod: r.Payment_Method_Code || '' })),
    ...open.map((r: any) => ({ no: r.no, vendorInvoiceNo: r.vendorInvoiceNo, vendor: r.buyFromVendorName, posted: false, paymentMethod: r.paymentMethodCode || '' })),
  ].filter(i => keys.has(orderKey(i.vendorInvoiceNo)));
  if (invoices.some(i => i.paymentMethod === 'CHINA TRF')) invoices = invoices.filter(i => i.paymentMethod === 'CHINA TRF');
  if (!orders.length) warnings.push('The PDF does not include the order (N380): only the items with "Artikel Nr." are compared.');
  else if (!invoices.length) warnings.push(`China invoice ${orders.join(', ')} not found in BC: only the items with "Artikel Nr." are compared.`);
  else if (invoices.length > keys.size) warnings.push(`There are several invoices with the same no. (${invoices.map(i => `${i.no} ${i.vendorInvoiceNo}`).join(', ')}): their quantities are added up.`);

  // Líneas de artículo de esas facturas
  const lines = (await Promise.all(invoices.map(inv => bcFetchAll(odataUrl(inv.posted ? `${ctx.customApiBase}/purchInvLines` : `${ctx.customApiBase}/purchaseLines`, {
    $filter: `${inv.posted ? '' : "documentType eq 'Invoice' and "}documentNo eq '${q(inv.no)}' and type eq 'Item'`,
    $select: 'no,description,quantity',
  }), ctx.token)))).flat();
  const qtyByItem = new Map<string, number>();
  for (const l of lines) if (l.no) qtyByItem.set(l.no, (qtyByItem.get(l.no) || 0) + (Number(l.quantity) || 0));

  // Componentes de los displays (un nivel)
  const invoiceItems = Array.from(qtyByItem.keys());
  const bom = invoiceItems.length ? await chunked(invoiceItems, 15, part => bcFetchAll(odataUrl(`${ctx.customApiBase}/bomComponents`, {
    $filter: inFilter('parentItemNo', part), $select: 'parentItemNo,type,no,quantityPer',
  }), ctx.token)) : [];
  const displays = new Set(bom.map((c: any) => c.parentItemNo));
  const candidates = new Map<string, { no: string; qty: number; parent?: string; inInvoice: boolean }>();
  for (const [no, qty] of qtyByItem) candidates.set(no, { no, qty, inInvoice: true });
  for (const c of bom.filter((c: any) => c.type === 'Item' && c.no)) {
    const qty = (qtyByItem.get(c.parentItemNo) || 0) * (Number(c.quantityPer) || 0);
    const prev = candidates.get(c.no);
    if (prev) prev.qty += qty;
    else candidates.set(c.no, { no: c.no, qty, parent: c.parentItemNo, inInvoice: true });
  }

  // Asignación: 1) Artikel Nr. de la posición (nº exacto o nº base sin sufijo: 76613 → 76613W2X)
  const assigned = new Map<string, { pos: number; via: TariffItem['via']; score?: number }>();
  const extra = new Map<string, number>(); // nº de artículo del PDF que no está en la factura → posición
  // Un artículo puede venir en el Artikel Nr. de varias posiciones (error del agente de aduanas: el 85073 en la posición 1,
  // con otros, y en la 2, solo): se decide después, con su ficha
  const multi = new Map<string, number[]>();
  for (const p of positions) {
    for (const a of p.articles) {
      const hits = Array.from(candidates.values()).filter(c => c.no === a || baseNo(c.no) === a);
      for (const h of hits) {
        if (!assigned.has(h.no)) assigned.set(h.no, { pos: p.pos, via: 'artikel' });
        else if (assigned.get(h.no)!.pos !== p.pos) multi.set(h.no, [...(multi.get(h.no) || [assigned.get(h.no)!.pos]), p.pos]);
      }
      if (!hits.length && !extra.has(a)) extra.set(a, p.pos);
    }
  }

  // Fichas de artículo (Tariff No., % arancel y descripciones para comparar)
  const allNos = Array.from(new Set([...candidates.keys(), ...extra.keys()]));
  const cards = new Map<string, any>();
  for (const it of await chunked(allNos, 15, part => bcFetchAll(odataUrl(`${ctx.customApiBase}/items`, {
    $filter: inFilter('no', part), $select: 'no,description,descriptionInGerman,shortDescriptionInGerman,shortDescriptionInEnglish,tariffNo,tariff',
  }), ctx.token))) cards.set(it.no, it);

  // 2) una sola posición: todo a ella; 3) por descripción (la posición que más palabras del artículo contiene)
  // La descripción de la posición y, si la hay, lo que aduanas vio en la inspección (Positionsbefund)
  const squashed = new Map(positions.map(p => [p.pos, squash(`${p.description} ${p.findings || ''}`)]));
  const cardTexts = (no: string) => {
    const card = cards.get(no) || {};
    return [card.description, card.descriptionInGerman, card.shortDescriptionInGerman, card.shortDescriptionInEnglish].filter(Boolean);
  };

  // Artikel Nr. repetido: la posición cuyo código coincide con el Tariff No. del artículo; si no, la que mejor lo describe;
  // si no, la que trae menos artículos
  const posBy = new Map(positions.map(p => [p.pos, p]));
  for (const [no, list] of multi) {
    const bc = bcCode(cards.get(no)?.tariffNo).split('/')[0];
    const rank = (pos: number) => {
      const p = posBy.get(pos)!;
      return [bc && (p.tariff === bc || p.tariff.startsWith(bc) || bc.startsWith(p.tariff)) ? 1 : 0, descScore(cardTexts(no), squashed.get(pos) || ''), -p.articles.length];
    };
    const best = list.map(pos => ({ pos, r: rank(pos) })).sort((a, b) => b.r[0] - a.r[0] || b.r[1] - a.r[1] || b.r[2] - a.r[2])[0].pos;
    assigned.set(no, { pos: best, via: 'artikel' });
    warnings.push(`Item ${no} appears in the Artikel Nr. of positions ${list.join(' and ')} of the PDF: it is compared with position ${best}. Check the declaration with the customs agent.`);
  }
  for (const c of candidates.values()) {
    if (assigned.has(c.no) || !positions.length) continue;
    if (positions.length === 1) { assigned.set(c.no, { pos: positions[0].pos, via: 'unica' }); continue; }
    const texts = cardTexts(c.no);
    let best = { pos: 0, score: 0 };
    for (const p of positions) {
      const score = descScore(texts, squashed.get(p.pos) || '');
      if (score > best.score) best = { pos: p.pos, score };
    }
    if (best.score >= 0.5) assigned.set(c.no, { pos: best.pos, via: 'descripcion', score: Math.round(best.score * 100) / 100 });
  }
  // 4) El packaging de un display (el FSDU vacío, componente de su BOM) no tiene posición propia: aduanas lo declara con el
  // display (el FSDU solo, código de packaging) y el contenido en sus posiciones. Va a la posición de su display cuando
  // es packaging (descripción) o su Tariff No. es el de esa posición
  for (const c of candidates.values()) {
    if (assigned.has(c.no) || !c.parent) continue;
    const pa = assigned.get(c.parent);
    const p = pa && posBy.get(pa.pos);
    if (!p) continue;
    const bc = bcCode(cards.get(c.no)?.tariffNo).split('/')[0];
    const packaging = cardTexts(c.no).some(x => /packaging|verpackung|empty display|leerdisplay|\bleer\b|embalaje/i.test(x));
    if (packaging || (bc && (p.tariff === bc || p.tariff.startsWith(bc) || bc.startsWith(p.tariff)))) assigned.set(c.no, { pos: p.pos, via: 'display' });
  }

  const figures = figureTariffs(positions);
  const toItem = (no: string, qty: number, inInvoice: boolean, parent: string | undefined, tariff: string, pos?: number): TariffItem => {
    const card = cards.get(no);
    const a = assigned.get(no);
    const bcTariff = bcCode(card?.tariffNo);
    const { status, note, accepted } = acceptDisplay(tariffStatus(!!card, bcTariff, tariff, pos != null ? figures.get(pos) : null), displays.has(no), pos != null ? positions.find(p => p.pos === pos)?.dutyRate : undefined) as { status: TariffItem['status']; note?: string; accepted?: string };
    return {
      no, description: card?.description || '', qty, parent, inInvoice, display: displays.has(no), bcTariff,
      bcRate: card?.tariff != null && card.tariff !== '' ? Number(card.tariff) : null, via: a?.via || '', score: a?.score, status,
      ...(note ? { note } : {}), ...(accepted ? { accepted } : {}),
    };
  };
  const result: TariffPosition[] = positions.map(p => ({ ...p, items: [], qty: 0 }));
  const byPos = new Map(result.map(p => [p.pos, p]));
  const unassigned: TariffItem[] = [];
  for (const c of candidates.values()) {
    const a = assigned.get(c.no);
    const p = a && byPos.get(a.pos);
    if (p) { p.items.push(toItem(c.no, c.qty, true, c.parent, p.tariff, p.pos)); p.qty += c.qty; }
    else unassigned.push(toItem(c.no, c.qty, true, c.parent, ''));
  }
  for (const [no, pos] of extra) {
    const p = byPos.get(pos)!;
    assigned.set(no, { pos, via: 'artikel' });
    p.items.push(toItem(no, 0, false, undefined, p.tariff, p.pos));
  }
  return { invoices, positions: result, unassigned, warnings };
}

// Página (desde 1) donde empieza la posición N en el PDF, para abrirlo ahí (#page=N). Se busca en la parte "Beleg für
// den Beteiligten" (descripción, Artikel Nr., Positionsbefund); sin Beleg, en el formato DHL, M+F o en el Bescheid.
// null si no se encuentra (PDF sin texto, otro formato)
export async function customsPositionPage(data: Uint8Array, pos: number): Promise<number | null> {
  const pdf = await getDocumentProxy(data);
  const { text } = await extractText(pdf, { mergePages: false });
  const pages = (text as string[]).map(p => p.replace(/\s+/g, ' '));
  const n = `${pos}(?!\\d)`;
  const find = (from: number, res: RegExp[]) => {
    for (const re of res) for (let i = from; i < pages.length; i++) if (re.test(pages[i])) return i + 1;
    return null;
  };
  const beleg = pages.findIndex(p => p.includes('Beleg für den Beteiligten'));
  if (beleg >= 0) {
    const page = find(beleg, [new RegExp(`festgesetzt \\(.?\\) Position ${n}`), new RegExp(`(?<!zu )Position ${n}`)]);
    if (page) return page;
  }
  return find(0, [
    new RegExp(`Position ${n} von \\d+`),
    new RegExp(`Position ${n} Erledigung`),
    new RegExp(`Position ${n} Berechnungsgrundlage`),
  ]);
}
