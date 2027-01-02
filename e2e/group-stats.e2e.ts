import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

// #140: the group spending overview and the interactive bilateral member balance in the
// contextual sidebar. Verifies the dashboard figures, the viewer-perspective per-member net,
// an accessible keyboard-operable detail (not hover-only), and mobile layout without overflow.
test('shows group spending overview and an interactive member balance on mobile', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const member = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const ownerPage = await owner.newPage();
    await ownerPage.goto('/');
    await ownerPage.getByRole('button', { name: 'Create an account' }).click();
    await ownerPage.getByLabel('Name', { exact: true }).fill('Stats Owner');
    await ownerPage.getByLabel('Email').fill(randomUUID() + '@example.test');
    await ownerPage.getByLabel('Password').fill('correct-horse-battery-staple');
    await ownerPage.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(ownerPage.locator('header').getByText('Stats Owner', { exact: true })).toBeVisible();

    const memberPage = await member.newPage();
    await memberPage.goto('/');
    await memberPage.getByRole('button', { name: 'Create an account' }).click();
    await memberPage.getByLabel('Name', { exact: true }).fill('Roomie Rob');
    await memberPage.getByLabel('Email').fill(randomUUID() + '@example.test');
    await memberPage.getByLabel('Password').fill('correct-horse-battery-staple');
    await memberPage.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(memberPage.locator('header').getByText('Roomie Rob', { exact: true })).toBeVisible();

    const groupRes = await owner.request.post('/api/groups', { data: { name: 'Shared Apt' } });
    expect(groupRes.status()).toBe(201);
    const { id: groupId } = await groupRes.json();
    const inviteRes = await owner.request.post(`/api/groups/${groupId}/invitations`, { data: {} });
    const token = new URLSearchParams(new URL((await inviteRes.json()).link).hash.slice(1)).get('invite');
    expect((await member.request.post('/api/invitations/accept', { data: { token } })).status()).toBe(200);

    const meOwner = await (await owner.request.get('/api/me')).json();
    const meMember = await (await member.request.get('/api/me')).json();

    // Owner buys a $100 item split equally: owner fronts, Rob owes owner $50.
    const created = await owner.request.post(`/api/groups/${groupId}/proposals`, {
      data: { item: 'Couch', requirements: '', budgetCents: 11000, totalCents: 10000,
        productUrl: 'https://merchant.example/couch', participantIds: [meOwner.id, meMember.id] },
    });
    const proposalId = (await created.json()).id as string;
    const base = `/api/proposals/${proposalId}`;
    expect((await owner.request.post(`${base}/submit`, { data: { expectedVersion: 1 } })).status()).toBe(200);
    expect((await owner.request.put(`${base}/revision`, { data: {
      expectedVersion: 2, item: 'Couch', requirements: '', budgetCents: 11000, totalCents: 10000,
      productUrl: 'https://merchant.example/couch', participantIds: [meOwner.id, meMember.id],
      buyerId: meOwner.id, allocation: { mode: 'equal' },
    } })).status()).toBe(200);
    expect((await owner.request.post(`${base}/approve`, { data: { expectedVersion: 3 } })).status()).toBe(200);
    expect((await member.request.post(`${base}/approve`, { data: { expectedVersion: 3 } })).status()).toBe(200);
    expect((await owner.request.post(`${base}/checkout/open`, { data: { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID() } })).status()).toBe(200);
    expect((await owner.request.post(`${base}/checkout/confirm`, { data: {
      expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID(), finalTotalCents: 10000,
      receiptReference: 'REF', merchant: 'Furniture Co', purchasedOn: '2027-03-15',
    } })).status()).toBe(201);

    // Owner opens the group view: redundant right sidebar is removed and sections live in tabs.
    await ownerPage.goto('/groups');
    await expect(ownerPage.getByRole('complementary', { name: 'Group summary' })).toHaveCount(0);
    const tabs = ownerPage.getByRole('tablist', { name: 'Group sections' });
    await expect(tabs).toBeVisible();

    await tabs.getByRole('tab', { name: 'Balances' }).click();
    const overview = ownerPage.getByRole('region', { name: 'Spending overview' });
    await expect(overview.getByRole('heading', { name: 'Spending overview', exact: true })).toBeVisible();
    const spendingBadge = overview.getByRole('button', { name: 'Unverified' });
    await spendingBadge.click();
    const spendingTip = overview.getByRole('tooltip');
    await expect(spendingTip).toBeVisible();
    const spendingTipBox = await spendingTip.boundingBox();
    expect(spendingTipBox).not.toBeNull();
    expect(spendingTipBox!.x, 'tooltip left edge stays on-screen').toBeGreaterThanOrEqual(0);
    expect(spendingTipBox!.x + spendingTipBox!.width, 'tooltip right edge stays on-screen').toBeLessThanOrEqual(390);
    await ownerPage.keyboard.press('Escape');
    await expect(spendingTip).toBeHidden();
    const totalSpent = overview.locator('.stats-metric', { hasText: 'Total spent' });
    await expect(totalSpent.getByText('$100.00')).toBeVisible();
    const ownShare = overview.locator('.stats-metric', { hasText: 'Your share' });
    await expect(ownShare.getByText('$50.00')).toBeVisible();
    const netPanel = ownerPage.getByRole('region', { name: 'Net balances', exact: true });
    await expect(netPanel).toBeVisible();

    // Bilateral member balance drilldown lives in Net balances on the Balances tab and is keyboard-operable.
    const detailsToggle = netPanel.getByRole('button', { name: /Balance with Roomie Rob/ });
    await detailsToggle.scrollIntoViewIfNeeded();
    await detailsToggle.focus();
    await expect(detailsToggle).toBeFocused();
    await ownerPage.keyboard.press('Enter');
    const detail = netPanel.getByRole('group', { name: 'Balance with Roomie Rob' });
    await expect(detail.getByText('Roomie Rob owes you $50.00 net')).toBeVisible();
    await expect(detail.getByText('They owe you')).toBeVisible();

    await tabs.getByRole('tab', { name: 'Recurring' }).click();
    await expect(ownerPage.getByRole('region', { name: 'Recurring costs', exact: true })).toBeVisible();

    await tabs.getByRole('tab', { name: 'Settings' }).click();
    await expect(ownerPage.getByRole('region', { name: 'Group settings', exact: true })).toBeVisible();

    await tabs.getByRole('tab', { name: 'Purchases' }).click();
    await ownerPage.getByRole('button', { name: 'Couch', exact: true }).click();
    await expect(ownerPage.getByRole('heading', { name: 'Couch', exact: true })).toBeFocused();
    await expect(tabs).toBeHidden();
    await ownerPage.getByRole('button', { name: 'Proposals', exact: true }).click();
    await expect(tabs).toBeVisible();
    await expect(ownerPage.getByRole('button', { name: 'Couch', exact: true })).toBeFocused();

    // No horizontal overflow on a 390px mobile viewport.
    const overflow = await ownerPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
  } finally {
    await Promise.all([owner.close(), member.close()]);
  }
});
