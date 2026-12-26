import { randomUUID } from 'node:crypto';
import { expect, test, type Browser } from '@playwright/test';

async function register(browser: Browser, name: string, run: string, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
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

test('compact manual proposal form fits desktop viewport, previews live splits, and stays overflow-free on mobile', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const desktop = { width: 1280, height: 800 };
  const mobile = { width: 390, height: 844 };

  const aliceReg = await register(browser, 'Alice', run, desktop);
  const bobReg = await register(browser, 'Bob', run, desktop);
  const carolReg = await register(browser, 'Carol', run, desktop);
  const alice = aliceReg.page;

  try {
    await alice.getByRole('button', { name: 'New group', exact: true }).click();
    await alice.getByLabel('Group name').fill('CompactTest');
    await alice.getByRole('button', { name: 'Create group' }).click();

    await alice.getByRole('button', { name: '+ Invite' }).click();
    let previousLink = '';
    for (const member of [bobReg.page, carolReg.page]) {
      await alice.getByRole('button', { name: 'Create invitation link' }).click();
      await expect.poll(async () => alice.getByLabel('Share this link').inputValue()).not.toBe(previousLink);
      const link = await alice.getByLabel('Share this link').inputValue();
      previousLink = link;
      await member.goto(link);
      await member.getByRole('button', { name: 'Accept invitation' }).click();
      await expect(member.getByRole('button', { name: 'CompactTest', exact: true })).toBeVisible();
    }
    await alice.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    await alice.getByRole('button', { name: 'CompactTest', exact: true }).click();
    await expect(alice.locator('.rail-member-name').getByText('Carol', { exact: true })).toBeVisible();

    await alice.getByRole('button', { name: 'New proposal' }).click();
    await expect(alice.getByText(/unverified estimates/i)).toBeVisible();
    await expect(alice.getByText(/proposes involvement only/i)).toBeVisible();

    // Desktop viewport check: zero horizontal overflow and submit reachable without scrolling.
    const desktopOverflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(desktopOverflow, 'desktop layout should not overflow horizontally').toBe(false);
    const submitButton = alice.getByRole('button', { name: 'Save', exact: true });
    const submitBox = await submitButton.boundingBox();
    expect(submitBox).not.toBeNull();
    expect(submitBox!.y + submitBox!.height, 'submit button should fit inside 1280x800 without scrolling').toBeLessThanOrEqual(800);

    // Fill compact title/merchant and cost breakdown (price + shipping + tax = $100.00).
    await alice.getByLabel('Item', { exact: true }).fill('Electric Kettle');
    await alice.getByLabel(/^Merchant/).fill('Example Kitchen');
    await alice.getByLabel('Item price ($)').fill('85.00');
    await alice.getByLabel('Shipping ($)').fill('7.50');
    await alice.getByLabel('Tax ($)').fill('7.50');
    await expect(alice.getByLabel('Estimated total ($)')).toHaveValue('100.00');
    await expect(alice.getByLabel('Preview estimated total')).toHaveText('$100.00');

    // Uneven 3-way split shows exact cents and +1¢ remainder badge.
    const previewList = alice.getByRole('list', { name: 'Estimated participant shares' });
    await expect(previewList.getByText('$33.34')).toBeVisible();
    await expect(previewList.getByText('$33.33')).toHaveCount(2);
    await expect(previewList.getByText('+1¢')).toHaveCount(1);

    // Toggle participant off -> shares update cleanly to 2-way $50.00 / $50.00.
    await alice.getByRole('checkbox', { name: 'Carol' }).uncheck();
    await expect(previewList.getByText('$50.00')).toHaveCount(2);
    await expect(previewList.getByText('+1¢')).toHaveCount(0);

    // Zero selected participants warns and disables submit.
    await alice.getByRole('checkbox', { name: 'Alice' }).uncheck();
    await alice.getByRole('checkbox', { name: 'Bob' }).uncheck();
    await expect(alice.getByText(/Select at least one participant/)).toBeVisible();
    await expect(submitButton).toBeDisabled();

    // Restore two participants and check invalid product link disables submit.
    await alice.getByRole('checkbox', { name: 'Alice' }).check();
    await alice.getByRole('checkbox', { name: 'Bob' }).check();
    await alice.getByLabel('Budget ($)').fill('110.00');
    await alice.getByLabel('Product link').fill('javascript:alert(1)');
    await expect(alice.getByText(/must start with http:\/\/ or https:\/\//)).toBeVisible();
    await expect(submitButton).toBeDisabled();

    // Verify mobile layout (390x844) has zero horizontal overflow.
    await alice.setViewportSize(mobile);
    const mobileOverflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(mobileOverflow, 'mobile layout should not overflow horizontally').toBe(false);

    // Fix product link and submit valid draft proposal.
    await alice.getByLabel('Product link').fill('https://merchant.example/kettle');
    await expect(submitButton).toBeEnabled();
    await submitButton.click();
    await expect(alice.locator('.proposal-overview').getByRole('heading', { name: 'Electric Kettle' })).toBeVisible();
  } finally {
    await Promise.all([aliceReg.context.close(), bobReg.context.close(), carolReg.context.close()]);
  }
});
