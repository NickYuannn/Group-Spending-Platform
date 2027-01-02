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
  const signup = await response;
  expect(signup.status(), `registration for ${name}`).toBe(200);
  const { user } = await signup.json();
  await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
  return { context, page, id: user.id as string };
}

test('group net balances show bilateral rent/internet offset suggestion, isolate modes, and fit mobile 390x844', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const alice = await register(browser, 'Alice', run);
  const bob = await register(browser, 'Bob', run);
  try {
    // Create group and add Bob via invitation link
    const groupRes = await alice.context.request.post('/api/groups', { data: { name: 'Apt 113' } });
    expect(groupRes.status()).toBe(201);
    const { id: groupId } = await groupRes.json();

    const inviteRes = await alice.context.request.post(`/api/groups/${groupId}/invitations`);
    expect(inviteRes.status()).toBe(201);
    const token = ((await inviteRes.json()).link as string).split('#invite=')[1];
    expect((await bob.context.request.post('/api/invitations/accept', { data: { token } })).status()).toBe(200);

    // 1) Rent proposal: $1,000 total ($500 each), Alice buyer -> Bob owes Alice $500
    const propRes = await alice.context.request.post(`/api/groups/${groupId}/proposals`, {
      data: {
        item: 'December Rent',
        requirements: '',
        budgetCents: 110000,
        totalCents: 100000,
        productUrl: 'https://merchant.example/rent',
        participantIds: [alice.id, bob.id],
      },
    });
    expect(propRes.status()).toBe(201);
    const { id: propId } = await propRes.json();
    expect((await alice.context.request.post(`/api/proposals/${propId}/submit`, { data: { expectedVersion: 1 } })).status()).toBe(200);
    expect((await alice.context.request.put(`/api/proposals/${propId}/revision`, {
      data: {
        expectedVersion: 2,
        item: 'December Rent',
        requirements: '',
        budgetCents: 110000,
        totalCents: 100000,
        productUrl: 'https://merchant.example/rent',
        participantIds: [alice.id, bob.id],
        buyerId: alice.id,
        allocation: { mode: 'equal' },
      },
    })).status()).toBe(200);
    expect((await alice.context.request.post(`/api/proposals/${propId}/approve`, { data: { expectedVersion: 3 } })).status()).toBe(200);
    expect((await bob.context.request.post(`/api/proposals/${propId}/approve`, { data: { expectedVersion: 3 } })).status()).toBe(200);
    expect((await alice.context.request.post(`/api/proposals/${propId}/checkout/open`, {
      data: { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID() },
    })).status()).toBe(200);
    expect((await alice.context.request.post(`/api/proposals/${propId}/checkout/confirm`, {
      data: {
        expectedVersion: 3,
        mode: 'pilot',
        idempotencyKey: randomUUID(),
        finalTotalCents: 100000,
        receiptReference: 'RENT-REF-113',
        merchant: 'Landlord LLC',
        purchasedOn: '2026-12-01',
      },
    })).status()).toBe(201);

    // 2) Internet receipt: $80 total ($40 each), Bob payer -> Alice owes Bob $40
    const rcptRes = await bob.context.request.post(`/api/groups/${groupId}/receipt-expenses`, {
      data: {
        merchant: 'Fiber Internet',
        purchasedOn: '2026-12-05',
        currency: 'USD',
        payerId: bob.id,
        participantIds: [alice.id, bob.id],
        items: [{ description: 'Internet plan', quantity: 1, unitCents: 8000, lineCents: 8000, discountCents: 0 }],
        discountCents: 0,
        taxCents: 0,
        feeCents: 0,
        tipCents: 0,
        totalCents: 8000,
      },
    });
    expect(rcptRes.status()).toBe(201);
    const { id: rcptId } = await rcptRes.json();
    const claimId = randomUUID();
    expect((await bob.context.request.post(`/api/receipt-expenses/${rcptId}/claims`, {
      data: { action: 'claim', expectedVersion: 1, claimId, lineIndex: 0, quantity: 1, shareWith: [alice.id] },
    })).status()).toBe(200);
    expect((await alice.context.request.post(`/api/receipt-expenses/${rcptId}/claims`, {
      data: { action: 'accept', expectedVersion: 2, claimId },
    })).status()).toBe(200);
    const previewRes = await bob.context.request.post(`/api/receipt-expenses/${rcptId}/split-preview`, {
      data: { expectedVersion: 3 },
    });
    expect(previewRes.status()).toBe(200);
    const splitKey = (await previewRes.json()).splitKey as string;
    expect((await bob.context.request.post(`/api/receipt-expenses/${rcptId}/confirm`, {
      data: { expectedVersion: 3, splitKey, acceptPayerRole: true },
    })).status()).toBe(200);
    expect((await alice.context.request.post(`/api/receipt-expenses/${rcptId}/confirm`, {
      data: { expectedVersion: 3, splitKey, acceptPayerRole: false },
    })).status()).toBe(200);

    // Open Groups view -> Balances tab as Alice on mobile 390x844
    await alice.page.goto('/groups');
    await alice.page.getByRole('tab', { name: 'Balances' }).click();
    const panel = alice.page.getByRole('region', { name: 'Net balances' });
    await expect(panel).toBeVisible();
    await expect(alice.page.getByRole('note').filter({ hasText: 'not bank-verified' }).first()).toBeVisible();
    await expect(panel).toContainText('settle individual items manually.');
    await expect(panel).toContainText('Suggestion only');
    await expect(panel).toContainText('$500.00');
    await expect(panel).toContainText('$40.00');
    await expect(panel).toContainText('$460.00 from Bob to Alice');
    await expect(panel).toContainText('Snapshot #');

    // Expand obligations provenance list
    await panel.getByText('Eligible obligations (2)').click();
    await expect(panel.getByRole('list', { name: 'Eligible obligations' })).toContainText('December Rent');
    await expect(panel.getByRole('list', { name: 'Eligible obligations' })).toContainText('Fiber Internet');

    const reportedOverflow = await alice.page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(reportedOverflow, 'mobile reported net balances view must not overflow horizontally').toBe(false);

    // Switch to Sandbox mode and confirm complete isolation
    await panel.getByRole('button', { name: 'Sandbox', exact: true }).click();
    await expect(panel).toContainText('Simulated');
    await expect(panel).toContainText('No open simulated sandbox balances in this group yet.');
    await expect(panel).not.toContainText('$460.00');

    const sandboxOverflow = await alice.page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(sandboxOverflow, 'mobile sandbox net balances view must not overflow horizontally').toBe(false);
  } finally {
    await Promise.all([alice.context.close(), bob.context.close()]);
  }
});
