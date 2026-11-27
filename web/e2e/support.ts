import { readFile, writeFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import { expect, type Page } from '@playwright/test';
import {baseURL,identityURL,localDirectory} from './stack.mjs';
export {baseURL,identityURL};
const local=pathToFileURL(resolve(localDirectory)+'/');
export const users = JSON.parse(await readFile(new URL('users.json', local), 'utf8')) as {
  username:string;name:string;password:string;role:string;clientId:string;subject:string;accounts:{id:string;reference:string;name:string}[];
}[];
export const qa = (name='qa-alice') => users.find(u=>u.username===name)!;
export function otp(secret: string) {
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits=''; for(const char of secret.replace(/[\s=]/g,'').toUpperCase()) bits+=alphabet.indexOf(char).toString(2).padStart(5,'0');
  const bytes=Buffer.from((bits.match(/.{8}/g) ?? []).map(v=>parseInt(v,2)));
  const counter=Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
  const digest=createHmac('sha1',bytes).update(counter).digest(), offset=digest[19]&15;
  return String((digest.readUInt32BE(offset)&0x7fffffff)%1000000).padStart(6,'0');
}
export async function loginAs(page:Page, username='qa-alice', badOtp=false, restoring=false) {
  const user=qa(username);
  await page.goto('/');
  await page.getByRole('button',{name:'Войти в личный кабинет'}).click();
  await page.locator('#username').waitFor();
  await page.locator('#username').fill(user.username);
  await page.locator('#password').fill(user.password).catch(()=>{throw new Error('Password field unavailable');});
  await page.locator('#kc-login').click();
  await page.locator('#totp, #otp').waitFor();
  // Password alone has not opened the bank application.
  expect(new URL(page.url()).port).toBe(new URL(identityURL).port);
  let secrets:Record<string,string>={};
  try { secrets=JSON.parse(await readFile(new URL('qa-otp.json',local),'utf8')); } catch {}
  if(await page.locator('#mode-manual').isVisible()) {
    await page.locator('#mode-manual').click();
    secrets[username]=(await page.locator('#kc-totp-secret-key').innerText()).replaceAll(' ','');
    await writeFile(new URL('qa-otp.json',local),JSON.stringify(secrets),{mode:0o600});
  }
  if(!secrets[username]) throw new Error('No local OTP enrollment; use a fresh QA identity.');
  if(badOtp){
    await page.locator('#totp, #otp').fill('not-a-valid-code');
    await page.locator('#saveTOTPBtn, #kc-login').click();
    await expect(page.getByText('Invalid authenticator code.',{exact:true})).toBeVisible();
    expect(new URL(page.url()).port).toBe(new URL(identityURL).port);
  }
  if(await page.locator('#userLabel').isVisible()) await page.locator('#userLabel').fill('Local automated tests');
  // Keycloak rejects reuse of an accepted TOTP. Each new test uses a fresh
  // real time step, including when the preceding test ran in another worker.
  await new Promise(resolve=>setTimeout(resolve,30000-Date.now()%30000+1200));
  await page.locator('#totp, #otp').fill(otp(secrets[username])).catch(()=>{throw new Error('OTP field unavailable');});
  await page.locator('#saveTOTPBtn, #kc-login').click();
  await expect(page).toHaveURL(`${baseURL}/`);
  await expect(page.getByRole('heading',{name:restoring?'Результат уточняется':user.role==='ADMIN'?'Управление доступом':'Мои счета',exact:true})).toBeVisible();
  return user;
}
export async function prepareTransfer(page:Page, amount='250,00') {
  await page.getByRole('navigation').getByRole('button',{name:'Перевод',exact:true}).click();
  await page.getByLabel('Сумма, ₽',{exact:true}).fill(amount);
  await page.getByRole('button',{name:'Продолжить',exact:true}).click();
  await expect(page.getByRole('button',{name:/^Перевести /})).toBeEnabled();
}

export function countTransferPosts(page:Page) {
  let count=0;
  page.on('request',request=>{
    if(request.method()==='POST' && new URL(request.url()).pathname==='/api/transfers') count++;
  });
  return {get count(){return count;}};
}
