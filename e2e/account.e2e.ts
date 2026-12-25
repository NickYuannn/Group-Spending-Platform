import { randomUUID } from 'node:crypto';
import { expect, test, type Browser } from '@playwright/test';

async function register(browser: Browser, name: string, run: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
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

test('personal account page shows the signed-in user, navigates, isolates users, and denies signed-out access', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const aliceReg = await register(browser, 'Alice', run);
  const bobReg = await register(browser, 'Bob', run);
  const alice = aliceReg.page;
  const bob = bobReg.page;
  try {
    // Alice opens her account by clicking her name in the header.
    await alice.getByRole('link', { name: 'Alice', exact: true }).click();
    await expect(alice.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Account', exact: true })).toHaveCount(0);
    const aliceHeading = alice.getByRole('heading', { name: 'Alice', exact: true });
    await expect(aliceHeading).toBeVisible();
    await expect(alice.getByText(aliceReg.email, { exact: true })).toBeVisible();
    // No invented spending total or placeholder balance is presented as real data.
    await expect(alice.getByText('Coming soon').first()).toBeVisible();
    await expect(alice.locator('.account-page')).not.toContainText('$');

    // Activity rows read as interactive (a chevron affordance per link) and the
    // Settings previews are visually muted roadmap rows, not active controls.
    await expect(alice.locator('.account-link .account-link-chevron')).toHaveCount(3);
    await expect(alice.locator('.account-section-muted')).toBeVisible();

    // Mobile (390x844) account page does not overflow horizontally.
    const mobileOverflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(mobileOverflow, 'mobile account view should not overflow horizontally').toBe(false);

    // An activity link returns to the group view while preserving workspace context.
    await alice.getByRole('link', { name: /Purchase history/ }).click();
    await expect(alice).toHaveURL(/\/groups$/);
    await expect(alice.getByRole('heading', { name: 'Your groups' })).toBeVisible();

    // Desktop viewport: the account page keeps an accessible heading and sign-out.
    await alice.setViewportSize({ width: 1280, height: 800 });
    await alice.getByRole('link', { name: 'Alice', exact: true }).click();
    await expect(aliceHeading).toBeVisible();
    const accountRegion = alice.getByRole('region', { name: 'Account' });
    await expect(accountRegion.getByRole('button', { name: 'Sign out' })).toBeVisible();
    const desktopOverflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(desktopOverflow, 'desktop account view should not overflow horizontally').toBe(false);
    // On a wide viewport the capped column is centred, not pinned to the left edge.
    const centred = await alice.locator('.account-page').evaluate(el => {
      const rect = el.getBoundingClientRect();
      const parent = el.parentElement!.getBoundingClientRect();
      return rect.left > 40 && Math.abs((rect.left + rect.right) / 2 - (parent.left + parent.right) / 2) <= 2;
    });
    expect(centred, 'account column should be centred on desktop').toBe(true);

    // Bob only ever sees his own identity on his account page, never Alice's.
    await bob.getByRole('link', { name: 'Bob', exact: true }).click();
    await expect(bob.getByRole('heading', { name: 'Bob', exact: true })).toBeVisible();
    await expect(bob.getByText(bobReg.email, { exact: true })).toBeVisible();
    await expect(bob.getByText('Alice', { exact: true })).toHaveCount(0);
    await expect(bob.getByText(aliceReg.email, { exact: true })).toHaveCount(0);

    // Signing out denies the account view: a direct visit to /account shows the sign-in screen, not account data.
    await accountRegion.getByRole('button', { name: 'Sign out' }).click();
    await expect(alice.getByRole('heading', { name: 'Make room for shared plans.' })).toBeVisible();
    await expect(alice.getByRole('heading', { name: 'Alice', exact: true })).toHaveCount(0);
    await alice.goto('/account');
    await expect(alice.getByRole('heading', { name: 'Make room for shared plans.' })).toBeVisible();
    await expect(alice.getByRole('heading', { name: 'Alice', exact: true })).toHaveCount(0);
    await expect(alice.getByRole('navigation', { name: 'Workspace navigation' })).toHaveCount(0);
  } finally {
    await Promise.all([aliceReg.context.close(), bobReg.context.close()]);
  }
});
