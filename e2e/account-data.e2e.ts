import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('user exports data, transfers group ownership, deletes account, and preserves shared history', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const aliceCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const bobCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();
  const password = 'correct-horse-battery-staple';
  const aliceEmail = `${run}-alice@example.test`;
  const bobEmail = `${run}-bob@example.test`;

  try {
    for (const [page, name, email] of [[alice, 'Alice', aliceEmail], [bob, 'Bob', bobEmail]] as const) {
      await page.goto('/');
      await page.getByRole('button', { name: 'Create an account' }).click();
      await page.getByLabel('Name', { exact: true }).fill(name);
      await page.getByLabel('Email').fill(email);
      await page.getByLabel('Password').fill(password);
      await page.getByRole('button', { name: 'Create account', exact: true }).click();
      await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
    }

    // Create a shared group with Alice as owner and Bob as member.
    const grpRes = await aliceCtx.request.post('/api/groups', { data: { name: 'Shared Cabin' } });
    expect(grpRes.status()).toBe(201);
    const { id: groupId } = await grpRes.json();
    const invRes = await aliceCtx.request.post(`/api/groups/${groupId}/invitations`);
    const token = new URLSearchParams(new URL((await invRes.json()).link).hash.slice(1)).get('invite')!;
    expect((await bobCtx.request.post('/api/invitations/accept', { data: { token } })).status()).toBe(200);

    const bobMe = await (await bobCtx.request.get('/api/me')).json();
    const aliceMe = await (await aliceCtx.request.get('/api/me')).json();
    const propRes = await aliceCtx.request.post(`/api/groups/${groupId}/proposals`, {
      data: {
        item: 'Cabin Firewood',
        budgetCents: 10000,
        requirements: '',
        productUrl: 'https://merchant.example/wood',
        totalCents: 8000,
        participantIds: [aliceMe.id, bobMe.id],
      },
    });
    expect(propRes.status()).toBe(201);

    await alice.getByRole('link', { name: 'Alice', exact: true }).click();
    const accountRegion = alice.getByRole('region', { name: 'Account' });

    // Export data JSON.
    const exportForm = accountRegion.getByRole('form', { name: 'Export account data' });
    await exportForm.getByLabel('Current password to confirm export').fill(password);
    const [download] = await Promise.all([
      alice.waitForEvent('download'),
      exportForm.getByRole('button', { name: 'Download data export' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^account-export-\d{4}-\d{2}-\d{2}\.json$/);
    await expect(exportForm.getByRole('status')).toContainText('Downloaded');

    // Deletion is blocked until Shared Cabin ownership is transferred to Bob.
    await expect(accountRegion.getByText('Transfer ownership of these active shared groups')).toBeVisible();
    await expect(accountRegion.getByRole('button', { name: 'Delete account' })).toBeDisabled();
    await accountRegion.getByRole('button', { name: 'Transfer ownership' }).click();
    await expect(accountRegion.getByText('Group ownership transferred.')).toBeVisible();
    await expect(accountRegion.getByRole('button', { name: 'Delete account' })).toBeEnabled();

    // Cancel path leaves account signed in.
    await accountRegion.getByRole('button', { name: 'Delete account' }).click();
    const confirmForm = accountRegion.getByRole('form', { name: 'Confirm account deletion' });
    await confirmForm.getByRole('button', { name: 'Cancel' }).click();
    await expect(alice.getByRole('heading', { name: 'Alice', exact: true })).toBeVisible();

    // Confirm deletion signs Alice out permanently.
    await accountRegion.getByRole('button', { name: 'Delete account' }).click();
    await confirmForm.getByLabel('Current password').fill(password);
    await confirmForm.getByLabel('Type DELETE to confirm').fill('DELETE');
    await confirmForm.getByRole('button', { name: 'Confirm delete account' }).click();
    await expect(alice.getByRole('heading', { name: 'Make room for shared plans.' })).toBeVisible();

    // Bob still sees the shared group and proposal.
    await bob.reload();
    await bob.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Groups', exact: true }).click();
    await expect(bob.getByRole('heading', { name: 'Shared Cabin' })).toBeVisible();
    await expect(bob.getByText('Cabin Firewood')).toBeVisible();
  } finally {
    await Promise.all([aliceCtx.close(), bobCtx.close()]);
  }
});
