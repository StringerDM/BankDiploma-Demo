import {screenshotPath} from './stack.mjs';
import {privateIdentity} from './private-identity.ts';
import {test,expect} from './protected-test.ts';
import {readFile} from 'node:fs/promises';
import {identityURL,loginAs,prepareTransfer,qa} from './support.ts';
import {verifyExpiredAccess} from './policy.ts';

test('notification opens owned transfer marks read and persists after reload',async({page})=>{
  await loginAs(page);await prepareTransfer(page,'1,00');
  const resultResponse=page.waitForResponse(r=>r.url().endsWith('/api/transfers')&&r.request().method()==='POST');
  await page.getByRole('button',{name:/^Перевести /}).click();
  const result=await (await resultResponse).json();
  await page.getByRole('navigation').getByRole('button',{name:'Уведомления',exact:true}).click();
  await expect.poll(async()=>{
    await page.getByRole('button',{name:'Обновить уведомления'}).click();
    await expect(page.getByRole('button',{name:'Обновить уведомления'})).toBeEnabled();
    return page.locator(`.notification[data-transfer-id="${result.transferId}"]`).count();
  },{timeout:30000}).toBeGreaterThan(0);
  const item=page.locator(`.notification[data-transfer-id="${result.transferId}"]`);
  await item.getByRole('button',{name:'Открыть перевод'}).click();
  await expect(page.getByRole('region',{name:'Перевод из уведомления'})).toContainText(result.transferId);
  const mark=item.getByRole('button',{name:'Отметить прочитанным'});
  if(await mark.isVisible())await mark.click();
  await expect(item).toContainText('Прочитано');
  await page.screenshot({path:screenshotPath('notifications-1280.png'),fullPage:true});
  await page.reload();await expect(page.getByRole('heading',{name:'Мои счета',exact:true})).toBeVisible();
  await page.getByRole('navigation').getByRole('button',{name:'Уведомления',exact:true}).click();
  await expect(page.locator(`.notification[data-transfer-id="${result.transferId}"]`)).toContainText('Прочитано');
  await page.setViewportSize({width:360,height:800});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:screenshotPath('notifications-360.png'),fullPage:true});
});

test('notification outage is distinct from empty list and leaves bank history usable',async({page})=>{
  await loginAs(page);
  await page.route('**/api/notifications?*',route=>route.fulfill({status:503,contentType:'application/json',body:'{"code":"PROCESSING_FAILED"}'}));
  await page.getByRole('navigation').getByRole('button',{name:'Уведомления',exact:true}).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('heading',{name:'Уведомлений пока нет'})).toHaveCount(0);
  await page.getByRole('navigation').getByRole('button',{name:'История',exact:true}).click();
  await expect(page.getByRole('heading',{name:'История переводов'})).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('notification 401 closes all protected screens before body parsing',async({page})=>{
  await loginAs(page);
  await page.route('**/api/notifications?*',route=>route.fulfill({status:401,contentType:'text/plain',body:'invalid JSON'}));
  await page.getByRole('navigation').getByRole('button',{name:'Уведомления',exact:true}).click();
  await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
  await expect(page.locator('.account-card,.notification')).toHaveCount(0);
});

test('identity blocking prevents login refresh and both APIs within agreed window',async({page})=>{
  test.setTimeout(180000);
  const [tokenResponse,user]=await Promise.all([
    page.waitForResponse(response=>response.url().endsWith('/protocol/openid-connect/token')&&response.status()===200,{timeout:70000}),
    loginAs(page,'qa-outsider'),
  ]);
  const tokens:{access_token:string;refresh_token:string}=await tokenResponse.json();
  const fresh=await page.request.post(`${identityURL}/realms/bank/protocol/openid-connect/token`,{
    form:{client_id:'bank-web',grant_type:'refresh_token',refresh_token:tokens!.refresh_token},
  });
  expect(fresh.status()).toBe(200);const issued=await fresh.json();
  for(const path of ['/api/accounts','/api/notifications'])expect((await page.request.get(path,{headers:{Authorization:`Bearer ${issued.access_token}`}})).status()).toBe(200);
  const route=`users/${user.subject}`;
  try{
    await privateIdentity(route,'PUT',{enabled:false});
    await privateIdentity(`${route}/logout`,'POST');
    const confirmedAt=Date.now();
    const refresh=await page.request.post(`${identityURL}/realms/bank/protocol/openid-connect/token`,{
      form:{client_id:'bank-web',grant_type:'refresh_token',refresh_token:issued.refresh_token},
    });expect(refresh.status()).toBe(400);
    const access=await verifyExpiredAccess(page,issued.access_token,confirmedAt);
    await page.goto('/');await page.getByRole('button',{name:'Войти в личный кабинет'}).click();
    await page.locator('#username').fill(user.username);await page.locator('#password').fill(user.password);await page.locator('#kc-login').click();
    await expect(page.getByText('Account is disabled, contact your administrator.',{exact:true})).toBeVisible();
    expect(new URL(page.url()).port).toBe(new URL(identityURL).port);
    const events=await privateIdentity(`admin-events?resourcePath=users/${user.subject}`) as {operationType:string;resourcePath:string;error?:string}[];
    expect(events.some((e:{operationType:string;resourcePath:string;error?:string})=>e.operationType==='UPDATE'&&e.resourcePath===`users/${user.subject}`&&!e.error)).toBe(true);
    await test.info().attach('P-21-both-APIs',{body:JSON.stringify({confirmedBlockingAtUtc:new Date(confirmedAt).toISOString(),refreshStatus:refresh.status(),adminEventObserved:true,...access}),contentType:'application/json'});
  }finally{
    await privateIdentity(route,'PUT',{enabled:true});
  }
});
