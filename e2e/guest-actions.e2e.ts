import { expect, test } from '@playwright/test';

const randomEmail = () => `guest-act-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;

test('signed-out guest approves a mixed proposal on mobile and reports an external reimbursement', async ({ browser, baseURL }) => {
  // Better Auth limits sign-ups per IP per 10 seconds across serialized E2E specs (lesson #79).
  await new Promise(resolve => setTimeout(resolve, 11_000));

  const organizerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const organizer = await organizerContext.newPage();
  const guest = await guestContext.newPage();

  try {
    await organizer.goto(baseURL!);
    await organizer.getByRole('button', { name: 'Create an account' }).click();
    await organizer.getByLabel('Name').fill('Organizer One');
    await organizer.getByLabel('Email').fill(randomEmail());
    await organizer.getByLabel('Password').fill('correct-horse-battery-staple');
    await organizer.getByRole('button', { name: 'Create account' }).click();
    await expect(organizer.getByRole('button', { name: 'Account menu' })).toBeVisible();

    await organizer.getByRole('button', { name: 'New group', exact: true }).click();
    await organizer.getByLabel('Group name').fill('Dinner Crew');
    await organizer.getByRole('button', { name: 'Create group' }).click();
    await organizer.getByRole('button', { name: 'Dinner Crew', exact: true }).click();

    await organizer.getByRole('button', { name: 'New proposal' }).click();
    await organizer.getByLabel('Item', { exact: true }).fill('Portable Grill');
    await organizer.getByLabel('Budget ($)').fill('120.00');
    await organizer.getByLabel('Product link').fill('https://merchant.example/grill');
    await organizer.getByLabel('Estimated total ($)').fill('100.00');
    await organizer.getByRole('button', { name: 'Save', exact: true }).click();
    await organizer.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(organizer.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Negotiating$/ })).toBeVisible();

    // Designate buyer via API using organizer's cookie so we can focus E2E on guest flow cleanly.
    const propsRes = await organizer.request.get(`${baseURL}/api/groups`);
    const groupId = (await propsRes.json()).groups[0].id as string;
    const meRes = await organizer.request.get(`${baseURL}/api/me`);
    const ownerId = (await meRes.json()).id as string;
    const listRes = await organizer.request.get(`${baseURL}/api/groups/${groupId}/proposals`);
    const proposalId = (await listRes.json()).proposals[0].id as string;

    const revRes = await organizer.request.put(`${baseURL}/api/proposals/${proposalId}/revision`, {
      headers: { origin: baseURL! },
      data: {
        expectedVersion: 2,
        item: 'Portable Grill',
        budgetCents: 12000,
        requirements: 'Shared grill',
        productUrl: 'https://merchant.example/grill',
        totalCents: 10000,
        participantIds: [ownerId],
        buyerId: ownerId,
        allocation: { mode: 'equal' },
      },
    });
    expect(revRes.status()).toBe(200);

    // Organizer creates guest link and clicks "Include in split" in the UI to assign Taylor into v4 ($50 / $50).
    await organizer.reload();
    await organizer.getByRole('button', { name: 'Dinner Crew', exact: true }).click();
    await organizer.getByRole('button', { name: 'Portable Grill', exact: true }).click();
    await organizer.getByRole('tab', { name: 'Details & manage' }).click();
    await organizer.getByLabel('Guest name').fill('Taylor');
    await organizer.getByRole('button', { name: 'Create guest link' }).click();
    const guestLink = await organizer.getByLabel('Guest link for Taylor').inputValue();

    // Join before the organizer assigns the guest, matching an invite link already open in another browser.
    await guest.goto(guestLink);
    await guest.getByRole('button', { name: 'Join as guest' }).click();
    await expect(guest.getByRole('heading', { name: 'Portable Grill' })).toBeVisible();
    await expect(guest.getByText('You have not been assigned a share on version 3 yet. Ask the organizer to include you in the split.')).toBeVisible();

    await organizer.getByRole('button', { name: 'Include in split' }).click();
    await expect(organizer.getByText(/Included Taylor in version 4/)).toBeVisible();
    await organizer.getByRole('tab', { name: 'Overview' }).click();
    await expect(organizer.getByText('Taylor (Guest)', { exact: true })).toBeVisible();
    await expect(organizer.locator('.willingness-list').getByText('Taylor: $50.00')).toBeVisible();
    await expect(guest.getByText('You have not been assigned a share on version 3 yet. Ask the organizer to include you in the split.')).toHaveCount(0, { timeout: 10_000 });
    await expect(guest.getByText('Your share').locator('..')).toContainText('$50.00');

    // Also verify creating and removing an uncommitted guest completely removes them from the UI list.
    await organizer.getByRole('tab', { name: 'Details & manage' }).click();
    await organizer.getByLabel('Guest name').fill('Temporary Guest');
    await organizer.getByRole('button', { name: 'Create guest link' }).click();
    await expect(organizer.getByRole('button', { name: 'Remove Temporary Guest' })).toBeVisible();
    await organizer.getByRole('button', { name: 'Remove Temporary Guest' }).click();
    await organizer.getByRole('button', { name: 'Confirm remove' }).click();
    await expect(organizer.getByRole('list', { name: 'Guest participants' }).getByText('Temporary Guest')).toHaveCount(0);

    // The already-open guest link refreshes to version 4 and unlocks actions.
    await expect(guest.getByRole('button', { name: 'Approve version 4' })).toBeVisible();

    const overflow = await guest.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);

    await guest.getByLabel('Counteroffer ($)').fill('40.00');
    await guest.getByRole('button', { name: 'Offer my share' }).click();
    await expect(guest.getByText(/Counteroffer of \$40\.00 submitted\./)).toBeVisible();

    // Organizer accepts the guest's lower counteroffer -> v5 shows $10.00 Missing/Unallocated in the pie chart and banner.
    await organizer.reload();
    await organizer.getByRole('button', { name: 'Dinner Crew', exact: true }).click();
    await organizer.getByRole('button', { name: 'Portable Grill', exact: true }).click();
    await expect(organizer.getByRole('button', { name: 'Accept counteroffer ($40.00)', exact: true })).toBeVisible();
    await organizer.getByRole('button', { name: 'Accept counteroffer ($40.00)', exact: true }).click();
    await expect(organizer.getByText(/\$10\.00 unallocated/)).toBeVisible();
    const breakdown = organizer.getByRole('list', { name: 'Split breakdown' });
    await expect(breakdown.getByText('Unallocated')).toBeVisible();
    await expect(breakdown.getByText('Missing')).toBeVisible();
    await expect(breakdown.getByText('$10.00')).toBeVisible();

    // Organizer picks up the missing $10.00 -> v6 is fully allocated ($60 / $40).
    await organizer.getByRole('button', { name: 'Pick up remaining ($10.00)' }).click();
    await expect(organizer.getByText(/\$10\.00 unallocated/)).toHaveCount(0);

    // Guest refreshes to version 6 and approves at $40.00.
    await expect(guest.getByRole('button', { name: 'Approve version 6' })).toBeVisible({ timeout: 10_000 });
    await expect(guest.getByText('Your share').locator('..')).toContainText('$40.00');
    await guest.getByRole('button', { name: 'Approve version 6' }).click();
    await expect(guest.getByText(/Approved version 6\./)).toBeVisible();

    // Buyer also approves -> unanimously APPROVED -> opens pilot checkout & confirms purchase.
    expect((await organizer.request.post(`${baseURL}/api/proposals/${proposalId}/approve`, { headers: { origin: baseURL! }, data: { expectedVersion: 6 } })).status()).toBe(200);
    expect((await organizer.request.post(`${baseURL}/api/proposals/${proposalId}/checkout/open`, { headers: { origin: baseURL! }, data: { expectedVersion: 6, mode: 'pilot', idempotencyKey: `open-${Date.now()}` } })).status()).toBe(200);
    expect((await organizer.request.post(`${baseURL}/api/proposals/${proposalId}/checkout/confirm`, { headers: { origin: baseURL! }, data: { expectedVersion: 6, mode: 'pilot', finalTotalCents: 10000, receiptReference: 'E2E-GRILL', idempotencyKey: `conf-${Date.now()}` } })).status()).toBe(201);

    // Guest reloads (reopening after external payment) and reports $40.00 as self-reported (unverified).
    await guest.reload();
    await expect(guest.getByRole('heading', { name: 'Report external payment' })).toBeVisible();
    await guest.getByLabel('Payment reference').fill('Venmo memo #93');
    await guest.getByRole('button', { name: 'Report payment sent' }).click();
    await expect(guest.getByText(/Venmo memo #93/)).toBeVisible();
    await expect(guest.getByText(/Self-reported \(unverified\)/).first()).toBeVisible();
  } finally {
    await organizerContext.close();
    await guestContext.close();
  }
});
