import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for analytics integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(
  createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }),
  baseURL,
  pool,
);

async function signup(index: number) {
  const email = `analytics-${randomUUID()}@example.test`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `198.51.100.${(index % 200) + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `Analyst ${index}`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='))?.split(';')[0];
  if (!cookie) throw new Error('Missing session cookie');
  return { id, cookie, headers: { cookie, origin: baseURL } };
}

describe('pilot analytics API (#16)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('records app actions, deduplicates replays and isolates modes and groups', async () => {
    const owner = await signup(1);
    const participants = await Promise.all([signup(2), signup(3)]);
    const outsider = await signup(4);
    async function post(url: string, expected: number, actor: typeof owner, payload?: object) {
      const response = await app.inject({ method: 'POST', url, headers: actor.headers, payload });
      expect(response.statusCode, url).toBe(expected);
      return response.json();
    }
    const { id: groupId } = await post('/api/groups', 201, owner, { name: 'Analytics Group' });
    const invitations = await Promise.all(participants.map(async () => {
      const { link } = await post('/api/groups/' + groupId + '/invitations', 201, owner);
      return new URLSearchParams(new URL(link).hash.slice(1)).get('invite');
    }));
    await Promise.all(participants.map((participant, index) =>
      post('/api/invitations/accept', 200, participant, { token: invitations[index] }),
    ));

    const draft = {
      item: 'Kettle', budgetCents: 5000, requirements: '', productUrl: 'https://shop.example/k',
      totalCents: 4000, participantIds: [owner.id],
    };
    async function preparePurchase() {
      const { id } = await post('/api/groups/' + groupId + '/proposals', 201, owner, draft);
      const base = '/api/proposals/' + id;
      await post(base + '/submit', 200, owner, { expectedVersion: 1 });
      const revise = await app.inject({
        method: 'PUT', url: base + '/revision', headers: owner.headers,
        payload: { ...draft, allocation: { mode: 'equal' }, expectedVersion: 2, buyerId: owner.id },
      });
      expect(revise.statusCode).toBe(200);
      await post(base + '/approve', 200, owner, { expectedVersion: 3 });
      await post(base + '/approve', 200, owner, { expectedVersion: 3 });
      return base;
    }

    const pilot = await preparePurchase();
    const open = { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID() };
    await post(pilot + '/checkout/open', 200, owner, open);
    await post(pilot + '/checkout/open', 200, owner, open);
    await post(pilot + '/checkout/confirm', 201, owner, {
      ...open, idempotencyKey: randomUUID(), finalTotalCents: 4000, receiptReference: 'TEST-ONLY',
    });

    const sandbox = await preparePurchase();
    await post(sandbox + '/funding/start', 201, owner, { expectedVersion: 3, idempotencyKey: randomUUID() });
    await post(sandbox + '/checkout/open', 200, owner, { ...open, mode: 'sandbox', idempotencyKey: randomUUID() });
    await post(sandbox + '/checkout/confirm', 201, owner, {
      ...open, mode: 'sandbox', idempotencyKey: randomUUID(), finalTotalCents: 4000, receiptReference: 'TEST-SIM',
    });
    await post(sandbox + '/settlement/sandbox', 201, owner, {
      expectedVersion: 3, idempotencyKey: randomUUID(),
    });

    const createUrl = '/api/groups/' + groupId + '/proposals';
    await post(createUrl, 201, owner, { ...draft, item: 'Kept draft' });
    const submitted = await post(createUrl, 201, owner, { ...draft, item: 'Submitted, still negotiating' });
    await post('/api/proposals/' + submitted.id + '/submit', 200, owner, { expectedVersion: 1 });

    const receiptDraft = {
      merchant: 'Corner Cafe', purchasedOn: '2026-12-20', currency: 'USD', payerId: owner.id,
      participantIds: [owner.id, participants[0].id],
      items: [{ description: 'Shared appetizer', quantity: 1, unitCents: 1000, lineCents: 1000, discountCents: 0 }],
      discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0, totalCents: 1000,
    };
    const receiptCollection = '/api/groups/' + groupId + '/receipt-expenses';
    const receipt = await post(receiptCollection, 201, owner, receiptDraft);
    const receiptURL = '/api/receipt-expenses/' + receipt.id;
    const claim = await post(receiptURL + '/claims', 200, owner, {
      action: 'claim', expectedVersion: 1, claimId: randomUUID(), lineIndex: 0, quantity: 1, shareWith: [participants[0].id],
    });
    const revision = await post(receiptURL + '/claims', 200, participants[0], {
      action: 'accept', expectedVersion: 2, claimId: claim.revision.claims[0].id,
    });
    expect(revision.revision.version).toBe(3);
    const preview = await post(receiptURL + '/split-preview', 200, owner, { expectedVersion: 3 });
    await post(receiptURL + '/confirm', 200, owner, {
      expectedVersion: 3, splitKey: preview.splitKey, acceptPayerRole: true,
    });
    await post(receiptURL + '/confirm', 200, participants[0], {
      expectedVersion: 3, splitKey: preview.splitKey, acceptPayerRole: false,
    });
    const report = {
      action: 'report', expectedVersion: 3, amountCents: 500, method: 'cash', idempotencyKey: randomUUID(),
      reference: 'TEST-PRIVATE-REFERENCE',
    };
    const recorded = await post(receiptURL + '/reimbursements', 201, participants[0], report);
    expect(await post(receiptURL + '/reimbursements', 200, participants[0], report)).toEqual(recorded);
    const { rows: receiptEvents } = await pool.query(
      'SELECT "eventName", "eventKey" FROM analytics_event WHERE "receiptId" = $1 ORDER BY seq',
      [receipt.id],
    );
    expect(receiptEvents.map(event => event.eventName)).toEqual([
      'receipt_created', 'receipt_claims_completed', 'receipt_split_confirmed', 'receipt_reimbursement_reported',
    ]);
    expect(JSON.stringify(receiptEvents)).not.toMatch(/TEST-PRIVATE-REFERENCE|Corner Cafe|Shared appetizer/);
    expect(receiptEvents.every(event => !event.eventKey.includes(report.idempotencyKey))).toBe(true);
    await post(receiptCollection, 201, owner, {
      ...receiptDraft, participantIds: [owner.id], items: [{ ...receiptDraft.items[0], description: 'Second receipt' }],
    });

    const { id: legacyGroup } = await post('/api/groups', 201, owner, { name: 'Previously activated group' });
    await pool.query(
      'INSERT INTO "membership" ("groupId", "userId") SELECT $1, unnest($2::text[])',
      [legacyGroup, participants.map(person => person.id)],
    );

    const url = '/api/analytics/summary';
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST', url: '/api/analytics/events', headers: owner.headers,
      payload: { eventName: 'purchase_reported', email: 'test@example.test' },
    })).statusCode).toBe(404);
    const summary = await app.inject({ url, headers: owner.headers });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toMatchObject({
      groupsCreated: 2, groupsActivated: 2, proposalsCreated: 4, proposalsSubmitted: 3, proposalsApproved: 2,
      pilotCheckoutOpened: 1, pilotPurchasesReported: 1, sandboxCheckoutOpened: 1, sandboxSettled: 1,
      receiptExpensesCreated: 2, receiptClaimsCompleted: 1, receiptSplitsConfirmed: 1,
      receiptReimbursementsReported: 1, groupsWithReceiptRepeatUse: 1,
      metrics: {
        groupActivationRate: { numerator: 2, denominator: 2, rate: 1 },
        proposalApprovalRate: { numerator: 2, denominator: 3, rate: 2 / 3 },
        approvedToPilotPurchaseRate: { numerator: 1, denominator: 2, rate: 0.5 },
        repeatWithin30DaysRate: { numerator: 1, denominator: 1, rate: 1 },
        receiptRepeatUseRate: { numerator: 1, denominator: 1, rate: 1 },
      },
    });

    const outsiderSummary = await app.inject({ url, headers: outsider.headers });
    expect(outsiderSummary.json()).toMatchObject({ groupsActivated: 0, totalUniqueEvents: 0 });
  }, 25_000);
});
