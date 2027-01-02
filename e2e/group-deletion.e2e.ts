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

test('two-layer deletion for empty group, archive/restore for used group, and owner-only visibility', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const ownerReg = await register(browser, 'Owner', run);
  const memberReg = await register(browser, 'Member', run);
  const owner = ownerReg.page;
  const member = memberReg.page;

  try {
    // Owner creates an unused empty group
    await owner.getByRole('link', { name: 'Groups', exact: true }).click();
    await owner.getByRole('button', { name: 'New group', exact: true }).click();
    await owner.getByLabel('Group name').fill('Temp Empty Group');
    await owner.getByRole('button', { name: 'Create group' }).click();
    await expect(owner.getByRole('heading', { name: 'Temp Empty Group' })).toBeVisible();

    // Layer 1: inspect eligibility and cancel without deleting
    await owner.getByRole('tab', { name: 'Settings' }).click();
    await owner.getByRole('button', { name: 'Delete group' }).click();
    const layer1 = owner.getByRole('region', { name: 'Group deletion eligibility' });
    await expect(layer1).toBeVisible();
    await expect(layer1.getByText(/1 member/)).toBeVisible();
    await layer1.getByRole('button', { name: 'Cancel' }).click();
    await expect(layer1).toBeHidden();

    // Layer 2: delete button disabled until exact match; cancel aborts cleanly
    await owner.getByRole('button', { name: 'Delete group' }).click();
    await owner.getByRole('button', { name: 'Continue to delete' }).click();
    const layer2 = owner.getByRole('region', { name: 'Confirm permanent group deletion' });
    const confirmButton = layer2.getByRole('button', { name: 'Permanently delete group' });
    await expect(confirmButton).toBeDisabled();
    await layer2.getByLabel('Group name').fill('temp empty group');
    await expect(confirmButton).toBeDisabled();
    await layer2.getByRole('button', { name: 'Cancel' }).click();
    await expect(owner.getByRole('heading', { name: 'Temp Empty Group' })).toBeVisible();

    // Complete permanent deletion and verify persistence after reload
    await owner.getByRole('button', { name: 'Delete group' }).click();
    await owner.getByRole('button', { name: 'Continue to delete' }).click();
    await layer2.getByLabel('Group name').fill('Temp Empty Group');
    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();
    await expect(owner.getByText('Deleted "Temp Empty Group".')).toBeVisible();
    await owner.reload();
    await expect(owner.getByRole('button', { name: 'Temp Empty Group' })).toHaveCount(0);

    // Create a second group, invite member, and submit a proposal so it cannot be deleted
    await owner.getByRole('button', { name: 'New group', exact: true }).click();
    await owner.getByLabel('Group name').fill('Shared Apartment');
    await owner.getByRole('button', { name: 'Create group' }).click();
    await expect(owner.getByRole('heading', { name: 'Shared Apartment' })).toBeVisible();

    await owner.getByRole('button', { name: '+ Invite' }).click();
    await owner.getByRole('button', { name: 'Create invitation link' }).click();
    const inviteLink = await owner.getByLabel('Share this link').inputValue();
    await owner.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

    // Member joins via invite link
    await member.goto(inviteLink);
    await member.getByRole('button', { name: 'Accept invitation' }).click();
    await expect(member.getByRole('heading', { name: 'Shared Apartment' })).toBeVisible();
    // Owner-only Group settings tab must be completely absent for non-owners
    await expect(member.getByRole('tab', { name: 'Settings' })).toHaveCount(0);
    await expect(member.getByRole('heading', { name: 'Group settings' })).toHaveCount(0);
    await expect(member.getByRole('button', { name: 'Delete group' })).toHaveCount(0);
    await expect(member.getByRole('button', { name: 'Archive group' })).toHaveCount(0);

    // Owner submits a proposal to protect the group
    await owner.evaluate(() => window.dispatchEvent(new Event('focus')));
    await owner.getByRole('button', { name: 'New proposal' }).click();
    await owner.getByLabel('Item', { exact: true }).fill('Vacuum Cleaner');
    await owner.getByLabel(/^Budget(?: limit)? \(\$\)$/).fill('150.00');
    await owner.getByLabel('Product link').fill('https://shop.example/vacuum');
    await owner.getByLabel('Estimated total ($)').fill('120.00');
    await owner.getByRole('button', { name: 'Save', exact: true }).click();
    await owner.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(owner.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Negotiating$/ })).toBeVisible();

    // Layer 1 shows only archiving is available (no permanent delete button)
    await owner.getByRole('button', { name: 'Proposals', exact: true }).click();
    await owner.getByRole('tab', { name: 'Settings' }).click();
    await owner.getByRole('button', { name: 'Delete group' }).click();
    const protectedReview = owner.getByRole('region', { name: 'Group deletion eligibility' });
    await expect(protectedReview.getByText(/Only archiving is available/)).toBeVisible();
    await expect(protectedReview.getByText(/1 protected proposal/)).toBeVisible();
    await expect(protectedReview.getByRole('button', { name: 'Continue to delete' })).toHaveCount(0);

    // Both archive entry points disclose retained history and balances before confirmation.
    await protectedReview.getByRole('button', { name: 'Archive group instead' }).click();
    const confirmArchive = owner.getByRole('region', { name: 'Confirm group archive' });
    await expect(confirmArchive).toContainText('1 protected proposal retained');
    await expect(confirmArchive).toContainText('Outstanding balance retained: $0.00');
    await confirmArchive.getByRole('button', { name: 'Cancel' }).click();
    await owner.getByRole('button', { name: 'Archive group', exact: true }).click();
    await expect(confirmArchive).toContainText('1 protected proposal retained');
    await expect(confirmArchive).toContainText('Outstanding balance retained: $0.00');
    await confirmArchive.getByRole('button', { name: 'Confirm archive' }).click();
    await expect(owner.getByText('Archived "Shared Apartment".')).toBeVisible();
    await expect(owner.locator('.group-archived-banner')).toBeVisible();
    await owner.reload();
    await expect(owner.getByRole('heading', { name: 'Shared Apartment' })).toBeVisible();
    await expect(owner.locator('.group-archived-banner')).toBeVisible();

    // Member can still see archived group & existing proposal, with zero owner controls
    await member.reload();
    await member.getByRole('link', { name: 'Groups', exact: true }).click();
    await expect(member.getByRole('heading', { name: 'Shared Apartment' })).toBeVisible();
    await expect(member.locator('.group-archived-banner')).toBeVisible();
    await expect(member.getByText('Vacuum Cleaner')).toBeVisible();
    await expect(member.getByRole('heading', { name: 'Group settings' })).toHaveCount(0);

    // Owner restores the group
    await owner.getByRole('tab', { name: 'Settings' }).click();
    await owner.getByRole('button', { name: 'Restore group' }).click();
    await expect(owner.getByText('Restored "Shared Apartment".')).toBeVisible();
    await expect(owner.locator('.group-archived-banner')).toHaveCount(0);

    const overflow = await owner.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow, 'mobile layout should not overflow horizontally').toBe(false);
  } finally {
    await Promise.all([ownerReg.context.close(), memberReg.context.close()]);
  }
});
