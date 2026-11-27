import {screenshotPath} from './stack.mjs';
import { test, expect } from './protected-test.ts';
import {identityURL, countTransferPosts, loginAs, prepareTransfer, qa } from './support.ts';
import { money } from '../src/money.ts';
import { verifyExpiredAccess } from './policy.ts';

test('real password and TOTP login, own accounts, confirmed transfer and history', async ({page})=>{
  test.setTimeout(180000);
  let tokenClaims:Record<string,unknown>|undefined;
  let retainedToken='';
  page.on('request',request=>{
    if(request.url().endsWith('/api/accounts')) {
      const token=request.headers()['authorization']?.split(' ')[1];
      if(token) { retainedToken=token; tokenClaims=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString()); }
    }
  });
  const user=await loginAs(page,'qa-alice',true);
  await expect(page.locator('.account-card')).toHaveCount(2);
  expect(tokenClaims?.sub).toBe(user.subject);
  expect(tokenClaims?.iss).toBe(`${identityURL}/realms/bank`);
  expect([tokenClaims?.aud].flat()).toContain('banking-core');
  expect([tokenClaims?.aud].flat()).toContain('notifications');
  expect(Number(tokenClaims?.exp)-Number(tokenClaims?.iat)).toBe(60);
  await page.screenshot({path:screenshotPath('accounts-1280.png'),fullPage:true});
  let sends=0; page.on('request',r=>{if(r.method()==='POST' && r.url().endsWith('/api/transfers')) sends++;});
  await page.getByRole('button',{name:'Перевести средства',exact:true}).click();
  const amount=page.getByRole('textbox',{name:'Сумма, ₽',exact:true});
  await amount.fill('0');await page.keyboard.press('Tab');await page.keyboard.press('Enter');
  await expect(amount).toBeFocused();await expect(amount).toHaveAttribute('aria-invalid','true');
  await expect(amount).toHaveAttribute('aria-describedby','transfer-error');expect(sends).toBe(0);
  await amount.fill('1,00');await page.keyboard.press('Tab');await page.keyboard.press('Enter');
  await expect(page.getByRole('heading',{name:'Проверьте и подтвердите'})).toBeFocused();
  await page.keyboard.press('Tab');await page.keyboard.press('Tab');await page.keyboard.press('Enter');await expect(amount).toBeFocused();
  await page.getByRole('button',{name:'Другому клиенту',exact:true}).click();
  const recipient=page.getByRole('textbox',{name:/Демонстрационный номер получателя/});
  await recipient.fill('UNKNOWN-999');await page.keyboard.press('Tab');await page.keyboard.press('Tab');await page.keyboard.press('Enter');
  await expect(recipient).toBeFocused();await expect(recipient).toHaveAttribute('aria-invalid','true');
  await expect(amount).not.toHaveAttribute('aria-describedby','transfer-error');expect(sends).toBe(0);
  await page.getByRole('button',{name:'Между своими',exact:true}).click();
  await prepareTransfer(page);
  expect(sends).toBe(0);
  await page.screenshot({path:screenshotPath('transfer-confirmation-1280.png'),fullPage:true});
  const responsePromise=page.waitForResponse(r=>r.url().endsWith('/api/transfers') && r.request().method()==='POST');
  await page.getByRole('button',{name:/^Перевести /}).click();
  const response=await responsePromise; expect(response.status()).toBe(200);
  const result=await response.json(); expect(result.amountMinor).toBe(25000);
  await expect(page.getByRole('heading',{name:'Перевод выполнен',exact:true})).toBeVisible();
  expect(sends).toBe(1);
  await page.screenshot({path:screenshotPath('transfer-result-1280.png'),fullPage:true});
  await page.getByRole('button',{name:'Посмотреть историю'}).click();
  await page.setViewportSize({width:320,height:900});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.setViewportSize({width:1280,height:900});
  await expect(page.locator('.history-row').first()).toContainText(money(-25000));
  await page.locator('.history-row').first().click();
  await expect(page.getByRole('region',{name:'Детали перевода'})).toContainText(result.transferId);
  await page.screenshot({path:screenshotPath('history-1280.png'),fullPage:true});
  const storage=await page.evaluate(()=>({local:JSON.stringify(localStorage),session:JSON.stringify(sessionStorage)}));
  expect(storage.local).not.toMatch(/eyJ[A-Za-z0-9_-]+\./);
  expect(storage.session).not.toMatch(/eyJ[A-Za-z0-9_-]+\./);
  // Wait for actual expiry, without changing the browser/server clocks.
  const refresh=await page.waitForResponse(r=>r.url().endsWith('/protocol/openid-connect/token') &&
    r.request().postData()?.includes('grant_type=refresh_token')===true,{timeout:70000});
  expect(refresh.status()).toBe(200);
  const refreshed=await refresh.json();
  retainedToken=refreshed.access_token;
  for(const path of ['/api/accounts','/api/notifications']) {
    expect((await page.request.get(path,{headers:{Authorization:`Bearer ${retainedToken}`}})).status()).toBe(200);
  }
  const logoutResponse=page.waitForResponse(r=>r.url().endsWith('/protocol/openid-connect/logout'));
  await page.getByRole('button',{name:'Выйти',exact:true}).click();
  expect((await logoutResponse).status()).toBe(204);
  const confirmedAt=Date.now();
  await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
  await expect(page.locator('.account-card')).toHaveCount(0);
  const oldRefresh=await page.request.post(`${identityURL}/realms/bank/protocol/openid-connect/token`,{
    form:{grant_type:'refresh_token',client_id:'bank-web',refresh_token:refreshed.refresh_token},
  });
  expect(oldRefresh.status()).toBe(400);
  const access=await verifyExpiredAccess(page,retainedToken,confirmedAt);
  await test.info().attach('P-20-both-APIs',{body:JSON.stringify({confirmedLogoutAtUtc:new Date(confirmedAt).toISOString(),refreshStatus:oldRefresh.status(),...access}),contentType:'application/json'});
});

test('mobile 360px layout and strict amount validation before sending', async ({page})=>{
  await page.setViewportSize({width:360,height:800});
  await loginAs(page);
  await expect(page.locator('.account-card')).toHaveCount(2);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:screenshotPath('accounts-360.png'),fullPage:true});
  await page.getByRole('navigation').getByRole('button',{name:'Перевод',exact:true}).click();
  await page.getByLabel('Сумма, ₽',{exact:true}).fill('1,001');
  await page.getByRole('button',{name:'Продолжить',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('не более двух знаков');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:screenshotPath('transfer-360.png'),fullPage:true});
});

test('other client is resolved by public reference without exposing balances', async ({page})=>{
  await loginAs(page);
  await page.getByRole('navigation').getByRole('button',{name:'Перевод',exact:true}).click();
  await page.getByRole('button',{name:'Другому клиенту',exact:true}).click();
  await page.getByLabel('Демонстрационный номер получателя').fill('QB-001');
  await page.getByLabel('Сумма, ₽',{exact:true}).fill('1,00');
  const lookup=page.waitForResponse(r=>r.url().endsWith('/api/recipients/QB-001'));
  await page.getByRole('button',{name:'Продолжить',exact:true}).click();
  const recipient=await (await lookup).json(); expect(Object.keys(recipient).sort()).toEqual(['id','reference']);
  expect(recipient.id).toBe(qa('qa-bob').accounts[0].id);
  await page.getByRole('button',{name:/^Перевести /}).click();
  await expect(page.getByRole('heading',{name:'Перевод выполнен',exact:true})).toBeVisible();
});

test('lost transfer response survives reload and restores a single committed result', async ({page})=>{
  await loginAs(page);
  const sends=countTransferPosts(page);
  await page.route('**/api/transfers',async route=>{ await route.fetch(); await route.abort('failed'); });
  await prepareTransfer(page,'2,00');
  await page.getByRole('button',{name:/^Перевести /}).click();
  await expect(page.getByRole('heading',{name:'Результат уточняется',exact:true})).toBeVisible();
  const key=await page.evaluate(()=>Object.keys(localStorage).find(k=>k.startsWith('bank.intent.v1:')));
  expect(key).toBeTruthy();
  await page.unroute('**/api/transfers');
  await page.reload();
  await expect(page.getByRole('heading',{name:'Результат уточняется',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Проверить результат',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Перевод выполнен',exact:true})).toBeVisible();
  expect(sends.count).toBe(1);
  expect(await page.evaluate(k=>localStorage.getItem(k!),key)).toBeNull();
});

test('not found does not clear intent and explicit retry uses the same key', async ({page})=>{
  await loginAs(page);
  let original:unknown;
  await page.route('**/api/transfers',async route=>{original=route.request().postDataJSON();await route.abort('failed');});
  await prepareTransfer(page,'3,00');
  await page.getByRole('button',{name:/^Перевести /}).click();
  await expect(page.getByRole('heading',{name:'Результат уточняется',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Проверить результат',exact:true}).click();
  await expect(page.getByText('Подтверждения пока нет. Это не означает отмену перевода.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Новый перевод',exact:true})).toHaveCount(0);
  await page.unroute('**/api/transfers');
  const request=page.waitForRequest(r=>r.method()==='POST'&&r.url().endsWith('/api/transfers'));
  await page.getByRole('button',{name:'Повторить этот запрос'}).click();
  await page.getByRole('button',{name:'Подтвердить повтор'}).click();
  expect((await request).postDataJSON()).toEqual(original);
  await expect(page.getByRole('heading',{name:'Перевод выполнен',exact:true})).toBeVisible();
});

test('administrator has no client transfer interface', async ({page})=>{
  await loginAs(page,'qa-admin');
  await expect(page.getByRole('button',{name:'Перевод',exact:true})).toHaveCount(0);
});

test('only one tab sends, closing it hands the saved intent to the next tab', async ({page,context})=>{
  await loginAs(page);
  let original:unknown;
  await page.route('**/api/transfers',async route=>{original=route.request().postDataJSON();await route.abort('failed');});
  await prepareTransfer(page,'4,00');
  await page.getByRole('button',{name:/^Перевести /}).click();
  await expect(page.getByRole('heading',{name:'Результат уточняется',exact:true})).toBeVisible();
  const second=await context.newPage(); await second.goto('/');
  await expect(second.getByRole('heading',{name:'Результат уточняется',exact:true})).toBeVisible();
  await expect(second.getByText('Переводом управляет другая вкладка. Закройте её, чтобы продолжить здесь.')).toBeVisible();
  await expect(second.getByRole('button',{name:'Повторить этот запрос'})).toBeDisabled();
  await page.close();
  await expect(second.getByRole('button',{name:'Повторить этот запрос'})).toBeEnabled();
  const request=second.waitForRequest(r=>r.method()==='POST'&&r.url().endsWith('/api/transfers'));
  await second.getByRole('button',{name:'Повторить этот запрос'}).click();
  await second.getByRole('button',{name:'Подтвердить повтор'}).click();
  expect((await request).postDataJSON()).toEqual(original);
  await expect(second.getByRole('heading',{name:'Перевод выполнен',exact:true})).toBeVisible();
});

test('switching client preserves the old intent without exposing or replaying it', async ({page})=>{
  test.setTimeout(120000);
  const alice=await loginAs(page);
  let sends=0;
  await page.route('**/api/transfers',async route=>{sends++;await route.abort('failed');});
  await prepareTransfer(page,'5,00');
  await page.getByRole('button',{name:/^Перевести /}).click();
  await expect(page.getByRole('heading',{name:'Результат уточняется',exact:true})).toBeVisible();
  const key=`bank.intent.v1:bank:${alice.subject}`;
  const saved=await page.evaluate(k=>localStorage.getItem(k),key);
  await page.getByRole('button',{name:'Выйти',exact:true}).click();
  await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
  await loginAs(page,'qa-bob');
  await expect(page.locator('.account-card')).toHaveCount(2);
  await expect(page.locator('.account-card').first()).toContainText('QB-001');
  await expect(page.getByRole('heading',{name:'Результат уточняется',exact:true})).toHaveCount(0);
  expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe(saved);
  expect(sends).toBe(1);
  await page.getByRole('button',{name:'Выйти',exact:true}).click();
  await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
  await loginAs(page,'qa-alice',false,true);
  expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe(saved);
  expect(sends).toBe(1);
  await page.unroute('**/api/transfers');
  await page.getByRole('button',{name:'Повторить этот запрос'}).click();
  await page.getByRole('button',{name:'Подтвердить повтор'}).click();
  await expect(page.getByRole('heading',{name:'Перевод выполнен',exact:true})).toBeVisible();
});
