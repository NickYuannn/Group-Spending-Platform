import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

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

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test('draft deletion, submitted proposal cancellation with reason, and archive/restore filtering on mobile', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const ownerReg = await register(browser, 'Owner', run);
  const memberReg = await register(browser, 'Member', run);
  const owner = ownerReg.page;
  const member = memberReg.page;

  try {
    // Owner creates a group and invites Member
    await owner.getByRole('link', { name: 'Groups', exact: true }).click();
    await owner.getByRole('button', { name: 'New group', exact: true }).click();
    await owner.getByLabel('Group name').fill('Lifecycle Group');
    await owner.getByRole('button', { name: 'Create group' }).click();
    await expect(owner.getByRole('heading', { name: 'Lifecycle Group' })).toBeVisible();

    await owner.getByRole('button', { name: '+ Invite' }).click();
    await owner.getByRole('button', { name: 'Create invitation link' }).click();
    const inviteLink = await owner.getByLabel('Share this link').inputValue();
    await owner.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

    await member.goto(inviteLink);
    await member.getByRole('button', { name: 'Accept invitation' }).click();
    await expect(member.getByRole('heading', { name: 'Lifecycle Group' })).toBeVisible();

    // 1) Create a draft and delete it permanently
    await owner.evaluate(() => window.dispatchEvent(new Event('focus')));
    await owner.getByRole('button', { name: 'New proposal' }).click();
    await owner.getByLabel('Item', { exact: true }).fill('Accidental Draft');
    await owner.getByLabel(/^Budget(?: limit)? \(\$\)$/).fill('45.00');
    await owner.getByLabel('Product link').fill('https://example.com/draft-item');
    await owner.getByLabel('Estimated total ($)').fill('45.00');
    await owner.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(owner.getByRole('heading', { name: 'Accidental Draft' })).toBeVisible();
    await assertNoHorizontalOverflow(owner);

    await owner.getByRole('button', { name: 'More proposal actions' }).click();
    await owner.getByRole('menuitem', { name: 'Delete draft' }).click();
    const deleteRegion = owner.getByRole('region', { name: 'Confirm draft deletion' });
    await expect(deleteRegion).toBeVisible();
    await deleteRegion.getByRole('button', { name: 'Confirm delete draft' }).click();

    await expect(owner.getByText('Accidental Draft')).toHaveCount(0);
    await owner.reload();
    await expect(owner.getByRole('heading', { name: 'Lifecycle Group' })).toBeVisible();
    await expect(owner.getByText('Accidental Draft')).toHaveCount(0);

    // 2) Create a second draft, submit it, then cancel it with a reason
    await owner.getByRole('button', { name: 'New proposal' }).click();
    await owner.getByLabel('Item', { exact: true }).fill('Submitted Kettle');
    await owner.getByLabel(/^Budget(?: limit)? \(\$\)$/).fill('60.00');
    await owner.getByLabel('Product link').fill('https://example.com/kettle');
    await owner.getByLabel('Estimated total ($)').fill('60.00');
    await owner.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(owner.getByRole('heading', { name: 'Submitted Kettle' })).toBeVisible();

    await owner.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(owner.locator('.proposal-overview [data-proposal-status]')).toHaveText('Negotiating');

    await owner.getByRole('button', { name: 'More proposal actions' }).click();
    await owner.getByRole('menuitem', { name: 'Cancel proposal' }).click();
    const cancelForm = owner.getByRole('form', { name: 'Confirm proposal cancellation' });
    await expect(cancelForm).toBeVisible();
    await assertNoHorizontalOverflow(owner);
    await cancelForm.getByLabel('Cancellation reason (optional)').fill('Picked up in store');
    await cancelForm.getByRole('button', { name: 'Confirm cancel proposal' }).click();

    await expect(owner.locator('.proposal-overview [data-proposal-status]')).toHaveText('Canceled');
    await expect(owner.getByText('Cancellation reason: Picked up in store')).toBeVisible();

    // 3) Archive the cancelled proposal via overflow menu, verify filter behavior, then restore it
    await owner.getByRole('button', { name: 'More proposal actions' }).click();
    await owner.getByRole('menuitem', { name: 'Archive proposal' }).click();
    await owner.getByRole('button', { name: 'More proposal actions' }).click();
    await expect(owner.getByRole('menuitem', { name: 'Restore proposal' })).toBeVisible();
    await owner.keyboard.press('Escape');

    await owner.getByRole('button', { name: 'Proposals' }).click();
    await assertNoHorizontalOverflow(owner);

    // Hidden from default "All" view, visible in "Archived" filter
    await expect(owner.getByRole('heading', { name: 'Submitted Kettle' })).toHaveCount(0);
    await owner.locator('[data-filter-id="archived"]').click();
    await expect(owner.getByRole('heading', { name: 'Submitted Kettle' })).toBeVisible();

    // Open from Archived filter and restore
    await owner.locator('.proposal-card-open').first().click();
    await owner.getByRole('button', { name: 'More proposal actions' }).click();
    await owner.getByRole('menuitem', { name: 'Restore proposal' }).click();
    await owner.getByRole('button', { name: 'More proposal actions' }).click();
    await expect(owner.getByRole('menuitem', { name: 'Archive proposal' })).toBeVisible();
    await owner.keyboard.press('Escape');

    await owner.getByRole('button', { name: 'Proposals' }).click();
    await owner.locator('[data-filter-id="all"]').click();
    await expect(owner.getByRole('heading', { name: 'Submitted Kettle' })).toBeVisible();
  } finally {
    await ownerReg.context.close();
    await memberReg.context.close();
  }
});
