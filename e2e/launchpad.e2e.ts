import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { LinkImportService } from '../src/server/linkImport.js';

test('launchpad imports into the group proposal, keeps edits and falls back to manual entry', async ({ page }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Launchpad user');
  await page.getByLabel('Email').fill(randomUUID() + '@example.test');
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Plan a purchase' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Product catalog' })).toHaveCount(0);
  const user = await (await page.request.get('/api/me')).json();

  await page.getByRole('button', { name: 'New group', exact: true }).click();
  await page.getByLabel('Group name').fill('Launchpad group');
  await page.getByRole('button', { name: 'Create group' }).click();
  await expect(page.getByRole('heading', { name: 'Launchpad group' })).toBeVisible();
  const discover = page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Discover', exact: true });
  await discover.click();
  await page.getByRole('button', { name: 'Household', exact: true }).click();
  await expect(page.getByLabel('Requirements')).toHaveValue('Household');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await discover.click();
  await page.getByRole('button', { name: 'Import a link' }).press('Enter');
  const field = page.getByLabel('Product link');
  await expect(field).toBeFocused();

  const url = 'https://vendor.example/products/kettle';
  const secondUrl = 'https://other-vendor.example/products/kettle';
  const service = new LinkImportService([
    { host: 'vendor.example', pathPrefix: '/products/', kind: 'product', merchant: 'Fixture merchant', permissionReference: 'Local fixture' },
    { host: 'other-vendor.example', pathPrefix: '/products/', kind: 'product', merchant: 'Second merchant', permissionReference: 'Local fixture' },
  ], 'browser-test-only-secret-12345678901234567890', async () => [{ address: '93.184.215.14', family: 4 }],
  async sourceUrl => '<meta property="og:title" content="Fixture title"><meta property="product:price:currency" content="USD">'
    + (sourceUrl.href === url ? '<meta property="product:price:amount" content="39.99">' : '<meta property="product:price:amount" content="49.99">'));
  const result = await service.import(url, user.id, 'client');
  await page.route('**/api/discovery/import', route => route.fulfill({ json: result }), { times: 1 });
  await page.getByLabel('Item', { exact: true }).fill('My kettle');
  await field.fill(url + '?utm_medium=test');
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByLabel('Item', { exact: true })).toHaveValue('My kettle');
  await expect(page.getByLabel('Item price ($)')).toHaveValue('39.99');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('');
  await expect(field).toHaveValue(url);
  await page.getByLabel('Shipping ($)').fill('10');
  await page.getByLabel('Tax ($)').fill('0');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('49.99');
  await page.getByLabel('Shipping ($)').fill('');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('');
  await page.getByLabel('Shipping ($)').fill('0');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('39.99');
  const secondResult = await service.import(secondUrl, user.id, 'client');
  await page.route('**/api/discovery/import', route => route.fulfill({ json: secondResult }), { times: 1 });
  await field.fill(secondUrl);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByLabel('Item', { exact: true })).toHaveValue('My kettle');
  await expect(page.getByLabel(/^Merchant/)).toHaveValue('Second merchant');
  await expect(page.getByLabel('Item price ($)')).toHaveValue('49.99');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('');
  await page.getByLabel('Item price ($)').fill('40.01');
  await page.getByLabel('Estimated total ($)').fill('45.01');
  await page.getByLabel('Budget ($)').fill('50');
  await expect(page.getByLabel('Preview estimated total')).toHaveText('$45.01');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'My kettle', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Offer details' }).click();
  await expect(page.getByRole('region', { name: 'Offer details' })).toContainText('Link import');

  await page.setViewportSize({ width: 390, height: 844 });
  await discover.click();
  await page.getByRole('button', { name: 'Add purchase', exact: true }).click();
  await field.fill('https://other.example/purchase');
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText(/Automatic import is unavailable/)).toBeVisible();
  await expect(field).toHaveValue('https://other.example/purchase');
  await page.getByLabel('Item', { exact: true }).fill('Manual purchase');
  await page.getByLabel('Budget ($)').fill('12.34');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Manual purchase', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
});
