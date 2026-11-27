import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {assertOwnedStack,localDirectory} from './stack.mjs';
export function privateIdentity(route:string,method='GET',body?:unknown):Promise<unknown>{
  const stack=assertOwnedStack();
  return new Promise((resolve,reject)=>{
    const directory=fileURLToPath(new URL('../../deployment/',import.meta.url));
    const child=spawn('docker',['--context',stack.context,'run','--rm','-i','--memory','128m','--memory-swap','128m','--cpus','0.25',
      '--label',`bankdiploma.regression.run=${stack.runId}`,'--network',stack.network,
      '--mount',`type=bind,source=${directory},target=/deployment,readonly`,
      '--mount',`type=bind,source=${localDirectory},target=/deployment/.local,readonly`,
      'node:24.16.0-alpine','node','/deployment/maintenance.mjs','request'],{stdio:['pipe','pipe','pipe'],windowsHide:true});
    let output='';child.stdout.on('data',chunk=>{output+=chunk;});child.stderr.resume();
    child.on('error',reject);child.on('close',code=>{if(code!==0)reject(new Error('Private verification maintenance failed'));else resolve(JSON.parse(output));});
    child.stdin.end(JSON.stringify({route,method,body}));
  });
}
