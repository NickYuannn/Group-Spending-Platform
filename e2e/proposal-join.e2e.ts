import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

async function send(page: Page, method: 'POST' | 'PUT', path: string, data: unknown, status: number) {
  const response = await page.request.fetch(path, { method, data });
  expect(response.status(), method + ' ' + path).toBe(status);
  return response.json();
}

test('a group member joins an approved purchase and both participants approve the new split', async ({ browser }) => {
  // Better Auth shares the local sign-up limit across browser specs.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const buyerContext = await browser.newContext();
  const joinerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const buyer = await buyerContext.newPage();
    const joiner = await joinerContext.newPage();
    for (const [page, name] of [[buyer, 'Kai'], [joiner, 'Sam']] as const) {
      await page.goto('/');
      await page.getByRole('button', { name: 'Create an account' }).click();
      await page.getByLabel('Name', { exact: true }).fill(name);
      await page.getByLabel('Email').fill(run + '-' + name + '@example.test');
      await page.getByLabel('Password').fill('correct-horse-battery-staple');
      await page.getByRole('button', { name: 'Create account', exact: true }).click();
      await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
    }
    const { id: buyerId } = await (await buyer.request.get('/api/me')).json();
    const { id: groupId } = await send(buyer, 'POST', '/api/groups', { name: 'Join Crew' }, 201);
    const { link } = await send(buyer, 'POST', '/api/groups/' + groupId + '/invitations', {}, 201);
    await send(joiner, 'POST', '/api/invitations/accept', {
      token: new URLSearchParams(new URL(link).hash.slice(1)).get('invite'),
    }, 200);
    const draft = {
      item: 'Floor lamp', budgetCents: 12000, requirements: 'Warm white', productUrl: 'https://merchant.example/lamp',
      totalCents: 12000, participantIds: [buyerId], allocation: { mode: 'equal' },
    };
    const { id } = await send(buyer, 'POST', '/api/groups/' + groupId + '/proposals', draft, 201);
    const url = '/api/proposals/' + id;
    await send(buyer, 'POST', url + '/submit', { expectedVersion: 1 }, 200);
    await send(buyer, 'PUT', url + '/revision', { ...draft, expectedVersion: 2, buyerId }, 200);
    await send(buyer, 'POST', url + '/approve', { expectedVersion: 3 }, 200);
    for (const page of [buyer, joiner]) {
      await page.goto('/groups');
      await page.getByRole('button', { name: 'Join Crew', exact: true }).click();
    }
    await joiner.getByRole('button', { name: 'Floor lamp', exact: true }).click();
    await expect(joiner.getByText('Estimated equal share $60.00')).toBeVisible();
    await joiner.getByRole('button', { name: 'Request to join' }).click();
    await expect(joiner.getByText('Your request is pending.')).toBeVisible();
    await buyer.evaluate(() => window.dispatchEvent(new Event('focus')));
    await buyer.getByRole('button', { name: 'View proposal notifications (1)' }).click();
    await expect(buyer.getByRole('region', { name: 'Proposal notifications' })).toBeFocused();
    await buyer.getByRole('button', { name: 'Review proposal' }).click();
    await buyer.getByRole('button', { name: 'Accept join request' }).click();
    await expect(buyer.getByRole('button', { name: 'Approve this version and buyer' })).toBeEnabled();
    await buyer.getByRole('button', { name: 'Approve this version and buyer' }).click();
    await joiner.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(joiner.getByRole('button', { name: 'Approve this version and buyer' })).toBeEnabled();
    await joiner.getByRole('button', { name: 'Approve this version and buyer' }).click();
    await expect(joiner.locator('.proposal-overview [data-proposal-status]')).toHaveText('Approved');
    expect(await joiner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally {
    await Promise.all([buyerContext.close(), joinerContext.close()]);
  }
});

test('a guest can correct an invalid custom share before accepting a join request', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const contexts = await Promise.all([browser.newContext(), browser.newContext(),
    browser.newContext({ viewport: { width: 390, height: 844 } })]);
  try {
    const [buyer, joiner, guest] = await Promise.all(contexts.map(context => context.newPage()));
    for (const [page, name] of [[buyer, 'Kai'], [joiner, 'Sam']] as const) {
      await page.goto('/');
      await page.getByRole('button', { name: 'Create an account' }).click();
      await page.getByLabel('Name', { exact: true }).fill(name);
      await page.getByLabel('Email').fill(run + '-' + name + '@example.test');
      await page.getByLabel('Password').fill('correct-horse-battery-staple');
      await page.getByRole('button', { name: 'Create account', exact: true }).click();
      await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
    }
    const { id: buyerId } = await (await buyer.request.get('/api/me')).json();
    const { id: groupId } = await send(buyer, 'POST', '/api/groups', { name: 'Custom Join Crew' }, 201);
    const invite = await send(buyer, 'POST', '/api/groups/' + groupId + '/invitations', {}, 201);
    await send(joiner, 'POST', '/api/invitations/accept',
      { token: new URLSearchParams(new URL(invite.link).hash.slice(1)).get('invite') }, 200);
    const draft = {
      item: 'Custom Floor Lamp', budgetCents: 12000, requirements: '',
      productUrl: 'https://merchant.example/lamp', totalCents: 12000,
      participantIds: [buyerId], allocation: { mode: 'equal' },
    };
    const { id } = await send(buyer, 'POST', '/api/groups/' + groupId + '/proposals', draft, 201);
    const url = '/api/proposals/' + id;
    await send(buyer, 'POST', url + '/submit', { expectedVersion: 1 }, 200);
    await send(buyer, 'PUT', url + '/revision', { ...draft, expectedVersion: 2, buyerId }, 200);
    const slot = await send(buyer, 'POST', url + '/guests', { displayName: 'Taylor' }, 201);
    await send(buyer, 'POST', url + '/guests/' + slot.participant.id + '/assign',
      { expectedVersion: 3, amountCents: 4000 }, 200);
    await send(joiner, 'POST', url + '/join-requests', { expectedVersion: 4 }, 201);

    await guest.goto(slot.invitation.link);
    await guest.getByRole('button', { name: 'Join as guest' }).click();
    const shares = guest.getByRole('group', { name: /Revised shares in dollars/ });
    await shares.getByLabel('Kai', { exact: true }).fill('40.001');
    await shares.getByLabel('Taylor', { exact: true }).fill('40.00');
    await shares.getByLabel('Sam', { exact: true }).fill('40.00');
    await guest.getByRole('button', { name: 'Accept join request' }).click();
    await expect(guest.getByRole('alert')).toHaveText(/at most two decimal places/);
    await shares.getByLabel('Kai', { exact: true }).fill('40.00');
    await guest.getByRole('button', { name: 'Accept join request' }).click();
    await expect(guest.getByText(/Join request accepted/)).toBeVisible();
    await expect(guest.getByRole('button', { name: 'Approve version 5' })).toBeVisible();
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
});
