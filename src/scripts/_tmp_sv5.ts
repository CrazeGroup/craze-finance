import { getBcContext, bcFetchAll } from '@/lib/bcClient';
(async () => {
  const ctx = await getBcContext('CRAZE');
  const c = await bcFetchAll(`${ctx.odataCompanyBase}/G_L_Account_Card_Excel?$select=No,Name,Income_Balance,Account_Type,Balance,Totaling,Mapping_Account_Desc_BCT,No_2`, ctx.token);
  const m = await bcFetchAll(`${ctx.odataCompanyBase}/G_L_Accounts_Mapping_Excel`, ctx.token);
  const map = new Map(m.map((x: any) => [x.G_L_Account_No, x]));
  const posting = c.filter((x: any) => x.Account_Type === 'Posting');
  const noMap = posting.filter((x: any) => !map.has(x.No));
  const incomeNoBwa = posting.filter((x: any) => x.Income_Balance === 'Income Statement' && !(map.get(x.No) as any)?.BWA);
  console.log('posting', posting.length, 'mapping rows', m.length);
  console.log('NOT IN MAPPING:', noMap.map((x: any) => `${x.No} ${x.Name} [${x.Income_Balance}] bal=${x.Balance}`).join('\n  '));
  console.log('INCOME WITHOUT BWA:', incomeNoBwa.map((x: any) => `${x.No} ${x.Name} bal=${x.Balance}`).join('\n  '));
  const tot = c.filter((x: any) => x.Account_Type !== 'Posting' && x.Totaling).map((x: any) => `${x.No} ${x.Name}: ${x.Totaling}`);
  console.log('TOTALING ACCOUNTS:', tot.join('\n  '));
})().catch(e => { console.error(e); process.exit(1); });
