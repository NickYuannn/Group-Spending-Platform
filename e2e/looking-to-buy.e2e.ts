import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

// #109: Looking to Buy planning needs surface at the top of the group purchase board, support
// title-only creation, edit, and claiming into the existing proposal flow, on mobile.
test('adds, edits, and claims a Looking to Buy need on mobile', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const member = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const ownerPage = await owner.newPage();
    await ownerPage.goto('/');
    await ownerPage.getByRole('button', { name: 'Create an account' }).click();
    await ownerPage.getByLabel('Name', { exact: true }).fill('List Owner');
    await ownerPage.getByLabel('Email').fill(randomUUID() + '@example.test');
    await ownerPage.getByLabel('Password').fill('correct-horse-battery-staple');
    await ownerPage.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(ownerPage.locator('header').getByText('List Owner', { exact: true })).toBeVisible();

    const memberPage = await member.newPage();
    await memberPage.goto('/');
    await memberPage.getByRole('button', { name: 'Create an account' }).click();
    await memberPage.getByLabel('Name', { exact: true }).fill('List Member');
    await memberPage.getByLabel('Email').fill(randomUUID() + '@example.test');
    await memberPage.getByLabel('Password').fill('correct-horse-battery-staple');
    await memberPage.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(memberPage.locator('header').getByText('List Member', { exact: true })).toBeVisible();

    const groupRes = await owner.request.post('/api/groups', { data: { name: 'Wishlist Apt' } });
    expect(groupRes.status()).toBe(201);
    const { id: groupId } = await groupRes.json();
    const inviteRes = await owner.request.post(`/api/groups/${groupId}/invitations`, { data: {} });
    const token = new URLSearchParams(new URL((await inviteRes.json()).link).hash.slice(1)).get('invite');
    expect((await member.request.post('/api/invitations/accept', { data: { token } })).status()).toBe(200);

    // Owner adds a title-only need with an optional rough budget.
    await ownerPage.goto('/groups');
    const panel = ownerPage.locator('section.looking-to-buy');
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: 'Add a need' }).click();
    const addForm = ownerPage.getByRole('form', { name: 'Add a need' });
    await addForm.getByLabel('What does the group need?').fill('Standing desk');
    await addForm.getByLabel('Rough budget (optional)').fill('250.00');
    await addForm.getByRole('button', { name: 'Add to Looking to buy' }).click();

    await expect(panel.locator('.looking-to-buy-title', { hasText: 'Standing desk' })).toBeVisible();
    await expect(panel.getByText('~$250.00')).toBeVisible();
    // The need is mirrored on the board's "Looking to buy" dashboard section.
    await expect(ownerPage.locator('[data-dashboard-section="looking_to_buy"]')).toBeVisible();

    // Owner edits the need in place.
    await panel.getByRole('button', { name: 'Edit' }).click();
    const editForm = ownerPage.getByRole('form', { name: 'Edit need' });
    await editForm.getByLabel('What does the group need?').fill('Electric standing desk');
    await editForm.getByRole('button', { name: 'Save need' }).click();
    await expect(panel.locator('.looking-to-buy-title', { hasText: 'Electric standing desk' })).toBeVisible();

    // No horizontal overflow on a 390px mobile viewport.
    const overflow = await ownerPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);

    // The member claims the need; it leaves the Looking to buy list and opens the proposal flow.
    await memberPage.goto('/groups');
    const memberPanel = memberPage.locator('section.looking-to-buy');
    await expect(memberPanel.locator('.looking-to-buy-title', { hasText: 'Electric standing desk' })).toBeVisible();
    await memberPanel.getByRole('button', { name: 'Claim & propose' }).click();
    // Claiming opens the proposal editor/detail; the need no longer appears as a planning item.
    await expect(memberPanel.locator('.looking-to-buy-title', { hasText: 'Electric standing desk' })).toHaveCount(0);
  } finally {
    await Promise.all([owner.close(), member.close()]);
  }
});
