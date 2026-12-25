import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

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

async function openMicrowave(page: Page) {
  await page.getByRole('button', { name: 'Roommates', exact: true }).click();
  await page.getByRole('button', { name: 'Microwave', exact: true }).click();
}

test('four accounts complete sandbox funding with failure/retry, pending settlement, checkout gate, and cancel/refund', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const people = [];
  for (const name of ['Alice', 'Bob', 'Carol']) people.push(await register(browser, name, run));
  await new Promise(resolve => setTimeout(resolve, 11_000));
  people.push(await register(browser, 'Dana', run));
  const [alice, bob, carol, dana] = people.map(p => p.page);
  try {
    await alice.getByRole('button', { name: 'New group', exact: true }).click();
    await alice.getByLabel('Group name').fill('Roommates');
    await alice.getByRole('button', { name: 'Create group' }).click();
    let previousLink = '';
    await alice.getByRole('button', { name: '+ Invite' }).click();
    for (const member of [bob, carol, dana]) {
      await alice.getByRole('button', { name: 'Create invitation link' }).click();
      await expect.poll(async () => alice.getByLabel('Share this link').inputValue()).not.toBe(previousLink);
      const link = await alice.getByLabel('Share this link').inputValue();
      previousLink = link;
      await member.goto(link);
      await member.getByRole('button', { name: 'Accept invitation' }).click();
      await expect(member.getByRole('button', { name: 'Roommates', exact: true })).toBeVisible();
    }

    await alice.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    await alice.getByRole('button', { name: 'Roommates', exact: true }).click();
    await expect(alice.getByText('Dana', { exact: true })).toBeVisible();
    await alice.getByRole('button', { name: 'New proposal' }).click();
    await alice.getByLabel('Item', { exact: true }).fill('Microwave');
    await alice.getByLabel('Budget ($)').fill('120.00');
    await alice.getByLabel('Product link').fill('https://merchant.example/microwave');
    await alice.getByLabel('Estimated total ($)').fill('100.00');
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await alice.getByRole('button', { name: 'Submit', exact: true }).click();

    await alice.getByRole('button', { name: 'Revise proposal' }).click();
    await alice.getByLabel(/^Buyer/).selectOption({ label: 'Alice' });
    await alice.getByLabel(/^Split/).selectOption('custom');
    await alice.getByLabel('Alice share ($)').fill('30.00');
    await alice.getByLabel('Bob share ($)').fill('15.00');
    await alice.getByLabel('Carol share ($)').fill('30.00');
    await alice.getByLabel('Dana share ($)').fill('25.00');
    await alice.getByRole('button', { name: 'Save', exact: true }).click();

    for (const page of [alice, bob, carol, dana]) {
      if (page !== alice) await openMicrowave(page);
      await page.getByRole('button', { name: 'Approve this version and buyer' }).click();
    }
    await expect(dana.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Approved$/ })).toBeVisible();
    await alice.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Approved$/ })).toBeVisible();
    await expect(alice.getByText(/no real money is collected, held, or guaranteed/i)).toBeVisible();

    // Start sandbox funding ($70 required, $0 available)
    await alice.getByRole('button', { name: 'Start sandbox funding' }).click();
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Awaiting contributions$/ })).toBeVisible();
    await expect(alice.getByText('$70.00').first()).toBeVisible();
    await expect(alice.getByText('Checkout locked')).toBeVisible();

    // Bob simulates a failed deposit -> available stays $0.00
    await bob.evaluate(() => window.dispatchEvent(new Event('focus')));
    await bob.getByLabel('Simulated outcome').selectOption('failed');
    await bob.getByRole('button', { name: 'Simulate deposit' }).click();
    await expect(bob.getByText('Failed (retryable)')).toBeVisible();
    await expect(bob.getByText('$0.00').first()).toBeVisible();
    await expect(bob.getByText('Checkout locked')).toBeVisible();

    // Carol simulates a pending deposit -> available stays $0.00 until settled
    await carol.evaluate(() => window.dispatchEvent(new Event('focus')));
    await carol.getByLabel('Simulated outcome').selectOption('pending');
    await carol.getByRole('button', { name: 'Simulate deposit' }).click();
    await expect(carol.getByText('Pending (not counted)', { exact: true })).toBeVisible();
    await expect(carol.getByText('$30.00 pending (not counted)')).toBeVisible();
    await carol.getByRole('button', { name: 'Confirm simulated deposit' }).click();
    await expect(carol.getByText('Simulated deposit succeeded')).toBeVisible();

    // Bob retries with succeeded -> $45.00
    await bob.getByLabel('Simulated outcome').selectOption('succeeded');
    await bob.getByRole('button', { name: 'Retry simulated deposit' }).click();
    await expect(bob.getByText('Simulated deposit succeeded').first()).toBeVisible();

    // Dana simulates succeeded -> $70.00 -> READY_FOR_CHECKOUT unlocks
    await dana.evaluate(() => window.dispatchEvent(new Event('focus')));
    await dana.getByLabel('Simulated outcome').selectOption('succeeded');
    await dana.getByRole('button', { name: 'Simulate deposit' }).click();
    await expect(dana.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Ready to buy$/ })).toBeVisible();
    await expect(dana.getByText(/Sandbox checkout eligible/i)).toBeVisible();

    const overflow = await dana.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow, 'mobile sandbox funding layout should not overflow horizontally').toBe(false);

    // Cancel & refund simulated funding -> available returns to $0.00 and history retains both
    await alice.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Ready to buy$/ })).toBeVisible();
    await alice.getByRole('button', { name: 'Cancel & refund simulated funding' }).click();
    await alice.getByRole('button', { name: 'Confirm cancel & refund' }).click();
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Refunded$/ })).toBeVisible();
    await expect(alice.getByText('Checkout locked')).toBeVisible();
    await alice.getByRole('button', { name: /View simulated ledger history/ }).click();
    await expect(alice.getByText(/Simulated refund completed/).first()).toBeVisible();
    await expect(alice.getByText(/Simulated deposit succeeded/).first()).toBeVisible();
  } finally {
    await Promise.all(people.map(p => p.context.close()));
  }
});
