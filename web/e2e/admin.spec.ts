import {screenshotPath,resultPath} from './stack.mjs';
import {test,expect} from './protected-test.ts';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {compose,docker,assertOwnedStack} from './stack.mjs';
import {baseURL,identityURL,loginAs,qa} from './support.ts';
import {findQaClient} from './admin-support.ts';

test('saved targets survive reload and real ADMIN handoff; failed retry clears another receipt',async({page,browser})=>{
  test.setTimeout(360000);
  const control=(action:string)=>{assertOwnedStack();docker([...compose,action,'keycloak'],{stdio:'ignore'});};
  let bearer='';page.on('request',r=>{if(r.url().includes('/api/')&&r.headers().authorization)bearer=r.headers().authorization;});
  await loginAs(page,'qa-admin');
  const second=await browser.newContext({baseURL:baseURL}),secondPage=await second.newPage();
  const alice=qa('qa-alice'),bob=qa('qa-bob'),account=alice.accounts[0];
  let a:{id:string;commandKey:string}|undefined,b:{id:string;commandKey:string}|undefined;
  const post=async(route:string,data:unknown)=>{
    const r=await page.request.post(`/api/admin${route}`,{headers:{Authorization:bearer},data});
    expect([200,202]).toContain(r.status());return r.json();
  };
  try{
    await loginAs(secondPage,'qa-admin2');
    await page.getByRole('button',{name:'Обновить данные'}).click();await expect(page.getByRole('button',{name:'Обновить данные'})).toBeEnabled();
    control('stop');
    a=await post(`/clients/${alice.clientId}/access`,{commandKey:randomUUID(),status:'BLOCKED'});
    b=await post(`/clients/${bob.clientId}/access`,{commandKey:randomUUID(),status:'BLOCKED'});
    control('start');
    await expect.poll(async()=>{try{return(await page.request.get(`${identityURL}/realms/bank/.well-known/openid-configuration`)).status();}catch{return 0;}},{timeout:60000}).toBe(200);
    for(const current of [page,secondPage]){
      await current.reload();await expect(current.getByRole('heading',{name:'Управление доступом',exact:true})).toBeVisible();
      await current.getByRole('button',{name:'Команды',exact:true}).click();
      for(const [command,user] of [[a,alice],[b,bob]] as const){
        const card=current.locator(`.admin-command[data-command-id="${command!.id}"]`);
        await expect(card).toContainText(user.name);await expect(card).toContainText(user.clientId);await expect(card).toContainText('заблокировать');await expect(card).toContainText('Не завершено');
      }
    }
    await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:screenshotPath('admin-recovery-360.png'),fullPage:true});await page.setViewportSize({width:1280,height:900});
    await page.screenshot({path:screenshotPath('admin-recovery-1280.png'),fullPage:true});
    // Complete A is an account command, distinct from the pending client commands.
    await findQaClient(page,'qa-alice');
    await page.locator(`[data-account-id="${account.id}"]`).getByRole('button',{name:'Заблокировать счёт',exact:true}).click();
    await page.getByRole('button',{name:'Подтвердить изменение'}).click();await expect(page.getByRole('heading',{name:'Изменение подтверждено'})).toBeVisible();
    const oldReceipt=await page.getByRole('status',{name:'Результат административной команды'}).getAttribute('data-command-id');
    await post(`/accounts/${account.id}/access`,{commandKey:randomUUID(),status:'ACTIVE'});
    await page.getByRole('button',{name:'Команды',exact:true}).click();
    const route=`**/api/admin/commands/${b!.id}/retry`;
    await page.route(route,r=>r.fulfill({status:503,contentType:'application/json',body:'{"code":"PROCESSING_FAILED"}'}));
    const cardB=page.locator(`.admin-command[data-command-id="${b!.id}"]`);
    await cardB.getByRole('button',{name:'Повторить обработку'}).click();await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('status',{name:'Результат административной команды'})).toHaveCount(0);
    await expect(page.getByRole('heading',{name:'Изменение подтверждено'})).toHaveCount(0);
    const retry=page.getByRole('region',{name:'Повтор административной команды'});
    await expect(retry).toContainText(bob.clientId);await expect(retry).toContainText(bob.name);await expect(retry).toContainText(b!.id);
    await expect(cardB).toContainText('Не завершено');expect(oldReceipt).not.toBe(b!.id);
    await page.unroute(route);
    await cardB.getByRole('button',{name:'Повторить обработку'}).click();
    const receipt=page.getByRole('status',{name:'Результат административной команды'});
    await expect(receipt).toHaveAttribute('data-command-id',b!.id);await expect(receipt).toContainText(bob.clientId);await expect(receipt).toContainText('Изменение подтверждено');
    const read=async(id:string)=>(await page.request.get(`/api/admin/commands/${id}`,{headers:{Authorization:bearer}})).json();
    expect((await read(b!.id)).commandKey).toBe(b!.commandKey);expect((await read(a!.id)).status).toBe('PENDING');
    await secondPage.locator(`.admin-command[data-command-id="${a!.id}"]`).getByRole('button',{name:'Повторить обработку'}).click();
    await expect(secondPage.getByRole('status',{name:'Результат административной команды'})).toHaveAttribute('data-command-id',a!.id);
    expect((await read(a!.id)).commandKey).toBe(a!.commandKey);
    await page.getByRole('button',{name:'Аудит',exact:true}).click();
    const events=page.locator('.admin-event').filter({hasText:account.id});
    await expect(events.filter({hasText:'Действие: заблокировать'}).first()).toContainText(account.reference);
    await expect(events.filter({hasText:'Действие: восстановить доступ'}).first()).toContainText(account.reference);
    await test.info().attach('R13-real-handoff',{body:JSON.stringify({twoRealAdmins:true,commandA:a,commandB:b,oldReceiptCleared:true,onlyBCompletedOnFirstRetry:true,stableKeys:true}),contentType:'application/json'});
  }finally{
    control('start');
    await expect.poll(async()=>{try{return(await page.request.get(`${identityURL}/realms/bank/.well-known/openid-configuration`)).status();}catch{return 0;}},{timeout:60000}).toBe(200);
    await page.unrouteAll();await page.getByRole('button',{name:'Обновить данные'}).click();await expect(page.getByRole('button',{name:'Обновить данные'})).toBeEnabled();
    for(const command of [a,b])if(command)await post(`/commands/${command.id}/retry`,{});
    for(const user of [alice,bob])await post(`/clients/${user.clientId}/access`,{commandKey:randomUUID(),status:'ACTIVE'});
    await post(`/accounts/${account.id}/access`,{commandKey:randomUUID(),status:'ACTIVE'});await second.close();
  }
});

test('admin confirms account access, recovers lost response, audits refusal and restores access',async({page,browser})=>{
  test.setTimeout(180000);
  let bearer='',posts=0;page.on('request',r=>{const h=r.headers().authorization;if(r.url().includes('/api/')&&h)bearer=h;if(r.method()==='POST'&&r.url().endsWith('/access'))posts++;});
  await loginAs(page,'qa-admin');
  const account=qa().accounts[0],clientCard=await findQaClient(page),row=clientCard.locator(`[data-account-id="${account.id}"]`);
  let committed=false;
  try{
    await row.getByRole('button',{name:'Заблокировать счёт',exact:true}).click();
    expect(posts).toBe(0);await expect(page.getByRole('dialog')).toContainText(account.reference);
    await expect(page.getByRole('heading',{name:'Подтвердите изменение доступа'})).toBeFocused();
    await page.keyboard.press('Tab');await expect(page.getByRole('button',{name:'Подтвердить изменение'})).toBeFocused();
    await page.keyboard.press('Tab');await expect(page.getByRole('button',{name:'Отмена',exact:true})).toBeFocused();
    await page.keyboard.press('Enter');await expect(row.getByRole('button',{name:'Заблокировать счёт',exact:true})).toBeFocused();
    expect(posts).toBe(0);
    await row.getByRole('button',{name:'Заблокировать счёт',exact:true}).click();
    await page.route(`**/api/admin/accounts/${account.id}/access`,async route=>{
      const result=await route.fetch();expect(result.status()).toBe(200);committed=true;await result.body();await route.abort('failed');
    },{times:1});
    await page.getByRole('button',{name:'Подтвердить изменение'}).click();
    await expect(page.getByRole('heading',{name:'Результат уточняется'})).toBeVisible();expect(posts).toBe(1);
    await expect(page.getByRole('heading',{name:'Результат уточняется'})).toBeFocused();
    await page.getByRole('button',{name:'Проверить результат',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Изменение подтверждено'})).toBeVisible();expect(posts).toBe(1);
    await expect(page.getByRole('heading',{name:'Изменение подтверждено'})).toBeFocused();
    const commandId=await page.getByRole('status',{name:'Результат административной команды'}).getAttribute('data-command-id');
    await expect(row).toContainText('Заблокирован');
    let refusedAttempt='';const client=await browser.newContext({baseURL:baseURL}),clientPage=await client.newPage();
    try{
      let clientBearer='';clientPage.on('request',r=>{const h=r.headers().authorization;if(r.url().includes('/api/')&&h)clientBearer=h;});
      await loginAs(clientPage);
      const r=await clientPage.request.post('/api/transfers',{headers:{Authorization:clientBearer},data:{clientKey:randomUUID(),sourceAccountId:account.id,destinationAccountId:qa().accounts[1].id,amountMinor:100}});
      expect(r.status()).toBe(422);expect((await r.json()).reason).toBe('ACCOUNT_BLOCKED');
      refusedAttempt=r.headers()['x-attempt-id'];
      expect((await clientPage.request.get('/api/admin/audit',{headers:{Authorization:clientBearer}})).status()).toBe(403);
    }finally{await client.close();}
    await page.getByRole('button',{name:'Аудит',exact:true}).click();
    await expect(page.locator('.admin-event').filter({hasText:commandId!})).toContainText('Доступ к счёту изменён');
    await expect(page.locator(`.admin-event[data-attempt-id="${refusedAttempt}"]`)).toContainText('ACCOUNT_BLOCKED');
    await page.screenshot({path:screenshotPath('admin-audit-1280.png'),fullPage:true});
    await findQaClient(page);
    await page.setViewportSize({width:360,height:800});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:screenshotPath('admin-clients-360.png'),fullPage:true});
  }finally{
    await page.unroute(`**/api/admin/accounts/${account.id}/access`);
    if(committed){
      await page.getByRole('button',{name:'Обновить данные'}).click();await expect(page.getByRole('button',{name:'Обновить данные'})).toBeEnabled();
      const restored=await page.request.post(`/api/admin/accounts/${account.id}/access`,{headers:{Authorization:bearer},data:{commandKey:randomUUID(),status:'ACTIVE'}});
      expect(restored.status()).toBe(200);expect((await restored.json()).status).toBe('COMPLETE');
    }
  }
});

test('admin loading error is distinct from empty data and 401 closes protected console',async({page})=>{
  await loginAs(page,'qa-admin');
  await page.route('**/api/admin/audit?*',r=>r.fulfill({status:503,contentType:'application/json',body:'{"code":"PROCESSING_FAILED"}'}));
  await page.getByRole('button',{name:'Аудит',exact:true}).click();await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText('Записей аудита пока нет.')).toHaveCount(0);
  await page.route('**/api/admin/commands?*',r=>r.fulfill({status:401,contentType:'text/plain',body:'invalid JSON'}));
  await page.getByRole('button',{name:'Команды',exact:true}).click();
  await expect(page.getByRole('button',{name:'Войти в личный кабинет'})).toBeVisible();await expect(page.locator('.admin-console')).toHaveCount(0);
});

test('admin search and cancellation do not write commands or expose balances',{tag:'@observation-read-only'},async({page})=>{
  let writes=0;page.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/api/admin/'))writes++;});
  const clientsResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/admin/clients'&&r.request().method()==='GET');
  await loginAs(page,'qa-admin');
  const initial=await (await clientsResponse).json();expect(initial.items.length).toBeGreaterThan(0);
  expect(JSON.stringify(initial)).not.toMatch(/balanceMinor|opening_balance_minor|openingBalanceMinor/);
  const firstPageHasQa=initial.items.some((c:{id:string})=>c.id===qa().clientId);
  await page.getByLabel('Имя клиента',{exact:true}).fill('no-such-synthetic-name');await page.getByRole('button',{name:'Найти',exact:true}).click();
  await expect(page.getByText('Клиенты не найдены.')).toBeVisible();
  const card=await findQaClient(page);
  await card.getByRole('button',{name:'Заблокировать клиента',exact:true}).click();await expect(page.getByRole('dialog')).toContainText(qa().name);
  await page.getByRole('button',{name:'Отмена',exact:true}).click();
  expect(writes).toBe(0);await expect(page.getByRole('dialog')).toHaveCount(0);await expect(page.getByRole('button',{name:'Перевод',exact:true})).toHaveCount(0);
  expect(await page.locator('main').innerText()).not.toMatch(/Остаток|Баланс|₽/);
  await test.info().attach('R17-real-search',{body:JSON.stringify({firstPageCount:initial.items.length,hasNextPage:initial.nextCursor!==null,firstPageHasQa,targetFoundBySearch:true,adminWrites:writes,balancesNotExposed:true}),contentType:'application/json'});
});

test('admin finds its QA target after 25 unrelated clients',{tag:'@observation-read-only'},async({page})=>{
  const user=qa(),outsiders=Array.from({length:25},(_,i)=>({id:randomUUID(),name:`Посторонний тестовый клиент ${i+1}`,status:'ACTIVE',accounts:[{id:randomUUID(),reference:`OUT-${i+1}`,status:'ACTIVE'}]}));
  const target={id:user.clientId,name:user.name,status:'ACTIVE',accounts:user.accounts.map(a=>({id:a.id,reference:a.reference,status:'ACTIVE'}))};
  const queries:string[]=[];
  await page.route('**/api/admin/clients?*',async route=>{
    const url=new URL(route.request().url()),query=url.searchParams.get('query')??'',cursor=url.searchParams.get('cursor');queries.push(query);
    const all=[...outsiders,target].filter(c=>c.name.toLowerCase().includes(query.toLowerCase()));
    const start=cursor?all.findIndex(c=>c.id===cursor)+1:0,items=all.slice(start,start+20);
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({items,nextCursor:start+20<all.length?items.at(-1)!.id:null})});
  });
  await loginAs(page,'qa-admin');
  await expect(page.getByRole('button',{name:'Показать ещё',exact:true})).toBeVisible();await expect(page.locator(`.admin-client[data-client-id="${user.clientId}"]`)).toHaveCount(0);
  const card=await findQaClient(page);await expect(card).toHaveCount(1);expect(queries).toContain(user.name);
  await test.info().attach('R17-controlled-population',{body:JSON.stringify({source:'mocked administrative list only; real browser and password/TOTP',unrelatedClients:25,targetAbsentOnFirstPage:true,targetFoundBySearch:true,moneyOperations:0}),contentType:'application/json'});
});

test('confirmed client block closes real sessions and both APIs deny the old JWT within 65 seconds',async({page,browser})=>{
  test.setTimeout(240000);
  let adminBearer='';page.on('request',r=>{const h=r.headers().authorization;if(r.url().includes('/api/')&&h)adminBearer=h;});
  await loginAs(page,'qa-admin');
  const context=await browser.newContext({baseURL:baseURL}),clientPage=await context.newPage(),user=qa('qa-outsider');
  let targetId='';
  try{
    const [response]=await Promise.all([clientPage.waitForResponse(r=>r.url().endsWith('/protocol/openid-connect/token')&&r.status()===200,{timeout:70000}),loginAs(clientPage,'qa-outsider')]);
    const initial=await response.json();
    const fresh=await clientPage.request.post(`${identityURL}/realms/bank/protocol/openid-connect/token`,{form:{client_id:'bank-web',grant_type:'refresh_token',refresh_token:initial.refresh_token}});
    expect(fresh.status()).toBe(200);const issued=await fresh.json();
    for(const path of ['/api/accounts','/api/notifications'])expect((await clientPage.request.get(path,{headers:{Authorization:`Bearer ${issued.access_token}`}})).status()).toBe(200);
    const card=await findQaClient(page,'qa-outsider');targetId=(await card.getAttribute('data-client-id'))!;
    await card.getByRole('button',{name:'Заблокировать клиента',exact:true}).click();
    const blocked=page.waitForResponse(r=>r.url().endsWith(`/api/admin/clients/${targetId}/access`)&&r.request().method()==='POST');
    await page.getByRole('button',{name:'Подтвердить изменение'}).click();const result=await blocked;
    expect(result.status()).toBe(200);const command=await result.json();expect(command.status).toBe('COMPLETE');
    const confirmedAt=Date.now(),headers={Authorization:`Bearer ${issued.access_token}`};
    expect((await clientPage.request.get('/api/accounts',{headers})).status()).toBe(403);
    const refresh=await clientPage.request.post(`${identityURL}/realms/bank/protocol/openid-connect/token`,{form:{client_id:'bank-web',grant_type:'refresh_token',refresh_token:issued.refresh_token}});expect(refresh.status()).toBe(400);
    const first401:Record<string,number>={};
    while(Date.now()-confirmedAt<=65000&&Object.keys(first401).length<2){
      for(const path of ['/api/accounts','/api/notifications'])if(first401[path]===undefined){
        const status=(await clientPage.request.get(path,{headers})).status();
        expect(path==='/api/accounts'?[403,401]:[200,401]).toContain(status);if(status===401)first401[path]=Date.now()-confirmedAt;
      }
      if(Object.keys(first401).length<2)await new Promise(resolve=>setTimeout(resolve,250));
    }
    expect(Object.keys(first401)).toHaveLength(2);for(const value of Object.values(first401))expect(value).toBeLessThanOrEqual(65000);
    await clientPage.goto('/');await clientPage.getByRole('button',{name:'Войти в личный кабинет'}).click();
    await clientPage.locator('#username').fill(user.username);await clientPage.locator('#password').fill(user.password);await clientPage.locator('#kc-login').click();
    await expect(clientPage.getByText('Account is disabled, contact your administrator.',{exact:true})).toBeVisible();
    const observation={confirmedAtUtc:new Date(confirmedAt).toISOString(),commandId:command.id,refreshStatus:400,immediateCoreStatus:403,first401Milliseconds:first401,disabledLoginObserved:true};
    await writeFile(resultPath('admin-access-observation.json'),JSON.stringify(observation,null,2)+'\n');
    await test.info().attach('administration-both-APIs',{body:JSON.stringify(observation),contentType:'application/json'});
  }finally{
    if(targetId){await page.getByRole('button',{name:'Обновить данные'}).click();await expect(page.getByRole('button',{name:'Обновить данные'})).toBeEnabled();
      const restored=await page.request.post(`/api/admin/clients/${targetId}/access`,{headers:{Authorization:adminBearer},data:{commandKey:randomUUID(),status:'ACTIVE'}});expect(restored.status()).toBe(200);expect((await restored.json()).status).toBe('COMPLETE');}
    await context.close();
  }
});
