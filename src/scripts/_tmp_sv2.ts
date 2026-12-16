import { getBcContext, bcFetchAll, odataUrl } from '@/lib/bcClient';
(async () => {
  const ctx = await getBcContext('CRAZE');
  for (const s of ['Financial_Report', 'G_L_Accounts_Mapping_Excel', 'BWA_Craze_GmbH_BWA__Excel']) {
    const r = await bcFetchAll(odataUrl(`${ctx.odataCompanyBase}/${s}`, { $top: '400' }), ctx.token).catch(e => [String(e).slice(0, 200)]);
    console.log('===', s, r.length); console.log(JSON.stringify(r.slice(0, 3)).slice(0, 1500));
    if (s === 'Financial_Report') console.log(r.map((x: any) => `${x.Name} | ${x.Description} | ${x.Row_Definition || x.Financial_Report_Row_Group || ''}`).join('\n'));
  }
  const m = await bcFetchAll(odataUrl(`${ctx.customApiBase}/mappingAccounts`, { $top: '3' }), ctx.token); console.log('mappingAccounts', JSON.stringify(m).slice(0, 800));
})().catch(e => { console.error(e); process.exit(1); });
