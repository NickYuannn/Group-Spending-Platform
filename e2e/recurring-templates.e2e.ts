import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('a group guest reviews and accepts exact recurring terms without opening a payment flow', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const guest = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await owner.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Recurring owner');
    await page.getByLabel('Email').fill(randomUUID() + '@example.test');
    await page.getByLabel('Password').fill('correct-horse-battery-staple');
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(page.locator('header').getByText('Recurring owner', { exact: true })).toBeVisible();
    const group = await owner.request.post('/api/groups', { data: { name: 'Household bills' } });
    expect(group.status()).toBe(201);
    const { id } = await group.json();
    const invite = await owner.request.post(`/api/groups/${id}/private-invites`, { data: { mode: 'link_only' } });
    expect(invite.status()).toBe(201);
    const guestPage = await guest.newPage();
    await guestPage.goto((await invite.json()).link);
    await guestPage.getByLabel('Display name').fill('Utility guest');
    await guestPage.getByRole('button', { name: 'Join as a group guest' }).click();
    await expect(guestPage.getByText('No recurring agreements assigned to you.')).toBeVisible();

    await page.goto('/groups');
    await expect(page.getByRole('heading', { name: 'Recurring costs', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Add recurring cost' }).click();
    const form = page.getByRole('form', { name: 'Create recurring template' });
    await form.getByLabel('Expense name').fill('Internet');
    await form.getByLabel('Group time zone').fill('America/New_York');
    await form.getByLabel('Start date').fill('2027-01-01');
    await form.getByLabel('Fixed amount ($)').fill('60.00');
    await form.getByRole('checkbox', { name: 'Utility guest' }).check();
    await form.getByRole('button', { name: 'Create agreement' }).click();
    await expect(page.getByRole('heading', { name: 'Internet', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Accept recurring terms' }).click();
    await expect(page.getByText('Awaiting consent', { exact: false })).toBeVisible();

    await guestPage.getByRole('button', { name: 'Refresh guest access' }).click();
    await expect(guestPage.getByText('Fixed total $60.00')).toBeVisible();
    await expect(guestPage.getByText('Up to $30.00', { exact: false })).toHaveCount(2);
    await guestPage.getByRole('button', { name: 'Accept recurring terms' }).click();
    await expect(guestPage.getByText('Active', { exact: false })).toBeVisible();
    await expect(guestPage.getByRole('link', { name: /pay/i })).toHaveCount(0);
    await guestPage.reload();
    await expect(guestPage.getByRole('heading', { name: 'Internet', exact: true })).toBeVisible();
    await guestPage.getByRole('button', { name: 'Withdraw future consent' }).click();
    await expect(guestPage.getByText('Paused', { exact: false })).toBeVisible();
  } finally {
    await Promise.all([owner.close(), guest.close()]);
  }
});
