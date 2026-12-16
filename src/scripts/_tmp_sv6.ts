import { getBcContext, bcFetchAll, odataUrl } from '@/lib/bcClient';
const num = (v: any) => Number(v) || 0;
(async () => {
  const ctx = await getBcContext('CRAZE');
  const c = await bcFetchAll(`${ctx.odataCompanyBase}/G_L_Account_Card_Excel?$select=No,Name,Income_Balance,Account_Type,Balance,Totaling,Blocked`, ctx.token);
  const m = await bcFetchAll(`${ctx.odataCompanyBase}/G_L_Accounts_Mapping_Excel`, ctx.token);
  const bwa = new Map<string, string>(); const inMap = new Set<string>();
  for (const x of m) { inMap.add(x.G_L_Account_No); if (x.BWA) bwa.set(x.G_L_Account_No, x.BWA); }
  // Movimiento 2026 por cuenta (todas las cuentas de mayor)
  const e = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/General_Ledger_Entries_Excel`, { $filter: `Posting_Date ge 2026-01-01 and Posting_Date le 2026-12-31`, $select: 'G_L_Account_No,Amount' }), ctx.token);
  const mv = new Map<string, number>(); const cnt = new Map<string, number>();
  for (const x of e) { mv.set(x.G_L_Account_No, (mv.get(x.G_L_Account_No) || 0) + num(x.Amount)); cnt.set(x.G_L_Account_No, (cnt.get(x.G_L_Account_No) || 0) + 1); }
  const ranges = c.filter((x: any) => x.Account_Type !== 'Posting' && x.Totaling).flatMap((x: any) => String(x.Totaling).split('|').map((p: string) => { const [a, b] = p.replace(/'/g, '').split('..'); return [a.trim(), (b ?? a).trim(), x.No]; }));
  const inRange = (no: string) => ranges.some(([a, b]) => no >= a && no <= b);
  const posting = c.filter((x: any) => x.Account_Type === 'Posting');
  const active = posting.filter((x: any) => cnt.get(x.No) || Math.abs(num(x.Balance)) > 0.005);
  console.log('posting', posting.length, 'active (2026 movement or balance)', active.length, 'entries 2026', e.length);
  console.log('\nOUTSIDE TOTALING RANGES:'); for (const x of active.filter((x: any) => !inRange(x.No))) console.log(`  ${x.No} ${x.Name} [${x.Income_Balance}] bal=${num(x.Balance).toFixed(2)} 2026=${(mv.get(x.No) || 0).toFixed(2)} n=${cnt.get(x.No) || 0}`);
  console.log('\nNOT IN MAPPING TABLE:'); for (const x of active.filter((x: any) => !inMap.has(x.No))) console.log(`  ${x.No} ${x.Name} [${x.Income_Balance}] 2026=${(mv.get(x.No) || 0).toFixed(2)}`);
  console.log('\nINCOME STATEMENT WITHOUT BWA LINE:'); for (const x of active.filter((x: any) => x.Income_Balance === 'Income Statement' && !bwa.has(x.No))) console.log(`  ${x.No} ${x.Name} 2026=${(mv.get(x.No) || 0).toFixed(2)} n=${cnt.get(x.No) || 0}`);
  console.log('\nBALANCE SHEET WITH BWA (odd):', active.filter((x: any) => x.Income_Balance !== 'Income Statement' && bwa.has(x.No)).map((x: any) => x.No).join(', '));
})().catch(e => { console.error(e); process.exit(1); });
