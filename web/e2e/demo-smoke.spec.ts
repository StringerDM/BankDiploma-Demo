import { test, expect } from '@playwright/test';
import { baseURL, identityURL, loginAs } from './support.ts';

test('local demo: password, authenticator and accounts', async ({ page }) => {
  test.setTimeout(120000);
  expect(baseURL).toBe('https://localhost:18448');
  expect(identityURL).toBe('https://localhost:18443');

  const accounts = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/accounts' && response.ok());
  await loginAs(page, 'qa-alice', true);
  await accounts;
  await expect(page.getByRole('heading', { name: 'Мои счета', exact: true })).toBeVisible();
  await expect(page.locator('.account-card')).toHaveCount(2);
});
