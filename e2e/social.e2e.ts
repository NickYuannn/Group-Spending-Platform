import { randomUUID } from 'node:crypto';
import { expect, test, type Browser } from '@playwright/test';

async function register(browser: Browser, name: string, run: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(247, 245, 241)');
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

test('friends connect in People tab, invite directly in-app, and inspect pie-chart split view', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const aliceReg = await register(browser, 'Alice', run);
  const bobReg = await register(browser, 'Bob', run);
  const alice = aliceReg.page;
  const bob = bobReg.page;
  try {
    // Alice sends a friend request by exact email on the People tab; login screen uses the warm-neutral palette.
    await alice.setViewportSize({ width: 1280, height: 600 });
    await expect(alice.locator('html')).toHaveCSS('scrollbar-gutter', 'stable');
    const navLeftBeforePeople = (await alice.locator('.workspace-nav').boundingBox())?.x;
    await alice.getByRole('link', { name: 'People', exact: true }).click();
    await expect(alice.getByRole('heading', { name: 'Invitations', exact: true })).toBeVisible();
    const navLeftOnPeople = (await alice.locator('.workspace-nav').boundingBox())?.x;
    expect(navLeftOnPeople).toBe(navLeftBeforePeople);
    await alice.setViewportSize({ width: 390, height: 844 });
    await expect(alice.getByText('No pending group invitations.')).toBeVisible();
    await expect(alice.getByText('No pending friend requests.')).toBeVisible();
    await alice.getByLabel("Friend's email").fill(bobReg.email);
    await alice.getByRole('button', { name: 'Send request' }).click();
    await expect(alice.getByText(/If an account matches that email/)).toBeVisible();

    // Bob opens People tab, sees the always-visible Invitations card and accepts
    await bob.getByRole('link', { name: 'People', exact: true }).click();
    await bob.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(bob.getByRole('heading', { name: 'Friend requests (1)' })).toBeVisible();
    await bob.getByRole('button', { name: 'Friends (1)' }).click();
    await bob.getByRole('button', { name: 'Accept' }).click();
    await expect(bob.locator('.prompt-label').filter({ hasText: /^Friends \(1\)$/ })).toBeVisible();

    // Alice creates a group and sends a direct in-app invite to Bob (no link copying)
    await alice.getByRole('link', { name: 'Groups', exact: true }).click();
    await alice.getByRole('button', { name: 'New group', exact: true }).click();
    await alice.getByLabel('Group name').fill('Loft 2B');
    await alice.getByRole('button', { name: 'Create group' }).click();
    await alice.evaluate(() => window.dispatchEvent(new Event('focus')));
    await alice.getByRole('button', { name: '+ Invite' }).click();
    await alice.getByRole('button', { name: 'Invite', exact: true }).click();
    await expect(alice.getByRole('dialog').getByText(/Sent an in-app invite to Bob/)).toBeVisible();
    await alice.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

    // Bob sees the direct group invite in People tab, accepts, and auto-opens Loft 2B
    await bob.getByRole('button', { name: 'All' }).click();
    await bob.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(bob.getByText('Loft 2B')).toBeVisible();
    await bob.getByRole('button', { name: 'Accept' }).click();
    await expect(bob.getByRole('heading', { name: 'Loft 2B' })).toBeVisible();
    await expect(bob.getByText('Members (2)')).toBeVisible();

    // Alice sees Bob join before opening a proposal for both roommates.
    await alice.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(alice.getByText('Members (2)')).toBeVisible();
    await alice.getByRole('button', { name: 'New proposal' }).click();
    await alice.getByLabel('Item', { exact: true }).fill('Coffee Grinder');
    await alice.getByLabel(/^Budget(?: limit)? \(\$\)$/).fill('100.00');
    await alice.getByLabel('Product link').fill('https://shop.example/grinder');
    await alice.getByLabel('Estimated total ($)').fill('80.00');
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(alice.getByRole('img', { name: /Split pie chart totaling \$80\.00/ })).toBeVisible();
    await expect(alice.getByRole('list', { name: 'Split breakdown' }).getByText('50.0%')).toHaveCount(2);
    await expect(alice.getByText('Participants', { exact: true })).toBeVisible();

    const overflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow, 'mobile layout should not overflow horizontally').toBe(false);
  } finally {
    await Promise.all([aliceReg.context.close(), bobReg.context.close()]);
  }
});
