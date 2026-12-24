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
  await expect(page.getByRole('heading', { name: `Good to see you, ${name}.` })).toBeVisible();
  return { context, page };
}

test('purchases tabs filter proposals, support keyboard navigation, and avoid mobile overflow', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const aliceReg = await register(browser, 'Alice', run);
  const alice = aliceReg.page;
  try {
    await alice.getByLabel('Group name').fill('Loft54');
    await alice.getByRole('button', { name: 'Create group' }).click();
    await expect(alice.getByRole('heading', { name: 'Loft54' })).toBeVisible();

    // Create a Draft proposal with an unknown total
    await alice.getByRole('button', { name: 'New proposal' }).click();
    await alice.getByLabel('Item', { exact: true }).fill('Vacuum');
    await alice.getByLabel('Budget ($)').fill('150.00');
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(alice.getByText('Status: DRAFT')).toBeVisible();

    // Create and submit a Negotiating proposal with a known total
    await alice.getByRole('button', { name: 'New proposal' }).click();
    await alice.getByLabel('Item', { exact: true }).fill('Toaster');
    await alice.getByLabel('Budget ($)').fill('80.00');
    await alice.getByLabel('Product link').fill('https://merchant.example/toaster');
    await alice.getByLabel('Estimated total ($)').fill('65.50');
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await alice.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(alice.getByText('Status: NEGOTIATING')).toBeVisible();

    const tablist = alice.getByRole('tablist', { name: 'Purchase categories' });
    await expect(tablist).toBeVisible();

    // Verify accurate counts on every tab
    await expect(tablist.getByRole('tab', { name: /All/ })).toContainText('2');
    await expect(tablist.getByRole('tab', { name: /Drafts/ })).toContainText('1');
    await expect(tablist.getByRole('tab', { name: /Negotiating/ })).toContainText('1');
    await expect(tablist.getByRole('tab', { name: /Approved/ })).toContainText('0');
    await expect(tablist.getByRole('tab', { name: /Funding/ })).toContainText('0');
    await expect(tablist.getByRole('tab', { name: /Closed/ })).toContainText('0');

    // Verify card metadata and sibling status pill (not merged into button accessible name)
    const toasterButton = alice.getByRole('button', { name: 'Toaster · v2', exact: true });
    await expect(toasterButton).toHaveAttribute('aria-current', 'true');
    const toasterCard = toasterButton.locator('xpath=ancestor::li');
    await expect(toasterCard).toHaveClass(/proposal-card-active/);
    await expect(toasterCard).toContainText('NEGOTIATING');
    await expect(toasterCard).toContainText('$80.00');
    await expect(toasterCard).toContainText('$65.50');
    await expect(toasterCard).toContainText('v2');

    const vacuumButton = alice.getByRole('button', { name: 'Vacuum · v1', exact: true });
    const vacuumCard = vacuumButton.locator('xpath=ancestor::li');
    await expect(vacuumCard).toContainText('DRAFT');
    await expect(vacuumCard).toContainText('$150.00');
    await expect(vacuumCard).toContainText('Unknown');

    // Filtering via clicks and empty state
    await tablist.getByRole('tab', { name: /Drafts/ }).click();
    await expect(vacuumButton).toBeVisible();
    await expect(toasterButton).toBeHidden();

    await tablist.getByRole('tab', { name: /Negotiating/ }).click();
    await expect(toasterButton).toBeVisible();
    await expect(vacuumButton).toBeHidden();

    await tablist.getByRole('tab', { name: /Approved/ }).click();
    await expect(alice.getByText('No proposals in Approved yet.')).toBeVisible();

    // Keyboard navigation: ArrowRight, ArrowLeft, Home, End
    const approvedTab = tablist.getByRole('tab', { name: /Approved/ });
    await approvedTab.focus();
    await alice.keyboard.press('ArrowRight');
    await expect(tablist.getByRole('tab', { name: /Funding/ })).toHaveAttribute('aria-selected', 'true');
    await expect(tablist.getByRole('tab', { name: /Funding/ })).toBeFocused();
    await expect(alice.getByText('No proposals in Funding yet.')).toBeVisible();

    await alice.keyboard.press('End');
    await expect(tablist.getByRole('tab', { name: /Closed/ })).toHaveAttribute('aria-selected', 'true');
    await expect(tablist.getByRole('tab', { name: /Closed/ })).toBeFocused();
    await expect(alice.getByText('No proposals in Closed yet.')).toBeVisible();

    await alice.keyboard.press('ArrowLeft');
    await expect(tablist.getByRole('tab', { name: /Funding/ })).toHaveAttribute('aria-selected', 'true');
    await expect(tablist.getByRole('tab', { name: /Funding/ })).toBeFocused();

    await alice.keyboard.press('Home');
    await expect(tablist.getByRole('tab', { name: /All/ })).toHaveAttribute('aria-selected', 'true');
    await expect(tablist.getByRole('tab', { name: /All/ })).toBeFocused();
    await expect(vacuumButton).toBeVisible();
    await expect(toasterButton).toBeVisible();

    // Zero horizontal page overflow at 390x844
    const overflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow, 'mobile purchases view should not overflow horizontally').toBe(false);
  } finally {
    await aliceReg.context.close();
  }
});
