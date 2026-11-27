import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {validateSelection,root} from '../e2e/stack.mjs';

function fixture(){
  const project='bankdiploma-regression-20261025',runId='dd8d4153-6190-4c5b-adf0-60a4c713608d',base=resolve(root,'tmp/regression/test');
  const s={project,runId,context:'desktop-linux',network:`${project}_default`,localDirectory:resolve(base,'.local'),tlsDirectory:resolve(base,'.local/tls'),composeFile:resolve(base,'compose.json'),screenshotsDirectory:resolve(base,'screenshots'),appOrigin:'https://localhost:9448',identityOrigin:'https://localhost:9443'};
  const labels={'bankdiploma.regression.run':runId};
  const service=()=>({image:'sha256:'+'a'.repeat(64),labels,mem_limit:64*1024**2,memswap_limit:64*1024**2,networks:{default:null},environment:{}});
  const services=Object.fromEntries(['postgres','identity-db','notifications-db','keycloak','banking-core','notifications','web'].map(n=>[n,service()]));
  services.web.ports=[{host_ip:'127.0.0.1',published:'9448',target:443},{host_ip:'127.0.0.1',published:'9443',target:8443}];
  services.keycloak.environment.KC_HOSTNAME=s.identityOrigin;
  for(const n of ['banking-core','notifications'])services[n].environment.BANK_JWT_ISSUER=s.identityOrigin+'/realms/bank';
  return {s,c:{name:project,services,networks:{default:{name:s.network,labels}},volumes:{data:{name:`${project}_data`}}}};
}
test('one isolated selection owns origins, limits and project',()=>{const {s,c}=fixture();assert.equal(validateSelection(s,c),s);});

test('login theme must be a read-only snapshot inside the isolated run',()=>{
  const {s,c}=fixture();
  const mount={type:'bind',source:resolve(root,'tmp/regression/test/deployment/keycloak/themes/bankdiploma'),target:'/opt/keycloak/themes/bankdiploma',read_only:true};
  c.services.keycloak.volumes=[mount];assert.equal(validateSelection(s,c),s);
  mount.source=resolve(root,'deployment/keycloak/themes/bankdiploma');assert.throws(()=>validateSelection(s,c));
  mount.source=resolve(root,'tmp/regression/test/deployment/keycloak/themes/bankdiploma');mount.read_only=false;assert.throws(()=>validateSelection(s,c));
});
test('main project, origin, directories, volumes and network cannot be selected',()=>{
  for(const mutate of [
    ({s})=>{s.project='bankdiploma';},({s})=>{s.appOrigin='https://localhost:8448';},
    ({s})=>{s.localDirectory=resolve(root,'deployment/.local');},({c})=>{c.networks.default.name='bankdiploma_default';},
    ({c})=>{c.volumes.data.name='bankdiploma_bank_data';c.services.postgres.volumes=[{type:'volume',source:'data'}];},
    ({c})=>{c.services.web.volumes=[{type:'bind',source:resolve(root,'deployment/.local'),read_only:true}];},
    ({c})=>{c.services.keycloak.environment.KC_HOSTNAME='https://localhost:8443';},
    ({c})=>{c.services.web.labels={'bankdiploma.regression.run':'wrong-owner'};},
    ({c})=>{c.services.postgres.ports=[{published:'5433',target:5432}];},
    ({c})=>{c.services.web.memswap_limit=1024**3;},
  ]){const f=fixture();mutate(f);assert.throws(()=>validateSelection(f.s,f.c));}
});
