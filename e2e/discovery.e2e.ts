import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

async function register(browser: Browser, name: string, run: string, beforeNavigation?: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await beforeNavigation?.(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Email').fill(`${run}-${name.toLowerCase()}@example.test`);
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  const response = page.waitForResponse(res => res.url().includes('/api/auth/sign-up/email'));
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  expect((await response).status(), `registration for ${name}`).toBe(200);
  await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
  return { context, page };
}

test('user discovers or enters an offer, sends it to a group, previews/accepts invite, and keeps versioned provenance', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const aliceReg = await register(browser, 'Alice', run);
  const bobReg = await register(browser, 'Bob', run);
  const alice = aliceReg.page;
  const bob = bobReg.page;
  try {
    // Alice creates group and generates invite link
    await alice.getByRole('button', { name: 'New group', exact: true }).click();
    await alice.getByLabel('Group name').fill('Kitchen67');
    await alice.getByRole('button', { name: 'Create group' }).click();
    await alice.locator('summary').filter({ hasText: 'Invitations' }).click();
    await alice.getByRole('button', { name: 'Create invitation link' }).click();
    const link = await alice.getByLabel('Share this link').inputValue();

    // Bob opens invite link, sees group name & owner in preview banner, accepts, and auto-opens the group
    await bob.goto(link);
    await expect(bob.getByText(/You have an invitation to join Kitchen67 \(created by Alice\)\./)).toBeVisible();
    await bob.getByRole('button', { name: 'Accept invitation' }).click();
    await expect(bob.getByText('Joined Kitchen67.')).toBeVisible();
    await expect(bob.getByRole('heading', { name: 'Kitchen67' })).toBeVisible();
    await expect(bob.getByText('Members (2)')).toBeVisible();

    // Alice refreshes group header and sees Bob immediately
    await alice.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(alice.getByText('Members (2)')).toBeVisible();
    await expect(alice.getByText('Bob', { exact: true })).toBeVisible();

    // Alice switches to the dedicated Discover tab and searches (works for both catalog and unconfigured fallback)
    await alice.getByRole('tab', { name: 'Discover' }).click();
    await alice.getByPlaceholder('Search catalog (e.g. microwave, toaster)').fill('microwave');
    await alice.getByRole('button', { name: 'Search', exact: true }).click();
    const catalogHit = alice.getByText('Compact Countertop Microwave 0.7 cu ft (Demo)');
    const unconfiguredNotice = alice.getByText('No product catalog is connected yet.');
    await expect(catalogHit.or(unconfiguredNotice)).toBeVisible();

    if (await catalogHit.isVisible()) {
      await expect(alice.getByText(/Catalog · Unverified/).first()).toBeVisible();
      // Compare two catalog offers deterministically against budget and keywords
      const compareButtons = alice.getByRole('button', { name: 'Compare', exact: true });
      await compareButtons.nth(0).click();
      await compareButtons.nth(0).click();
      await expect(alice.getByRole('heading', { name: /Side-by-side comparison \(2\)/ })).toBeVisible();
      await alice.getByLabel('Comparison budget ($)').fill('105.00');
      await alice.getByLabel('Requirements keywords').fill('compact stainless');
      await expect(alice.getByText('Under budget by $5.00')).toBeVisible();
      await expect(alice.getByText('Over budget by at least $4.00 (plus unknown fees)')).toBeVisible();
      await alice.getByRole('button', { name: 'Send to group' }).first().click();
      await expect(alice.getByLabel('Estimated total ($)')).toHaveValue('100.00');
    } else {
      await alice.getByLabel('Title', { exact: true }).fill('Manual Compact Microwave');
      await alice.getByLabel('Merchant', { exact: true }).fill('Example Shop');
      await alice.getByLabel('HTTPS product URL').fill('https://shop.example/microwave');
      await alice.getByLabel('Item price ($)').fill('89.00');
      await alice.getByRole('combobox', { name: /^Shipping/ }).selectOption('known');
      await alice.getByLabel('Shipping ($)').fill('5.00');
      await alice.getByRole('button', { name: 'Send to group' }).click();
      await expect(alice.getByText(/Tax: Unknown/)).toBeVisible();
      await alice.getByLabel('Budget ($)').fill('120.00');
      await alice.getByLabel('Estimated total ($)').fill('100.00');
    }

    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await alice.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Negotiating$/ })).toBeVisible();

    // Verify persistence across reload and no horizontal overflow at mobile viewport
    await alice.reload();
    await alice.getByRole('button', { name: 'Kitchen67', exact: true }).click();
    await alice.getByRole('button', { name: /Microwave/ }).first().click();
    await expect(alice.getByText(/Unverified/)).toBeVisible();
    const overflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow, 'mobile layout should not overflow horizontally').toBe(false);

    // Revise with a manual offer that has unknown tax -> version history preserves both versions
    await alice.getByRole('button', { name: 'Revise proposal' }).click();
    await alice.getByRole('button', { name: 'Edit as manual estimate' }).click();
    await alice.getByLabel('Title', { exact: true }).fill('Revised Manual Microwave');
    await alice.getByRole('combobox', { name: /^Tax/ }).selectOption('unknown');
    const manualApplied = alice.waitForResponse(res => res.url().includes('/api/discovery/manual') && res.request().method() === 'POST');
    await alice.getByRole('button', { name: 'Use this offer' }).click();
    expect((await manualApplied).status()).toBe(201);
    await expect(alice.getByRole('heading', { name: 'Enter an offer manually (unverified estimate)' })).toBeHidden();
    await expect(alice.getByText('Revised Manual Microwave', { exact: true })).toBeVisible();
    await alice.getByLabel('Estimated total ($)').fill('105.00');
    await alice.getByLabel(/^Buyer/).selectOption({ label: 'Alice' });
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(alice.locator('.proposal-overview').getByRole('heading', { name: /Microwave/ })).toBeVisible();
    await expect(alice.getByText(/Tax: Unknown/)).toBeVisible();
    await expect(alice.getByText(/User-entered estimate · Unverified/)).toBeVisible();
    await alice.getByRole('button', { name: /View version history/ }).click();
    await expect(alice.getByText(/Version 1 ·/)).toBeVisible();
    await expect(alice.getByText(/Version 3 ·/)).toBeVisible();
  } finally {
    await Promise.all([aliceReg.context.close(), bobReg.context.close()]);
  }
});

test('browses the demo catalog and sends a compared offer into a group proposal', async ({ browser }) => {
  const { DiscoveryService, catalogProvider } = await import('../src/server/discovery.js');
  const { buildSyntheticCatalog } = await import('../src/server/syntheticCatalog.js');
  const { catalogBrowseSchema } = await import('../src/shared/discovery.js');
  const service = new DiscoveryService(catalogProvider(buildSyntheticCatalog().catalog), 3000, () => new Date('2026-12-24T12:00:00.000Z'));
  const { page, context } = await register(browser, 'CatalogTester', randomUUID(), async page => {
    // Install the fixture before authentication mounts the Discover panel.
    await page.route(url => url.pathname === '/api/discovery/catalog', async route => {
      const filters = catalogBrowseSchema.parse(Object.fromEntries(new URL(route.request().url()).searchParams));
      await route.fulfill({ json: { catalog: service.browse(filters) } });
    });
  });
  try {
    await page.getByRole('button', { name: 'New group', exact: true }).click();
    await page.getByLabel('Group name').fill('Catalog group');
    await page.getByRole('button', { name: 'Create group' }).click();
    await expect(page.getByRole('heading', { name: 'Catalog group' })).toBeVisible();
    await page.getByRole('tab', { name: 'Discover' }).click();

    const catalog = page.getByRole('region', { name: 'Demo catalog' });
    await expect(catalog.getByRole('status')).toContainText('300 demo products');
    await catalog.getByLabel('Category', { exact: true }).selectOption('electronics');
    await expect(catalog.getByRole('status')).toContainText('50 demo products');
    await catalog.getByRole('button', { name: 'Next' }).click();
    await expect(catalog.getByRole('status')).toContainText('Page 2 of 5');
    await catalog.getByLabel('Sort by').selectOption('price-high');
    await expect(catalog.getByRole('status')).toContainText('Page 1 of 5');
    await catalog.getByLabel('Simulated availability').selectOption('limited');
    await expect(catalog.getByRole('button', { name: 'Next' })).toBeVisible();

    await catalog.getByLabel('Search products').fill('no-such-product');
    await catalog.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(catalog.getByText('No demo products match these filters.')).toBeVisible();
    await catalog.getByRole('button', { name: 'Clear filters' }).click();
    await expect(catalog.getByRole('status')).toContainText('300 demo products');
    const product = catalog.locator('.catalog-product-title').first();
    const title = (await product.textContent())!;
    await expect.poll(() => catalog.locator('.catalog-product img').first().evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await product.click();
    await expect(catalog.getByRole('heading', { name: title, exact: true })).toBeFocused();
    const comparison = catalog.getByRole('region', { name: 'Compare simulated offers' });
    await expect(comparison.getByRole('button', { name: 'Send to group' }).nth(1)).toBeVisible();
    await expect(comparison.getByRole('link')).toHaveCount(0);
    await expect(comparison.getByText(/Simulated availability/).first()).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

    await comparison.getByRole('button', { name: 'Send to group' }).first().click();
    await expect(page.getByLabel('Item', { exact: true })).toHaveValue(title);
    await expect(page.getByRole('tabpanel', { name: 'Groups' }).getByText(/Simulated offer/)).toBeVisible();
  } finally {
    await context.close();
  }
});
