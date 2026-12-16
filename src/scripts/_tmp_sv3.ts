import { getBcContext, bcFetchAll, odataUrl } from '@/lib/bcClient';
(async () => {
  const ctx = await getBcContext('CRAZE');
  const r = await bcFetchAll(`${ctx.odataCompanyBase}/Financial_Report`, ctx.token);
  console.log(Object.keys(r[0]).join(','));
  console.log(r.map((x: any) => `${x.Row_No.padEnd(12)} ${x.Description.padEnd(52)} ${x.ColumnValues1} ${x.ColumnValues2} ${x.ColumnValues3}`).join('\n'));
  const md = await fetch(`${ctx.odataCompanyBase.replace(/\/Company\(.*$/, '')}/$metadata`, { headers: { Authorization: `Bearer ${ctx.token}` } }).then(r => r.text());
  const m = md.match(/<EntityType Name="Financial_Report"[\s\S]*?<\/EntityType>/); console.log(m?.[0].slice(0, 600));
  const acts = md.match(/<Action Name="[^"]*"[^>]*>[\s\S]*?<\/Action>/g)?.filter(a => /Financial_Report|BWA/i.test(a)); console.log(acts?.slice(0, 5));
})().catch(e => { console.error(e); process.exit(1); });
