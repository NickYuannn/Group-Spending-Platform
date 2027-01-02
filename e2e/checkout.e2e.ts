import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser } from '@playwright/test';

async function openSession(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Email').fill(randomUUID() + '@example.test');
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  const signup = page.waitForResponse(response => response.url().endsWith('/api/auth/sign-up/email'));
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  const response = await signup;
  expect(response.status()).toBe(200);
  const { user } = await response.json();
  await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
  return { context, page, id: user.id as string };
}

async function post(api: APIRequestContext, url: string, status: number, data?: object) {
  const response = await api.post(url, { data });
  expect(response.status(), url).toBe(status);
  return response.json();
}

test('completes pilot price reapproval and simulated settlement from the purchase UI', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const buyer = await openSession(browser, 'Buyer');
  const member = await openSession(browser, 'Member');
  const api = buyer.context.request;
  const memberApi = member.context.request;
  try {
    const { id: group } = await post(api, '/api/groups', 201, { name: 'M5 Roommates' });
    const { link } = await post(api, `/api/groups/${group}/invitations`, 201);
    await post(memberApi, '/api/invitations/accept', 200, { token: new URLSearchParams(new URL(link).hash.slice(1)).get('invite') });

    async function prepare(item: string) {
      const draft = {
        item, budgetCents: 12000, totalCents: 10000, requirements: '',
        productUrl: 'https://merchant.example/microwave', participantIds: [buyer.id, member.id],
      };
      const { id } = await post(api, `/api/groups/${group}/proposals`, 201, draft);
      const base = `/api/proposals/${id}`;
      await post(api, `${base}/submit`, 200, { expectedVersion: 1 });
      const revise = await api.put(`${base}/revision`, { data: { ...draft, allocation: { mode: 'equal' }, expectedVersion: 2, buyerId: buyer.id } });
      expect(revise.status()).toBe(200);
      await post(api, `${base}/approve`, 200, { expectedVersion: 3 });
      await post(memberApi, `${base}/approve`, 200, { expectedVersion: 3 });
      return base;
    }
    const pilot = await prepare('Pilot microwave');
    const sandbox = await prepare('Sandbox microwave');
    const buyerPage = buyer.page;
    const memberPage = member.page;
    const duplicateKeys: string[] = [];
    for (const page of [buyerPage, memberPage]) {
      page.on('console', message => {
        if (message.type() === 'error' && message.text().includes('Encountered two children with the same key')) {
          duplicateKeys.push(message.text());
        }
      });
      await page.goto('/groups');
      await page.getByRole('button', { name: 'M5 Roommates', exact: true }).click();
      await page.getByRole('button', { name: /^Pilot microwave/ }).click();
    }

    // Deliver the updated detail before the list to exercise a late post-write response.
    const listRoute = '**/api/groups/' + group + '/proposals';
    let releaseList = () => {};
    const listGate = new Promise<void>(resolve => { releaseList = resolve; });
    await buyerPage.route(listRoute, async route => {
      await listGate;
      await route.continue();
    });
    try {
      await buyerPage.getByRole('button', { name: 'Start pilot checkout (unverified funds)' }).click();
      await expect(buyerPage.getByRole('link', { name: 'Open merchant page manually' })).toHaveAttribute('href', 'https://merchant.example/microwave');
    } finally {
      releaseList();
    }
    await expect(buyerPage.getByRole('button', { name: 'Report real purchase (unverified)' })).toBeEnabled();
    await buyerPage.unroute(listRoute);
    await expect.soft(buyerPage.getByRole('button', { name: 'Revise proposal', exact: true })).toHaveCount(0);
    const checkoutRoute = '**' + pilot + '/checkout';
    const clickRoute = '**' + pilot + '/affiliate/click';
    const disclosure = 'We may earn a commission from this referral.';
    const mockAffiliateUrl = 'https://merchant.example/microwave?ref=mock-m5';
    await buyerPage.route(checkoutRoute, async route => {
      const response = await route.fetch();
      const checkout = await response.json();
      await route.fulfill({ response, json: { ...checkout, affiliateLink: { url: mockAffiliateUrl, disclosure } } });
    });
    await buyerPage.route(clickRoute, route => route.fulfill({ status: 201, json: { recorded: true } }));
    await buyer.context.route('https://merchant.example/**', route => route.fulfill({ status: 200, body: 'Mock merchant' }));
    await buyerPage.evaluate(() => window.dispatchEvent(new Event('focus')));
    const affiliateLink = buyerPage.getByRole('link', { name: 'Open merchant page manually' });
    await expect(affiliateLink).toHaveAttribute('href', mockAffiliateUrl);
    await expect(affiliateLink).toHaveAccessibleDescription(disclosure);
    await expect(buyerPage.getByText(disclosure, { exact: true })).toBeVisible();
    const clickRequest = buyerPage.waitForRequest(request => request.url().endsWith('/affiliate/click') && request.method() === 'POST');
    const popup = buyerPage.waitForEvent('popup');
    await affiliateLink.click();
    expect((await clickRequest).postDataJSON()).toMatchObject({ expectedVersion: 3 });
    await (await popup).close();
    await buyerPage.unroute(checkoutRoute);
    await buyerPage.unroute(clickRoute);
    await buyerPage.getByLabel('Final total ($)').fill('110.00');
    await buyerPage.getByLabel('Receipt / order reference').fill('SAMPLE-PILOT');
    await buyerPage.getByRole('button', { name: 'Report real purchase (unverified)' }).click();
    await buyerPage.getByRole('button', { name: 'Reopen proposal at $110.00' }).click();
    await expect(buyerPage.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Negotiating$/ })).toBeVisible();
    await memberPage.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.soft(memberPage.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Negotiating$/ })).toBeVisible();
    await buyerPage.getByRole('button', { name: 'Approve this version and buyer' }).click();
    await post(memberApi, `${pilot}/approve`, 200, { expectedVersion: 4 });
    await buyerPage.evaluate(() => window.dispatchEvent(new Event('focus')));
    await buyerPage.getByRole('button', { name: 'Start pilot checkout (unverified funds)' }).click();
    await buyerPage.getByLabel('Receipt / order reference').fill('SAMPLE-PILOT');
    await buyerPage.evaluate(() => {
      Object.defineProperty(navigator, 'share', { configurable: true, value: async (data: ShareData) => {
        document.body.dataset.sharedConfirmation = data.text;
      } });
    });
    await buyerPage.getByLabel('Actual merchant (optional)').fill('Example Appliances, ORDER-93, 123 Main St');
    await buyerPage.getByLabel('Purchase date (optional)').fill('2026-12-28');
    await buyerPage.getByRole('button', { name: 'Report real purchase (unverified)' }).click();
    await expect(buyerPage.getByText('SAMPLE-PILOT')).toBeVisible();
    const summary = buyerPage.getByRole('region', { name: 'Purchase summary' });
    await expect(summary.getByText('Purchase complete', { exact: true })).toBeVisible();
    await expect(summary).not.toContainText('All contributions settled');
    await summary.getByText('Manage private merchant evidence', { exact: true }).click();
    await summary.getByLabel('Redacted merchant evidence').setInputFiles({
      name: 'sample.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64'),
    });
    await summary.getByLabel('I removed sensitive details.').check();
    await summary.getByRole('button', { name: 'Upload evidence' }).click();
    await expect(summary.getByRole('link', { name: 'Download private merchant evidence (buyer-provided)' })).toBeVisible();
    await summary.getByRole('button', { name: 'Share confirmation' }).click();
    const preview = summary.getByLabel('Share preview');
    await expect(summary).toContainText('Example Appliances');
    await expect(preview).toHaveValue(/Recorded total: \$110\.00/);
    await expect(preview).not.toHaveValue(/Pilot microwave|SAMPLE-PILOT|ORDER-93|123 Main St|Example Appliances|Buyer\n/);
    await summary.getByRole('button', { name: 'Share', exact: true }).click();
    await expect(buyerPage.locator('body')).toHaveAttribute('data-shared-confirmation', await preview.inputValue());
    const printWindowReady = buyerPage.waitForEvent('popup');
    await summary.getByRole('button', { name: 'Print or save as PDF' }).click();
    const printWindow = await printWindowReady;
    await expect(printWindow.locator('pre')).toHaveText(await preview.inputValue());
    await printWindow.close();
    await buyerPage.getByRole('tab', { name: 'Details & manage' }).click();
    await buyerPage.getByText('Purchase activity', { exact: true }).click();
    await expect(buyerPage.getByRole('list', { name: 'Purchase activity, newest first' })).toContainText('Purchase reported');
    await buyerPage.getByRole('tab', { name: 'Overview' }).click();
    await memberPage.evaluate(() => window.dispatchEvent(new Event('focus')));
    await memberPage.getByLabel('External reimbursement amount ($)').fill('55.00');
    await memberPage.getByLabel('External payment reference').fill('SAMPLE-PAYMENT');
    await memberPage.getByRole('button', { name: 'Report external reimbursement (unverified)' }).click();
    await expect(memberPage.getByRole('list', { name: 'Settlement history' }))
      .toContainText('Self-reported (UNVERIFIED) · SAMPLE-PAYMENT');

    const overview = await (await api.get(pilot + '/settlement')).json();
    const payerParticipantId = overview.obligations[0].participantId;
    const settlementId = overview.settlements[0].id;
    await post(api, pilot + '/settlement/dispute', 201, {
      expectedVersion: 4, payerParticipantId, settlementId, note: 'Private dispute detail', idempotencyKey: randomUUID(),
    });
    await buyerPage.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(summary).toContainText('Disputed (not bank-verified)');
    await post(api, pilot + '/settlement/record', 201, {
      expectedVersion: 4, payerParticipantId, amountCents: 1200, method: 'cash', idempotencyKey: randomUUID(),
    });
    await buyerPage.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(summary).toContainText('Recipient-confirmed — partial');
    await expect(summary).not.toContainText('All contributions settled');

    await post(api, `${sandbox}/funding/start`, 201, { expectedVersion: 3, idempotencyKey: randomUUID() });
    await post(memberApi, `${sandbox}/funding/contributions`, 201, { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: randomUUID() });
    await buyerPage.getByRole('button', { name: 'Proposals', exact: true }).click();
    await buyerPage.getByRole('button', { name: /^Sandbox microwave/ }).click();
    await buyerPage.getByRole('button', { name: 'Open sandbox checkout (simulated)' }).click();
    await buyerPage.getByLabel('Receipt / order reference').fill('SAMPLE-SIM');
    await buyerPage.getByRole('button', { name: 'Record simulated purchase' }).click();
    await buyerPage.getByRole('button', { name: 'Simulate buyer reimbursement ($50.00)' }).click();
    await expect(buyerPage.getByRole('list', { name: 'Settlement history' }))
      .toContainText('Simulated reimbursement settled');
    await expect(buyerPage.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Settled in simulation$/ })).toBeVisible();
    await expect(buyerPage.getByRole('region', { name: 'Purchase summary' })).toContainText('All contributions settled');
    await expect.soft(buyerPage.getByRole('button', { name: 'Revise proposal', exact: true })).toHaveCount(0);
    const ledger = buyerPage.getByRole('button', { name: /View simulated ledger history/ });
    await expect(ledger).toBeVisible();
    await ledger.click();
    await expect(buyerPage.getByRole('list', { name: 'Simulated ledger history' })).toContainText('Simulated deposit succeeded');
    expect(await buyerPage.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    expect(duplicateKeys).toEqual([]);
  } finally {
    await Promise.all([buyer.context.close(), member.context.close()]);
  }
});

test('supports linkless proposal (Uber ride) through submit, approve, and manual pilot checkout', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const rider = await openSession(browser, 'Rider');
  const page = rider.page;
  try {
    const api = rider.context.request;
    const groupRes = await api.post('/api/groups', { data: { name: 'Airport Trip' } });
    expect(groupRes.status()).toBe(201);
    const group = await groupRes.json();

    const created = await api.post(`/api/groups/${group.id}/proposals`, {
      data: {
        item: 'Uber to airport',
        budgetCents: 6000,
        requirements: 'Leave at 6am',
        productUrl: null,
        totalCents: 4800,
        participantIds: [rider.id],
      },
    });
    expect(created.status()).toBe(201);
    const proposal = await created.json();
    const base = `/api/proposals/${proposal.id}`;
    expect((await api.post(`${base}/submit`, { data: { expectedVersion: 1 } })).status()).toBe(200);
    expect((await api.put(`${base}/revision`, {
      data: {
        expectedVersion: 2,
        item: 'Uber to airport',
        budgetCents: 6000,
        requirements: 'Leave at 6am',
        productUrl: null,
        totalCents: 4800,
        participantIds: [rider.id],
        buyerId: rider.id,
        allocation: { mode: 'equal' },
      },
    })).status()).toBe(200);
    expect((await api.post(`${base}/approve`, { data: { expectedVersion: 3 } })).status()).toBe(200);

    await page.goto('/groups');
    await page.getByRole('button', { name: /^Uber to airport/ }).click();
    await page.getByRole('button', { name: 'Start pilot checkout (unverified funds)' }).click();
    await expect(page.getByRole('link', { name: 'Open merchant page manually' })).toHaveCount(0);
    await page.getByLabel('Receipt / order reference').fill('UBER-TRIP-42');
    await page.getByRole('button', { name: 'Report real purchase (unverified)' }).click();
    await expect(page.getByRole('region', { name: 'Purchase summary' })).toContainText('Manual purchase');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally {
    await rider.context.close();
  }
});
