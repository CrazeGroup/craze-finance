import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import prisma from '@/lib/prisma';
import { bcFetchAll, getBcContext, odataUrl } from '@/lib/bcClient';
import { learnAccounts, type KnownAccounts } from '@/lib/banco';
import {
  bankBalanceBefore, balanceCutoff, statementOpensAt, bankLedgerEntries, glLedgerEntries, cardCatchAll, normName, batchLines, journalByCode, matchBatch, matchLoose, matchMovements, accountNamesOf, openEntries, partyChecker, ibanOwners, parseBankFile, collapseGroups, suggest,
  type Movement, type MovementResult, type Party, type Suggestion,
} from '@/lib/banco';
import { amazonCompany, vendorRemittances, type Remittance } from '@/lib/amazonVendor';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

// Clave del comercio de un cargo de tarjeta: el concepto sin referencias ("FREENOW*ED52KT-2" → "freenow", "PUR" → "pur")
const CARD_SETTLEMENT = /\bTARJETA\s+(?:DE\s+)?CR[EÉ]DITO\s+([A-Za-zÁÉÍÓÚÑÜáéíóúñü][A-Za-zÁÉÍÓÚÑÜáéíóúñü .'-]+?)\s+\d/i;
const cardKey = (purpose: string) => normName(purpose.split(/[*#]/)[0]).replace(/\b\w*\d\w*\b/g, '').replace(/\s+/g, ' ').trim();

// Cobros de Amazon sin "PAYMENT-NUM" en el concepto (TLR004601501823…: pagos del marketplace de Francia y algunos de
// Holanda/Bélgica): el nº de pago de Vendor Central (100000021231841) no viene en el extracto. Se busca en las remesas de
// Amazon por importe y fecha (la fecha de pago de Amazon, hasta 5 días antes del cobro): primero las guardadas al leer
// AMAVEN, y si no llegan a esas fechas, en la API. Uno a uno, el más cercano en fecha, sin los nº ya usados en el banco o
// en otro movimiento del extracto. Es el Document No. con el que el cobro se lleva a AMAVEN, para que cada pago quede en 0
// (feedback Jordi Osorio 22.12.2026)
const AMAZON_TLR_DAYS = 5;
async function amazonPaymentNumbers(
  companyId: string, movements: Movement[], matched: Map<number, unknown>, suggestions: Map<number, Suggestion>, history: { docNo: string; amount: number; reversed?: boolean }[],
) {
  const pending = movements.filter(m => !matched.has(m.idx) && m.amount > 0 && /amazon/i.test(m.name) && !/PAYMENT-NUM/i.test(m.purpose) && suggestions.has(m.idx) && !suggestions.get(m.idx)!.documentNo);
  if (!pending.length) return;
  const day = 86400000;
  const dates = pending.map(m => m.date).sort();
  const from = new Date(Date.parse(dates[0]) - AMAZON_TLR_DAYS * day).toISOString().slice(0, 10);
  const to = dates[dates.length - 1];
  const stores = await prisma.apiConfig.findMany({ where: { key: { startsWith: `reporting:setting:amazon:remittances:${companyId}:` } }, select: { config: true } });
  const byId = new Map<string, Remittance>();
  let checkedUntil = '';
  for (const s of stores) {
    try {
      const st = JSON.parse(s.config || '{}');
      if (st.checkedUntil > checkedUntil) checkedUntil = st.checkedUntil;
      for (const r of Object.values(st.payments || {}) as Remittance[]) byId.set(r.uniquePaymentId, r);
    } catch { /* lectura guardada dañada: se ignora */ }
  }
  let apiError = '';
  if (checkedUntil < to) {
    const live = await vendorRemittances(from, to, companyId).catch((e: any) => { apiError = e.message; return [] as Remittance[]; });
    for (const r of live) byId.set(r.uniquePaymentId, r);
  }
  // Solo ocupan su nº los cobros registrados: uno anulado, o registrado con el signo contrario, no (feedback 29.12.2026: el nº
  // 100000134001101 no se proponía y el cobro acabó en AMAVEN con el nº de la serie del lote)
  const used = new Set([...history.filter(e => !e.reversed && e.amount > 0).map(e => e.docNo), ...movements.map(m => m.purpose.match(/PAYMENT-NUM\s+([\d ]{6,})/i)?.[1].replace(/\s/g, '')).filter(Boolean) as string[]]);
  const cents = (v: number) => Math.round(v * 100);
  const pairs = pending.flatMap(m => [...byId.values()]
    .filter(r => r.paymentNumber && !used.has(r.paymentNumber) && cents(r.amount) === cents(m.amount) && r.date <= m.date && r.date >= new Date(Date.parse(m.date) - AMAZON_TLR_DAYS * day).toISOString().slice(0, 10))
    .map(r => ({ m, r, gap: Date.parse(m.date) - Date.parse(r.date) })))
    .sort((a, b) => a.gap - b.gap || a.m.idx - b.m.idx);
  const done = new Set<number>();
  for (const { m, r } of pairs) {
    if (done.has(m.idx) || used.has(r.paymentNumber)) continue;
    done.add(m.idx); used.add(r.paymentNumber);
    const sg = suggestions.get(m.idx)!;
    sg.documentNo = r.paymentNumber;
    sg.note = [sg.note, `Amazon payment ${r.paymentNumber} (${r.marketplace || r.country}, ${r.date.split('-').reverse().join('.')})`].filter(Boolean).join(' · ');
  }
  for (const m of pending) {
    if (done.has(m.idx)) continue;
    const sg = suggestions.get(m.idx)!;
    sg.note = [sg.note, apiError ? `Amazon payment number not found (Amazon: ${apiError}): type it from Vendor Central` : 'Amazon payment number not found in the Amazon remittances: type it from Vendor Central'].filter(Boolean).join(' · ');
  }
}

async function company() {
  const c = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
  if (c === 'ALL') throw new Error('Select a specific company.');
  return c;
}

// Cuentas de banco y lotes del General Journal (con su cuenta de contrapartida) de la empresa
export async function GET() {
  try {
    const companyId = await company();
    const ctx = await getBcContext(companyId);
    const [banks, journals, accounts, customers, vendors] = await Promise.all([
      bcFetchAll(odataUrl(`${ctx.apiBase}/bankAccounts`, { $select: 'number,displayName,iban,currencyCode,blocked' }), ctx.token),
      bcFetchAll(odataUrl(`${ctx.apiBase}/journals`, { $select: 'code,displayName,balancingAccountNumber' }), ctx.token),
      bcFetchAll(odataUrl(`${ctx.apiBase}/accounts`, { $select: 'number,displayName,accountType,blocked' }), ctx.token).catch(() => []),
      prisma.customer.findMany({ where: { companyId }, select: { bcId: true, name: true } }),
      prisma.vendor.findMany({ where: { companyId }, select: { bcId: true, name: true } }),
    ]);
    // Nombre de cada cuenta por tipo|número, para mostrarlo junto al nº en las líneas del diario
    const names: Record<string, string> = {};
    // Solo cuentas de registro (no títulos ni totales) y no bloqueadas
    for (const a of (accounts as any[]).filter(a => a.accountType === 'Posting' && !a.blocked)) names[`G/L Account|${a.number}`] = a.displayName;
    for (const b of banks as any[]) names[`Bank Account|${b.number}`] = b.displayName;
    for (const c of customers) if (c.bcId) names[`Customer|${c.bcId}`] = c.name;
    for (const v of vendors) if (v.bcId) names[`Vendor|${v.bcId}`] = v.name;
    return NextResponse.json({
      names,
      banks: [
        ...banks.filter((b: any) => !b.blocked).map((b: any) => ({ number: b.number, name: b.displayName, iban: String(b.iban || '').replace(/\s/g, '').toUpperCase(), currency: b.currencyCode, kind: 'Bank Account' })),
        // Tarjetas de crédito: lotes con contrapartida en una cuenta contable (C.C.ASCHEN → 4600998 TARJ. VISA …)
        ...[...new Set((journals as any[]).map(j => String(j.balancingAccountNumber || '')).filter(n => n && !banks.some((b: any) => b.number === n) && names[`G/L Account|${n}`]))]
          .map(n => ({ number: n, name: names[`G/L Account|${n}`], iban: '', currency: '', kind: 'G/L Account' })),
      ],
      journals: journals.map((j: any) => ({ code: j.code, name: j.displayName, bankNo: j.balancingAccountNumber })),
    });
  } catch (error: any) {
    console.error('BANCO cuentas:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// Analiza el extracto: multipart con file (CSV del banco), bankNo y journalCode
export async function POST(req: Request) {
  try {
    const companyId = await company();
    const form = await req.formData();
    const file = form.get('file');
    let bankNo = String(form.get('bankNo') || '');
    let journalCode = String(form.get('journalCode') || '');
    if (!(file instanceof File)) return NextResponse.json({ error: 'Upload the bank statement (CSV or Excel).' }, { status: 400 });
    if (!bankNo) return NextResponse.json({ error: 'Choose the bank account.' }, { status: 400 });

    const all = parseBankFile(new Uint8Array(await file.arrayBuffer()), file.name);
    // Movimientos vorgemerkt / pendientes (retenidos, aún no cargados en la cuenta): no se cuadran ni se sugieren
    const held = all.filter(m => m.pending);
    const parsed = all.filter(m => !m.pending);
    if (!all.length) return NextResponse.json({ error: 'The file has no transactions.' }, { status: 400 });
    if (!parsed.length) return NextResponse.json({ error: `The file only has vorgemerkt transactions (${held.length}, held and not yet charged to the account): there is nothing to post.` }, { status: 400 });

    const ctx = await getBcContext(companyId);
    // Extracto de tarjeta con una cuenta de banco elegida: la cuenta de la tarjeta es la contrapartida del lote elegido
    // (C.C.ASCHEN → 4600998) o la del lote / cuenta con el apellido del titular. En la pantalla se cambia sola
    let resolvedFrom = '';
    if (all[0].account.startsWith('CARD:')) {
      const js = await bcFetchAll(odataUrl(`${ctx.apiBase}/journals`, { $select: 'code,displayName,balancingAccountNumber' }), ctx.token).catch(() => [] as any[]);
      const banksNos = new Set((await bcFetchAll(odataUrl(`${ctx.apiBase}/bankAccounts`, { $select: 'number' }), ctx.token).catch(() => [] as any[])).map((b: any) => b.number));
      const cards = (js as any[]).filter(j => j.balancingAccountNumber && !banksNos.has(j.balancingAccountNumber));
      const holderWords = all[0].text.replace(/^TARJ\.\s*/, '').split(' · ')[0].toLowerCase().split(/[\s,]+/).filter(w => w.length >= 4);
      const byJournal = cards.find(j => j.code === journalCode);
      const byHolder = cards.find(j => holderWords.some(w => `${j.code} ${j.displayName}`.toLowerCase().includes(w)));
      const target = byJournal || (banksNos.has(bankNo) ? byHolder : null);
      if (target && target.balancingAccountNumber !== bankNo) { resolvedFrom = bankNo; bankNo = target.balancingAccountNumber; journalCode = target.code; }
    }
    // Cuenta de banco o cuenta contable de una tarjeta (extracto de tarjeta de Sabadell)
    const isBank = (await bcFetchAll(odataUrl(`${ctx.apiBase}/bankAccounts`, { $filter: `number eq '${bankNo.replace(/'/g, "''")}'`, $select: 'number' }), ctx.token).catch(() => [])).length > 0;
    const bankType = isBank ? 'Bank Account' as const : 'G/L Account' as const;
    const from = new Date(Date.parse(parsed.reduce((a, m) => (m.date < a ? m.date : a), parsed[0].date)) - 10 * 86400000).toISOString().slice(0, 10);
    const journal = journalCode ? await journalByCode(ctx, journalCode) : null;
    // Para cuadrar, desde 10 días antes del extracto; para sugerir, los últimos 12 meses (o desde el extracto si es anterior)
    const yearAgo = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
    const start = from < yearAgo ? from : yearAgo;
    const [history, open, inBatch, customers, vendors, opening, owners] = await Promise.all([
      isBank ? bankLedgerEntries(ctx, bankNo, start) : glLedgerEntries(ctx, bankNo, start),
      openEntries(ctx).catch(() => []),
      journal ? batchLines(ctx, journal.id, bankNo, bankType) : Promise.resolve([]),
      prisma.customer.findMany({ where: { companyId }, select: { bcId: true, name: true } }),
      prisma.vendor.findMany({ where: { companyId }, select: { bcId: true, name: true } }),
      isBank ? bankBalanceBefore(ctx, bankNo, start).catch(() => null) : Promise.resolve(null),
      // IBAN → proveedor/cliente de sus fichas bancarias en BC
      ibanOwners(ctx, companyId).catch(() => undefined),
    ]);
    const parties: Party[] = [
      ...customers.filter(c => c.bcId).map(c => ({ side: 'Customer' as const, no: c.bcId!, name: c.name })),
      ...vendors.filter(v => v.bcId).map(v => ({ side: 'Vendor' as const, no: v.bcId!, name: v.name })),
    ];

    // (con el saldo inicial del extracto cuadrado con BC, solo lo posterior: lo anterior es de otros extractos)
    const opensAt = opening == null ? '' : statementOpensAt(parsed, history, opening, start);
    const entries = history.filter(e => !e.reversed && e.date >= from && (!opensAt || e.date > opensAt));
    // Criterios de "ya está en BC" (17.12.2026, P1–P5): 1º un cuadre sin comprobar contrapartida, solo para aprender a qué
    // cuenta va cada contrapartida (IBAN / nombre); 2º el cuadre de verdad con esa contrapartida (P3) y los candidatos
    // ambiguos apuntados (P4), en orden de confianza (P5): exacto → otra fecha / agrupado → otro importe
    const accNames = accountNamesOf(parties);
    const party = partyChecker(parsed, matchMovements(parsed, entries), owners);
    const info = { weak: new Set<number>(), alternatives: new Map<number, typeof entries>() };
    const matched = matchMovements(parsed, entries, party, info, accNames);
    // Lo que BC tiene con otra fecha, céntimos de diferencia o agrupado (misma contrapartida)
    const loose = matchLoose(parsed, entries, matched, party, accNames);
    const movements = collapseGroups(parsed, matched);
    const unposted = movements.filter(m => !matched.has(m.idx));
    const batched = matchBatch(unposted, inBatch, party);
    // P1: con saldo en el extracto, hasta la última fecha en que el saldo de BC (más las diferencias de importe ya
    // conocidas) es igual, no hay nada que registrar
    const diffs = Array.from(loose.entries()).filter(([, n]) => n.kind === 'amount')
      .map(([i, n]) => ({ date: [parsed[i].date, n.bcDate].sort()[1], diff: n.diff }));
    const cutoff = opening == null ? null : balanceCutoff(parsed, history, opening, start, diffs);
    // Cuenta de cada contrapartida aprendida de este y de los extractos anteriores
    const knownCfg = `banco:iban-accounts:${companyId}:${bankNo}`;
    const known: KnownAccounts = JSON.parse((await prisma.apiConfig.findUnique({ where: { key: knownCfg } }))?.config || '{}');
    if (learnAccounts(known, movements, matched, bankNo)) await prisma.apiConfig.upsert({ where: { key: knownCfg }, update: { config: JSON.stringify(known) }, create: { key: knownCfg, url: '', config: JSON.stringify(known) } });
    const suggestions = suggest(movements, matched, bankNo, open, parties, history, companyId, owners, known);
    const cardDoubt = new Set<number>();
    // Tarjeta: la descripción de cada línea es el texto del extracto ("FREENOW*ED52KT-2 FREE-NOW.COM"), para que el
    // siguiente extracto lo encuentre en el historial (las de antes llevaban "MyTaxi Iberia S.L." o "C.C. Aschen")
    // Comercio → cuenta, aprendido de los movimientos del extracto que ya están registrados en BC (ApiConfig
    // banco:card-alias:<empresa>:<cuenta>; "FREENOW*ED52KT-2" → "freenow"). En cuentas de banco solo para movimientos
    // sin IBAN de contrapartida (extractos de tarjeta llevados como cuenta de banco: Amex 0001 de CRAZE Group AG, donde
    // "SWISSCARD AECS GMBH" se registró a 99999999 con otra descripción y salía Swiss International Air Lines por la
    // palabra "swiss"; feedback 03.12.2026)
    const aliasKey = `banco:card-alias:${companyId}:${bankNo}`;
    const aliases: Record<string, { type: string; no: string; date: string }> = JSON.parse((await prisma.apiConfig.findUnique({ where: { key: aliasKey } }))?.config || '{}');
    let learned = 0;
    for (const m of movements) {
      if (isBank && m.iban) continue;
      const es = (matched.get(m.idx) || []).filter(e => e.balNo && e.balNo !== bankNo);
      const k = cardKey(m.purpose);
      if (es.length !== 1 || !k) continue;
      const prev = aliases[k];
      if (!prev || prev.date <= m.date) { if (prev?.no !== es[0].balNo) learned++; aliases[k] = { type: es[0].balType, no: es[0].balNo, date: m.date }; }
    }
    if (learned) await prisma.apiConfig.upsert({ where: { key: aliasKey }, update: { config: JSON.stringify(aliases) }, create: { key: aliasKey, url: '', config: JSON.stringify(aliases) } });
    if (isBank) {
      // Lo registrado antes con el mismo texto manda sobre el parecido de palabras (no sobre una factura abierta aplicada)
      for (const m of movements) {
        if (matched.has(m.idx) || m.iban) continue;
        const known = aliases[cardKey(m.purpose)];
        const sg = suggestions.get(m.idx);
        if (!known || sg?.lines.some(l => l.appliesToDocNo || l.applies?.length) || (sg?.lines.length === 1 && sg.lines[0].accountNo === known.no)) continue;
        suggestions.set(m.idx, { documentNo: '', source: 'History', note: `${m.purpose} was posted to ${known.no} on ${known.date.split('-').reverse().join('.')}`, lines: [{ accountType: known.type as any, accountNo: known.no, accountName: '', description: m.purpose.substring(0, 100), amount: m.amount }] });
      }
    }
    // Liquidación mensual de una tarjeta de crédito ("TARJETA CREDITO MICHAEL ASCHENBRENNER 281090991881 …"): a la cuenta
    // contable de la tarjeta de ese titular, la contrapartida de su lote (C.C.ASCHEN → 4600998 TARJ. VISA MICHAEL
    // ASCHENBRENNER), no al proveedor de tickets (feedback 10.12.2026, Craze Iberia)
    const settlements = isBank ? movements.filter(m => !matched.has(m.idx) && m.amount < 0 && CARD_SETTLEMENT.test(m.purpose)) : [];
    if (settlements.length) {
      const [js, accs] = await Promise.all([
        bcFetchAll(odataUrl(`${ctx.apiBase}/journals`, { $select: 'code,balancingAccountNumber' }), ctx.token).catch(() => [] as any[]),
        bcFetchAll(odataUrl(`${ctx.apiBase}/accounts`, { $select: 'number,displayName,accountType,blocked' }), ctx.token).catch(() => [] as any[]),
      ]);
      const accName = new Map((accs as any[]).filter(a => a.accountType === 'Posting' && !a.blocked).map(a => [String(a.number), String(a.displayName || '')]));
      const cardAccs = [...new Set((js as any[]).map(j => String(j.balancingAccountNumber || '')).filter(n => accName.has(n)))];
      for (const m of settlements) {
        const holder = normName(m.purpose.match(CARD_SETTLEMENT)![1]).split(' ').filter(w => w.length >= 4);
        const hits = cardAccs.filter(n => { const an = normName(accName.get(n)!); return holder.filter(w => an.includes(w)).length >= Math.min(2, holder.length); });
        if (hits.length !== 1) continue;
        const name = accName.get(hits[0])!;
        suggestions.set(m.idx, { documentNo: '', source: 'History', note: `Credit card settlement: the card account of ${name}`, lines: [{ accountType: 'G/L Account', accountNo: hits[0], accountName: name, description: name.substring(0, 100), amount: m.amount }] });
      }
    }
    if (!isBank) {
      const fallback = cardCatchAll(history, bankNo);
      for (const m of movements) {
        if (matched.has(m.idx)) continue;
        let sg = suggestions.get(m.idx);
        // Comercios de nombre corto ("PUR" = Nando Jubany SL VE-00089): el historial por palabras pide ≥ 4 letras; aquí
        // vale la descripción que empieza por el mismo concepto ("PUR BARCELONA"), la más reciente
        const concept = normName(m.purpose);
        // Lo aprendido de extractos anteriores ya registrados (el comercio → la cuenta, aunque la descripción en BC sea
        // otra: PUR → VE-00089 "Nando Jubany SL")
        const known = aliases[cardKey(m.purpose)];
        if ((!sg || !sg.lines.some(l => l.accountNo)) && known) {
          sg = { documentNo: '', source: 'History', note: `${m.purpose} was posted to ${known.no} on ${known.date.split('-').reverse().join('.')}`, lines: [{ accountType: known.type as any, accountNo: known.no, accountName: '', description: '', amount: m.amount }] };
          suggestions.set(m.idx, sg);
        }
        if ((!sg || !sg.lines.some(l => l.accountNo)) && concept) {
          const hit = history.filter(e => !e.reversed && e.balNo && e.balNo !== bankNo && e.amount < 0 && (normName(e.description) === concept || normName(e.description).startsWith(`${concept} `)))
            .sort((a, b) => b.date.localeCompare(a.date))[0];
          if (hit) {
            sg = { documentNo: '', source: 'History', note: `Same as the ${hit.date.split('-').reverse().join('.')} posting "${hit.description.substring(0, 40)}"`, lines: [{ accountType: hit.balType as any, accountNo: hit.balNo, accountName: '', description: '', amount: m.amount }] };
            suggestions.set(m.idx, sg);
          }
        }
        if ((!sg || !sg.lines.some(l => l.accountNo)) && fallback && m.amount < 0) {
          sg = { documentNo: '', source: 'Card', note: `"${m.purpose}" is not in this card's history: proposed the card's general expenses account (${fallback.n} charges). Check it, or choose the vendor.`, lines: [{ accountType: fallback.b.balType, accountNo: fallback.b.balNo, accountName: '', description: '', amount: m.amount }] };
          suggestions.set(m.idx, sg);
          cardDoubt.add(m.idx);
        }
        if (sg?.lines.length === 1 && !sg.lines[0].appliesToDocNo && !sg.lines[0].applies?.length) sg.lines[0].description = [m.purpose, m.text.split(' · ')[1]].filter(Boolean).join(' ').substring(0, 100);
      }
    }
    if (isBank && amazonCompany(companyId)) await amazonPaymentNumbers(companyId, movements, matched, suggestions, history);
    const usedEntries = new Set(Array.from(matched.values()).flat().map(e => e.entryNo));
    const freeEntries = entries.filter(e => !usedEntries.has(e.entryNo));

    const firstDate = movements.reduce((a, m) => (m.date < a ? m.date : a), movements[0].date);
    const results: MovementResult[] = movements.map(m => {
      const es = matched.get(m.idx);
      const alt = info.alternatives.get(m.idx);
      if (es) return {
        ...m, status: 'posted', matched: es.map(e => ({ docNo: e.docNo, date: e.date, description: e.description, balType: e.balType, balNo: e.balNo, amount: e.amount })), suggestion: null,
        ...(loose.has(m.idx) ? { loose: loose.get(m.idx) } : {}),
        // P4: otro apunte igual de bueno y sin saber la contrapartida. Si el saldo cuadra después, da igual cuál sea
        ...(alt && !(cutoff?.until && m.date <= cutoff.until) ? { alternatives: alt.map(e => ({ docNo: e.docNo, date: e.date, description: e.description, balNo: e.balNo, amount: e.amount })), doubtful: true } : {}),
      };
      const b = batched.get(m.idx);
      if (b) return { ...m, status: 'batch', matched: [{ docNo: b.docNo, date: b.date, description: b.description, balType: '', balNo: '', amount: b.bankAmount }], suggestion: null };
      if (cutoff?.until && m.date <= cutoff.until) return { ...m, status: 'posted', matched: [], suggestion: null, byBalance: true };
      const s = suggestions.get(m.idx) || null;
      // Movimientos de banco sin cuadrar de la misma cuenta y fechas cercanas: puede que ya esté registrado con otro importe
      const accounts = new Set(s?.lines.map(l => l.accountNo).filter(Boolean));
      const near = freeEntries.filter(e => accounts.has(e.balNo) && Math.abs(Date.parse(e.date) - Date.parse(m.date)) <= 7 * 86400000);
      // El mismo importe con el signo contrario, sin cuadrar, en las fechas del extracto y contra la misma cuenta (o con el mismo
      // nº de documento): se registró al revés. Se dice claramente: hay que anularlo antes de enviar este (feedback 29.12.2026)
      const wrongSign = s ? freeEntries.find(e => Math.round(e.amount * 100) === -Math.round(m.amount * 100) && e.date >= firstDate
        && Math.abs(Date.parse(e.date) - Date.parse(m.date)) <= 7 * 86400000 && (accounts.has(e.balNo) || (!!s.documentNo && e.docNo === s.documentNo))) : undefined;
      if (s && wrongSign) {
        s.note = [`Posted in BC with the opposite sign: ${wrongSign.docNo} ${wrongSign.date.split('-').reverse().join('.')} ${wrongSign.amount.toFixed(2)}. Reverse that entry in BC before sending this one`, s.note].filter(Boolean).join(' · ');
      } else if (s && near.length) {
        s.note = [s.note, `Already posted? ${near.map(e => `${e.docNo} ${e.date.split('-').reverse().join('.')} ${e.amount.toFixed(2)}`).join(', ')} unmatched on this account`].filter(Boolean).join(' · ');
      }
      return { ...m, status: 'new', matched: [], suggestion: s, doubtful: near.length > 0 || !!wrongSign || cardDoubt.has(m.idx) };
    });

    const bank = await bcFetchAll(odataUrl(`${ctx.apiBase}/bankAccounts`, { $filter: `number eq '${bankNo.replace(/'/g, "''")}'`, $select: 'iban' }), ctx.token).catch(() => []);
    const bankIban = String(bank[0]?.iban || '').replace(/\s/g, '').toUpperCase();
    const fileAccount = movements[0].account;
    let warning = bankIban && fileAccount && bankIban !== fileAccount && !fileAccount.startsWith('CARD:') ? `The statement is for account ${fileAccount}, but BC account ${bankNo} has IBAN ${bankIban}.` : '';
    // Extracto de tarjeta: la cuenta elegida debe ser la de la tarjeta de ese titular (TARJ. VISA MICHAEL ASCHENBRENNER)
    if (fileAccount.startsWith('CARD:')) {
      const holder = movements[0].text.replace(/^TARJ\.\s*/, '').split(' · ')[0];
      const acc = (await bcFetchAll(odataUrl(`${ctx.apiBase}/accounts`, { $filter: `number eq '${bankNo.replace(/'/g, "''")}'`, $select: 'displayName' }), ctx.token).catch(() => []))[0]?.displayName || '';
      const words = holder.toLowerCase().split(/[\s,]+/).filter(w => w.length >= 4);
      if (isBank) warning = `This is a credit card statement (card …${fileAccount.slice(5)}${holder ? `, ${holder}` : ''}): choose the card's account (batch C.C.…), not a bank account.`;
      else if (words.length && !words.some(w => String(acc).toLowerCase().includes(w))) warning = `The card statement is for ${holder} (card …${fileAccount.slice(5)}), but ${bankNo} is ${acc}.`;
    }

    // P2: lo que queda para registrar (+ lo que está en el lote, − los apuntes de BC sin movimiento) desde el corte tiene que
    // explicar la diferencia de saldo entre el extracto y BC; si no, se avisa de cuánto falta por explicar
    let check: { from: string; gap: number; explained: number; residual: number } | null = null;
    if (cutoff?.base) {
      const after = (d: string) => d > cutoff.base!.date && d <= cutoff.last.date;
      const used2 = new Set(Array.from(matched.values()).flat().map(e => e.entryNo));
      const explained = results.filter(r => r.status !== 'posted' && after(r.date)).reduce((t, r) => t + r.amount, 0)
        - history.filter(e => !e.reversed && !used2.has(e.entryNo) && after(e.date)).reduce((t, e) => t + e.amount, 0);
      const gap = cutoff.lastGap - cutoff.base.gap;
      check = { from: cutoff.base.date, gap: Math.round(gap * 100) / 100, explained: Math.round(explained * 100) / 100, residual: Math.round((gap - explained) * 100) / 100 };
    }

    return NextResponse.json({
      bankNo, resolvedFrom, check, bankType, card: movements[0].account.startsWith('CARD:') ? movements[0].account.slice(5) : '', journalCode: journal?.code || '', from, warning, cutoff, entries: entries.length, movements: results,
      held: held.map(m => ({ date: m.date, valueDate: m.valueDate, name: m.name, purpose: m.purpose, amount: m.amount })),
    });
  } catch (error: any) {
    console.error('BANCO análisis:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
