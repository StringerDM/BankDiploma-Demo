import {test, expect, type Page} from './protected-test.ts';
import {identityURL,countTransferPosts, loginAs, prepareTransfer} from './support.ts';
import {AUTH_TIMEOUT_MS} from '../src/deadline.ts';

const tokenPath='**/protocol/openid-connect/token';

// Get a REAL server response first; only its delivery order is controlled.
// Credentials and token bodies remain in memory, outside reports/attachments.
async function holdResponse(page:Page, pattern:string, failureStatus?:number) {
  let arrived!:(status:number)=>void, release!:()=>void, delivered!:()=>void;
  const ready=new Promise<number>(resolve=>{arrived=resolve;});
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const done=new Promise<void>(resolve=>{delivered=resolve;});
  await page.route(pattern,async route=>{
    const response=await route.fetch();
    arrived(response.status());
    await gate;
    if(failureStatus) await route.fulfill({status:failureStatus,contentType:'application/json',body:'{"code":"CONTROLLED_FAILURE"}'});
    else await route.fulfill({response});
    delivered();
  },{times:1});
  return {ready, async release(){release();await done;await settle(page);}};
}
async function settle(page:Page) {
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
}
function expiryFromAccounts(page:Page) {
  let expires=0;
  page.on('request',request=>{
    if(new URL(request.url()).pathname==='/api/accounts') {
      const token=request.headers()['authorization']?.split(' ')[1];
      if(token) expires=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString()).exp;
    }
  });
  return async()=>{
    expect(expires).toBeGreaterThan(0);
    // Real time: enter the adapter's 10s refresh window before background expiry.
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,expires*1000-9000-Date.now())));
  };
}
function bankRequests(page:Page) {
  let count=0;
  page.on('request',request=>{if(new URL(request.url()).pathname.startsWith('/api/'))count++;});
  return ()=>count;
}
async function savedIntent(page:Page,subject:string) {
  return page.evaluate(key=>localStorage.getItem(key),`bank.intent.v1:bank:${subject}`);
}

for(const confirmed of [true,false]) {
  test(`R8-01 late real refresh cannot reopen ${confirmed?'confirmed':'unconfirmed'} logout`,async({page})=>{
    test.setTimeout(120000);
    const waitRefreshWindow=expiryFromAccounts(page), requests=bankRequests(page), posts=countTransferPosts(page);
    const user=await loginAs(page);
    await prepareTransfer(page,'0,21');
    const held=await holdResponse(page,tokenPath);
    await waitRefreshWindow();
    const before=requests();
    await page.getByRole('button',{name:/^Перевести /}).click();
    expect(await held.ready).toBe(200);
    const saved=await savedIntent(page,user.subject);expect(saved).not.toBeNull();
    if(!confirmed) await page.route('**/protocol/openid-connect/logout',route=>route.fulfill({status:503,body:''}));
    const logout=page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/protocol/openid-connect/logout'));
    await page.getByRole('button',{name:'Выйти',exact:true}).click();
    expect((await logout).status()).toBe(confirmed?204:503);
    await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
    if(!confirmed) await expect(page.getByRole('status')).toContainText('не подтверждено');
    await held.release();
    await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
    await expect(page.locator('.account-card')).toHaveCount(0);
    expect(requests()).toBe(before);expect(posts.count).toBe(0);
    expect(await savedIntent(page,user.subject)).toBe(saved);
  });
}

for(const action of ['send','read'] as const) {
  test(`R8-02 stalled refresh ends ${action} attempt and fences late success`,async({page})=>{
    test.setTimeout(120000);
    const waitRefreshWindow=expiryFromAccounts(page),requests=bankRequests(page),posts=countTransferPosts(page);
    const user=await loginAs(page);
    await prepareTransfer(page,'0,22');
    if(action==='read') {
      await page.route('**/api/transfers',route=>route.abort('failed'),{times:1});
      await page.getByRole('button',{name:/^Перевести /}).click();
      await expect(page.getByRole('heading',{name:'Результат уточняется',exact:true})).toBeVisible();
    }
    const held=await holdResponse(page,tokenPath);
    await waitRefreshWindow();
    if(action==='send')await page.getByRole('button',{name:/^Перевести /}).click();
    // For read, let the production five-second result poll enter refresh.
    // Competing with that poll by clicking its disabled button is not a test
    // of auth timeout; observe the actual pending request instead.
    expect(await held.ready).toBe(200);
    const before=requests(),started=Date.now();
    const saved=await savedIntent(page,user.subject);expect(saved).not.toBeNull();
    await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible({timeout:AUTH_TIMEOUT_MS+2500});
    expect(Date.now()-started).toBeLessThan(AUTH_TIMEOUT_MS+3000);
    await expect(page.getByRole('status')).toContainText('Сервис входа недоступен');
    await held.release();
    await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
    expect(requests()).toBe(before);expect(posts.count).toBe(action==='send'?0:1);
    expect(await savedIntent(page,user.subject)).toBe(saved);
  });
}

test('R8-03 history follows latest selection and ignores responses after close or context change',async({page})=>{
  await loginAs(page);
  const ids:string[]=[];
  for(const amount of ['0,11','0,12']) {
    await prepareTransfer(page,amount);
    const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/transfers');
    await page.getByRole('button',{name:/^Перевести /}).click();
    ids.unshift((await (await response).json()).transferId);
    await expect(page.getByRole('heading',{name:'Перевод выполнен',exact:true})).toBeVisible();
    if(ids.length===1)await page.getByRole('button',{name:'Новый перевод',exact:true}).click();
  }
  await page.getByRole('button',{name:'Посмотреть историю'}).click();
  const rows=page.locator('.history-row'), panel=page.getByRole('region',{name:'Детали перевода'});
  await expect(rows.nth(1)).toBeVisible();
  for(const failure of [undefined,503]) {
    const held=await holdResponse(page,`**/api/transfers/${ids[0]}`,failure);
    await rows.nth(0).click();expect(await held.ready).toBe(200);
    await rows.nth(1).click();await expect(panel).toContainText(ids[1]);
    await held.release();await expect(panel).toContainText(ids[1]);
    await expect(page.getByRole('alert')).toHaveCount(0);
  }
  for(const failure of [undefined,503]) {
    const held=await holdResponse(page,`**/api/transfers/${ids[0]}`,failure);
    await rows.nth(0).click();expect(await held.ready).toBe(200);
    await panel.getByRole('button',{name:'Закрыть',exact:true}).click();
    await held.release();await expect(panel).toHaveCount(0);await expect(page.getByRole('alert')).toHaveCount(0);
  }
  for(const change of ['account','period','unmount']) {
    const held=await holdResponse(page,`**/api/transfers/${ids[0]}`);
    await rows.nth(0).click();expect(await held.ready).toBe(200);
    if(change==='account') await page.locator('.filters select').selectOption({index:1});
    else if(change==='period') await page.getByRole('button',{name:'Показать',exact:true}).click();
    else await page.getByRole('navigation').getByRole('button',{name:'Счета',exact:true}).click();
    await held.release();await expect(panel).toHaveCount(0);
    if(change==='account')await page.locator('.filters select').selectOption({index:0});
    if(change==='unmount')await page.getByRole('navigation').getByRole('button',{name:'История',exact:true}).click();
    await expect(rows.nth(1)).toBeVisible();
  }
});

test('R8-04 request counter still measures POST after unroute and reload',async({page})=>{
  await page.goto('/');
  await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
  const posts=countTransferPosts(page);
  await page.route('**/api/transfers',route=>route.fulfill({status:401,body:'{}'}));
  const send=()=>page.evaluate(()=>fetch('/api/transfers',{method:'POST',body:'{}'}).then(r=>r.status));
  expect(await send()).toBe(401);expect(posts.count).toBe(1);
  await page.unroute('**/api/transfers');await page.reload();
  expect(await send()).toBe(401);expect(posts.count).toBe(2);
  await page.evaluate(()=>fetch('/api/transfers').then(r=>r.status));
  await page.route(tokenPath,route=>route.fulfill({status:400,body:'{}'}));
  await page.evaluate(origin=>fetch(`${origin}/realms/bank/protocol/openid-connect/token`,{method:'POST'}).catch(()=>{}),identityURL);
  expect(posts.count).toBe(2);
});
