import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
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
  const signup = await response;
  expect(signup.status(), `registration for ${name}`).toBe(200);
  const { user } = await signup.json();
  await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
  return { context, page, email, id: user.id as string };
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
    const accountRegion = alice.getByRole('region', { name: 'Account' });
    await expect(accountRegion.getByText(aliceReg.email, { exact: true })).toBeVisible();
    // No invented spending total or placeholder balance is presented as real data.
    await expect(alice.locator('.account-page')).not.toContainText('$');
    await expect(alice.getByRole('form', { name: 'Profile settings' })).toBeVisible();
    await expect(alice.getByRole('form', { name: 'Security settings' })).toBeVisible();
    await expect(alice.getByRole('form', { name: 'Notification preferences' })).toBeVisible();

    // Activity rows read as interactive (a chevron affordance per link).
    await expect(alice.locator('.account-link .account-link-chevron')).toHaveCount(3);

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
    await expect(accountRegion.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
    const desktopOverflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(desktopOverflow, 'desktop account view should not overflow horizontally').toBe(false);
    // On a wide viewport the capped column is centred, not pinned to the left edge.
    const centred = await alice.locator('.account-page').evaluate(el => {
      const rect = el.getBoundingClientRect();
      const parent = el.parentElement!.getBoundingClientRect();
      return rect.left > 40 && Math.abs((rect.left + rect.right) / 2 - (parent.left + parent.right) / 2) <= 2;
    });
    expect(centred, 'account column should be centred on desktop').toBe(true);

    const groupResponse = await aliceReg.context.request.post('/api/groups', { data: { name: 'Alice history group' } });
    expect(groupResponse.status()).toBe(201);
    const { id: groupId } = await groupResponse.json();
    const proposal = await aliceReg.context.request.post(`/api/groups/${groupId}/proposals`, { data: {
      item: 'Alice camping stove', requirements: '', budgetCents: 15000, totalCents: 10000,
      productUrl: 'https://merchant.example/stove', participantIds: [aliceReg.id],
    } });
    expect(proposal.status()).toBe(201);
    await alice.reload();
    const results = alice.getByRole('list', { name: 'Personal history results' });
    await expect(results).toContainText('Alice camping stove');
    await expect(results).toContainText('Your proposed share');
    await expect(results).toContainText('Full group total');
    const filters = alice.getByRole('form', { name: 'Filter personal history' });
    await filters.getByLabel('Activity type').selectOption('receipt');
    await filters.getByRole('button', { name: 'Apply filters' }).click();
    await expect(alice.getByText('No purchases or receipt expenses match these filters.')).toBeVisible();
    await filters.getByRole('button', { name: 'Clear filters' }).click();
    await results.getByRole('link', { name: 'View purchase details for Alice camping stove' }).click();
    await expect(alice.getByRole('heading', { name: 'Alice camping stove' })).toBeVisible();
    const receipt = await aliceReg.context.request.post(`/api/groups/${groupId}/receipt-expenses`, { data: {
      merchant: 'Alice market receipt', purchasedOn: '2026-11-20', currency: 'USD', payerId: aliceReg.id,
      participantIds: [aliceReg.id],
      items: [{ description: 'Apples', quantity: 1, unitCents: 200, lineCents: 200, discountCents: 0 }],
      discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0, totalCents: 200,
    } });
    expect(receipt.status()).toBe(201);
    await alice.getByRole('link', { name: 'Alice', exact: true }).click();
    await results.getByRole('link', { name: 'View receipt details for Alice market receipt' }).click();
    await expect(alice.getByRole('heading', { name: 'Alice market receipt' })).toBeVisible();
    await alice.getByRole('link', { name: 'Alice', exact: true }).click();
    await expect(results).toContainText('Alice market receipt');
    await alice.setViewportSize({ width: 390, height: 844 });
    const populatedMobileOverflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(populatedMobileOverflow, 'populated mobile account history should not overflow horizontally').toBe(false);
    await alice.setViewportSize({ width: 1280, height: 800 });

    // Confirm the receipt split so personal spending stats populate with exact real totals (no sandbox mixing).
    const claimId = randomUUID();
    const rcptId = (await receipt.json()).id as string;
    expect((await aliceReg.context.request.post(`/api/receipt-expenses/${rcptId}/claims`, {
      data: { action: 'claim', expectedVersion: 1, claimId, lineIndex: 0, quantity: 1, shareWith: [] },
    })).status()).toBe(200);
    const previewRes = await aliceReg.context.request.post(`/api/receipt-expenses/${rcptId}/split-preview`, {
      data: { expectedVersion: 2 },
    });
    expect(previewRes.status()).toBe(200);
    const splitKey = (await previewRes.json()).splitKey as string;
    expect((await aliceReg.context.request.post(`/api/receipt-expenses/${rcptId}/confirm`, {
      data: { expectedVersion: 2, splitKey, acceptPayerRole: true },
    })).status()).toBe(200);

    await alice.reload();
    const statsRegion = alice.getByRole('region', { name: 'Spending & reimbursements' });
    await expect(statsRegion).toContainText('$2.00');
    await expect(statsRegion).toContainText('User-reported, not bank-verified');
    await expect(statsRegion.getByRole('list', { name: 'Monthly spending trend' })).toContainText('2026-11');
    await expect(statsRegion.getByRole('list', { name: 'Spending by group' })).toContainText('Alice history group');
    await expect(statsRegion.getByRole('list', { name: 'Spending by category' })).toContainText('Uncategorized');

    // Switching to Sandbox (simulated) isolates completely from reported spending.
    await statsRegion.getByRole('button', { name: 'Sandbox (simulated)' }).click();
    await expect(statsRegion).toContainText('No simulated sandbox purchases or funding commitments yet.');
    await expect(statsRegion).not.toContainText('$2.00');
    await statsRegion.getByRole('button', { name: 'Reported (unverified)' }).click();
    await expect(statsRegion).toContainText('$2.00');

    // Period filter (custom dates) slices spending totals.
    await statsRegion.getByRole('button', { name: 'Custom dates' }).click();
    const customForm = statsRegion.getByRole('form', { name: 'Custom spending dates' });
    await customForm.getByLabel('From').fill('2026-10-01');
    await customForm.getByLabel('Through').fill('2026-10-31');
    await customForm.getByRole('button', { name: 'Apply dates' }).click();
    await expect(statsRegion).toContainText('No recorded purchases or confirmed receipt splits yet.');
    await statsRegion.getByRole('button', { name: 'All time' }).click();
    await expect(statsRegion).toContainText('$2.00');

    await alice.setViewportSize({ width: 390, height: 844 });
    const statsMobileOverflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(statsMobileOverflow, 'mobile personal stats view should not overflow horizontally').toBe(false);
    await alice.setViewportSize({ width: 1280, height: 800 });

    // Bob only ever sees his own identity on his account page, never Alice's.
    await bob.getByRole('link', { name: 'Bob', exact: true }).click();
    await expect(bob.getByRole('heading', { name: 'Bob', exact: true })).toBeVisible();
    await expect(bob.getByRole('region', { name: 'Account' }).getByText(bobReg.email, { exact: true })).toBeVisible();
    await expect(bob.getByText('Alice', { exact: true })).toHaveCount(0);
    await expect(bob.getByText(aliceReg.email, { exact: true })).toHaveCount(0);
    await expect(bob.getByText('No purchases or receipt expenses match these filters.')).toBeVisible();
    await expect(bob.getByText('Alice camping stove')).toHaveCount(0);

    // Alice updates her display name and notification preferences; both survive reload.
    const profileForm = accountRegion.getByRole('form', { name: 'Profile settings' });
    await profileForm.getByLabel('Display name').fill('Alice Updated');
    await profileForm.getByRole('button', { name: 'Save display name' }).click();
    await expect(profileForm.getByRole('status')).toContainText('Display name saved.');
    await expect(alice.getByRole('heading', { name: 'Alice Updated', exact: true })).toBeVisible();
    await expect(alice.locator('header').getByText('Alice Updated', { exact: true })).toBeVisible();
    const prefsForm = accountRegion.getByRole('form', { name: 'Notification preferences' });
    await prefsForm.getByLabel('Remind after (hours)').fill('48');
    await prefsForm.getByRole('button', { name: 'Save notification preferences' }).click();
    await expect(prefsForm.getByRole('status')).toContainText('Notification preferences saved.');
    await alice.reload();
    await expect(alice.getByRole('heading', { name: 'Alice Updated', exact: true })).toBeVisible();
    await expect(alice.getByRole('form', { name: 'Notification preferences' }).getByLabel('Remind after (hours)')).toHaveValue('48');

    // Signing out denies the account view: a direct visit to /account shows the sign-in screen, not account data.
    await accountRegion.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(alice.getByRole('heading', { name: 'Make room for shared plans.' })).toBeVisible();
    await expect(alice.getByRole('heading', { name: 'Alice Updated', exact: true })).toHaveCount(0);
    await alice.goto('/account');
    await expect(alice.getByRole('heading', { name: 'Make room for shared plans.' })).toBeVisible();
    await expect(alice.getByRole('heading', { name: 'Alice Updated', exact: true })).toHaveCount(0);
    await expect(alice.getByRole('navigation', { name: 'Workspace navigation' })).toHaveCount(0);
  } finally {
    await Promise.all([aliceReg.context.close(), bobReg.context.close()]);
  }
});

test('beta manual password reset mints a link, resets password, rejects old password, and logs in with new password', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const aliceReg = await register(browser, 'ResetAlice', run);
  const page = aliceReg.page;
  try {
    // Sign out first to verify the login screen's Forgot password? message.
    await page.getByRole('link', { name: 'ResetAlice', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Forgot password?' }).click();
    await expect(page.getByText('During open beta, message Nick to get a password reset link.')).toBeVisible();

    // Missing token shows a clear error state.
    await page.goto('/reset-password');
    await expect(page.getByRole('alert')).toContainText('Invalid or expired reset link');

    // Mint a reset link using the CLI script.
    const tsxBin = resolve('node_modules', 'tsx', 'dist', 'cli.mjs');
    const resetUrl = execFileSync(process.execPath, [tsxBin, 'scripts/create_password_reset.ts', aliceReg.email], {
      encoding: 'utf8',
      env: { ...process.env, APP_URL: 'http://127.0.0.1:5179' },
    }).trim();
    const parsedReset = new URL(resetUrl);
    expect(parsedReset.pathname).toBe('/reset-password');
    expect(parsedReset.searchParams.get('token')).toMatch(/^[a-f0-9]{64}$/);

    // Complete the reset form on mobile viewport (390x844).
    await page.goto(parsedReset.pathname + parsedReset.search);
    await expect(page.getByRole('heading', { name: 'Reset password', exact: true })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow, 'mobile reset password page should not overflow horizontally').toBe(false);

    const newPassword = 'brand-new-e2e-password-789';
    await page.getByLabel('New password', { exact: true }).fill(newPassword);
    await page.getByLabel('Confirm new password', { exact: true }).fill('mismatched-password-789');
    await page.getByRole('button', { name: 'Reset password', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Passwords do not match.');

    await page.getByLabel('Confirm new password', { exact: true }).fill(newPassword);
    const resetResponse = page.waitForResponse(res => res.url().includes('/api/auth/reset-password') && res.request().method() === 'POST');
    await page.getByRole('button', { name: 'Reset password', exact: true }).click();
    expect((await resetResponse).status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    await expect(page.getByRole('status')).toContainText('Password updated. Sign in with your new password.');

    // Old password fails to sign in.
    await page.getByLabel('Email').fill(aliceReg.email);
    await page.getByLabel('Password').fill('correct-horse-battery-staple');
    const oldLogin = page.waitForResponse(res => res.url().includes('/api/auth/sign-in/email'));
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    expect((await oldLogin).status()).toBe(401);
    await expect(page.getByRole('alert')).toBeVisible();

    // New password logs in.
    await page.getByLabel('Password').fill(newPassword);
    const newLogin = page.waitForResponse(res => res.url().includes('/api/auth/sign-in/email'));
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    expect((await newLogin).status()).toBe(200);
    await expect(page.locator('header').getByText('ResetAlice', { exact: true })).toBeVisible();
  } finally {
    await aliceReg.context.close();
  }
});
