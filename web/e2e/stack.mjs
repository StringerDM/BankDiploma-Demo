// All destructive test controls must select the same owned Compose project.
import assert from 'node:assert/strict';
import {readFileSync,realpathSync,mkdirSync} from 'node:fs';
import {resolve,join,relative,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';

export const root=fileURLToPath(new URL('../../',import.meta.url));
export const mainDirectory=join(root,'deployment/.local');
const inside=(parent,child)=>{const rel=relative(parent,child);return !!rel&&!rel.startsWith('..')&&!isAbsolute(rel);};
export function validateSelection(s,c){
  assert.equal(s.context,'desktop-linux');assert.match(s.project,/^bankdiploma-regression-\d{8}(?:-[a-z0-9]+)?$/);
  assert.match(s.runId,/^[a-f0-9-]{36}$/);assert.equal(c.name,s.project);
  assert.equal(s.network,`${s.project}_default`);
  assert.equal(c.networks.default.name,s.network);
  assert.equal(c.networks.default.labels['bankdiploma.regression.run'],s.runId);
  for(const p of [s.localDirectory,s.composeFile,s.screenshotsDirectory,s.tlsDirectory])assert.ok(inside(resolve(root,'tmp/regression'),resolve(p)),'Test paths must stay in tmp/regression');
  assert.equal(resolve(s.tlsDirectory),resolve(s.localDirectory,'tls'));
  for(const origin of [s.appOrigin,s.identityOrigin]){
    assert.match(origin,/^https:\/\/localhost:\d{4,5}$/);assert.ok(Number(new URL(origin).port)>1024);
    assert.ok(!['8080','8088','8443','8448','18443','18448'].includes(new URL(origin).port),'Main origins cannot be test targets');
  }
  assert.notEqual(s.appOrigin,s.identityOrigin);
  const limits={postgres:192,'identity-db':192,'notifications-db':192,keycloak:1024,'banking-core':640,notifications:640,web:64};
  assert.deepEqual(Object.keys(c.services).sort(),Object.keys(limits).sort());
  for(const [name,service] of Object.entries(c.services)){
    assert.match(service.image,/^sha256:[a-f0-9]{64}$/);assert.ok(!service.build);
    assert.equal(service.labels['bankdiploma.regression.run'],s.runId);
    assert.ok(service.mem_limit>0&&service.mem_limit<=limits[name]*1024**2);assert.equal(service.memswap_limit,service.mem_limit);
    assert.deepEqual(Object.keys(service.networks),['default']);
    for(const mount of service.volumes??[]){
      if(mount.type==='volume')assert.ok(c.volumes[mount.source].name.startsWith(`${s.project}_`));
      else{assert.equal(mount.type,'bind');assert.ok(inside(resolve(root,'tmp/regression'),resolve(mount.source)));assert.equal(mount.read_only,true);}
    }
    if(name!=='web')assert.deepEqual(service.ports??[],[]);
  }
  const ports=c.services.web.ports;
  assert.deepEqual(ports.map(p=>[p.host_ip,String(p.published),Number(p.target)]).sort(),[
    ['127.0.0.1',new URL(s.appOrigin).port,443],['127.0.0.1',new URL(s.identityOrigin).port,8443],
  ].sort());
  assert.equal(c.services.keycloak.environment.KC_HOSTNAME,s.identityOrigin);
  for(const name of ['banking-core','notifications'])assert.equal(c.services[name].environment.BANK_JWT_ISSUER,`${s.identityOrigin}/realms/bank`);
  return s;
}

export function loadSelection(filename){
  assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED,'0','TLS verification must stay enabled');
  const s=JSON.parse(readFileSync(filename,'utf8'));
  const bytes=readFileSync(s.composeFile);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),s.composeSha256,'Compose changed after selection');
  validateSelection(s,JSON.parse(bytes));
  for(const p of [s.localDirectory,s.tlsDirectory,s.screenshotsDirectory])assert.equal(realpathSync(p).toLowerCase(),resolve(p).toLowerCase(),'Test directories must not redirect through links');
  if(process.env.BANK_E2E_LOCAL_DIR)assert.equal(resolve(process.env.BANK_E2E_LOCAL_DIR),resolve(s.localDirectory));
  if(process.env.BANK_E2E_BASE_URL)assert.equal(process.env.BANK_E2E_BASE_URL,s.appOrigin);
  if(process.env.BANK_E2E_IDENTITY_URL)assert.equal(process.env.BANK_E2E_IDENTITY_URL,s.identityOrigin);
  return s;
}
export const selectedStack=process.env.BANK_E2E_STACK?loadSelection(process.env.BANK_E2E_STACK):undefined;
export const localDirectory=selectedStack?.localDirectory??resolve(process.env.BANK_E2E_LOCAL_DIR??mainDirectory);
export const baseURL=selectedStack?.appOrigin??process.env.BANK_E2E_BASE_URL??'https://localhost:18448';
export const identityURL=selectedStack?.identityOrigin??process.env.BANK_E2E_IDENTITY_URL??'https://localhost:18443';
export const tlsDirectory=selectedStack?.tlsDirectory??join(mainDirectory,'tls');
export const browserLaunchOptions=selectedStack?.browserExecutable?{executablePath:selectedStack.browserExecutable,headless:true}:{channel:'chromium',headless:true};
export const compose=selectedStack?['--context',selectedStack.context,'compose','-p',selectedStack.project,'-f',selectedStack.composeFile]:['--context','desktop-linux','compose','-p','bankdiploma-demo','--env-file',join(mainDirectory,'stack.env'),'-f',join(root,'deployment/compose.yaml'),'-f',join(root,'deployment/compose.https.yaml')];
export function docker(args,options={}){
  try{return execFileSync('docker',args,{cwd:root,encoding:'utf8',windowsHide:true,timeout:30000,...options});}
  catch{throw new Error('Selected test Docker operation failed; inspect private run logs without publishing credentials');}
}
export function assertOwnedStack(s=selectedStack){
  assert.ok(s,'A validated isolated selection is required for mutating test controls');
  const config=JSON.parse(readFileSync(s.composeFile,'utf8'));validateSelection(s,config);
  assert.equal(createHash('sha256').update(readFileSync(s.composeFile)).digest('hex'),s.composeSha256);
  const ids=docker([...compose,'ps','-aq']).trim().split(/\r?\n/).filter(Boolean);assert.equal(ids.length,7);
  const containers=JSON.parse(docker(['--context',s.context,'inspect',...ids]));
  assert.deepEqual(containers.map(c=>c.Config.Labels['com.docker.compose.service']).sort(),Object.keys(config.services).sort());
  for(const c of containers){
    assert.equal(c.Config.Labels['com.docker.compose.project'],s.project);
    assert.equal(c.Config.Labels['bankdiploma.regression.run'],s.runId);
    const networks=Object.keys(c.NetworkSettings.Networks);
    assert.ok(networks.every(n=>n===s.network));assert.equal(c.HostConfig.NetworkMode,s.network);
    if(c.State.Running)assert.deepEqual(networks,[s.network]);
    for(const mount of c.Mounts)if(mount.Type==='volume')assert.ok(mount.Name.startsWith(`${s.project}_`));
  }
  const network=JSON.parse(docker(['--context',s.context,'network','inspect',s.network]))[0];
  assert.equal(network.Labels['com.docker.compose.project'],s.project);assert.equal(network.Labels['bankdiploma.regression.run'],s.runId);
  return s;
}
export function screenshotPath(name){
  assert.match(name,/^[a-z0-9-]+\.png$/);
  const directory=selectedStack?.screenshotsDirectory??join(root,'tmp/ui');mkdirSync(directory,{recursive:true});return join(directory,name);
}
export function resultPath(name){
  assert.match(name,/^[a-z0-9-]+\.json$/);
  return join(selectedStack?resolve(selectedStack.screenshotsDirectory,'..'):join(root,'tmp'),name);
}
