import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser } from '@playwright/test';

async function register(browser: Browser, name: string, run: string, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Email').fill(`${run}-${name.toLowerCase()}@example.test`);
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  const response = page.waitForResponse(res => res.url().includes('/api/auth/sign-up/email'));
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  expect((await response).status(), `registration for ${name}`).toBe(200);
  await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
  return { context, page };
}

async function postJson(api: APIRequestContext, url: string, status: number, data: unknown) {
  const res = await api.post(url, { data });
  expect(res.status(), `POST ${url}`).toBe(status);
  return res.json();
}

async function putJson(api: APIRequestContext, url: string, status: number, data: unknown) {
  const res = await api.put(url, { data });
  expect(res.status(), `PUT ${url}`).toBe(status);
  return res.json();
}

test('purchase dashboard groups by action/status, filters, sorts, and avoids mobile/desktop overflow', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const aliceReg = await register(browser, 'Alice', run, { width: 390, height: 844 });
  const bobReg = await register(browser, 'Bob', run, { width: 1280, height: 800 });
  const alice = aliceReg.page;
  const bob = bobReg.page;
  try {
    const api = alice.request;
    const aliceMe = await (await api.get('/api/me')).json();
    const bobMe = await (await bob.request.get('/api/me')).json();
    const { id: groupId } = await postJson(api, '/api/groups', 201, { name: 'Dashboard Crew' });
    const { link } = await postJson(api, `/api/groups/${groupId}/invitations`, 201, {});
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get('invite');
    await postJson(bob.request, '/api/invitations/accept', 200, { token });

    const makeDraft = (item: string, budgetCents: number, totalCents: number | null) => ({
      item,
      budgetCents,
      requirements: 'Shared purchase',
      productUrl: 'https://merchant.example/' + item.toLowerCase().replaceAll(' ', '-'),
      totalCents,
      participantIds: [aliceMe.id, bobMe.id],
      allocation: totalCents === null ? undefined : { mode: 'equal' },
    });

    // 1. Draft item (needs_attention for Alice)
    await postJson(api, `/api/groups/${groupId}/proposals`, 201, makeDraft('Draft Blender', 12000, null));

    // 2. Negotiating item already approved by Alice (in_progress for Alice, needs_attention for Bob)
    const neg = await postJson(api, `/api/groups/${groupId}/proposals`, 201, makeDraft('Coffee Grinder', 10000, 8000));
    await postJson(api, `/api/proposals/${neg.id}/submit`, 200, { expectedVersion: 1 });
    await putJson(api, `/api/proposals/${neg.id}/revision`, 200, {
      ...makeDraft('Coffee Grinder', 10000, 8000),
      expectedVersion: 2,
      buyerId: bobMe.id,
    });
    await postJson(api, `/api/proposals/${neg.id}/approve`, 200, { expectedVersion: 3 });

    // 3. Approved pilot item where Bob is buyer (ready_to_purchase for Alice, needs_attention for Bob)
    const approved = await postJson(api, `/api/groups/${groupId}/proposals`, 201, makeDraft('Kettle', 9000, 6000));
    await postJson(api, `/api/proposals/${approved.id}/submit`, 200, { expectedVersion: 1 });
    await putJson(api, `/api/proposals/${approved.id}/revision`, 200, {
      ...makeDraft('Kettle', 9000, 6000),
      expectedVersion: 2,
      buyerId: bobMe.id,
    });
    await postJson(api, `/api/proposals/${approved.id}/approve`, 200, { expectedVersion: 3 });
    await postJson(bob.request, `/api/proposals/${approved.id}/approve`, 200, { expectedVersion: 3 });

    // 4. Pilot item with external reimbursement reported by Alice (purchased_unsettled for both, never completed!)
    const pilot = await postJson(api, `/api/groups/${groupId}/proposals`, 201, makeDraft('Toaster Oven', 15000, 10000));
    await postJson(api, `/api/proposals/${pilot.id}/submit`, 200, { expectedVersion: 1 });
    await putJson(api, `/api/proposals/${pilot.id}/revision`, 200, {
      ...makeDraft('Toaster Oven', 15000, 10000),
      expectedVersion: 2,
      buyerId: bobMe.id,
    });
    await postJson(api, `/api/proposals/${pilot.id}/approve`, 200, { expectedVersion: 3 });
    await postJson(bob.request, `/api/proposals/${pilot.id}/approve`, 200, { expectedVersion: 3 });
    await postJson(bob.request, `/api/proposals/${pilot.id}/checkout/open`, 200, {
      mode: 'pilot',
      expectedVersion: 3,
      idempotencyKey: `open-${run}`,
    });
    await postJson(bob.request, `/api/proposals/${pilot.id}/checkout/confirm`, 201, {
      mode: 'pilot',
      expectedVersion: 3,
      finalTotalCents: 10000,
      receiptReference: 'ORDER-PILOT-1',
      idempotencyKey: `confirm-${run}`,
    });
    await postJson(api, `/api/proposals/${pilot.id}/settlement/external`, 201, {
      expectedVersion: 3,
      amountCents: 5000,
      reference: 'VENMO-REF-1',
      idempotencyKey: `ext-${run}`,
    });

    // Verify enriched API payload fields and absence of sensitive fields (emails/tokens/payout handles)
    const listBody = await (await api.get(`/api/groups/${groupId}/proposals`)).json();
    const pilotRow = listBody.proposals.find((p: { id: string }) => p.id === pilot.id);
    expect(pilotRow).toMatchObject({
      mode: 'pilot',
      buyerId: bobMe.id,
      isBuyer: false,
      isParticipant: true,
      yourDecisionType: 'approve',
      approvedCount: 2,
      participantCount: 2,
      nonBuyerRequiredCents: 5000,
      externalReportedCents: 5000,
      yourExternalReportedCents: 5000,
      sandboxSettledCents: 0,
    });
    expect(typeof pilotRow.createdAt).toBe('string');
    const serialized = JSON.stringify(listBody);
    expect(serialized).not.toContain('@example.test');
    expect(serialized).not.toContain(token!);

    // Reload Alice (mobile 390x844) and inspect dashboard grouping
    await alice.reload();
    await alice.getByRole('link', { name: 'Groups', exact: true }).click();
    await alice.getByRole('button', { name: 'Dashboard Crew', exact: true }).click();

    await expect(alice.locator('[data-dashboard-section="needs_attention"]').getByRole('button', { name: 'Draft Blender', exact: true })).toBeVisible();
    await expect(alice.locator('[data-dashboard-section="in_progress"]').getByRole('button', { name: 'Coffee Grinder', exact: true })).toBeVisible();
    await expect(alice.locator('[data-dashboard-section="ready_to_purchase"]').getByRole('button', { name: 'Kettle', exact: true })).toBeVisible();
    await expect(alice.locator('[data-dashboard-section="ready_to_purchase"]')).toContainText('Approved (not funded)');
    await expect(alice.locator('[data-dashboard-section="purchased_unsettled"]').getByRole('button', { name: 'Toaster Oven', exact: true })).toBeVisible();
    await expect(alice.locator('[data-dashboard-section="purchased_unsettled"]')).toContainText('Self-reported (unverified)');
    await expect(alice.locator('[data-dashboard-section="completed"]')).toHaveCount(0);
    await expect(alice.locator('[data-dashboard-section="cancelled"]')).toHaveCount(0);

    // Filter pill narrows sections and Reset restores all
    const filterGroup = alice.getByRole('group', { name: 'Filter purchases' });
    await filterGroup.locator('[data-filter-id="ready_to_purchase"]').click();
    await expect(alice.locator('[data-dashboard-section="ready_to_purchase"]')).toBeVisible();
    await expect(alice.locator('[data-dashboard-section="needs_attention"]')).toHaveCount(0);
    await expect(alice.getByRole('button', { name: 'Reset', exact: true })).toBeVisible();
    await alice.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(alice.locator('[data-dashboard-section="needs_attention"]')).toBeVisible();

    // Sort select works and Reset clears it
    await alice.getByLabel('Sort').selectOption('price_desc');
    await expect(alice.getByRole('button', { name: 'Reset', exact: true })).toBeVisible();
    await alice.getByRole('button', { name: 'Reset', exact: true }).click();

    // Zero horizontal overflow at mobile 390x844
    const mobileOverflow = await alice.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(mobileOverflow, 'mobile purchase dashboard should not overflow horizontally').toBe(false);

    // Reload Bob (desktop 1280x800) and verify role-specific action precedence
    await bob.reload();
    await bob.getByRole('link', { name: 'Groups', exact: true }).click();
    await bob.getByRole('button', { name: 'Dashboard Crew', exact: true }).click();
    await expect(bob.locator('[data-dashboard-section="needs_attention"]').getByRole('button', { name: 'Coffee Grinder', exact: true })).toBeVisible();
    await expect(bob.locator('[data-dashboard-section="needs_attention"]').getByRole('button', { name: 'Kettle', exact: true })).toBeVisible();
    await expect(bob.locator('[data-dashboard-section="purchased_unsettled"]').getByRole('button', { name: 'Toaster Oven', exact: true })).toBeVisible();

    const desktopOverflow = await bob.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(desktopOverflow, 'desktop purchase dashboard should not overflow horizontally').toBe(false);
  } finally {
    await aliceReg.context.close();
    await bobReg.context.close();
  }
});
