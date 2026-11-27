import {mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {chromium, test, expect, type Page, type BrowserContext} from './protected-test.ts';
import {baseURL,identityURL,countTransferPosts, loginAs, prepareTransfer, qa} from './support.ts';
import {API_TIMEOUT_MS} from '../src/deadline.ts';
import {browserLaunchOptions,screenshotPath} from './stack.mjs';
import {assertCommitted, bankTransactionIsWaiting, blockQaAccount, completed, holdQaAccount, installStreamWorker, streamCommand,
  qaMoneyState, resultCount, resultResponse, retrySaved, stored, streamingProxy, unresolved} from './recovery-support.ts';

const transferPath='**/api/transfers', resultPath='**/api/transfer-results/*';
const send=(page:Page)=>page.getByRole('button',{name:/^Перевести /}).click();
async function loseReply(page:Page, commit=true) {
  await page.route(transferPath,async route=>{if(commit)expect((await route.fetch()).status()).toBe(200);await route.abort('failed');},{times:1});
  await prepareTransfer(page,'0,31');await send(page);
  await expect(unresolved(page)).toBeVisible();
  const saved=await stored(page);expect(saved).not.toBeNull();return saved!;
}
async function checkResult(page:Page) {
  const response=resultResponse(page);
  await page.getByRole('button',{name:'Проверить результат',exact:true}).click();
  return response;
}
async function finishRecovery(page:Page,saved:string) {
  const response=await checkResult(page);expect(response.status()).toBe(200);
  expect((await response.json()).clientKey).toBe(JSON.parse(saved).request.clientKey);
  await expect(completed(page)).toBeVisible();expect(await stored(page)).toBeNull();
  assertCommitted(JSON.parse(saved).request.clientKey);
}

test('R9-01 / P09.2 expired-token 401 headers close the session before a stalled body',async()=>{
  test.setTimeout(180000);
  const proxy=await streamingProxy();
  const browser=await chromium.launch({...browserLaunchOptions,proxy:proxy.config});
  try {
    const context=await browser.newContext({baseURL:baseURL}),page=await context.newPage();
    await installStreamWorker(page);
    let originalToken='',expires=0;
    page.on('request',r=>{
      if(!originalToken&&new URL(r.url()).pathname==='/api/accounts') {
        originalToken=r.headers().authorization.split(' ')[1];
        expires=JSON.parse(Buffer.from(originalToken.split('.')[1],'base64url').toString()).exp;
      }
    });
    const posts=countTransferPosts(page);
    await loginAs(page);proxy.unavailable();
    proxy.loseNextTransferReply();await prepareTransfer(page,'0,31');await send(page);
    await expect(unresolved(page)).toBeVisible();
    const saved=(await stored(page))!;expect(saved).not.toBeNull();
    assertCommitted(JSON.parse(saved).request.clientKey);
    expect(proxy.transferRequests).toBe(1);
    // Real elapsed time, including the server's five-second JWT clock skew.
    // The test worker replays this expired credential on the next result GET;
    // Keycloak refresh and every other browser request remain real.
    expect(expires).toBeGreaterThan(0);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,expires*1000+5500-Date.now())));
    expect(await stored(page)).toBe(saved);
    const response=page.waitForResponse(r=>new URL(r.url()).pathname.startsWith('/api/transfer-results/')&&r.status()===401);
    await streamCommand(page,'arm',originalToken);proxy.pass();
    // Let the real five-second poll request the result. A competing click
    // could wait on a control that the poll removes by closing the session.
    const received=await response;expect(received.status()).toBe(401);
    expect(received.fromServiceWorker()).toBe(true);
    // The body gate is still CLOSED; the 12-second API deadline has not elapsed.
    await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible({timeout:2500});
    expect(await streamCommand(page,'status')).toEqual({upstreamStatus:401,released:false});
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await expect(page.locator('.account-card, .summary')).toHaveCount(0);
    expect(await stored(page)).toBe(saved);expect(posts.count).toBe(1);
    // The closed lifetime aborts the stream. Attempting a late body cannot
    // reopen the session or consume the persisted transfer.
    await streamCommand(page,'release');proxy.unavailable();
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
    expect(await stored(page)).toBe(saved);expect(posts.count).toBe(1);
    await context.clearCookies(); // Force an actual password + TOTP re-login.
    await loginAs(page,'qa-alice',false,true);
    expect(await stored(page)).toBe(saved);expect(posts.count).toBe(1);
    proxy.pass();await finishRecovery(page,saved);expect(posts.count).toBe(1);expect(proxy.transferRequests).toBe(1);
  } finally {await browser.close();await proxy.close();}
});

for(const failure of [403,503,'timeout'] as const) {
  test(`P09.2 result ${failure} preserves the intent and authenticated UI`,async({page})=>{
    test.setTimeout(90000);
    await loginAs(page);const posts=countTransferPosts(page);
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    await page.route(resultPath,async route=>{
      if(failure==='timeout') {await gate;await route.abort('failed').catch(()=>{});}
      else await route.fulfill({status:failure,contentType:'application/json',body:'{"code":"CONTROLLED_READ_FAILURE"}'});
    });
    const saved=await loseReply(page),started=Date.now();
    if(failure==='timeout') {
      await page.getByRole('button',{name:'Проверить результат',exact:true}).click();
      await expect(page.getByText('Подтверждения пока нет. Это не означает отмену перевода.')).toBeVisible({timeout:API_TIMEOUT_MS+2500});
      expect(Date.now()-started).toBeGreaterThanOrEqual(API_TIMEOUT_MS-500);
      expect(Date.now()-started).toBeLessThan(API_TIMEOUT_MS+3000);
    } else expect((await checkResult(page)).status()).toBe(failure);
    await expect(unresolved(page)).toBeVisible();
    await expect(page.getByRole('navigation')).toBeVisible();
    await expect(page.getByRole('button',{name:'Новый перевод',exact:true})).toHaveCount(0);
    expect(await stored(page)).toBe(saved);expect(posts.count).toBe(1);
    if(failure===503)await page.screenshot({path:screenshotPath('money-recovery-pending-1280.png'),fullPage:true});
    await page.unroute(resultPath);release();
    await finishRecovery(page,saved);expect(posts.count).toBe(1);
    if(failure===503){
      await page.screenshot({path:screenshotPath('money-recovery-result-1280.png'),fullPage:true});
      await test.info().attach('money-recovery-evidence',{body:JSON.stringify({clientKey:JSON.parse(saved).request.clientKey,transferPosts:posts.count,savedIntentCleared:true,committedInvariantChecked:true}),contentType:'application/json'});
    }
  });
}

for(const when of ['committed','before-post'] as const) {
  test(`P09.1 / P09.3 whole browser restarts with the same profile: ${when}`,async({},info)=>{
    test.setTimeout(180000);
    const profile=info.outputPath('persistent-profile');await mkdir(profile,{recursive:true});
    let context:BrowserContext|undefined,postCount=0;
    const launch=async()=>{
      const c=await chromium.launchPersistentContext(profile,{...browserLaunchOptions,baseURL:baseURL});
      c.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname==='/api/transfers')postCount++;});
      return c;
    };
    try {
      context=await launch();let page=context.pages()[0];
      let expires=0;
      page.on('request',r=>{if(new URL(r.url()).pathname==='/api/accounts') {
        const token=r.headers().authorization.split(' ')[1];expires=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString()).exp;
      }});
      await loginAs(page);let saved:string;
      if(when==='committed') saved=await loseReply(page);
      else {
        await prepareTransfer(page,'0,32');
        let refreshArrived!:()=>void;
        const ready=new Promise<void>(resolve=>{refreshArrived=resolve;});
        await page.route('**/protocol/openid-connect/token',()=>{refreshArrived();});
        await new Promise(resolve=>setTimeout(resolve,Math.max(0,expires*1000-9000-Date.now())));
        await send(page);await ready;
        saved=(await stored(page))!;expect(saved).not.toBeNull();expect(postCount).toBe(0);
      }
      const before=postCount,oldBrowser=context.browser()!;
      expect(oldBrowser.isConnected()).toBe(true);
      await context.close();context=undefined;
      expect(oldBrowser.isConnected()).toBe(false);
      // No storageState snapshot or copied localStorage: reopen this directory.
      context=await launch();page=context.pages()[0];
      await context.clearCookies();
      await loginAs(page,'qa-alice',false,true);
      expect(await stored(page)).toBe(saved);expect(postCount).toBe(before);
      if(when==='committed') await finishRecovery(page,saved);
      else {
        const absent=await checkResult(page);expect(absent.status()).toBe(404);
        expect((await absent.json()).code).toBe('RESULT_NOT_FOUND');
        expect(await stored(page)).toBe(saved);expect(postCount).toBe(0);
        const request=page.waitForRequest(r=>r.method()==='POST'&&new URL(r.url()).pathname==='/api/transfers');
        await retrySaved(page);expect((await request).postDataJSON()).toEqual(JSON.parse(saved).request);
        await expect(completed(page)).toBeVisible();expect(postCount).toBe(1);
        assertCommitted(JSON.parse(saved).request.clientKey);
      }
    } finally {await context?.close();}
  });
}

test('P09.1 closing the committed tab restores the original key in a new tab',async({page,context})=>{
  await loginAs(page);
  let posts=0;context.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname==='/api/transfers')posts++;});
  const saved=await loseReply(page);
  await page.close();const next=await context.newPage();await next.goto('/');
  await expect(unresolved(next)).toBeVisible();expect(await stored(next)).toBe(saved);
  await finishRecovery(next,saved);expect(posts).toBe(1);
});

test('P09.4 RESULT_NOT_FOUND during a live uncommitted transaction does not cancel the transfer',async({page})=>{
  await loginAs(page);const posts=countTransferPosts(page);await prepareTransfer(page,'0,33');
  const lock=await holdQaAccount(qa().accounts[0].id);
  let original:Promise<import('@playwright/test').APIResponse>|undefined;
  try {
    await page.route(transferPath,async route=>{
      original=route.fetch();void original.catch(()=>{});
      await route.abort('failed');
    },{times:1});
    await send(page);await expect(unresolved(page)).toBeVisible();
    const saved=(await stored(page))!,key=JSON.parse(saved).request.clientKey;
    await expect.poll(bankTransactionIsWaiting,{timeout:3000}).toBe(true);
    expect(resultCount(key)).toBe(0);
    const absent=await checkResult(page);expect(absent.status()).toBe(404);
    expect((await absent.json()).code).toBe('RESULT_NOT_FOUND');
    expect(await stored(page)).toBe(saved);expect(posts.count).toBe(1);
    await lock.release();
    expect((await original!).status()).toBe(200);
    await finishRecovery(page,saved);expect(posts.count).toBe(1);
  } finally {await lock.release().catch(()=>{});}
});

test('P09.7 rejected retry keeps uncertainty until the delayed original request succeeds',async({page})=>{
  test.setTimeout(90000);
  await loginAs(page);const posts=countTransferPosts(page);
  let original:unknown,authorization='';
  await page.route(transferPath,async route=>{
    original=route.request().postDataJSON();authorization=route.request().headers().authorization;
    // The harness queues the original before bank delivery; browser loses
    // contact. Only release below forwards it, once, with its original body.
    await route.abort('failed');
  },{times:1});
  await prepareTransfer(page,'0,34');await send(page);await expect(unresolved(page)).toBeVisible();
  const saved=(await stored(page))!,key=JSON.parse(saved).request.clientKey;
  const before=qaMoneyState();
  const restore=blockQaAccount(qa().accounts[1].id);
  try {
    const rejection=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/transfers');
    await retrySaved(page);const response=await rejection,body=await response.json();
    expect(response.status()).toBe(422);expect(body.code).toBe('REJECTED_ATTEMPT');
    expect(body.reason).toBe('ACCOUNT_BLOCKED');expect(body.clientKey).toBe(key);
    expect(body.attemptId).toBe(response.headers()['x-attempt-id']);
    expect(response.request().postDataJSON()).toEqual(original);
    await expect(unresolved(page)).toBeVisible();expect(await stored(page)).toBe(saved);
    // Poll phase is arbitrary: three responses can arrive within ten seconds.
    // Observe at least three real 404s AND exceed the attempt deadline.
    const rejectedAt=Date.now();
    let notFoundPolls=0;
    do {expect((await resultResponse(page)).status()).toBe(404);notFoundPolls++;}
    while(notFoundPolls<3||Date.now()-rejectedAt<=API_TIMEOUT_MS);
    expect(Date.now()-rejectedAt).toBeGreaterThan(API_TIMEOUT_MS);
    expect(await stored(page)).toBe(saved);expect(resultCount(key)).toBe(0);expect(qaMoneyState()).toBe(before);
    await expect(page.getByRole('button',{name:'Новый перевод',exact:true})).toHaveCount(0);
    expect(posts.count).toBe(2);restore();
    const late=await page.request.post('/api/transfers',{headers:{Authorization:authorization},data:original});
    expect(late.status()).toBe(200);expect((await late.json()).clientKey).toBe(key);
    await finishRecovery(page,saved);expect(posts.count).toBe(2);
  } finally {restore();}
});

test('P09.5 another client cannot read a committed result behind the saved intent',async({page})=>{
  test.setTimeout(150000);
  let authorization='';
  page.on('request',r=>{if(new URL(r.url()).pathname==='/api/accounts')authorization=r.headers().authorization;});
  await loginAs(page);const posts=countTransferPosts(page);
  await page.route(resultPath,route=>route.fulfill({status:503,body:'{}'}));
  const saved=await loseReply(page),key=JSON.parse(saved).request.clientKey;
  assertCommitted(key);
  await page.getByRole('button',{name:'Выйти',exact:true}).click();
  await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
  await loginAs(page,'qa-bob');
  await expect(page.locator('.account-card').first()).toContainText('QB-001');
  await expect(unresolved(page)).toHaveCount(0);
  expect(await stored(page)).toBe(saved);expect(posts.count).toBe(1);
  // APIRequestContext is not subject to page.route: these are real bank reads
  // using Bob's actual token. Existence and random absence have the same code.
  for(const candidate of [key,randomUUID()]) {
    const response=await page.request.get(`/api/transfer-results/${candidate}`,{headers:{Authorization:authorization}});
    expect(response.status()).toBe(404);const body=await response.json();
    expect(body.code).toBe('RESULT_NOT_FOUND');expect(body.reason).toBeNull();
    expect(Object.keys(body).sort()).toEqual(['attemptId','clientKey','code','reason']);
  }
  await page.getByRole('button',{name:'Выйти',exact:true}).click();
  await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();
  await loginAs(page,'qa-alice',false,true);
  expect(await stored(page)).toBe(saved);expect(posts.count).toBe(1);
  await page.unroute(resultPath);await finishRecovery(page,saved);expect(posts.count).toBe(1);
});

test('P09.6 simultaneous actions in two tabs keep one key and hand off safely',async({page,context})=>{
  await loginAs(page);
  let posts=0;context.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname==='/api/transfers')posts++;});
  const second=await context.newPage();await second.goto('/');
  await expect(second.getByRole('heading',{name:'Мои счета',exact:true})).toBeVisible();
  await second.getByRole('navigation').getByRole('button',{name:'Перевод',exact:true}).click();
  await expect(second.getByRole('button',{name:'Продолжить',exact:true})).toBeDisabled();
  await expect(second.getByText('Переводом управляет другая вкладка. Закройте её, чтобы продолжить здесь.')).toBeVisible();
  await prepareTransfer(page,'0,37');
  await page.route(transferPath,route=>route.abort('failed'),{times:1});
  // The follower cannot reach an enabled confirmation. A simultaneous native
  // click on its disabled form control must not start a competing intent.
  await Promise.all([send(page),second.getByRole('button',{name:'Продолжить',exact:true}).evaluate(button=>(button as HTMLButtonElement).click())]);
  await expect(unresolved(page)).toBeVisible();await expect(unresolved(second)).toBeVisible();
  const saved=(await stored(page))!;expect(saved).not.toBeNull();
  expect(await stored(second)).toBe(saved);expect(posts).toBe(1);
  await expect(second.getByRole('button',{name:'Повторить этот запрос'})).toBeDisabled();
  await page.close();
  const request=second.waitForRequest(r=>r.method()==='POST'&&new URL(r.url()).pathname==='/api/transfers');
  await retrySaved(second);expect((await request).postDataJSON()).toEqual(JSON.parse(saved).request);
  await expect(completed(second)).toBeVisible();expect(posts).toBe(2);
  expect(await stored(second)).toBeNull();assertCommitted(JSON.parse(saved).request.clientKey);
});

test('P09.8 a definitive rejection of the only attempt allows a new key',async({page})=>{
  await loginAs(page);const posts=countTransferPosts(page);await prepareTransfer(page,'0,35');
  const before=qaMoneyState();
  const restore=blockQaAccount(qa().accounts[1].id);
  try {
    const failed=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/transfers');
    await send(page);const response=await failed,body=await response.json();
    expect(response.status()).toBe(422);expect(body.code).toBe('REJECTED_ATTEMPT');
    expect(body.clientKey).toBe(response.request().postDataJSON().clientKey);
    expect(body.attemptId).toBe(response.headers()['x-attempt-id']);
    await expect(page.getByText('Один из счетов недоступен для перевода.',{exact:true})).toBeVisible();
    expect(await stored(page)).toBeNull();expect(resultCount(body.clientKey)).toBe(0);
    expect(qaMoneyState()).toBe(before);
    restore();await prepareTransfer(page,'0,36');
    const next=page.waitForRequest(r=>r.method()==='POST'&&new URL(r.url()).pathname==='/api/transfers');
    await send(page);const newKey=(await next).postDataJSON().clientKey;
    expect(newKey).not.toBe(body.clientKey);await expect(completed(page)).toBeVisible();
    expect(posts.count).toBe(2);assertCommitted(newKey);expect(resultCount(body.clientKey)).toBe(0);
  } finally {restore();}
});
