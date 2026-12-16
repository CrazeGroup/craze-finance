import { getBcContext, bcFetchAll, odataUrl } from '@/lib/bcClient';
(async () => {
  const ctx = await getBcContext('CRAZE');
  const c = await bcFetchAll(`${ctx.odataCompanyBase}/G_L_Account_Card_Excel`, ctx.token);
  console.log(c.length, Object.keys(c[0]).join(','));
  const nonNum = c.filter((x: any) => !/^\d/.test(x.No));
  console.log('non-numeric', nonNum.map((x: any) => `${x.No} ${x.Account_Type} bal=${x.Balance}`).join(' | '));
})().catch(e => { console.error(e); process.exit(1); });
