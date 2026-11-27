import {expect,type Page} from '@playwright/test';
import {qa} from './support.ts';
export async function findQaClient(page:Page,username='qa-alice'){
  const user=qa(username);
  if(!user||user.role!=='CLIENT'||!user.accounts.length)throw new Error('Expected a QA CLIENT with its own accounts');
  await page.getByRole('button',{name:'Клиенты',exact:true}).click();
  await page.getByLabel('Имя клиента',{exact:true}).fill(user.name);
  await page.getByRole('button',{name:'Найти',exact:true}).click();
  const card=page.locator(`.admin-client[data-client-id="${user.clientId}"]`);
  await expect(card).toHaveCount(1);await expect(card.getByRole('heading',{name:user.name,exact:true})).toBeVisible();
  for(const account of user.accounts)await expect(card.locator(`[data-account-id="${account.id}"]`)).toContainText(account.reference);
  return card;
}
