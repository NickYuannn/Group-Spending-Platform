import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

// #131: personal and group pinning. A member pins a proposal to their own dashboard; it appears in
// a compact Pinned area at the top without duplicating its lifecycle card, and the owner can pin
// for the whole group. Keyboard-operable, mobile-safe.
test('pins a proposal to the dashboard personally and for the group on mobile', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await owner.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Pin Owner');
    await page.getByLabel('Email').fill(randomUUID() + '@example.test');
    await page.getByLabel('Password').fill('correct-horse-battery-staple');
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(page.locator('header').getByText('Pin Owner', { exact: true })).toBeVisible();

    const groupRes = await owner.request.post('/api/groups', { data: { name: 'Pinboard' } });
    expect(groupRes.status()).toBe(201);
    const { id: groupId } = await groupRes.json();
    const me = await (await owner.request.get('/api/me')).json();
    const created = await owner.request.post(`/api/groups/${groupId}/proposals`, {
      data: { item: 'New blender', requirements: '', budgetCents: 6000, totalCents: 5000,
        productUrl: 'https://merchant.example/blender', participantIds: [me.id] },
    });
    expect(created.status()).toBe(201);

    await page.goto('/groups');
    const board = page.getByRole('region', { name: 'Purchases' });
    await expect(board.getByRole('heading', { name: 'New blender' })).toBeVisible();

    // Pin personally via the card control; the "Your pins" area appears with the item.
    const card = board.locator('.dashboard-sections .proposal-card', { hasText: 'New blender' });
    await card.getByRole('button', { name: 'Pin New blender to your dashboard', exact: true }).click();
    const yourPins = board.getByRole('region', { name: 'Your pins' });
    await expect(yourPins).toBeVisible();
    await expect(yourPins.getByText('New blender')).toBeVisible();
    // The lifecycle card still exists once (no duplicate financial card).
    await expect(board.locator('.dashboard-sections').getByRole('heading', { name: 'New blender' })).toHaveCount(1);

    // The owner can also pin for the whole group; a separate "Group pins" list appears with its star unpin control.
    await card.getByRole('button', { name: 'Pin New blender for the whole group', exact: true }).click();
    const groupPins = board.getByRole('region', { name: 'Group pins' });
    await expect(groupPins).toBeVisible();
    await expect(groupPins.getByRole('button', { name: /Unpin .* for everyone/ })).toBeVisible();

    // No horizontal overflow on a 390px mobile viewport.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);

    // Personal unpin via keyboard; the group pin keeps the item in the Group pins list.
    const unpin = yourPins.getByRole('button', { name: /Unpin .* from your dashboard/ });
    await unpin.focus();
    await expect(unpin).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(groupPins.getByText('New blender')).toBeVisible();
  } finally {
    await owner.close();
  }
});

// Regression: existing pins must render on initial load, not only after the viewer toggles a pin
// this session. The board loads pins alongside the proposal list on mount.
test('shows the Pinned area for existing pins after a page reload', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const owner = await browser.newContext();
  try {
    const page = await owner.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Reload Owner');
    await page.getByLabel('Email').fill(randomUUID() + '@example.test');
    await page.getByLabel('Password').fill('correct-horse-battery-staple');
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(page.locator('header').getByText('Reload Owner', { exact: true })).toBeVisible();

    const groupRes = await owner.request.post('/api/groups', { data: { name: 'Reload board' } });
    expect(groupRes.status()).toBe(201);
    const { id: groupId } = await groupRes.json();
    const me = await (await owner.request.get('/api/me')).json();
    const created = await owner.request.post(`/api/groups/${groupId}/proposals`, {
      data: { item: 'Kept kettle', requirements: '', budgetCents: 4000, totalCents: 3500,
        productUrl: 'https://merchant.example/kettle', participantIds: [me.id] },
    });
    expect(created.status()).toBe(201);

    await page.goto('/groups');
    const board = page.getByRole('region', { name: 'Purchases' });
    await expect(board.getByRole('heading', { name: 'Kept kettle' })).toBeVisible();
    const card = board.locator('.dashboard-sections .proposal-card', { hasText: 'Kept kettle' });
    await card.getByRole('button', { name: 'Pin Kept kettle to your dashboard', exact: true }).click();
    await expect(board.getByRole('region', { name: 'Your pins' })).toBeVisible();

    // Reload: the Pinned area must reappear from server state without re-pinning.
    await page.reload();
    const reloadedBoard = page.getByRole('region', { name: 'Purchases' });
    const reloadedPinned = reloadedBoard.getByRole('region', { name: 'Your pins' });
    await expect(reloadedPinned).toBeVisible();
    await expect(reloadedPinned.getByText('Kept kettle')).toBeVisible();
  } finally {
    await owner.close();
  }
});

// Drag-and-drop reorder persists per the user's preference. Exercised via the keyboard Move control
// (accessible fallback for drag) so the assertion is deterministic, and verified across a reload.
test('persists a keyboard reorder of personal pins across a reload', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const owner = await browser.newContext();
  try {
    const page = await owner.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Order Owner');
    await page.getByLabel('Email').fill(randomUUID() + '@example.test');
    await page.getByLabel('Password').fill('correct-horse-battery-staple');
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(page.locator('header').getByText('Order Owner', { exact: true })).toBeVisible();

    const groupRes = await owner.request.post('/api/groups', { data: { name: 'Order board' } });
    const { id: groupId } = await groupRes.json();
    const me = await (await owner.request.get('/api/me')).json();
    for (const item of ['First item', 'Second item']) {
      const created = await owner.request.post(`/api/groups/${groupId}/proposals`, {
        data: { item, requirements: '', budgetCents: 4000, totalCents: 3500,
          productUrl: 'https://merchant.example/x', participantIds: [me.id] },
      });
      expect(created.status()).toBe(201);
    }

    await page.goto('/groups');
    const board = page.getByRole('region', { name: 'Purchases' });
    await expect(board.getByRole('heading', { name: 'First item' })).toBeVisible();
    // Pin both; they append in order First, Second.
    for (const item of ['First item', 'Second item']) {
      const card = board.locator('.dashboard-sections .proposal-card', { hasText: item });
      await card.getByRole('button', { name: `Pin ${item} to your dashboard`, exact: true }).click();
    }
    const yourPins = board.getByRole('region', { name: 'Your pins' });
    await expect(yourPins).toBeVisible();

    const titlesInOrder = async () => yourPins.locator('.dashboard-pinned-title').allTextContents();
    // Wait for both pins to settle into the list (each pin toggle reloads pins asynchronously).
    await expect.poll(titlesInOrder).toEqual(['First item', 'Second item']);

    // Move "First item" down; the list becomes Second, First and the change is saved.
    await yourPins.getByRole('button', { name: 'Move First item down', exact: true }).click();
    await expect.poll(titlesInOrder).toEqual(['Second item', 'First item']);

    // Reload: the saved order persists from the server.
    await page.reload();
    const reloadedYourPins = page.getByRole('region', { name: 'Purchases' }).getByRole('region', { name: 'Your pins' });
    await expect(reloadedYourPins).toBeVisible();
    await expect.poll(() => reloadedYourPins.locator('.dashboard-pinned-title').allTextContents())
      .toEqual(['Second item', 'First item']);
  } finally {
    await owner.close();
  }
});
