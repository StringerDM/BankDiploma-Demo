// Executed in a short-lived container on the private Compose network. No host port.
import {readFile,writeFile} from 'node:fs/promises';
import {randomUUID,randomBytes} from 'node:crypto';
const directory='/deployment/.local';
const env=Object.fromEntries((await readFile(`${directory}/stack.env`,'utf8')).split(/\r?\n/).filter(x=>x.includes('=')).map(x=>{const i=x.indexOf('=');return[x.slice(0,i),x.slice(i+1)];}));
const origin='http://keycloak:8080';
const response=await fetch(`${origin}/realms/master/protocol/openid-connect/token`,{method:'POST',
  headers:{'Content-Type':'application/x-www-form-urlencoded'},signal:AbortSignal.timeout(10000),
  body:new URLSearchParams({grant_type:'password',client_id:'admin-cli',username:'bank-admin',password:env.KC_ADMIN_PASSWORD})});
if(!response.ok)throw new Error('Private identity maintenance unavailable');
const {access_token}=await response.json();
async function admin(route,method='GET',body){
  const result=await fetch(`${origin}/admin/realms/bank/${route}`,{method,signal:AbortSignal.timeout(10000),
    headers:{Authorization:`Bearer ${access_token}`,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  if(!result.ok)throw new Error(`Private identity maintenance failed (${result.status})`);
  const text=await result.text();return text?JSON.parse(text):null;
}
if(process.argv[2]==='request'){
  let input='';for await(const chunk of process.stdin)input+=chunk;
  const {route,method='GET',body}=JSON.parse(input);
  if(!/^(users\/[0-9a-f-]+(?:\/logout)?|admin-events\?resourcePath=users\/[0-9a-f-]+)$/.test(route)||!['GET','PUT','POST'].includes(method))throw new Error('Unsupported verification maintenance request');
  console.log(JSON.stringify(await admin(route,method,body)));process.exit(0);
}
const [web]=await admin('clients?clientId=bank-web');if(!web)throw new Error('Web client missing');
const template=JSON.parse(await readFile('/deployment/keycloak/realm.json','utf8'));
const base=process.env.BANK_DEMO_APP_ORIGIN??'https://localhost:18448';
if(!/^https:\/\/localhost:\d{1,5}$/.test(base)||new URL(base).port==='0')throw new Error('Unsupported local app origin');
await admin(`clients/${web.id}`,'PUT',{...web,rootUrl:base,baseUrl:'/',redirectUris:[`${base}/`],webOrigins:[base],attributes:{...web.attributes,'post.logout.redirect.uris':`${base}/`}});
await admin('','PUT',{adminEventsEnabled:true,adminEventsDetailsEnabled:false,
  loginTheme:template.loginTheme,internationalizationEnabled:template.internationalizationEnabled,
  supportedLocales:template.supportedLocales,defaultLocale:template.defaultLocale});
const mapperRoute=`clients/${web.id}/protocol-mappers/models`,mappers=await admin(mapperRoute);
for(const wanted of template.clients[0].protocolMappers){const old=mappers.find(m=>m.name===wanted.name);
  if(!old)await admin(mapperRoute,'POST',wanted);else if(JSON.stringify(old.config)!==JSON.stringify(wanted.config))await admin(`${mapperRoute}/${old.id}`,'PUT',{...wanted,id:old.id});}
const desired={clientId:'bank-admin-service',enabled:true,protocol:'openid-connect',publicClient:false,
  standardFlowEnabled:false,implicitFlowEnabled:false,directAccessGrantsEnabled:false,serviceAccountsEnabled:true,
  fullScopeAllowed:true,defaultClientScopes:['basic','roles'],optionalClientScopes:[],secret:env.BANK_ADMIN_CLIENT_SECRET,attributes:{'access.token.lifespan':'60'}};
let [service]=await admin('clients?clientId=bank-admin-service');
if(!service){await admin('clients','POST',desired);[service]=await admin('clients?clientId=bank-admin-service');}else await admin(`clients/${service.id}`,'PUT',{...desired,id:service.id});
const account=await admin(`clients/${service.id}/service-account-user`),[management]=await admin('clients?clientId=realm-management');
const roles=[];for(const name of ['manage-users','view-users','query-users'])roles.push(await admin(`clients/${management.id}/roles/${name}`));
await admin(`users/${account.id}/role-mappings/clients/${management.id}`,'POST',roles);
// A second synthetic ADMIN supports an actual handoff test. Existing humans/TOTP are untouched.
const file=`${directory}/users.json`,users=JSON.parse(await readFile(file,'utf8'));
let second=users.find(u=>u.username==='qa-admin2');
if(!second){second={username:'qa-admin2',name:'Тест Второй администратор',role:'ADMIN',subject:randomUUID(),clientId:randomUUID(),password:randomBytes(24).toString('base64url'),accounts:[]};users.push(second);await writeFile(file,JSON.stringify(users,null,2),{mode:0o600});}
let existing=await admin('users?username=qa-admin2&exact=true');
if(!existing.length){await admin('users','POST',{username:second.username,firstName:second.name,lastName:'Демо',email:'qa-admin2@example.test',emailVerified:true,enabled:true,requiredActions:['CONFIGURE_TOTP'],credentials:[{type:'password',value:second.password,temporary:false}]});
  existing=await admin('users?username=qa-admin2&exact=true');}
if(existing.length!==1||(second.identityInstalled&&existing[0].id!==second.subject)||existing[0].email!=='qa-admin2@example.test')throw new Error('Unexpected synthetic ADMIN identity; no credential reset performed');
// REST user creation assigns the provider UUID. Persist it once, after reading back.
second.subject=existing[0].id;second.identityInstalled=true;
await writeFile(file,JSON.stringify(users,null,2),{mode:0o600});
await admin(`users/${second.subject}/role-mappings/realm`,'POST',[await admin('roles/ADMIN')]);
console.log('HTTPS client, audiences and service account configured; existing users and TOTP preserved.');
