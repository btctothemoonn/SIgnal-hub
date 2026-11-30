import { expect, test } from '@playwright/test';

test('holding monitor renders cached positions and events on desktop and mobile',async({page})=>{
 const now=new Date().toISOString();
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/api/holdings/binance*',r=>r.fulfill({json:{success:true,snapshot:{exchange:'binance',accountMode:'standard',updatedAt:now,spotBalances:[],futuresPositions:[],warnings:[],summary:{spotAssetCount:0,futuresPositionCount:0,futuresWalletBalance:0,futuresUnrealizedPnl:0,futuresMarginBalance:0,futuresAvailableBalance:0,futuresLongNotional:0,futuresShortNotional:0,futuresGrossNotional:0,futuresNetNotional:0}},equityHistory:[]}}));
 await page.route('**/api/holdings/monitor',r=>r.fulfill({json:{success:true,snapshot:{status:'live',updatedAt:now,lastSuccessAt:now,error:null,positions:[{key:'1000PEPEUSDT:SHORT',symbol:'1000PEPEUSDT',side:'SHORT',openedAt:now,markPrice:0.001234,fundingRate:-0.0005,oiChangePct:8.2,metricsAt:now}],events:[{id:'fixture',symbol:'1000PEPEUSDT',side:'SHORT',kind:'price',title:'1000PEPEUSDT · 空仓 · 快速上涨',body:'与持仓方向相反。触发涨跌 8.2%',occurredAt:now,important:true}]}}}));
 await page.goto('/login?next=%2Fholding');
 await page.locator('input[name="password"]').fill(process.env.SIGNAL_E2E_PASSWORD!);
 await page.locator('button[type="submit"]').click();
 const panel=page.getByRole('region',{name:'持仓监控'});
 await expect(panel).toBeVisible();await expect(panel).toContainText('监控中');
 for(const width of [1440,390,320]) {
  await page.setViewportSize({width,height:900});
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toContainText('1000PEPEUSDT');
  expect(await panel.evaluate(el=>el.scrollWidth<=Math.ceil(el.getBoundingClientRect().width))).toBe(true);
  await page.screenshot({path:`test-results/holding-monitor-${width}.png`});
 }
 expect(errors).toEqual([]);
});
