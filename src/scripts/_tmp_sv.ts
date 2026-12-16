import { getBcContext } from '@/lib/bcClient';
async function names(url: string, token: string) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  const j: any = await r.json(); return (j.value || []).map((v: any) => v.name || v.url);
}
(async () => {
  const ctx = await getBcContext('CRAZE');
  const odataRoot = ctx.odataCompanyBase.replace(/\/Company\(.*$/, '');
  const apiRoot = ctx.customApiBase.replace(/\/companies\(.*$/, '');
  const [o, a] = await Promise.all([names(odataRoot, ctx.token), names(apiRoot, ctx.token)]);
  console.log('odata', o.filter((n: string) => /sched|financ|row|bwa|bilanz|susa|account|g_?l/i.test(n)).join(', '));
  console.log('api', a.filter((n: string) => /sched|financ|row|bwa|bilanz|susa|account|mapping/i.test(n)).join(', '));
})().catch(e => { console.error(e); process.exit(1); });
