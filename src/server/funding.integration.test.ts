import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for funding integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(
  createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }),
  baseURL,
  pool,
);

async function signup(index: number) {
  const email = `funding-${randomUUID()}@example.test`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `198.51.100.${(index % 200) + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `Funder ${index}`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='))?.split(';')[0];
  if (!cookie) throw new Error('Missing session cookie');
  return { id, cookie, headers: { cookie, origin: baseURL } };
}

async function createApprovedProposal(
  seed: number,
  shares: number[],
  buyerIndex = 0,
  includeExtraNonParticipant = false,
) {
  const count = shares.length + (includeExtraNonParticipant ? 1 : 0);
  const users = [];
  for (let i = 0; i < count; i++) users.push(await signup(seed * 10 + i));
  const outsider = await signup(seed * 10 + 9);
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: users[0].headers, payload: { name: 'Funding Group' } });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  for (const user of users.slice(1)) {
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, user.id]);
  }
  const participants = users.slice(0, shares.length);
  const totalCents = shares.reduce((sum, s) => sum + s, 0);
  const draft = {
    item: 'Microwave',
    budgetCents: totalCents + 2000,
    requirements: '',
    productUrl: 'https://merchant.example/microwave',
    totalCents,
    participantIds: participants.map(u => u.id),
    allocation: {
      mode: 'custom',
      shares: participants.map((u, i) => ({ userId: u.id, amountCents: shares[i] })),
    },
  };
  const created = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/proposals`, headers: participants[0].headers, payload: draft });
  expect(created.statusCode).toBe(201);
  const proposalId = created.json().id as string;
  const base = `/api/proposals/${proposalId}`;
  expect((await app.inject({ method: 'POST', url: `${base}/submit`, headers: participants[0].headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'PUT', url: `${base}/revision`, headers: participants[0].headers, payload: { ...draft, expectedVersion: 2, buyerId: participants[buyerIndex].id } })).statusCode).toBe(200);
  for (const p of participants) {
    const res = await app.inject({ method: 'POST', url: `${base}/approve`, headers: p.headers, payload: { expectedVersion: 3 } });
    expect(res.statusCode).toBe(200);
  }
  return { proposalId, groupId, base, participants, buyer: participants[buyerIndex], nonParticipant: includeExtraNonParticipant ? users[shares.length] : null, outsider, draft };
}

describe('funding eligibility, cancellation and expiry', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('enforces canonical 4-member prefunding, pending/failed exclusion, retries, revision lock, and server-side checkout gating', async () => {
    const { base, participants, buyer, nonParticipant, outsider, draft } = await createApprovedProposal(1, [3000, 1500, 3000, 2500], 0, true);
    const [, bob, carol, dana] = participants;

    // Access controls & invalid payloads
    expect((await app.inject({ method: 'GET', url: `${base}/funding` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `${base}/funding`, headers: outsider.headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: nonParticipant!.headers, payload: { expectedVersion: 3, idempotencyKey: `start-np-${randomUUID()}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: { cookie: buyer.cookie, origin: 'https://evil.invalid' }, payload: { expectedVersion: 3, idempotencyKey: `start-or-${randomUUID()}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `start-sp-${randomUUID()}`, isSimulated: false } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: buyer.headers, payload: { expectedVersion: 2, idempotencyKey: `start-st-${randomUUID()}` } })).statusCode).toBe(409);

    const startKey = `start-${randomUUID()}`;
    const started = await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: buyer.headers, payload: { expectedVersion: 3, idempotencyKey: startKey } });
    expect(started.statusCode).toBe(201);
    expect(started.headers['cache-control']).toBe('no-store');
    expect(started.json()).toMatchObject({ status: 'AWAITING_FUNDING', requiredCents: 7000, availableCents: 0, buyerShareCents: 3000, checkoutEligible: false, isSimulated: true, environment: 'sandbox' });

    // Idempotent replay of start (same actor -> 200; different actor -> 409)
    expect((await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: buyer.headers, payload: { expectedVersion: 3, idempotencyKey: startKey } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: bob.headers, payload: { expectedVersion: 3, idempotencyKey: startKey } })).statusCode).toBe(409);

    // Revision, approve, & decline locked once funding starts
    const rev = await app.inject({ method: 'PUT', url: `${base}/revision`, headers: buyer.headers, payload: { ...draft, expectedVersion: 3, buyerId: buyer.id } });
    expect(rev.statusCode).toBe(409);
    expect(rev.json().error).toMatch(/Cancel or refund simulated funding/i);
    expect((await app.inject({ method: 'POST', url: `${base}/approve`, headers: buyer.headers, payload: { expectedVersion: 3 } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `${base}/respond`, headers: bob.headers, payload: { expectedVersion: 3, type: 'decline' } })).statusCode).toBe(409);

    // Buyer cannot deposit
    expect((await app.inject({ method: 'POST', url: `${base}/funding/contributions`, headers: buyer.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `buy-${randomUUID()}` } })).statusCode).toBe(403);

    // Bob fails -> available remains 0, eligible remains false
    const failRes = await app.inject({ method: 'POST', url: `${base}/funding/contributions`, headers: bob.headers, payload: { expectedVersion: 3, outcome: 'failed', idempotencyKey: `bob-f-${randomUUID()}` } });
    expect(failRes.statusCode).toBe(201);
    expect(failRes.json()).toMatchObject({ availableCents: 0, checkoutEligible: false, status: 'AWAITING_FUNDING' });

    // Carol pending -> excluded from available
    const pendRes = await app.inject({ method: 'POST', url: `${base}/funding/contributions`, headers: carol.headers, payload: { expectedVersion: 3, outcome: 'pending', idempotencyKey: `carol-p-${randomUUID()}` } });
    expect(pendRes.statusCode).toBe(201);
    expect(pendRes.json()).toMatchObject({ availableCents: 0, pendingCents: 3000, checkoutEligible: false });
    const carolCid = pendRes.json().members.find((m: { userId: string }) => m.userId === carol.id).activeContributionId as string;

    // Another member cannot settle Carol's pending contribution
    expect((await app.inject({ method: 'POST', url: `${base}/funding/contributions/${carolCid}/settle-pending`, headers: bob.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `bad-st-${randomUUID()}` } })).statusCode).toBe(403);

    // Carol settles pending -> $30 available (replay -> 200; mismatched outcome or actor -> 409)
    const settleKey = `carol-s-${randomUUID()}`;
    const settled = await app.inject({ method: 'POST', url: `${base}/funding/contributions/${carolCid}/settle-pending`, headers: carol.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: settleKey } });
    expect(settled.statusCode).toBe(200);
    expect(settled.json()).toMatchObject({ availableCents: 3000, pendingCents: 0, checkoutEligible: false });
    expect((await app.inject({ method: 'POST', url: `${base}/funding/contributions/${carolCid}/settle-pending`, headers: carol.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: settleKey } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/contributions/${carolCid}/settle-pending`, headers: carol.headers, payload: { expectedVersion: 3, outcome: 'failed', idempotencyKey: settleKey } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/contributions/${carolCid}/settle-pending`, headers: bob.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: settleKey } })).statusCode).toBe(409);

    // Bob retries concurrently with same idempotency key -> only ONE deposit
    const bobKey = `bob-ok-${randomUUID()}`;
    const race = await Promise.all([1, 2, 3].map(() => app.inject({ method: 'POST', url: `${base}/funding/contributions`, headers: bob.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: bobKey } })));
    expect(race.map(r => r.statusCode).sort()).toEqual([200, 200, 201]);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/contributions`, headers: bob.headers, payload: { expectedVersion: 3, outcome: 'failed', idempotencyKey: bobKey } })).statusCode).toBe(409);

    const gateBefore = await app.inject({ method: 'GET', url: `${base}/checkout-eligibility`, headers: buyer.headers });
    expect(gateBefore.json()).toMatchObject({ eligible: false, availableCents: 4500, requiredCents: 7000 });

    // Dana funds $25 -> $70 -> READY_FOR_CHECKOUT
    const danaRes = await app.inject({ method: 'POST', url: `${base}/funding/contributions`, headers: dana.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `dana-ok-${randomUUID()}` } });
    expect(danaRes.statusCode).toBe(201);
    expect(danaRes.json()).toMatchObject({ status: 'READY_FOR_CHECKOUT', availableCents: 7000, requiredCents: 7000, checkoutEligible: true });

    const gateAfter = await app.inject({ method: 'GET', url: `${base}/checkout-eligibility`, headers: buyer.headers });
    expect(gateAfter.headers['cache-control']).toBe('no-store');
    expect(gateAfter.json()).toMatchObject({ eligible: true, availableCents: 7000, requiredCents: 7000 });
  }, 15_000);

  it('immediately marks READY_FOR_CHECKOUT when required prefunding is $0', async () => {
    const { base, buyer } = await createApprovedProposal(2, [5000, 0], 0);
    const started = await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `zero-${randomUUID()}` } });
    expect(started.statusCode).toBe(201);
    expect(started.json()).toMatchObject({ status: 'READY_FOR_CHECKOUT', requiredCents: 0, availableCents: 0, checkoutEligible: true });
  });

  it('serializes deposit and cancel races and supports delayed refunds (REFUND_PENDING -> REFUNDED)', async () => {
    const { base, participants, buyer } = await createApprovedProposal(3, [4000, 6000], 0);
    const member = participants[1];
    expect((await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `st3-${randomUUID()}` } })).statusCode).toBe(201);

    await Promise.all([
      app.inject({ method: 'POST', url: `${base}/funding/contributions`, headers: member.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `dep3-${randomUUID()}` } }),
      app.inject({ method: 'POST', url: `${base}/funding/cancel`, headers: buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `cnl3-${randomUUID()}` } }),
    ]);

    const afterRace = await app.inject({ method: 'GET', url: `${base}/funding`, headers: buyer.headers });
    expect(['CANCELLED', 'REFUNDED']).toContain(afterRace.json().status);
    expect(afterRace.json().availableCents).toBe(0);
    expect(afterRace.json().checkoutEligible).toBe(false);

    // Delayed refund lifecycle on a second proposal
    const f2 = await createApprovedProposal(4, [2000, 8000], 0);
    expect((await app.inject({ method: 'POST', url: `${f2.base}/funding/start`, headers: f2.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `st4-${randomUUID()}` } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `${f2.base}/funding/contributions`, headers: f2.participants[1].headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `dep4-${randomUUID()}` } })).statusCode).toBe(201);
    const readGroupBalances = async () => {
      const response = await app.inject({ url: `/api/groups/${f2.groupId}/deletion-status`, headers: f2.buyer.headers });
      expect(response.statusCode).toBe(200);
      return response.json().counts;
    };
    expect(await readGroupBalances()).toMatchObject({ outstandingCents: 0, sandboxAvailableCents: 8000,
      sandboxRemainingCents: 0, sandboxPendingRefundCents: 0 });
    const cnlDelayed = await app.inject({ method: 'POST', url: `${f2.base}/funding/cancel`, headers: f2.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `cnl4-${randomUUID()}`, simulateDelayedRefund: true } });
    expect(cnlDelayed.statusCode).toBe(200);
    expect(cnlDelayed.json()).toMatchObject({ status: 'REFUND_PENDING', checkoutEligible: false });
    expect(await readGroupBalances()).toMatchObject({ outstandingCents: 0, sandboxAvailableCents: 0,
      sandboxRemainingCents: 0, sandboxPendingRefundCents: 8000 });

    const done = await app.inject({ method: 'POST', url: `${f2.base}/funding/refunds/complete`, headers: f2.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `rf4-${randomUUID()}` } });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ status: 'REFUNDED', availableCents: 0, refundedCents: 8000, checkoutEligible: false });
    // Duplicate complete-refunds and duplicate cancel do not create extra refund entries
    const doneAgain = await app.inject({ method: 'POST', url: `${f2.base}/funding/refunds/complete`, headers: f2.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `rf4b-${randomUUID()}` } });
    expect(doneAgain.statusCode).toBe(200);
    expect(doneAgain.json().ledgerEntries.filter((e: { entryKind: string }) => e.entryKind === 'refund_succeeded')).toHaveLength(1);
    const cancelAgain = await app.inject({ method: 'POST', url: `${f2.base}/funding/cancel`, headers: f2.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `cnl4b-${randomUUID()}` } });
    expect(cancelAgain.statusCode).toBe(200);
    expect(cancelAgain.json().refundedCents).toBe(8000);

    // Cancel with an active pending contribution marks it failed and blocks later settlement
    const f3 = await createApprovedProposal(6, [2000, 8000], 0);
    expect((await app.inject({ method: 'POST', url: `${f3.base}/funding/start`, headers: f3.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `st6-${randomUUID()}` } })).statusCode).toBe(201);
    const pend3 = await app.inject({ method: 'POST', url: `${f3.base}/funding/contributions`, headers: f3.participants[1].headers, payload: { expectedVersion: 3, outcome: 'pending', idempotencyKey: `dep6-${randomUUID()}` } });
    const cid3 = pend3.json().members.find((m: { userId: string }) => m.userId === f3.participants[1].id).activeContributionId as string;
    const cnl3 = await app.inject({ method: 'POST', url: `${f3.base}/funding/cancel`, headers: f3.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `cnl6-${randomUUID()}` } });
    expect(cnl3.statusCode).toBe(200);
    expect(cnl3.json()).toMatchObject({ status: 'CANCELLED', pendingCents: 0, availableCents: 0 });
    expect((await app.inject({ method: 'POST', url: `${f3.base}/funding/contributions/${cid3}/settle-pending`, headers: f3.participants[1].headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `stl6-${randomUUID()}` } })).statusCode).toBe(409);
  }, 15_000);

  it('commits expiry and rejects late contributions after fundingExpiresAt', async () => {
    const { proposalId, base, participants, buyer } = await createApprovedProposal(7, [3000, 7000], 0);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `st7-${randomUUID()}` } })).statusCode).toBe(201);
    await pool.query('UPDATE "proposal" SET "fundingExpiresAt" = clock_timestamp() - INTERVAL \'1 second\' WHERE id = $1', [proposalId]);
    const late = await app.inject({ method: 'POST', url: `${base}/funding/contributions`, headers: participants[1].headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `late7-${randomUUID()}` } });
    expect(late.statusCode).toBe(409);
    const dbRow = await pool.query('SELECT status, "expiredAt" FROM "proposal" WHERE id = $1', [proposalId]);
    expect(dbRow.rows[0].status).toBe('EXPIRED');
    expect(dbRow.rows[0].expiredAt).not.toBeNull();
  }, 15_000);

  it('expires funding windows against clock_timestamp() after lock waits and refunds deposits', async () => {
    const { proposalId, base, participants, buyer } = await createApprovedProposal(5, [2500, 7500], 0);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/start`, headers: buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `st5-${randomUUID()}` } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `${base}/funding/contributions`, headers: participants[1].headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `dep5-${randomUUID()}` } })).statusCode).toBe(201);

    await pool.query('UPDATE "proposal" SET "fundingExpiresAt" = clock_timestamp() + INTERVAL \'400 milliseconds\' WHERE id = $1', [proposalId]);
    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM "proposal" WHERE id = $1 FOR UPDATE', [proposalId]);
      const pendingRead = app.inject({ method: 'GET', url: `${base}/checkout-eligibility`, headers: buyer.headers });
      await new Promise(resolve => setTimeout(resolve, 650));
      await locker.query('COMMIT');
      const gate = await pendingRead;
      expect(gate.statusCode).toBe(200);
      expect(gate.json()).toMatchObject({ eligible: false, availableCents: 0 });
    } finally {
      locker.release();
    }

    const summary = await app.inject({ method: 'GET', url: `${base}/funding`, headers: buyer.headers });
    expect(summary.json()).toMatchObject({ status: 'EXPIRED', availableCents: 0, refundedCents: 7500, checkoutEligible: false });
  });

  it('blocks new sandbox actions when enabled is false while preserving reads and refund unwinds', async () => {
    const disabledApp = buildApp(
      createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }),
      baseURL,
      pool,
      undefined,
      { enabled: false },
    );
    await disabledApp.ready();
    try {
      const fresh = await createApprovedProposal(6, [4000, 6000], 0);
      expect((await disabledApp.inject({ method: 'POST', url: `${fresh.base}/funding/start`, payload: { expectedVersion: 3, idempotencyKey: `dis-anon-${randomUUID()}` } })).statusCode).toBe(401);
      expect((await disabledApp.inject({ method: 'POST', url: `${fresh.base}/funding/start`, headers: fresh.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `dis-st-${randomUUID()}` } })).statusCode).toBe(403);
      expect((await disabledApp.inject({ method: 'POST', url: `${fresh.base}/checkout/open`, headers: fresh.buyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, idempotencyKey: `dis-co-${randomUUID()}` } })).statusCode).toBe(403);
      expect((await disabledApp.inject({ method: 'POST', url: `${fresh.base}/checkout/confirm`, headers: fresh.buyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'SIM-1', idempotencyKey: `dis-cc-${randomUUID()}` } })).statusCode).toBe(403);
      expect((await disabledApp.inject({ method: 'POST', url: `${fresh.base}/settlement/sandbox`, headers: fresh.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `dis-ss-${randomUUID()}` } })).statusCode).toBe(403);

      const checkoutSummary = await disabledApp.inject({ method: 'GET', url: `${fresh.base}/checkout`, headers: fresh.buyer.headers });
      expect(checkoutSummary.statusCode).toBe(200);
      expect(checkoutSummary.json()).toMatchObject({ canOpenSandbox: false, canOpenPilot: true });
      expect(checkoutSummary.json().warning).not.toMatch(/sandbox/i);

      // Existing sandbox funding remains readable and refundable after sandbox is turned off.
      const existing = await createApprovedProposal(7, [4000, 6000], 0);
      expect((await app.inject({ method: 'POST', url: `${existing.base}/funding/start`, headers: existing.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `ex-st-${randomUUID()}` } })).statusCode).toBe(201);
      const pendingDep = await app.inject({ method: 'POST', url: `${existing.base}/funding/contributions`, headers: existing.participants[1].headers, payload: { expectedVersion: 3, outcome: 'pending', idempotencyKey: `ex-dep-${randomUUID()}` } });
      expect(pendingDep.statusCode).toBe(201);
      const contribId = pendingDep.json().members.find((m: { userId: string }) => m.userId === existing.participants[1].id).activeContributionId as string;

      expect((await disabledApp.inject({ method: 'POST', url: `${existing.base}/funding/contributions`, headers: existing.participants[1].headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `dis-c-${randomUUID()}` } })).statusCode).toBe(403);
      expect((await disabledApp.inject({ method: 'POST', url: `${existing.base}/funding/contributions/${contribId}/settle-pending`, headers: existing.participants[1].headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `dis-sp-${randomUUID()}` } })).statusCode).toBe(403);

      const readExisting = await disabledApp.inject({ method: 'GET', url: `${existing.base}/funding`, headers: existing.buyer.headers });
      expect(readExisting.statusCode).toBe(200);
      expect(readExisting.json()).toMatchObject({ status: 'AWAITING_FUNDING', isSimulated: true, environment: 'sandbox' });

      const cancelled = await disabledApp.inject({ method: 'POST', url: `${existing.base}/funding/cancel`, headers: existing.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `dis-can-${randomUUID()}` } });
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json()).toMatchObject({ status: 'CANCELLED', availableCents: 0, pendingCents: 0 });

      // Existing READY_FOR_CHECKOUT proposal (mode=null) must retain simulated warning labels when disabled.
      const ready = await createApprovedProposal(9, [4000, 6000], 0);
      expect((await app.inject({ method: 'POST', url: `${ready.base}/funding/start`, headers: ready.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `rd-st-${randomUUID()}` } })).statusCode).toBe(201);
      expect((await app.inject({ method: 'POST', url: `${ready.base}/funding/contributions`, headers: ready.participants[1].headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `rd-dep-${randomUUID()}` } })).statusCode).toBe(201);
      const readyCheckout = await disabledApp.inject({ method: 'GET', url: `${ready.base}/checkout`, headers: ready.buyer.headers });
      expect(readyCheckout.statusCode).toBe(200);
      expect(readyCheckout.json()).toMatchObject({ status: 'READY_FOR_CHECKOUT', mode: null, isSimulated: true, canOpenSandbox: false, canOpenPilot: false });
      expect(readyCheckout.json().warning).toMatch(/Sandbox simulation/i);
      expect(readyCheckout.json().warning).not.toMatch(/Real shopping pilot/i);

      // Existing succeeded deposits can still be refunded to completion when sandbox is disabled.
      const funded = await createApprovedProposal(8, [4000, 6000], 0);
      expect((await app.inject({ method: 'POST', url: `${funded.base}/funding/start`, headers: funded.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `fn-st-${randomUUID()}` } })).statusCode).toBe(201);
      expect((await app.inject({ method: 'POST', url: `${funded.base}/funding/contributions`, headers: funded.participants[1].headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `fn-dep-${randomUUID()}` } })).statusCode).toBe(201);
      const delayed = await disabledApp.inject({ method: 'POST', url: `${funded.base}/funding/cancel`, headers: funded.buyer.headers, payload: { expectedVersion: 3, simulateDelayedRefund: true, idempotencyKey: `dis-del-${randomUUID()}` } });
      expect(delayed.statusCode).toBe(200);
      expect(delayed.json()).toMatchObject({ status: 'REFUND_PENDING' });
      const completed = await disabledApp.inject({ method: 'POST', url: `${funded.base}/funding/refunds/complete`, headers: funded.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `dis-cmp-${randomUUID()}` } });
      expect(completed.statusCode).toBe(200);
      expect(completed.json()).toMatchObject({ status: 'REFUNDED', availableCents: 0, refundedCents: 6000 });
    } finally {
      await disabledApp.close();
    }
  }, 20_000);
});
