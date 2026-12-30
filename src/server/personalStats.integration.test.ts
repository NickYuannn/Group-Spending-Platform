import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { resolveStatsDateRange, type PersonalStatsResponse } from '../shared/personalStats.js';
import { derivePendingAndDisputedCents } from '../shared/settlement.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for personal stats integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const origin = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL: origin, secret: 'personal-stats-fixture-not-a-production-secret' }), origin, pool);
const endpoint = '/api/account/personal-stats';

afterAll(async () => {
  await app.close();
  await pool.end();
});

async function signup(index: number, label: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    headers: { origin },
    remoteAddress: `198.51.101.${index}`,
    payload: {
      name: label,
      email: `${randomUUID()}@example.test`,
      password: 'correct-horse-battery-staple',
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  const cookies = response.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find(value => value?.includes('session_token='));
  if (!cookie) throw new Error('No session cookie');
  return { id: response.json().user.id as string, headers: { origin, cookie: cookie.split(';')[0] } };
}

it('validates date range resolution and shared pending/disputed reimbursement math', () => {
  expect(resolveStatsDateRange({}, '2026-12-29')).toEqual({ period: 'all', from: null, to: null });
  expect(resolveStatsDateRange({ period: 'last_30_days' }, '2026-12-29')).toEqual({
    period: 'last_30_days',
    from: '2026-11-30',
    to: '2026-12-29',
  });
  expect(resolveStatsDateRange({ period: 'this_year' }, '2026-12-29')).toEqual({
    period: 'this_year',
    from: '2026-01-01',
    to: '2026-12-31',
  });
  expect(resolveStatsDateRange({ from: '2026-10-01', to: '2026-10-31' }, '2026-12-29')).toEqual({
    period: 'custom',
    from: '2026-10-01',
    to: '2026-10-31',
  });

  // Duplicate unconfirmed reports cannot inflate selfReportedPendingCents past remaining owed.
  const duplicate = derivePendingAndDisputedCents(2500, [
    { eventType: 'reported', direction: 'memo', amountCents: 2500, note: null, createdAt: '2026-10-10T00:00:00.000Z' },
    { eventType: 'reported', direction: 'memo', amountCents: 2500, note: null, createdAt: '2026-10-11T00:00:00.000Z' },
  ]);
  expect(duplicate.confirmedRemainingCents).toBe(2500);
  expect(duplicate.selfReportedPendingCents).toBe(2500);
  expect(duplicate.disputedCents).toBe(0);

  // Partial confirm + disputed remaining report with omitted dispute amount.
  const disputed = derivePendingAndDisputedCents(2500, [
    { eventType: 'reported', direction: 'memo', amountCents: 1000, note: null, createdAt: '2026-10-10T00:00:00.000Z' },
    { eventType: 'confirmed', direction: 'credit', amountCents: 1000, note: null, createdAt: '2026-10-11T00:00:00.000Z' },
    { eventType: 'reported', direction: 'memo', amountCents: 1500, note: null, createdAt: '2026-10-12T00:00:00.000Z' },
    { eventType: 'disputed', direction: 'memo', amountCents: 0, note: 'Not received', createdAt: '2026-10-13T00:00:00.000Z' },
  ]);
  expect(disputed.confirmedRemainingCents).toBe(1500);
  expect(disputed.selfReportedPendingCents).toBe(0);
  expect(disputed.disputedCents).toBe(1500);

  // Full confirm followed by manual refund reopens confirmedRemainingCents without double-counting.
  const refunded = derivePendingAndDisputedCents(2500, [
    { eventType: 'reported', direction: 'memo', amountCents: 2500, note: null, createdAt: '2026-10-10T00:00:00.000Z' },
    { eventType: 'confirmed', direction: 'credit', amountCents: 2500, note: null, createdAt: '2026-10-11T00:00:00.000Z' },
    { eventType: 'refunded', direction: 'debit', amountCents: 1000, note: 'Partial return', createdAt: '2026-10-12T00:00:00.000Z' },
  ]);
  expect(refunded.confirmedRemainingCents).toBe(1000);
  expect(refunded.selfReportedPendingCents).toBe(0);
  expect(refunded.disputedCents).toBe(0);

  // Confirm partial -> report $5 -> dispute $5 -> refund $10: disputedCents must stay $5, not jump to $25!
  const disputedThenRefunded = derivePendingAndDisputedCents(2500, [
    { eventType: 'reported', direction: 'memo', amountCents: 1000, note: null, createdAt: '2026-10-10T00:00:00.000Z' },
    { eventType: 'confirmed', direction: 'credit', amountCents: 1000, note: null, createdAt: '2026-10-11T00:00:00.000Z' },
    { eventType: 'reported', direction: 'memo', amountCents: 500, note: null, createdAt: '2026-10-12T00:00:00.000Z' },
    { eventType: 'disputed', direction: 'memo', amountCents: 500, note: 'Missing transfer', createdAt: '2026-10-13T00:00:00.000Z' },
    { eventType: 'refunded', direction: 'debit', amountCents: 1000, note: 'Refunded prior payment', createdAt: '2026-10-14T00:00:00.000Z' },
  ]);
  expect(disputedThenRefunded.confirmedRemainingCents).toBe(2500);
  expect(disputedThenRefunded.selfReportedPendingCents).toBe(0);
  expect(disputedThenRefunded.disputedCents).toBe(500);
});

it('computes spending, reimbursements, mode isolation, date filtering, and former-member privacy accurately', async () => {
  const [alice, bob, carol, dave, outsider] = await Promise.all([
    signup(10, 'Alice'),
    signup(11, 'Bob'),
    signup(12, 'Carol'),
    signup(13, 'Dave'),
    signup(14, 'Outsider'),
  ]);

  // Auth & validation checks
  expect((await app.inject({ url: endpoint })).statusCode).toBe(401);
  expect((await app.inject({ url: `${endpoint}?mode=invalid`, headers: alice.headers })).statusCode).toBe(400);
  expect((await app.inject({ url: `${endpoint}?from=2026-11-10&to=2026-11-01`, headers: alice.headers })).statusCode).toBe(400);
  expect((await app.inject({ url: `${endpoint}?period=custom`, headers: alice.headers })).statusCode).toBe(400);
  expect((await app.inject({ url: `${endpoint}?period=this_year&from=2026-01-01`, headers: alice.headers })).statusCode).toBe(400);
  expect((await app.inject({ url: `${endpoint}?unexpected=1`, headers: alice.headers })).statusCode).toBe(400);

  // Empty state for outsider
  const emptyRes = await app.inject({ url: endpoint, headers: outsider.headers });
  expect(emptyRes.statusCode).toBe(200);
  expect(emptyRes.headers['cache-control']).toBe('private, no-store');
  expect(emptyRes.json<PersonalStatsResponse>()).toMatchObject({
    mode: 'reported',
    period: 'all',
    currency: 'USD',
    bankVerified: false,
    isSimulated: false,
    personalSpendingCents: 0,
    purchaseCount: 0,
    receiptCount: 0,
    averageContributionCents: null,
    buyerOrPayerCount: 0,
    fullGroupValueCents: 0,
    frontedTotalCents: 0,
    monthlyTrends: [],
    byGroup: [],
    byCategory: [],
    reimbursements: {
      youOwe: { confirmedRemainingCents: 0, selfReportedPendingCents: 0, disputedCents: 0, pendingCommitmentsCents: 0 },
      owedToYou: { confirmedRemainingCents: 0, selfReportedPendingCents: 0, disputedCents: 0 },
    },
  });

  const groupRes = await app.inject({
    method: 'POST',
    url: '/api/groups',
    headers: alice.headers,
    payload: { name: 'Apartment 4B' },
  });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  await pool.query(
    'INSERT INTO membership ("groupId", "userId") VALUES ($1, $2), ($1, $3), ($1, $4)',
    [groupId, bob.id, carol.id, dave.id],
  );

  // Helper to run proposal lifecycle
  async function createAndApprove(opts: {
    item: string;
    totalCents: number;
    participants: typeof alice[];
    buyer: typeof alice;
    productUrl?: string;
  }) {
    const productUrl = opts.productUrl ?? 'https://merchant.example/item';
    const created = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: opts.buyer.headers,
      payload: {
        item: opts.item,
        requirements: 'private requirement text',
        budgetCents: opts.totalCents + 2000,
        totalCents: opts.totalCents,
        productUrl,
        participantIds: opts.participants.map(p => p.id),
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const base = `/api/proposals/${id}`;
    expect((await app.inject({ method: 'POST', url: `${base}/submit`, headers: opts.buyer.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'PUT',
      url: `${base}/revision`,
      headers: opts.buyer.headers,
      payload: {
        expectedVersion: 2,
        item: opts.item,
        requirements: 'private requirement text',
        budgetCents: opts.totalCents + 2000,
        totalCents: opts.totalCents,
        productUrl,
        participantIds: opts.participants.map(p => p.id),
        buyerId: opts.buyer.id,
        allocation: { mode: 'equal' },
      },
    })).statusCode).toBe(200);
    for (const member of opts.participants) {
      const appRes = await app.inject({ method: 'POST', url: `${base}/approve`, headers: member.headers, payload: { expectedVersion: 3 } });
      expect(appRes.statusCode, appRes.body).toBe(200);
    }
    return { id, base, version: 3 };
  }

  // 1) 4-person $100 pilot purchase ($25 each, Alice buyer) dated 2026-10-15
  const microwave = await createAndApprove({
    item: 'Microwave',
    totalCents: 10000,
    participants: [alice, bob, carol, dave],
    buyer: alice,
  });
  expect((await app.inject({
    method: 'POST',
    url: `${microwave.base}/checkout/open`,
    headers: alice.headers,
    payload: { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID() },
  })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST',
    url: `${microwave.base}/checkout/confirm`,
    headers: alice.headers,
    payload: {
      expectedVersion: 3,
      mode: 'pilot',
      idempotencyKey: randomUUID(),
      finalTotalCents: 10000,
      receiptReference: 'SECRET-ORDER-123',
      merchant: 'Appliance Store',
      purchasedOn: '2026-10-15',
    },
  })).statusCode).toBe(201);

  const settlementRes = await app.inject({ url: `${microwave.base}/settlement`, headers: alice.headers });
  expect(settlementRes.statusCode, settlementRes.body).toBe(200);
  const pidByUser = new Map<string, string>(
    (settlementRes.json().obligations as { participantId: string; userId: string }[]).map(o => [o.userId, o.participantId]),
  );

  // Bob reports $25, Alice confirms $25, then Alice manually refunds $10 (leaving $10 owed).
  expect((await app.inject({
    method: 'POST',
    url: `${microwave.base}/settlement/report`,
    headers: bob.headers,
    payload: { expectedVersion: 3, amountCents: 2500, method: 'venmo', note: 'SECRET-NOTE-BOB', reference: 'SECRET-REF-BOB', idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);
  expect((await app.inject({
    method: 'POST',
    url: `${microwave.base}/settlement/confirm`,
    headers: alice.headers,
    payload: { expectedVersion: 3, payerParticipantId: pidByUser.get(bob.id), confirmedAmountCents: 2500, idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);
  expect((await app.inject({
    method: 'POST',
    url: `${microwave.base}/settlement/refund`,
    headers: alice.headers,
    payload: { expectedVersion: 3, payerParticipantId: pidByUser.get(bob.id), amountCents: 1000, note: 'SECRET-REFUND-NOTE', idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);

  // Carol submits partial $10 + duplicate $25 unconfirmed report -> capped at $25 owed!
  expect((await app.inject({
    method: 'POST',
    url: `${microwave.base}/settlement/report`,
    headers: carol.headers,
    payload: { expectedVersion: 3, amountCents: 1000, method: 'cash', idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);
  expect((await app.inject({
    method: 'POST',
    url: `${microwave.base}/settlement/report`,
    headers: carol.headers,
    payload: { expectedVersion: 3, amountCents: 2500, method: 'cash', idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);

  // Dave reports $15, Alice disputes it (omitting amountCents so it disputes the $15 report).
  expect((await app.inject({
    method: 'POST',
    url: `${microwave.base}/settlement/report`,
    headers: dave.headers,
    payload: { expectedVersion: 3, amountCents: 1500, method: 'zelle', idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);
  expect((await app.inject({
    method: 'POST',
    url: `${microwave.base}/settlement/dispute`,
    headers: alice.headers,
    payload: { expectedVersion: 3, payerParticipantId: pidByUser.get(dave.id), note: 'SECRET-DISPUTE', idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);

  // 2) Finalized restaurant receipt dated 2026-11-20 with uneven cent rounding ($10.00 split 3 ways = 334/333/333, payer Bob).
  const rcptRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/receipt-expenses`,
    headers: bob.headers,
    payload: {
      merchant: 'Corner Bistro',
      purchasedOn: '2026-11-20',
      currency: 'USD',
      payerId: bob.id,
      participantIds: [alice.id, bob.id, carol.id],
      items: [{ description: 'Shared pizza', quantity: 1, unitCents: 900, lineCents: 900, discountCents: 0 }],
      discountCents: 0,
      taxCents: 100,
      feeCents: 0,
      tipCents: 0,
      totalCents: 1000,
    },
  });
  expect(rcptRes.statusCode, rcptRes.body).toBe(201);
  const rcptId = rcptRes.json().id as string;
  const rcptBase = `/api/receipt-expenses/${rcptId}`;
  const claimId = randomUUID();
  expect((await app.inject({
    method: 'POST',
    url: `${rcptBase}/claims`,
    headers: bob.headers,
    payload: { action: 'claim', expectedVersion: 1, claimId, lineIndex: 0, quantity: 1, shareWith: [alice.id, carol.id] },
  })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST',
    url: `${rcptBase}/claims`,
    headers: alice.headers,
    payload: { action: 'accept', expectedVersion: 2, claimId },
  })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST',
    url: `${rcptBase}/claims`,
    headers: carol.headers,
    payload: { action: 'accept', expectedVersion: 3, claimId },
  })).statusCode).toBe(200);
  const preview = await app.inject({
    method: 'POST',
    url: `${rcptBase}/split-preview`,
    headers: bob.headers,
    payload: { expectedVersion: 4 },
  });
  expect(preview.statusCode, preview.body).toBe(200);
  const splitKey = preview.json().splitKey as string;
  const allocations = preview.json().split.participants as { userId: string; totalCents: number }[];
  const aliceRcptShare = allocations.find(a => a.userId === alice.id)!.totalCents;
  const bobRcptShare = allocations.find(a => a.userId === bob.id)!.totalCents;
  const carolRcptShare = allocations.find(a => a.userId === carol.id)!.totalCents;
  expect(aliceRcptShare + bobRcptShare + carolRcptShare).toBe(1000);
  expect(new Set([aliceRcptShare, bobRcptShare, carolRcptShare]).size).toBe(2); // uneven rounding!

  for (const member of [alice, bob, carol]) {
    expect((await app.inject({
      method: 'POST',
      url: `${rcptBase}/confirm`,
      headers: member.headers,
      payload: { expectedVersion: 4, splitKey, acceptPayerRole: member.id === bob.id },
    })).statusCode).toBe(200);
  }

  // 3) Mixed excluded states: draft, negotiating, cancelled, expired, refunded, unconfirmed revised receipt, cancelled receipt.
  const excludedIds: string[] = [];
  for (const status of ['CANCELLED', 'EXPIRED', 'REFUNDED']) {
    const pRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: alice.headers,
      payload: {
        item: `Excluded ${status}`,
        requirements: '',
        budgetCents: 5000,
        totalCents: 4000,
        productUrl: 'https://merchant.example/excluded',
        participantIds: [alice.id, bob.id],
      },
    });
    const pid = pRes.json().id as string;
    excludedIds.push(pid);
    await pool.query('UPDATE proposal SET status = $2 WHERE id = $1', [pid, status]);
  }
  // Draft proposal (never approved)
  await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/proposals`,
    headers: alice.headers,
    payload: {
      item: 'Draft item',
      requirements: '',
      budgetCents: 5000,
      totalCents: 4000,
      productUrl: 'https://merchant.example/draft',
      participantIds: [alice.id, bob.id],
    },
  });
  // Unconfirmed corrected receipt (v2 has no confirmations -> excluded from spending!)
  const revisedRcpt = (await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/receipt-expenses`,
    headers: alice.headers,
    payload: {
      merchant: 'Unconfirmed Cafe',
      purchasedOn: '2026-11-22',
      currency: 'USD',
      payerId: alice.id,
      participantIds: [alice.id, bob.id],
      items: [{ description: 'Coffee', quantity: 1, unitCents: 600, lineCents: 600, discountCents: 0 }],
      discountCents: 0,
      taxCents: 0,
      feeCents: 0,
      tipCents: 0,
      totalCents: 600,
    },
  })).json().id as string;
  expect((await app.inject({
    method: 'PUT',
    url: `/api/receipt-expenses/${revisedRcpt}/revision`,
    headers: alice.headers,
    payload: {
      expectedVersion: 1,
      receipt: {
        merchant: 'Unconfirmed Cafe Corrected',
        purchasedOn: '2026-11-22',
        currency: 'USD',
        payerId: alice.id,
        participantIds: [alice.id, bob.id],
        items: [{ description: 'Coffee', quantity: 1, unitCents: 700, lineCents: 700, discountCents: 0 }],
        discountCents: 0,
        taxCents: 0,
        feeCents: 0,
        tipCents: 0,
        totalCents: 700,
      },
    },
  })).statusCode).toBe(200);
  // Cancelled receipt
  const cancelledRcpt = (await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/receipt-expenses`,
    headers: alice.headers,
    payload: {
      merchant: 'Cancelled Bakery',
      purchasedOn: '2026-11-23',
      currency: 'USD',
      payerId: alice.id,
      participantIds: [alice.id, bob.id],
      items: [{ description: 'Bread', quantity: 1, unitCents: 500, lineCents: 500, discountCents: 0 }],
      discountCents: 0,
      taxCents: 0,
      feeCents: 0,
      tipCents: 0,
      totalCents: 500,
    },
  })).json().id as string;
  expect((await app.inject({
    method: 'POST',
    url: `/api/receipt-expenses/${cancelledRcpt}/cancel`,
    headers: alice.headers,
    payload: { expectedVersion: 1 },
  })).statusCode).toBe(200);

  // 4) Approved pilot commitment (NOT yet purchased -> pendingCommitmentsCents ONLY)
  await createAndApprove({
    item: 'Approved blender',
    totalCents: 6000,
    participants: [alice, bob],
    buyer: alice,
  });

  // Synthetic demo-merchant purchase record must never pollute reported spending or reimbursements.
  const demoProposal = await createAndApprove({
    item: 'Synthetic demo toaster',
    totalCents: 5000,
    participants: [alice, bob],
    buyer: alice,
    productUrl: 'https://northstar.example/toaster',
  });
  const demoV3 = await pool.query<{ id: string }>(
    'SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = 3',
    [demoProposal.id],
  );
  await pool.query(
    `INSERT INTO "purchase_record" (
       id, "proposalId", "versionId", mode, "buyerId", "idempotencyKey", "requestHash",
       "approvedTotalCents", "finalTotalCents", currency, "merchantUrl", "receiptReference",
       "isSimulated", "verifiedFunds", "recordedBy", "purchasedOn"
     )
     VALUES ($1, $2, $3, 'pilot', $4, $5, $6, 5000, 5000, 'USD', 'https://northstar.example/toaster', 'DEMO-REF', false, false, $4, '2026-11-10')`,
    [randomUUID(), demoProposal.id, demoV3.rows[0].id, alice.id, randomUUID(), 'demo-hash'],
  );
  await pool.query('UPDATE "proposal" SET status = $2, mode = $3 WHERE id = $1', [demoProposal.id, 'PURCHASE_REPORTED', 'pilot']);

  // 5) Sandbox proposals: settled ($40 split $20 each), purchased unsettled ($20 split $10 each), awaiting funding ($30 split $15 each)
  const sandboxSettled = await createAndApprove({
    item: 'Sandbox kettle',
    totalCents: 4000,
    participants: [alice, bob],
    buyer: alice,
  });
  expect((await app.inject({
    method: 'POST',
    url: `${sandboxSettled.base}/funding/start`,
    headers: alice.headers,
    payload: { expectedVersion: 3, idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);
  expect((await app.inject({
    method: 'POST',
    url: `${sandboxSettled.base}/funding/contributions`,
    headers: bob.headers,
    payload: { expectedVersion: 3, idempotencyKey: randomUUID(), outcome: 'succeeded' },
  })).statusCode).toBe(201);
  expect((await app.inject({
    method: 'POST',
    url: `${sandboxSettled.base}/checkout/confirm`,
    headers: alice.headers,
    payload: { expectedVersion: 3, mode: 'sandbox', idempotencyKey: randomUUID(), finalTotalCents: 4000, receiptReference: 'SBX-1' },
  })).statusCode).toBe(201);
  expect((await app.inject({
    method: 'POST',
    url: `${sandboxSettled.base}/settlement/sandbox`,
    headers: alice.headers,
    payload: { expectedVersion: 3, idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);

  const sandboxUnsettled = await createAndApprove({
    item: 'Sandbox mug',
    totalCents: 2000,
    participants: [alice, bob],
    buyer: alice,
  });
  expect((await app.inject({
    method: 'POST',
    url: `${sandboxUnsettled.base}/funding/start`,
    headers: alice.headers,
    payload: { expectedVersion: 3, idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);
  expect((await app.inject({
    method: 'POST',
    url: `${sandboxUnsettled.base}/funding/contributions`,
    headers: bob.headers,
    payload: { expectedVersion: 3, idempotencyKey: randomUUID(), outcome: 'succeeded' },
  })).statusCode).toBe(201);
  expect((await app.inject({
    method: 'POST',
    url: `${sandboxUnsettled.base}/checkout/confirm`,
    headers: alice.headers,
    payload: { expectedVersion: 3, mode: 'sandbox', idempotencyKey: randomUUID(), finalTotalCents: 2000, receiptReference: 'SBX-2' },
  })).statusCode).toBe(201);

  const sandboxFunding = await createAndApprove({
    item: 'Sandbox mat',
    totalCents: 3000,
    participants: [alice, bob],
    buyer: alice,
  });
  expect((await app.inject({
    method: 'POST',
    url: `${sandboxFunding.base}/funding/start`,
    headers: alice.headers,
    payload: { expectedVersion: 3, idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);

  // Verify Alice REPORTED stats (strictly excludes sandbox, draft, cancelled, expired, refunded, unconfirmed receipt)
  const aliceReportedRes = await app.inject({ url: endpoint, headers: alice.headers });
  expect(aliceReportedRes.statusCode, aliceReportedRes.body).toBe(200);
  expect(aliceReportedRes.body).not.toMatch(/SECRET-ORDER-123|SECRET-NOTE-BOB|SECRET-REF-BOB|SECRET-REFUND-NOTE|SECRET-DISPUTE|private requirement text/);
  const aliceReported = aliceReportedRes.json<PersonalStatsResponse>();
  expect(aliceReported).toMatchObject({
    mode: 'reported',
    period: 'all',
    currency: 'USD',
    bankVerified: false,
    isSimulated: false,
    personalSpendingCents: 2500 + aliceRcptShare,
    purchaseCount: 1,
    receiptCount: 1,
    averageContributionCents: Math.round((2500 + aliceRcptShare) / 2),
    buyerOrPayerCount: 1,
    fullGroupValueCents: 11000,
    frontedTotalCents: 7500,
    byCategory: [{ category: 'Uncategorized', spendingCents: 2500 + aliceRcptShare, count: 2 }],
    byGroup: [{ groupId, groupName: 'Apartment 4B', spendingCents: 2500 + aliceRcptShare, count: 2 }],
    monthlyTrends: [
      { month: '2026-10', spendingCents: 2500, count: 1 },
      { month: '2026-11', spendingCents: aliceRcptShare, count: 1 },
    ],
    reimbursements: {
      youOwe: {
        confirmedRemainingCents: aliceRcptShare,
        selfReportedPendingCents: 0,
        disputedCents: 0,
        pendingCommitmentsCents: 3000,
      },
      owedToYou: {
        confirmedRemainingCents: 1000 + 2500 + 2500,
        selfReportedPendingCents: 2500,
        disputedCents: 1500,
      },
    },
  });

  // Verify Alice SANDBOX stats (strictly isolated from reported!)
  const aliceSandbox = (await app.inject({ url: `${endpoint}?mode=sandbox`, headers: alice.headers })).json<PersonalStatsResponse>();
  expect(aliceSandbox).toMatchObject({
    mode: 'sandbox',
    isSimulated: true,
    bankVerified: false,
    personalSpendingCents: 3000,
    purchaseCount: 2,
    receiptCount: 0,
    averageContributionCents: 1500,
    buyerOrPayerCount: 2,
    fullGroupValueCents: 6000,
    frontedTotalCents: 3000,
    reimbursements: {
      youOwe: {
        confirmedRemainingCents: 0,
        selfReportedPendingCents: 0,
        disputedCents: 0,
        pendingCommitmentsCents: 1500,
      },
      owedToYou: {
        confirmedRemainingCents: 1000,
        selfReportedPendingCents: 0,
        disputedCents: 0,
      },
    },
  });

  // Verify Bob, Carol, Dave cross-user reimbursement isolation
  const bobReported = (await app.inject({ url: endpoint, headers: bob.headers })).json<PersonalStatsResponse>();
  expect(bobReported.personalSpendingCents).toBe(2500 + bobRcptShare);
  expect(bobReported.frontedTotalCents).toBe(1000 - bobRcptShare);
  expect(bobReported.reimbursements.youOwe).toEqual({
    confirmedRemainingCents: 1000,
    selfReportedPendingCents: 0,
    disputedCents: 0,
    pendingCommitmentsCents: 3000,
  });
  expect(bobReported.reimbursements.owedToYou).toEqual({
    confirmedRemainingCents: aliceRcptShare + carolRcptShare,
    selfReportedPendingCents: 0,
    disputedCents: 0,
  });

  const carolReported = (await app.inject({ url: endpoint, headers: carol.headers })).json<PersonalStatsResponse>();
  expect(carolReported.reimbursements.youOwe).toEqual({
    confirmedRemainingCents: 2500 + carolRcptShare,
    selfReportedPendingCents: 2500,
    disputedCents: 0,
    pendingCommitmentsCents: 0,
  });

  const daveReported = (await app.inject({ url: endpoint, headers: dave.headers })).json<PersonalStatsResponse>();
  expect(daveReported.reimbursements.youOwe).toEqual({
    confirmedRemainingCents: 2500,
    selfReportedPendingCents: 0,
    disputedCents: 1500,
    pendingCommitmentsCents: 0,
  });
  expect(daveReported.reimbursements.owedToYou).toEqual({
    confirmedRemainingCents: 0,
    selfReportedPendingCents: 0,
    disputedCents: 0,
  });

  // Verify inclusive date boundaries slice spending without hiding open balances
  const octOnly = (await app.inject({
    url: `${endpoint}?from=2026-10-15&to=2026-10-15`,
    headers: alice.headers,
  })).json<PersonalStatsResponse>();
  expect(octOnly.period).toBe('custom');
  expect(octOnly.personalSpendingCents).toBe(2500);
  expect(octOnly.purchaseCount).toBe(1);
  expect(octOnly.receiptCount).toBe(0);
  expect(octOnly.fullGroupValueCents).toBe(10000);
  expect(octOnly.frontedTotalCents).toBe(7500);
  expect(octOnly.reimbursements.owedToYou.confirmedRemainingCents).toBe(6000);

  // Verify former-member group redaction (renamed group name and groupId NEVER leaked!)
  await pool.query('UPDATE "group" SET name = $1 WHERE id = $2', ['SecretRenamedGroup', groupId]);
  await pool.query('DELETE FROM membership WHERE "groupId" = $1 AND "userId" = $2', [groupId, dave.id]);
  const daveFormerRes = await app.inject({ url: endpoint, headers: dave.headers });
  expect(daveFormerRes.body).not.toContain('SecretRenamedGroup');
  expect(daveFormerRes.body).not.toContain(groupId);
  const daveFormer = daveFormerRes.json<PersonalStatsResponse>();
  expect(daveFormer.personalSpendingCents).toBe(2500);
  expect(daveFormer.byGroup).toEqual([{ groupId: null, groupName: 'Former group', spendingCents: 2500, count: 1 }]);
}, 30_000);
