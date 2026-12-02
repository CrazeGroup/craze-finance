import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getBcContext, bcFetchAll } from '@/lib/bcClient';
import { bcRequest } from '@/lib/bcWrite';
import { journalByCode, templateName } from '@/lib/banco';
import { logAction } from '@/lib/logger';
import { getSession } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

type Line = {
  date: string; documentNo: string; accountNo: string; balAccountNo: string; amount: number; description: string;
  // Opcional: línea de cliente o proveedor (por defecto cuenta de mayor), que liquida un movimiento abierto
  accountType?: 'G/L Account' | 'Customer' | 'Vendor'; appliesToDocType?: string; appliesToDocNo?: string;
};
const TYPES = ['G/L Account', 'Customer', 'Vendor'];
const q = (s: string) => s.replace(/'/g, "''");
const isDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);
const r2 = (n: number) => Math.round(n * 100) / 100;

// Añade líneas SIN registrar al lote del diario general, con contrapartida en una cuenta de mayor: reclasificaciones
// cuenta → cuenta, o líneas de cliente/proveedor que liquidan un movimiento abierto (p. ej. anular un apunte contra la
// misma cuenta de mayor). balAccountNo vacío = línea sin contrapartida (las del documento deben sumar 0, asiento de
// varias líneas). { journalCode, createBatch?, lines: [{ date, documentNo, accountType?, accountNo, balAccountNo?,
// amount, description, appliesToDocType?, appliesToDocNo? }], force? }. createBatch crea el lote si no existe.
// Rechaza (409) si el lote ya tiene líneas con el mismo nº de documento y fecha, salvo force.
export async function POST(req: Request) {
  try {
    const session: any = await getSession();
    const perms: string[] = session?.permissions ? JSON.parse(session.permissions) : [];
    if (!perms.includes('admin') && !perms.includes('banco')) return NextResponse.json({ error: 'Not allowed.' }, { status: 403 });
    const companyId = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
    if (companyId === 'ALL') return NextResponse.json({ error: 'Select a specific company.' }, { status: 400 });
    const body = await req.json() as { journalCode: string; createBatch?: boolean; lines: Line[]; force?: boolean };
    if (!body.journalCode) return NextResponse.json({ error: 'Choose the batch.' }, { status: 400 });
    if (!Array.isArray(body.lines) || !body.lines.length) return NextResponse.json({ error: 'There are no lines to send.' }, { status: 400 });
    const bad = body.lines.find(l => !isDate(l.date || '') || !String(l.documentNo || '').trim() || !String(l.accountNo || '').trim()
      || !Number.isFinite(l.amount) || !l.amount || (l.accountType && !TYPES.includes(l.accountType)));
    if (bad) return NextResponse.json({ error: `Incomplete line: ${JSON.stringify(bad)}` }, { status: 400 });
    // Líneas sin contrapartida (asiento de varias líneas, p. ej. NOMINA de Iberia: 640/642 contra 476/4751/465): las de
    // cada documento y fecha sin contrapartida tienen que sumar 0
    const open = new Map<string, number>();
    for (const l of body.lines) if (!String(l.balAccountNo || '').trim()) open.set(`${l.documentNo}|${l.date}`, r2((open.get(`${l.documentNo}|${l.date}`) || 0) + l.amount));
    const unbalanced = [...open].filter(([, v]) => Math.abs(v) >= 0.005);
    if (unbalanced.length) return NextResponse.json({ error: `Lines without balancing account must add up to 0 per document: ${unbalanced.map(([k, v]) => `${k.split('|')[0]} ${v}`).join(', ')}` }, { status: 400 });

    const ctx = await getBcContext(companyId);
    const code = body.journalCode.trim().toUpperCase();
    if (body.createBatch) {
      const exists = await bcFetchAll(`${ctx.apiBase}/journals?$filter=code eq '${q(code)}'&$select=id`, ctx.token);
      if (!exists.length) await bcRequest('POST', `${ctx.apiBase}/journals`, ctx.token, { code, displayName: code });
    }
    const journal = await journalByCode(ctx, code);
    const base = `${ctx.apiBase}/journals(${journal.id})/journalLines`;
    if (!body.force) {
      const existing = await bcFetchAll(`${base}?$select=documentNumber,postingDate`, ctx.token);
      const ours = new Set(body.lines.map(l => `${l.documentNo}|${l.date}`));
      const dup = Array.from(new Set(existing.filter((r: any) => ours.has(`${r.documentNumber}|${r.postingDate}`)).map((r: any) => String(r.documentNumber))));
      if (dup.length) return NextResponse.json({ error: `The batch already has lines for: ${dup.join(', ')}`, duplicates: dup }, { status: 409 });
    }
    const created: { id: string; lineNumber: number; line: Line }[] = [];
    const undo = async () => { for (const c of created) await bcRequest('DELETE', `${base}(${c.id})`, ctx.token).catch(() => {}); };
    try {
      for (const l of body.lines) {
        const r = await bcRequest('POST', base, ctx.token, {
          accountType: l.accountType || 'G/L Account', accountNumber: l.accountNo, postingDate: l.date, documentNumber: l.documentNo.trim(),
          amount: r2(l.amount), description: String(l.description || '').substring(0, 100),
          ...(String(l.balAccountNo || '').trim() ? { balanceAccountType: 'G/L Account', balancingAccountNumber: l.balAccountNo } : {}),
        });
        created.push({ id: r.id, lineNumber: r.lineNumber, line: l });
        // Sin contrapartida: si BC puso la del lote, se quita
        if (!String(l.balAccountNo || '').trim() && r.balancingAccountNumber) await bcRequest('PATCH', `${base}(${r.id})`, ctx.token, { balancingAccountNumber: '' });
      }
    } catch (e) {
      // No dejar el envío a medias
      await undo();
      throw e;
    }
    // Liquidación (no está en la API v2): por OData, en General_Journals_Excel. Si BC no la deja, no queda nada en el lote.
    const applying = created.filter(c => c.line.appliesToDocNo);
    if (applying.length) {
      const template = await templateName(ctx, journal.id);
      for (const c of applying) {
        try {
          await bcRequest('PATCH', `${ctx.odataCompanyBase}/General_Journals_Excel(Journal_Template_Name='${encodeURIComponent(q(template))}',Journal_Batch_Name='${encodeURIComponent(q(journal.code))}',Line_No=${c.lineNumber})`, ctx.token, {
            Applies_to_Doc_Type: c.line.appliesToDocType || ' ', Applies_to_Doc_No: c.line.appliesToDocNo,
          });
        } catch (e: any) {
          await undo();
          const msg = String(e?.message || e).replace(/^BC PATCH [^:]*: /, '');
          throw new Error(`BC does not allow applying ${c.line.appliesToDocNo} (${c.line.accountType} ${c.line.accountNo}): ${msg.substring(0, 300)}. Nothing has been left in the batch.`);
        }
      }
    }
    const total = r2(body.lines.reduce((s, l) => s + l.amount, 0));
    await logAction('G/L journal: lines sent', `${journal.code} · lines: ${created.length} · total ${total}`, companyId);
    return NextResponse.json({ batch: journal.code, lines: created.length, total });
  } catch (error: any) {
    console.error('G/L journal:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// Corrige líneas SIN registrar del lote: { journalCode, updates: [{ date, documentNo, amount, balAccountNo?, description?, newDate? }] }.
// Cada línea se localiza por fecha + nº de documento + importe (tiene que haber exactamente una); cambia contrapartida, descripción y fecha.
export async function PATCH(req: Request) {
  try {
    const session: any = await getSession();
    const perms: string[] = session?.permissions ? JSON.parse(session.permissions) : [];
    if (!perms.includes('admin') && !perms.includes('banco')) return NextResponse.json({ error: 'Not allowed.' }, { status: 403 });
    const companyId = (await cookies()).get('craze_selected_company')?.value || 'CRAZE';
    if (companyId === 'ALL') return NextResponse.json({ error: 'Select a specific company.' }, { status: 400 });
    const body = await req.json() as { journalCode: string; updates: { date: string; documentNo: string; amount: number; balAccountNo?: string; description?: string; newDate?: string }[] };
    const badDate = body.updates.find(u => u.newDate && !isDate(u.newDate));
    if (badDate) return NextResponse.json({ error: `Invalid date: ${badDate.newDate}` }, { status: 400 });
    if (!body.journalCode || !Array.isArray(body.updates) || !body.updates.length) return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 });
    const ctx = await getBcContext(companyId);
    const journal = await journalByCode(ctx, body.journalCode.trim().toUpperCase());
    const base = `${ctx.apiBase}/journals(${journal.id})/journalLines`;
    const lines = await bcFetchAll(`${base}?$select=id,postingDate,documentNumber,amount`, ctx.token);
    // Localizar todas antes de tocar nada
    const targets = body.updates.map(u => {
      const hit = lines.filter((l: any) => l.postingDate === u.date && String(l.documentNumber) === u.documentNo && r2(l.amount) === r2(u.amount));
      if (hit.length !== 1) throw new Error(`${hit.length ? 'More than one line' : 'No line'} for ${u.date} ${u.documentNo} ${u.amount} in ${journal.code}.`);
      return { id: hit[0].id as string, u };
    });
    for (const { id, u } of targets) {
      await bcRequest('PATCH', `${base}(${id})`, ctx.token, {
        ...(u.balAccountNo ? { balanceAccountType: 'G/L Account', balancingAccountNumber: u.balAccountNo } : {}),
        ...(u.description !== undefined ? { description: String(u.description).substring(0, 100) } : {}),
        ...(u.newDate ? { postingDate: u.newDate } : {}),
      });
    }
    await logAction('G/L journal: lines updated', `${journal.code} · lines: ${targets.length}`, companyId);
    return NextResponse.json({ batch: journal.code, updated: targets.length });
  } catch (error: any) {
    console.error('G/L journal PATCH:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
