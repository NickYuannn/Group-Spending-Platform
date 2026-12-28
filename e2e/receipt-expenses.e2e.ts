import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

const redactedPng = {
  name: 'redacted.png',
  mimeType: 'image/png',
  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64'),
};

async function register(browser: Browser, name: string, run: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Email').fill(`${run}-${name.toLowerCase()}@example.test`);
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  const response = page.waitForResponse(item => item.url().includes('/api/auth/sign-up/email'));
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  expect((await response).status(), `registration for ${name}`).toBe(200);
  await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
  return { context, page };
}

async function openReceipt(page: Page, merchant: string) {
  await page.getByRole('button', { name: new RegExp(merchant) }).click();
  await expect(page.getByRole('heading', { name: merchant, exact: true })).toBeVisible();
}

test('four members record, claim, confirm, and report an existing restaurant receipt', async ({ browser }) => {
  // Keep signup independent of specs that share the local auth rate-limit bucket.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const people = [];
  for (const name of ['Avery', 'Blake', 'Casey']) people.push(await register(browser, name, run));
  await new Promise(resolve => setTimeout(resolve, 11_000));
  people.push(await register(browser, 'Devon', run));
  const [payer, second, third, fourth] = people.map(person => person.page);
  const all = [payer, second, third, fourth];
  const names = ['Avery', 'Blake', 'Casey', 'Devon'];
  const merchant = `Cafe ${run.slice(0, 6)}`;
  try {
    await payer.getByRole('button', { name: 'New group', exact: true }).click();
    await payer.getByLabel('Group name').fill(`Dinner ${run.slice(0, 6)}`);
    await payer.getByRole('button', { name: 'Create group' }).click();
    await payer.getByRole('button', { name: '+ Invite' }).click();
    let previousLink = '';
    for (const member of [second, third, fourth]) {
      await payer.getByRole('button', { name: 'Create invitation link' }).click();
      await expect.poll(async () => payer.getByLabel('Share this link').inputValue()).not.toBe(previousLink);
      const link = await payer.getByLabel('Share this link').inputValue();
      previousLink = link;
      await member.goto(link);
      await expect(member.getByText(/You have an invitation to join Dinner/)).toBeVisible();
      await member.getByRole('button', { name: 'Accept invitation' }).click();
      await expect(member.getByRole('complementary').getByText('Avery', { exact: true })).toBeVisible();
    }
    await payer.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    for (const page of all) {
      await page.getByRole('button', { name: new RegExp(`Dinner ${run.slice(0, 6)}`) }).click();
      await expect(page.getByRole('region', { name: 'Existing receipt expenses' })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    }

    await payer.getByRole('button', { name: 'Record an existing receipt' }).click();
    await payer.route('**/api/groups/*/receipt-expenses/extract', route => route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'manual_entry', reason: 'Local OCR is not installed.' }),
    }));
    await payer.getByLabel('Redacted PNG').setInputFiles(redactedPng);
    await payer.getByRole('checkbox', { name: 'I removed card numbers, names, loyalty IDs, addresses and other unnecessary personal information.' }).check();
    await payer.getByRole('button', { name: 'Get local OCR suggestions' }).click();
    await expect(payer.getByText('Local OCR is unavailable. Continue with manual entry.')).toBeVisible();
    await expect(payer.getByLabel('Merchant', { exact: true })).toHaveValue('');
    await payer.unroute('**/api/groups/*/receipt-expenses/extract');
    await payer.route('**/api/groups/*/receipt-expenses/extract', route => route.fulfill({
      json: {
        status: 'review_required',
        suggestions: {
          merchant: 'Incorrect merchant', purchasedOn: null, items: [
            { description: 'Uncertain dish', quantity: null, unitCents: 1200, lineCents: null, discountCents: null, uncertain: true },
          ],
          subtotalCents: null, discountCents: null, taxCents: null, feeCents: null, tipCents: null, totalCents: 6500,
          uncertainFields: ['totalCents'],
        },
        warnings: {
          missingFields: ['purchasedOn', 'taxCents'], missingRows: [0], uncertainRows: [0],
          duplicateRows: [], reconciliationErrors: [], unsupportedCurrency: false, noItems: false,
        },
      },
    }));
    await payer.getByRole('button', { name: 'Get local OCR suggestions' }).click();
    await expect(payer.getByText(/Missing values need manual entry/)).toBeVisible();
    await expect(payer.getByLabel('Tax ($)')).toHaveValue('');
    await expect(payer.getByLabel('Printed total ($)')).toHaveValue('65.00');
    await payer.getByLabel('Merchant', { exact: true }).fill(merchant);
    await payer.getByLabel('Purchase date').fill('2026-12-20');
    await payer.getByLabel('Quantity', { exact: true }).fill('1');
    await payer.getByLabel('Original payer').selectOption({ label: 'Avery' });
    for (const name of names.slice(1)) await payer.getByRole('checkbox', { name, exact: true }).check();
    const items = payer.locator('.receipt-line-editor');
    for (let i = 1; i < 5; i++) await payer.getByRole('button', { name: 'Add item' }).click();
    for (let i = 0; i < 4; i++) {
      await items.nth(i).getByLabel('Item', { exact: true }).fill(`${names[i]}'s entree`);
      await items.nth(i).getByLabel('Unit price ($)').fill('12.00');
      await items.nth(i).getByLabel('Item discount ($)').fill('0');
    }
    await items.nth(4).getByLabel('Item', { exact: true }).fill('Shared appetizer');
    await items.nth(4).getByLabel('Unit price ($)').fill('8.00');
    await items.nth(4).getByLabel('Item discount ($)').fill('0');
    await payer.getByLabel('Receipt discount ($)').fill('3.00');
    await payer.getByLabel('Tax ($)').fill('3.72');
    await payer.getByLabel('Fees ($)').fill('0');
    await payer.getByLabel('Tip ($)').fill('7.00');
    await payer.getByLabel('Printed total ($)').fill('63.72');
    expect(await payer.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await payer.getByRole('button', { name: 'Save receipt for review' }).click();
    await expect(payer.getByText('Matches printed total')).toBeVisible();
    await expect(payer.getByText(/No reimbursement obligations exist until the split is unanimously confirmed/)).toBeVisible();

    await expect(payer.getByText(/split is not ready/)).toBeVisible();
    const attachment = payer.getByRole('region', { name: 'Private receipt image' });
    await attachment.getByLabel('Redacted receipt image').setInputFiles(redactedPng);
    await attachment.getByRole('checkbox').check();
    await attachment.getByRole('button', { name: 'Upload private receipt image' }).click();
    await expect(attachment.getByRole('link', { name: 'Download receipt image' })).toBeVisible();
    const claimButtons = (page: Page, description: string) =>
      page.locator('.receipt-line-card').filter({ hasText: description }).getByRole('button', { name: 'Claim available item' });
    await claimButtons(payer, "Avery's entree").click();
    await expect(claimButtons(payer, "Avery's entree")).toHaveCount(0);
    const appetizer = payer.locator('.receipt-line-card').filter({ hasText: 'Shared appetizer' });
    const previousShare = appetizer.getByRole('checkbox', { name: 'Blake', exact: true });
    await previousShare.check();
    await payer.getByRole('button', { name: 'Correct receipt' }).click();
    await payer.getByRole('button', { name: 'Save corrected revision' }).click();
    await expect(previousShare).not.toBeChecked();
    await expect(claimButtons(payer, "Avery's entree")).toBeVisible();
    await claimButtons(payer, "Avery's entree").click();
    await expect(claimButtons(payer, "Avery's entree")).toHaveCount(0);

    // The payer reserves the appetizer for all four people; each invitee separately consents.
    for (const name of names.slice(1)) await appetizer.getByRole('checkbox', { name, exact: true }).check();
    await appetizer.getByRole('button', { name: 'Claim available item' }).click();
    await expect(appetizer.getByText(/awaiting Blake, Casey, Devon/)).toBeVisible();
    for (let i = 1; i < all.length; i++) {
      await all[i].getByRole('button', { name: 'Refresh receipts' }).click();
      await openReceipt(all[i], merchant);
      await expect(all[i].getByRole('link', { name: 'Download receipt image' })).toBeVisible();
      await expect(all[i].getByRole('button', { name: 'Delete receipt image' })).toHaveCount(0);
      const accept = all[i].getByRole('button', { name: 'Accept item share' });
      await accept.click();
      await expect(accept).toHaveCount(0);
      const claim = claimButtons(all[i], `${names[i]}'s entree`);
      await claim.click();
      await expect(claim).toHaveCount(0);
    }
    for (let i = 1; i < all.length; i++) {
      await all[i].getByRole('button', { name: 'Receipt list' }).click();
      await openReceipt(all[i], merchant);
    }
    await payer.getByRole('button', { name: 'Receipt list' }).click();
    await openReceipt(payer, merchant);
    await expect(payer.getByRole('heading', { name: 'Split preview and approval' })).toBeVisible();
    for (const name of names) {
      const share = payer.locator('.receipt-split-list li').filter({ hasText: name });
      await expect(share.getByText('$15.93', { exact: true })).toBeVisible();
    }
    await payer.getByRole('button', { name: 'Confirm split and accept payer role' }).click();
    await expect(payer.getByText(/Your split confirmation is recorded/)).toBeVisible();
    for (let i = 1; i < all.length; i++) {
      await all[i].getByRole('button', { name: 'Confirm this receipt split' }).click();
      await expect(all[i].getByText(/Your split confirmation is recorded/)).toBeVisible();
    }
    await payer.getByRole('button', { name: 'Receipt list' }).click();
    await openReceipt(payer, merchant);
    await expect(payer.getByText('All participants confirmed this split. Reimbursements are self-reported and remain unverified.')).toBeVisible();
    await expect(payer.getByText(/The app does not send or receive money/)).toBeVisible();

    await second.getByRole('button', { name: 'Receipt list' }).click();
    await openReceipt(second, merchant);
    await second.getByLabel('Payment method').selectOption('cash');
    await second.getByLabel('Amount paid outside the app ($)').fill('15.931');
    await second.getByRole('button', { name: 'Report payment (unverified)' }).click();
    await expect(second.getByRole('alert')).toContainText('at most two decimal places');
    await second.getByLabel('Amount paid outside the app ($)').fill('15.93');
    await second.getByRole('button', { name: 'Report payment (unverified)' }).click();
    await expect(second.getByText('Payment reported for the original payer to review. It remains unverified.')).toBeVisible();
    await payer.getByRole('button', { name: 'Receipt list' }).click();
    await openReceipt(payer, merchant);
    await expect(payer.getByText(/self-reported, unverified/)).toBeVisible();
    await payer.getByRole('button', { name: 'Confirm reported payment' }).click();
    await expect(payer.getByText(/Unverified amount confirmed by recipient: \$15.93/)).toBeVisible();
    await attachment.getByRole('button', { name: 'Delete receipt image' }).click();
    await expect(attachment.getByText('No receipt image is attached.')).toBeVisible();
    expect(await payer.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await payer.setViewportSize({ width: 1280, height: 800 });
    expect(await payer.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  } finally {
    await Promise.all(people.map(person => person.context.close()));
  }
});
