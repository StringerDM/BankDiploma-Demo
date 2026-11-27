import {execFileSync, spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {createServer as createTlsServer,request as tlsRequest} from 'node:https';
import {readFileSync} from 'node:fs';
import {expect, type Page} from '@playwright/test';
import {baseURL,identityURL,qa} from './support.ts';
import {root,compose,assertOwnedStack,tlsDirectory} from './stack.mjs';
import {join} from 'node:path';

const psql=[...compose,'exec','-T','postgres','psql','-X','-v','ON_ERROR_STOP=1','-U','bank','-d','bank','-At'];
export function sql(query:string):string {
  assertOwnedStack();
  return execFileSync('docker',[...psql,'-c',query],{cwd:root,encoding:'utf8',windowsHide:true}).trim();
}
function uuid(value:string) {
  if(!/^[a-f0-9-]{36}$/i.test(value))throw new Error('Expected synthetic UUID');
  return value;
}
function qaAccount(id:string) {
  if(!qa().accounts.some(a=>a.id===id))throw new Error('Only qa-alice accounts may be controlled');
  return uuid(id);
}
export function resultCount(key:string) {
  return Number(sql(`SELECT count(*) FROM request_result WHERE client_key='${uuid(key)}'`));
}
export function qaMoneyState() {
  const ids=qa().accounts.map(a=>`'${qaAccount(a.id)}'`).join(',');
  return sql(`SELECT jsonb_build_object('balances',(SELECT jsonb_agg(jsonb_build_array(id,balance_minor) ORDER BY id)
    FROM account WHERE id IN (${ids})), 'entries',(SELECT count(*) FROM entry WHERE account_id IN (${ids})),
    'transfers',(SELECT count(*) FROM transfer WHERE source_account_id IN (${ids}) OR destination_account_id IN (${ids})))`);
}
export function assertCommitted(key:string) {
  expect(JSON.parse(sql(`SELECT json_build_object('results',count(*),'entries',
    coalesce(sum((SELECT count(*) FROM entry e WHERE e.transfer_id=r.transfer_id)),0),
    'events',coalesce(sum((SELECT count(*) FROM outbox_event o WHERE o.transfer_id=r.transfer_id)),0))
    FROM request_result r WHERE client_key='${uuid(key)}'`))).toEqual({results:1,entries:2,events:1});
}
export function blockQaAccount(id:string) {
  const safe=qaAccount(id);
  expect(sql(`SELECT status FROM account WHERE id='${safe}'`)).toBe('ACTIVE');
  sql(`UPDATE account SET status='BLOCKED' WHERE id='${safe}'`);
  return ()=>sql(`UPDATE account SET status='ACTIVE' WHERE id='${safe}'`);
}

// A live PostgreSQL transaction, never a fake API result. Closing the psql
// connection rolls it back; a short idle timeout bounds even an interrupted test.
export async function holdQaAccount(id:string) {
  assertOwnedStack();
  const accountId=qaAccount(id);
  const child=spawn('docker',psql,{cwd:root,stdio:['pipe','pipe','pipe'],windowsHide:true});
  let text='';
  const ready=new Promise<void>((resolve,reject)=>{
    child.once('error',reject);
    child.once('exit',()=>reject(new Error('Account lock connection exited before readiness')));
    child.stdout.on('data',chunk=>{text+=chunk; if(text.includes('LOCK_READY'))resolve();});
  });
  child.stderr.on('data',()=>{});
  const exited=new Promise<void>((resolve,reject)=>child.once('exit',code=>code===0?resolve():reject(new Error('Account lock transaction failed'))));
  // Attach a handler now, before a later explicit await in release().
  void exited.catch(()=>{});
  child.stdin.write(`BEGIN; SET LOCAL idle_in_transaction_session_timeout='9s';
    SELECT id FROM account WHERE id='${accountId}' FOR UPDATE;
    \\echo LOCK_READY
`);
  await ready;
  let released=false;
  return {async release(){if(!released){released=true;child.stdin.end('COMMIT;\n\\q\n');}await exited;}};
}
export function bankTransactionIsWaiting() {
  return sql(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname='bank'
    AND wait_event_type='Lock' AND query LIKE 'SELECT id, owner_id, status, balance_minor FROM account%')`)==='t';
}
export function stored(page:Page,subject=qa().subject) {
  return page.evaluate(key=>localStorage.getItem(key),`bank.intent.v1:bank:${subject}`);
}
export async function retrySaved(page:Page) {
  await page.getByRole('button',{name:'Повторить этот запрос',exact:true}).click();
  await page.getByRole('button',{name:'Подтвердить повтор',exact:true}).click();
}
export const unresolved=(page:Page)=>page.getByRole('heading',{name:'Результат уточняется',exact:true});
export const completed=(page:Page)=>page.getByRole('heading',{name:'Перевод выполнен',exact:true});
export const resultResponse=(page:Page)=>page.waitForResponse(r=>new URL(r.url()).pathname.startsWith('/api/transfer-results/'));

// Test-only service worker: no production registration or fetch monkey patch.
// Obtain the real bank response, then expose its status with a native streamed
// Response while withholding the JSON value from the application.
const workerScript=`
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
let token='',armed=false,controller=null,body=null,upstreamStatus=null,released=false;
self.addEventListener('message',event=>{
  if(event.data.command==='arm'){token=event.data.token;armed=true;released=false;upstreamStatus=null;}
  if(event.data.command==='release'){
    armed=false;released=true;token='';
    try{controller?.enqueue(body);controller?.close();}catch{} controller=null;body=null;
  }
  event.ports[0].postMessage({upstreamStatus,released});
});
self.addEventListener('fetch',event=>{
  if(!armed||!new URL(event.request.url).pathname.startsWith('/api/transfer-results/'))return;
  event.respondWith((async()=>{
    const headers=new Headers(event.request.headers);headers.set('Authorization','Bearer '+token);
    const upstream=await fetch(new Request(event.request,{headers}));
    body=new Uint8Array(await upstream.arrayBuffer());upstreamStatus=upstream.status;
    const responseHeaders=new Headers(upstream.headers);
    responseHeaders.delete('content-length');responseHeaders.delete('transfer-encoding');
    return new Response(new ReadableStream({start(c){controller=c;c.enqueue(new Uint8Array([32]));}}),{
      status:upstream.status,statusText:upstream.statusText,headers:responseHeaders,
    });
  })());
});
`;
export async function installStreamWorker(page:Page) {
  await page.goto('/');
  await page.evaluate(async()=>{
    await navigator.serviceWorker.register('/__recovery-worker.js',{scope:'/'});
    await navigator.serviceWorker.ready;
    if(!navigator.serviceWorker.controller)await new Promise<void>(resolve=>navigator.serviceWorker.addEventListener('controllerchange',()=>resolve(),{once:true}));
  });
}
export function streamCommand(page:Page,command:'arm'|'status'|'release',token='') {
  return page.evaluate(({command,token})=>new Promise<{upstreamStatus:number|null;released:boolean}>((resolve,reject)=>{
    const channel=new MessageChannel();
    const timer=setTimeout(()=>reject(new Error('Recovery worker command timed out')),5000);
    channel.port1.onmessage=event=>{clearTimeout(timer);channel.port1.close();resolve(event.data);};
    navigator.serviceWorker.controller!.postMessage({command,token},[channel.port2]);
  }),{command,token});
}

// Loopback proxy preserves actual origin, CSP and Keycloak redirect URI. It
// serves only the test worker and injects loss of a committed transfer body.
export async function streamingProxy() {
  let mode:'pass'|'unavailable'='pass';
  let loseTransfer=false, transferRequests=0;
  const tlsServer=createTlsServer({key:readFileSync(join(tlsDirectory,'localhost-key.pem')),cert:readFileSync(join(tlsDirectory,'localhost.pem'))},(incoming,outgoing)=>{
    const target=new URL(incoming.url!,`https://${incoming.headers.host}`);
    if(![new URL(baseURL).host,new URL(identityURL).host].includes(target.host)) {
      outgoing.writeHead(502);outgoing.end();return;
    }
    if(target.pathname==='/__recovery-worker.js') {
      outgoing.writeHead(200,{'Content-Type':'application/javascript','Service-Worker-Allowed':'/','Cache-Control':'no-store'});
      outgoing.end(workerScript);return;
    }
    const isResult=target.pathname.startsWith('/api/transfer-results/');
    if(incoming.method==='POST'&&target.pathname==='/api/transfers')transferRequests++;
    if(isResult&&mode==='unavailable') {
      outgoing.writeHead(503,{'Content-Type':'application/json'});outgoing.end('{"code":"CONTROLLED_UNAVAILABLE"}');return;
    }
    const lose=loseTransfer&&incoming.method==='POST'&&target.pathname==='/api/transfers';
    if(lose)loseTransfer=false;
    const requestHeaders={...incoming.headers,host:target.host};
    requestHeaders['accept-encoding']='identity';
    const upstream=tlsRequest({hostname:'127.0.0.1',port:target.port,path:target.pathname+target.search,
      method:incoming.method,headers:requestHeaders},response=>{
      if(lose){
        const chunks:Buffer[]=[];response.on('data',chunk=>chunks.push(chunk));
        response.on('end',()=>{
          const body=Buffer.concat(chunks),h={...response.headers};delete h['transfer-encoding'];
          h['content-length']=String(body.length);h.connection='close';
          // First deliver headers, then truncate the body. An empty socket
          // close before any response can be retried by the HTTP transport.
          outgoing.writeHead(response.statusCode!,h);outgoing.end(body.subarray(0,1));
        });
        return;
      }
      outgoing.writeHead(response.statusCode!,response.headers);response.pipe(outgoing);
    });
    upstream.on('error',()=>{if(!outgoing.headersSent)outgoing.writeHead(502);outgoing.end();});
    incoming.pipe(upstream);
  });
  const server=createServer();
  server.on('connect',(request,socket,head)=>{
    if(![new URL(identityURL).host,new URL(baseURL).host].includes(request.url??'')){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if(head.length)socket.unshift(head);tlsServer.emit('connection',socket);
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address||typeof address==='string')throw new Error('Proxy address unavailable');
  return {
    config:{server:`http://127.0.0.1:${address.port}`,bypass:'<-loopback>'},
    get transferRequests(){return transferRequests;},
    loseNextTransferReply(){loseTransfer=true;},
    unavailable(){mode='unavailable';},pass(){mode='pass';},
    async close(){tlsServer.closeAllConnections();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));},
  };
}
