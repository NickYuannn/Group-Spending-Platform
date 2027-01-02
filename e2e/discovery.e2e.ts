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
    await alice.getByRole('button', { name: '+ Invite' }).click();
    await alice.getByRole('button', { name: 'Create invitation link' }).click();
    const link = await alice.getByLabel('Share this link').inputValue();
    await alice.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

    // Bob opens invite link, sees group name & owner in preview banner, accepts, and auto-opens the group
    await bob.goto(link);
    await expect(bob.getByText(/You have an invitation to join Kitchen67 \(created by Alice\)\./)).toBeVisible();
    await bob.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'People', exact: true }).click();
    await expect(bob).toHaveURL(/\/people$/);
    await bob.reload();
    await expect(bob.getByRole('region', { name: 'People', exact: true })).toBeVisible();
    await bob.goBack();
    await expect(bob.getByRole('button', { name: 'Accept invitation' })).toBeVisible();
    await bob.getByRole('button', { name: 'Accept invitation' }).click();
    await expect(bob.getByText('Joined Kitchen67.')).toBeVisible();
    await expect(bob.getByRole('heading', { name: 'Kitchen67' })).toBeVisible();
    await expect(bob.getByText('Members (2)')).toBeVisible();

    // Alice refreshes group header and sees Bob immediately
    await alice.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(alice.getByText('Members (2)')).toBeVisible();
    await expect(alice.getByText('Bob', { exact: true })).toBeVisible();
    const alicePeople = alice.getByRole('complementary', { name: 'Members (2)' });
    await expect(alicePeople.getByRole('img', { name: 'Owner' })).toHaveCount(1);
    await expect(alicePeople.locator('li', { hasText: 'Alice' }).getByRole('img', { name: 'Owner' })).toBeVisible();
    await expect(alicePeople.locator('li', { hasText: 'Bob' }).getByRole('img', { name: 'Owner' })).toHaveCount(0);
    const bobPeople = bob.getByRole('complementary', { name: 'Members (2)' });
    await expect(bobPeople.locator('li', { hasText: 'Alice' }).getByRole('img', { name: 'Owner' })).toBeVisible();
    await expect(bobPeople.locator('li', { hasText: 'Bob' }).getByRole('img', { name: 'Owner' })).toHaveCount(0);

    // Both tabs begin with their task content rather than another layer of page headings.
    await alice.getByRole('link', { name: 'People', exact: true }).click();
    await expect(alice.getByRole('heading', { name: 'Your circle' })).toHaveCount(0);
    await expect(alice.getByLabel("Friend's email")).toBeVisible();
    await alice.setViewportSize({ width: 1280, height: 900 });
    expect(await alice.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await alice.setViewportSize({ width: 390, height: 844 });

    // Alice switches to the dedicated Discover tab and searches (works for both catalog and unconfigured fallback)
    await alice.getByRole('link', { name: 'Discover' }).click();
    await expect(alice.getByRole('heading', { name: 'Find something to split' })).toHaveCount(0);
    await expect(alice.getByRole('heading', { name: 'Find products' })).toHaveCount(0);
    await expect(alice.getByRole('button', { name: 'Kitchen67' })).toHaveAttribute('aria-current', 'true');
    await alice.getByRole('button', { name: 'New group', exact: true }).click();
    await alice.getByLabel('Group name').fill('Other kitchen');
    await alice.getByRole('button', { name: 'Create group' }).click();
    await expect(alice.getByRole('complementary', { name: 'Members (1)' }).getByText('Bob', { exact: true })).toHaveCount(0);
    await alice.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Discover' }).click();
    await alice.getByRole('button', { name: 'Kitchen67', exact: true }).click();
    await expect(alice.getByRole('complementary', { name: 'Members (2)' }).getByText('Bob', { exact: true })).toBeVisible();
    await expect(alice.getByRole('button', { name: 'Add manually' })).toHaveAttribute('aria-pressed', 'false');
    await alice.setViewportSize({ width: 1280, height: 900 });
    expect(await alice.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await alice.setViewportSize({ width: 390, height: 844 });
    await alice.getByRole('button', { name: 'Add manually' }).click();
    await expect(alice.getByRole('heading', { name: 'Add an offer' })).toBeVisible();
    await alice.getByRole('button', { name: 'Browse products' }).click();
    await alice.getByPlaceholder('Search catalog (e.g. microwave, toaster)').fill('microwave');
    await alice.getByRole('button', { name: 'Search', exact: true }).click();
    const catalogHit = alice.getByText('Compact Countertop Microwave 0.7 cu ft (Demo)');
    const unconfiguredNotice = alice.getByText('No product catalog is connected yet.');
    await expect(catalogHit.or(unconfiguredNotice)).toBeVisible();

    if (await catalogHit.isVisible()) {
      await alice.getByText('Offer details').first().click();
      await expect(alice.getByText(/Source:/).first()).toBeVisible();
      // Compare two catalog offers deterministically against budget and keywords
      const compareButtons = alice.getByRole('button', { name: 'Compare', exact: true });
      await compareButtons.nth(0).click();
      await compareButtons.nth(0).click();
      await expect(alice.getByRole('heading', { name: /Side-by-side comparison \(2\)/ })).toBeVisible();
      await alice.getByLabel('Comparison budget ($)').fill('105.00');
      await alice.getByLabel('Requirements keywords').fill('compact stainless');
      await expect(alice.getByText('Under budget by $5.00')).toBeVisible();
      await expect(alice.getByText('Over budget by at least $4.00 (plus unknown fees)')).toBeVisible();
      await alice.getByRole('button', { name: 'Send to Kitchen67' }).first().click();
      await expect(alice.locator('.toast-message')).toBeVisible();
      await expect(alice.getByLabel('Estimated total ($)')).toHaveValue('100.00');
    } else {
      await alice.getByRole('button', { name: 'Add manually' }).click();
      await alice.getByLabel('Title', { exact: true }).fill('Manual Compact Microwave');
      await alice.getByLabel('Merchant', { exact: true }).fill('Example Shop');
      await alice.getByLabel('HTTPS product URL').fill('https://shop.example/microwave');
      await alice.getByLabel('Item price ($)').fill('89.00');
      await alice.getByRole('combobox', { name: /^Shipping/ }).selectOption('known');
      await alice.getByLabel('Shipping ($)').fill('5.00');
      await alice.getByRole('button', { name: 'Send to Kitchen67' }).click();
      await expect(alice.locator('.toast-message')).toBeVisible();
      await expect(alice.getByText(/Tax: Unknown/)).toBeVisible();
      await alice.getByLabel(/^Budget(?: limit)? \(\$\)$/).fill('120.00');
      await alice.getByLabel('Estimated total ($)').fill('100.00');
    }

    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await alice.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Negotiating$/ })).toBeVisible();
    await expect(alice.locator('.toast-message')).toBeHidden({ timeout: 6_000 });

    // Verify persistence across reload and no horizontal overflow at mobile viewport
    await alice.reload();
    const restoredProposal = alice.getByRole('region', { name: 'Discover proposal' });
    await expect(restoredProposal.getByText('Kitchen67', { exact: true })).toBeVisible();
    await expect(restoredProposal.getByRole('heading', { name: 'Manual Compact Microwave', exact: true })).toBeVisible();
    await alice.getByRole('tab', { name: 'Details & manage' }).click();
    await alice.getByText('Offer details').first().click();
    await expect(alice.getByText(/User-entered estimate · Unverified/)).toBeVisible();
    const overflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow, 'mobile layout should not overflow horizontally').toBe(false);

    // Revise with a manual offer that has unknown tax -> version history preserves both versions
    await alice.getByRole('tab', { name: 'Overview' }).click();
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
    await alice.getByRole('tab', { name: 'Details & manage' }).click();
    await expect(alice.getByText(/Tax: Unknown/)).toBeVisible();
    await alice.getByText('Offer details').first().click();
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
    const nav = page.getByRole('navigation', { name: 'Workspace navigation' });
    await expect(nav.getByRole('link', { name: 'Discover' })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('header').getByText('Demo mode', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'New group', exact: true }).click();
    await page.getByLabel('Group name').fill('Catalog group');
    await page.getByRole('button', { name: 'Create group' }).click();
    await expect(page.getByRole('heading', { name: 'Catalog group' })).toBeVisible();
    await page.getByRole('button', { name: 'New group', exact: true }).click();
    const longGroup = 'A'.repeat(80);
    await page.getByLabel('Group name').fill(longGroup);
    await page.getByRole('button', { name: 'Create group' }).click();
    await expect(page.getByRole('heading', { name: longGroup })).toBeVisible();
    await nav.getByRole('link', { name: 'Discover' }).click();

    await page.getByRole('button', { name: 'Add manually' }).click();
    const longAction = page.getByRole('button', { name: 'Send to ' + longGroup, exact: true });
    for (const width of [1024, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(longAction).toBeVisible();
      expect(await longAction.evaluate(button => button.scrollWidth <= button.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    }
    await page.getByRole('button', { name: 'Browse products' }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    const rail = page.getByRole('complementary', { name: 'Your groups' });
    const people = page.getByRole('complementary', { name: 'Members (1)' });
    await rail.getByRole('button', { name: 'Catalog group' }).focus();
    await page.keyboard.press('Enter');
    await expect(rail.getByRole('button', { name: 'Catalog group' })).toHaveAttribute('aria-current', 'true');
    await expect(people.getByText('CatalogTester')).toBeVisible();
    const left = (await rail.boundingBox())!;
    const center = (await page.getByRole('region', { name: 'Discover', exact: true }).boundingBox())!;
    const peopleBox = (await people.boundingBox())!;
    expect(left.x + left.width).toBeLessThan(center.x);
    expect(peopleBox.x + peopleBox.width).toBeLessThan(center.x);
    expect(left.y + left.height).toBeLessThanOrEqual(peopleBox.y);
    expect(center.width).toBeGreaterThan(left.width);
    for (const railElement of [rail, people]) {
      const railStyle = await railElement.evaluate(element => getComputedStyle(element));
      expect(railStyle.borderTopStyle).toBe('solid');
      expect(railStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
    }
    const catalog = page.getByRole('region', { name: 'Product catalog' });
    await expect(catalog.getByRole('status')).toContainText('300 products');
    const searchInput = catalog.getByLabel('Search products');
    const category = catalog.getByLabel('Category', { exact: true });
    const sortSelect = catalog.getByLabel('Sort by');
    const resultsStatus = catalog.getByRole('status');
    const searchBounds = (await searchInput.boundingBox())!;
    const categorySelectBounds = (await category.boundingBox())!;
    const statusBounds = (await resultsStatus.boundingBox())!;
    const sortBounds = (await sortSelect.boundingBox())!;
    expect(Math.abs(categorySelectBounds.height - searchBounds.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(sortBounds.y + sortBounds.height / 2 - (statusBounds.y + statusBounds.height / 2))).toBeLessThanOrEqual(16);
    expect(sortBounds.x).toBeGreaterThanOrEqual(statusBounds.x + statusBounds.width);
    await expect(category).toHaveCSS('border-top-style', 'solid');
    await expect(category).toHaveCSS('border-top-width', '1px');
    await expect(category).toHaveCSS('border-radius', await searchInput.evaluate(el => getComputedStyle(el).borderRadius));
    await expect(catalog.locator('.catalog-filter').first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(catalog.locator('.catalog-product-price').first()).toHaveCSS('text-align', 'start');
    const firstCard = catalog.locator('.catalog-product').first();
    const firstEyebrow = (await firstCard.locator('.catalog-product-eyebrow').textContent())?.trim() ?? '';
    expect(firstEyebrow).not.toContain('·');
    await people.getByRole('button', { name: '+ Invite' }).click();
    await expect(page.getByRole('dialog', { name: 'Invite to Catalog group' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Invite to Catalog group' })).toBeHidden();
    await people.getByRole('link', { name: 'Manage people' }).click();
    await expect(page).toHaveURL(/\/people$/);
    await page.goBack();
    await expect(nav.getByRole('link', { name: 'Discover' })).toHaveAttribute('aria-current', 'page');
    await rail.getByRole('link', { name: 'All groups' }).click();
    await expect(page).toHaveURL(/\/groups$/);
    await expect(page.getByRole('heading', { name: 'Catalog group' })).toBeVisible();
    await nav.getByRole('link', { name: 'Discover' }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    const invite = people.getByRole('button', { name: '+ Invite' });
    await expect(invite).toBeVisible();
    await rail.getByRole('link', { name: 'All groups' }).focus();
    await page.keyboard.press('Tab');
    await expect(invite).toBeFocused();
    const mobilePeople = (await people.boundingBox())!;
    const mobileCatalog = (await page.getByRole('region', { name: 'Discover', exact: true }).boundingBox())!;
    expect(mobilePeople.y + mobilePeople.height).toBeLessThan(mobileCatalog.y);

    await expect(catalog.getByRole('status')).toContainText('300 products');
    await expect(category).toHaveCSS('border-top-style', 'solid');
    await expect(category).toHaveCSS('border-top-width', '1px');
    await category.selectOption('electronics');
    await expect(catalog.getByRole('status')).toContainText('50 products');
    const pager = catalog.getByRole('navigation', { name: 'Catalog pages' });
    await expect(pager.getByRole('button', { name: 'First' })).toBeDisabled();
    await expect(pager.getByRole('button', { name: 'Previous' })).toBeDisabled();
    await expect(pager.getByRole('button', { name: 'First' })).toHaveCSS('cursor', 'default');
    await expect(pager.getByRole('button', { name: 'Previous' })).toHaveCSS('cursor', 'default');
    await pager.getByRole('button', { name: 'Next' }).click();
    await expect(catalog.getByRole('status')).toContainText('Page 2 of 5');
    await pager.getByRole('button', { name: 'Last' }).click();
    await expect(catalog.getByRole('status')).toContainText('Page 5 of 5');
    await expect(pager.getByRole('button', { name: 'Next' })).toBeDisabled();
    await expect(pager.getByRole('button', { name: 'Last' })).toBeDisabled();
    await pager.getByRole('button', { name: 'Previous' }).click();
    await expect(catalog.getByRole('status')).toContainText('Page 4 of 5');
    await pager.getByRole('button', { name: 'First' }).click();
    await expect(catalog.getByRole('status')).toContainText('Page 1 of 5');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await catalog.getByLabel('Sort by').selectOption('price-high');
    await expect(catalog.getByRole('status')).toContainText('Page 1 of 5');
    await catalog.getByLabel('Availability').selectOption('limited');
    await expect(catalog.getByRole('button', { name: 'Next' })).toBeVisible();

    await catalog.getByLabel('Search products').fill('no-such-product');
    await catalog.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(catalog.getByText('No products found. Try another search or clear the filters.')).toBeVisible();
    await catalog.getByRole('button', { name: 'Clear filters' }).click();
    await expect(catalog.getByRole('status')).toContainText('300 products');
    const product = catalog.locator('.catalog-product-title').first();
    const title = (await product.textContent())!;
    await expect.poll(() => catalog.locator('.catalog-product img').first().evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await product.click();
    await expect(catalog.getByRole('heading', { name: title, exact: true })).toBeFocused();
    const comparison = catalog.getByRole('region', { name: 'Available offers' });
    await expect(comparison.getByRole('button', { name: 'Send to Catalog group' }).nth(1)).toBeVisible();
    const firstOffer = comparison.locator('.catalog-offer').first();
    const firstOfferBox = (await firstOffer.boundingBox())!;
    const firstOfferMetaBox = (await firstOffer.locator('.offer-meta').first().boundingBox())!;
    const firstOfferEstimateBox = (await firstOffer.locator('.offer-estimate').first().boundingBox())!;
    expect(firstOfferMetaBox.width).toBeGreaterThan(firstOfferBox.width * 0.7);
    expect(firstOfferEstimateBox.width).toBeGreaterThan(firstOfferBox.width * 0.7);
    await expect(comparison.getByRole('link')).toHaveCount(0);
    const offerCards = comparison.locator('.catalog-offer');
    const offerCardPositions = await offerCards.evaluateAll(cards => cards.map(card => {
      const { x, y } = card.getBoundingClientRect();
      return { x, y };
    }));
    const lowerRowIndex = offerCardPositions.findIndex(position => position.y > firstOfferBox.y + 1);
    expect(lowerRowIndex, 'comparison should include an offer in a later grid row').toBeGreaterThan(0);
    const lowerRowOffer = offerCards.nth(lowerRowIndex);
    const lowerRowOfferBefore = await lowerRowOffer.boundingBox();
    expect(lowerRowOfferBefore).not.toBeNull();
    const detailsTrigger = firstOffer.getByRole('button', { name: 'Offer details' });
    await detailsTrigger.click();
    await expect(detailsTrigger).toHaveAttribute('aria-expanded', 'true');
    await expect(comparison.getByText(/Availability:/).first()).toBeVisible();
    const lowerRowOfferAfter = await lowerRowOffer.boundingBox();
    expect(lowerRowOfferAfter).not.toBeNull();
    expect(lowerRowOfferAfter!.y).toBeCloseTo(lowerRowOfferBefore!.y, 0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(detailsTrigger).toHaveAttribute('aria-expanded', 'false');
    await detailsTrigger.click();
    await expect(detailsTrigger).toHaveAttribute('aria-expanded', 'true');
    await detailsTrigger.click();
    await expect(detailsTrigger).toHaveAttribute('aria-expanded', 'false');

    await comparison.getByRole('button', { name: 'Send to Catalog group' }).first().click();
    await expect(page.getByLabel('Item', { exact: true })).toHaveValue(title);
    const proposal = page.getByRole('region', { name: 'Discover proposal' });
    await expect(proposal.getByText('Catalog group', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Recurring costs', exact: true })).toBeHidden();
    const offerDetails = proposal.getByText('Offer details').last();
    await offerDetails.click();
    await expect(proposal.getByText(/fictional demo offer/)).toBeVisible();
    await page.getByLabel('Item', { exact: true }).fill('My replacement item');
    await page.getByLabel('Product link').fill('https://replacement.example/products/item');
    const importButton = page.getByRole('button', { name: 'Import', exact: true });
    if (process.env.VITE_ENABLE_LINK_AUTOFILL === 'true') {
      await importButton.click();
      await expect(page.getByText(/Automatic import is unavailable/)).toBeVisible();
    } else {
      await expect(importButton).toHaveCount(0);
    }
    await expect(page.getByLabel('Item', { exact: true })).toHaveValue('My replacement item');
    await expect(page.getByLabel(/^Merchant/)).toHaveValue('replacement.example');
    await expect(page.getByLabel('Item price ($)')).toHaveValue('');
    await expect(page.getByLabel('Estimated total ($)')).toHaveValue('');
  } finally {
    await context.close();
  }
});

test('switching to Discover preserves the current scroll position', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const { page, context } = await register(browser, 'ScrollTester', randomUUID());
  try {
    await page.getByRole('link', { name: 'People', exact: true }).click();
    await expect(page).toHaveURL(/\/people$/);
    await page.evaluate(() => {
      const spacer = document.createElement('div');
      spacer.dataset.testScrollSpacer = 'true';
      spacer.style.height = '4000px';
      document.body.append(spacer);
      window.scrollTo(0, 240);
    });
    const before = await page.evaluate(() => window.scrollY);
    expect(before).toBeGreaterThan(0);
    const scrollTrace = await page.evaluate(async () => {
      const values = [window.scrollY];
      const onScroll = () => values.push(window.scrollY);
      window.addEventListener('scroll', onScroll);
      document.querySelector<HTMLAnchorElement>('[aria-label="Workspace navigation"] a[href="/"]')?.click();
      values.push(window.scrollY);
      await new Promise(resolve => setTimeout(resolve, 200));
      window.removeEventListener('scroll', onScroll);
      values.push(window.scrollY);
      return values;
    });
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('region', { name: 'Discover', exact: true })).toBeVisible();
    expect([...new Set(scrollTrace)], `scroll positions during navigation: ${JSON.stringify(scrollTrace)}`).toEqual([before]);
  } finally {
    await context.close();
  }
});
