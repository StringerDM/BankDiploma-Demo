import {test as base,expect} from '@playwright/test';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve,join} from 'node:path';
import {protectsObservations} from './baseline-policy.mjs';
import {selectedStack,assertOwnedStack,localDirectory} from './stack.mjs';
export {expect,chromium,type Page,type BrowserContext} from '@playwright/test';
export const test=base.extend<{observationGuard:void}>({
  observationGuard:[async({context,baseURL},use,info)=>{
    const mainDirectory=fileURLToPath(new URL('../../deployment/.local/',import.meta.url));
    const baselineExists=existsSync(join(mainDirectory,'manual-observations/obs-20261001/old-state.json'));
    let mainOrigin:string|undefined;
    if(baselineExists){
      try{mainOrigin=JSON.parse(await readFile(join(mainDirectory,'host-runtime/origins.json'),'utf8')).app;}
      catch{throw new Error('Observation baseline exists but current app origin is unavailable; do not run E2E against it');}
    }
    const protectedTarget=protectsObservations({baselineExists,mainDirectory,localDirectory:resolve(localDirectory),mainOrigin,baseURL:baseURL??'https://localhost:18448'});
    // The selection also owns SQL, private identity calls, fault controls and TLS.
    if(selectedStack){
      expect(baseURL).toBe(selectedStack.appOrigin);expect(protectedTarget).toBe(false);assertOwnedStack();
    }else if(!info.tags.includes('@observation-read-only'))throw new Error('Full regression requires BANK_E2E_STACK with validated isolated Docker controls; never replace old-state.json.');
    const blocked:string[]=[];
    if(protectedTarget)await context.route('**/api/**',async route=>{
      const request=route.request();
      if(request.method()==='GET'){await route.continue();return;}
      blocked.push(`${request.method()} ${new URL(request.url()).pathname}`);await route.abort('blockedbyclient');
    });
    try{await use();}finally{
      if(protectedTarget)await info.attach('observation-baseline-guard',{body:JSON.stringify({protectedTarget,blockedBrowserApiWrites:blocked}),contentType:'application/json'});
    }
    expect(blocked).toEqual([]);
  },{auto:true}],
});
