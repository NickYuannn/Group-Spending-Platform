import { randomUUID } from 'node:crypto';
import { expect, test, type Browser } from '@playwright/test';

async function register(browser: Browser, name: string, run: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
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

test('purchases tabs filter proposals, support keyboard navigation, and avoid mobile overflow', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const aliceReg = await register(browser, 'Alice', run);
  const alice = aliceReg.page;
  try {
    const addGroup = alice.getByRole('button', { name: 'New group', exact: true });
    const createGroup = alice.getByRole('dialog', { name: 'Create a group' });
    await addGroup.click();
    await expect(createGroup.getByLabel('Group name')).toBeFocused();
    await alice.keyboard.press('Escape');
    await expect(createGroup).toBeHidden();
    await expect(addGroup).toBeFocused();
    const groupsEndpoint = (url: URL) => url.pathname === '/api/groups';
    let failListRead = false;
    await alice.route(groupsEndpoint, async route => {
      if (route.request().method() === 'POST') {
        const created = await route.fetch();
        failListRead = created.ok();
        await route.fulfill({ response: created });
      } else if (failListRead) {
        failListRead = false;
        await route.fulfill({ status: 503, json: { error: 'Temporary read failure' } });
      } else {
        await route.continue();
      }
    });
    await addGroup.click();
    await createGroup.getByLabel('Group name').fill('Loft54');
    await alice.getByRole('button', { name: 'Create group' }).click();
    await expect(alice.getByRole('heading', { name: 'Loft54' })).toBeVisible();
    await expect(createGroup).toBeHidden();
    await expect(alice.getByText('Group created. Could not reload your groups.')).toBeVisible();
    await alice.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(alice.getByText('Group created. Could not reload your groups.')).toBeHidden();
    await alice.unroute(groupsEndpoint);

    // Create a Draft proposal with an unknown total
    await alice.getByRole('button', { name: 'New proposal' }).click();
    await alice.getByLabel('Item', { exact: true }).fill('Vacuum');
    await alice.getByLabel('Budget ($)').fill('150.00');
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Draft$/ })).toBeVisible();

    await alice.getByRole('button', { name: 'Proposals', exact: true }).click();

    // Create and submit a Negotiating proposal with a known total
    await alice.getByRole('button', { name: 'New proposal' }).click();
    await alice.getByLabel('Item', { exact: true }).fill('Toaster \u2014 four-slice');
    await alice.getByLabel('Budget ($)').fill('80.00');
    await alice.getByLabel('Product link').fill('https://merchant.example/toaster');
    await alice.getByLabel('Estimated total ($)').fill('0.00');
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await alice.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Negotiating$/ })).toBeVisible();

    await alice.getByRole('button', { name: 'Proposals', exact: true }).click();
    const filterGroup = alice.getByRole('group', { name: 'Filter purchases' });
    const all = filterGroup.locator('[data-filter-id="all"]');
    const needsAttention = filterGroup.locator('[data-filter-id="needs_attention"]');
    await expect(all).toContainText('All');
    await expect(all).toContainText('2');
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect(needsAttention).toContainText('Needs attention');
    await expect(needsAttention).toContainText('2');

    const toaster = alice.getByRole('button', { name: 'Toaster \u2014 four-slice', exact: true });
    const toasterCard = toaster.locator('xpath=ancestor::li');
    await expect(toasterCard.getByText('$0.00', { exact: true })).toHaveCount(2);
    await expect(toasterCard).toContainText('Your share');
    await expect(toasterCard).not.toContainText('$80.00');

    const vacuum = alice.getByRole('button', { name: 'Vacuum', exact: true });
    const vacuumCard = vacuum.locator('xpath=ancestor::li');
    await expect(vacuumCard).toContainText('Total pending');
    await expect(vacuumCard).not.toContainText('Your share');

    await needsAttention.click();
    await expect(needsAttention).toHaveAttribute('aria-pressed', 'true');
    await expect(vacuum).toBeVisible();
    await expect(toaster).toBeVisible();

    await toaster.click();
    await expect(alice.getByRole('heading', { name: 'Toaster \u2014 four-slice', exact: true })).toBeFocused();
    const titleRow = alice.locator('.proposal-product-heading').filter({
      has: alice.getByRole('heading', { name: 'Toaster \u2014 four-slice', exact: true }),
    });
    const productPageLink = titleRow.getByRole('link', { name: 'View on merchant.example' });
    await expect(productPageLink).toHaveAttribute('href', 'https://merchant.example/toaster');
    await expect(productPageLink).toHaveAttribute('target', '_blank');
    await expect(productPageLink).toHaveAttribute('title', 'View on merchant.example');
    await expect(productPageLink).toHaveCSS('width', '30px');
    await expect(productPageLink).toHaveCSS('height', '30px');
    await expect(filterGroup).toBeHidden();
    await alice.getByRole('button', { name: 'Proposals', exact: true }).click();
    await expect(toaster).toBeFocused();
    await expect(needsAttention).toHaveAttribute('aria-pressed', 'true');

    await all.click();
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect(vacuum).toBeVisible();
    await expect(toaster).toBeVisible();

    // Zero horizontal page overflow at 390x844
    const overflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow, 'mobile purchases view should not overflow horizontally').toBe(false);
  } finally {
    await aliceReg.context.close();
  }
});
