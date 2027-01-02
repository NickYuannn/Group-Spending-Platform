import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';

async function register(
  browser: Browser,
  name: string,
  run: string,
  viewport: { width: number; height: number },
  beforeNavigation?: (page: Page) => Promise<void>,
) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await beforeNavigation?.(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  const email = `${run}-${name.toLowerCase()}@example.test`;
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  const response = page.waitForResponse(res => res.url().includes('/api/auth/sign-up/email'));
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  expect((await response).status(), `registration for ${name}`).toBe(200);
  await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
  return { context, page, email };
}

async function postJson(api: APIRequestContext, url: string, status: number, data: unknown) {
  const res = await api.post(url, { data });
  expect(res.status(), `POST ${url}`).toBe(status);
  return res.json();
}

test('contextual right sidebar adapts across Discover, Groups, and People with no overflow', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const { DiscoveryService, catalogProvider } = await import('../src/server/discovery.js');
  const { buildSyntheticCatalog } = await import('../src/server/syntheticCatalog.js');
  const { catalogBrowseSchema } = await import('../src/shared/discovery.js');
  const service = new DiscoveryService(
    catalogProvider(buildSyntheticCatalog().catalog),
    3000,
    () => new Date('2026-12-24T12:00:00.000Z'),
  );

  const run = randomUUID();
  const aliceReg = await register(browser, 'Alice', run, { width: 1280, height: 800 }, async page => {
    await page.route(url => url.pathname === '/api/discovery/catalog', async route => {
      const filters = catalogBrowseSchema.parse(Object.fromEntries(new URL(route.request().url()).searchParams));
      const catalog = service.browse({ ...filters, q: '' });
      const products = catalog?.products.slice(0, 2).map((entry, index) => ({
        ...entry,
        title: 'Identical catalog title',
        offers: entry.offers.map(offer => ({ ...offer, merchant: index === 0 ? 'First store' : 'Selected store' })),
      }));
      await route.fulfill({ json: { catalog: catalog ? { ...catalog, products } : null } });
    });
  });
  const bobReg = await register(browser, 'Bob', run, { width: 1280, height: 800 });
  const alice = aliceReg.page;
  const bob = bobReg.page;
  try {
    const aliceApi = alice.request;
    const aliceMe = await (await aliceApi.get('/api/me')).json();
    const bobMe = await (await bob.request.get('/api/me')).json();

    // Create two groups: Active Loft (has a negotiating proposal) and Quiet Room (empty).
    const activeGroup = await postJson(aliceApi, '/api/groups', 201, { name: 'Active Loft' });
    const quietGroup = await postJson(aliceApi, '/api/groups', 201, { name: 'Quiet Room' });
    const { link } = await postJson(aliceApi, `/api/groups/${activeGroup.id}/invitations`, 201, {});
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get('invite');
    await postJson(bob.request, '/api/invitations/accept', 200, { token });

    const created = await postJson(aliceApi, `/api/groups/${activeGroup.id}/proposals`, 201, {
      item: 'Air Fryer',
      budgetCents: 12000,
      requirements: 'Shared appliance',
      productUrl: 'https://merchant.example/air-fryer',
      totalCents: 8000,
      participantIds: [aliceMe.id, bobMe.id],
      allocation: { mode: 'equal' },
    });
    await postJson(aliceApi, `/api/proposals/${created.id}/submit`, 200, { expectedVersion: 1 });

    // Bob sends Alice a friend request so People sidebar has a real incoming request.
    await postJson(bob.request, '/api/friends/requests', 202, { email: aliceReg.email });

    await alice.reload();
    const nav = alice.getByRole('navigation', { name: 'Workspace navigation' });

    // 1. Discover context sidebar: synthetic disclaimer, group context, and product selection share preview.
    const discoverSidebar = alice.getByRole('complementary', { name: 'Discover context' });
    await expect(discoverSidebar).toBeVisible();
    await expect(discoverSidebar).toContainText('Synthetic catalog');
    await expect(discoverSidebar.getByRole('heading', { name: 'Shopping context' })).toBeVisible();

    const leftRail = alice.locator('.workspace-rail');
    const mainColumn = alice.locator('.workspace-content');
    // Ensure enough page scroll for both rails to reach their sticky inset.
    await mainColumn.evaluate(element => { element.style.minHeight = '1800px'; });
    await alice.evaluate(() => window.scrollTo(0, 350));
    await expect.poll(() => alice.evaluate(() => window.scrollY)).toBe(350);
    await expect.poll(async () => (await discoverSidebar.boundingBox())?.y).toBe(16);
    await expect.poll(async () => (await leftRail.boundingBox())?.y).toBe(16);
    await mainColumn.evaluate(element => { element.style.minHeight = ''; });
    await alice.evaluate(() => window.scrollTo(0, 0));

    const duplicateTitles = alice.getByRole('button', { name: 'Identical catalog title' });
    await expect(duplicateTitles).toHaveCount(2);
    await duplicateTitles.nth(1).click();
    await expect(discoverSidebar.getByRole('heading', { name: 'Selected offer' })).toBeVisible();
    await expect(discoverSidebar.getByRole('button', { name: 'Start proposal' })).toBeVisible();
    await expect(discoverSidebar).toContainText('Selected store');
    await expect(discoverSidebar).not.toContainText('First store');
    expect(await alice.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    // Clear selection restores browsing mode with session-local recently viewed item.
    await discoverSidebar.getByRole('button', { name: 'Clear selection' }).click();
    await expect(discoverSidebar.getByRole('heading', { name: 'Shopping context' })).toBeVisible();
    await expect(discoverSidebar).toContainText('Session only');

    // 2. Groups view omits the redundant right sidebar and uses top-level tabs + header Browse offers action.
    await nav.getByRole('link', { name: 'Groups', exact: true }).click();
    await expect(alice.getByRole('complementary', { name: 'Group summary' })).toHaveCount(0);
    await alice.getByRole('button', { name: 'Active Loft', exact: true }).click();
    await expect(alice.getByRole('button', { name: 'Browse offers', exact: true })).toBeVisible();
    await expect(alice.getByRole('tablist', { name: 'Group sections' })).toBeVisible();
    await expect(alice.getByRole('tab', { name: 'Purchases' })).toHaveAttribute('aria-selected', 'true');
    await expect(alice.getByRole('tab', { name: 'Recurring' })).toBeVisible();
    await expect(alice.getByRole('tab', { name: 'Balances' })).toBeVisible();
    await expect(alice.getByRole('tab', { name: 'Settings' })).toBeVisible();
    expect(await alice.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    await alice.getByRole('button', { name: 'Quiet Room', exact: true }).click();
    await alice.getByRole('button', { name: 'New proposal' }).click();
    await alice.getByLabel('Item', { exact: true }).fill('Quiet Room lamp');
    await alice.getByLabel('Item price ($)').fill('30.00');
    await alice.getByLabel('Budget ($)').fill('35.00');
    await alice.getByLabel('Product link').fill('https://merchant.example/lamp');
    const saved = alice.waitForResponse(response =>
      response.request().method() === 'POST' && response.url().endsWith('/proposals'));
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    const savedDraft = await saved;
    expect(savedDraft.status()).toBe(201);
    const { id: draftId } = await savedDraft.json();
    await expect(alice.getByRole('heading', { name: 'Quiet Room lamp' })).toBeVisible();

    await nav.getByRole('link', { name: 'Discover', exact: true }).click();
    await postJson(aliceApi, `/api/proposals/${draftId}/submit`, 200, { expectedVersion: 1 });
    const refreshed = alice.waitForResponse(response => response.request().method() === 'GET' &&
      response.url().endsWith(`/api/groups/${quietGroup.id}/proposals`));
    await nav.getByRole('link', { name: 'Groups', exact: true }).click();
    expect((await refreshed).status()).toBe(200);
    await expect(alice.getByRole('heading', { name: 'Quiet Room lamp' })).toBeVisible();

    // 3. People context sidebar: shows real incoming request & omits emails / outgoing friend requests.
    await nav.getByRole('link', { name: /People/ }).click();
    const peopleSidebar = alice.getByRole('complementary', { name: 'People requests and details' });
    await expect(peopleSidebar).toBeVisible();
    await expect(peopleSidebar).toContainText('Incoming friend requests');
    await expect(peopleSidebar.getByRole('button', { name: 'Accept Bob' })).toBeVisible();
    await expect(peopleSidebar).not.toContainText('@example.test');
    expect(await alice.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    // Selecting Bob in People list shows Person details in sidebar with authorized actions.
    await alice.locator('.person-select-button', { hasText: 'Bob' }).first().click();
    await expect(peopleSidebar.getByRole('heading', { name: 'Person details' })).toBeVisible();
    await expect(peopleSidebar).toContainText('Incoming friend request');

    // 4. Mobile 390x844: sidebar collapses cleanly and toggles open with zero horizontal overflow.
    await alice.setViewportSize({ width: 390, height: 844 });
    await expect(alice.getByRole('complementary', { name: 'Your groups' })).toHaveCSS('position', 'static');
    const toggle = peopleSidebar.getByRole('button', { name: /Show Person details/ });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(await alice.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await toggle.click();
    await expect(peopleSidebar.getByRole('button', { name: /Hide Person details/ })).toHaveAttribute('aria-expanded', 'true');
    expect(await alice.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  } finally {
    await Promise.all([aliceReg.context.close(), bobReg.context.close()]);
  }
});
