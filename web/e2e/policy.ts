import {expect,type Page} from '@playwright/test';
export async function verifyExpiredAccess(page:Page,token:string,confirmedAt:number){
  const claims=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString());
  const firstDenied:Record<string,number>={};
  const paths=['/api/accounts','/api/notifications'];
  while(Object.keys(firstDenied).length<2&&Date.now()-confirmedAt<65000){
    for(const path of paths){
      if(firstDenied[path]!==undefined)continue;
      const response=await page.request.get(path,{headers:{Authorization:`Bearer ${token}`},timeout:3000});
      expect([200,401]).toContain(response.status());
      if(response.status()===401)firstDenied[path]=Date.now()-confirmedAt;
    }
    if(Object.keys(firstDenied).length<2)await new Promise(r=>setTimeout(r,Date.now()-confirmedAt>63000?50:500));
  }
  expect(Object.keys(firstDenied).sort()).toEqual(paths.sort());
  for(const ms of Object.values(firstDenied))expect(ms).toBeLessThanOrEqual(65000);
  return {accessTokenLifetimeSeconds:claims.exp-claims.iat,accessTokenIssuedAtEpoch:claims.iat,accessTokenExpiresAtEpoch:claims.exp,firstDeniedMsAfterConfirmation:firstDenied};
}
