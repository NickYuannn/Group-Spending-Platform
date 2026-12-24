import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for settlement integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(
  createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }),
  baseURL,
  pool,
);

async function signup(index: number) {
  const email = `settle-${randomUUID()}@example.test`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `203.0.113.${(index % 200) + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `Settler ${index}`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='))?.split(';')[0];
  if (!cookie) throw new Error('Missing session cookie');
  return { id, cookie, headers: { cookie, origin: baseURL } };
}

async function createApprovedProposal(seed: number, memberShareCents = 7000) {
  const buyer = await signup(seed * 10 + 1);
  const member = await signup(seed * 10 + 2);
  const outsider = await signup(seed * 10 + 3);
  const gRes = await app.inject({ method: 'POST', url: '/api/groups', headers: buyer.headers, payload: { name: 'Settle Group' } });
  const groupId = gRes.json().id as string;
  await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  const draft = {
    item: 'Microwave',
    budgetCents: 12000,
    requirements: '',
    productUrl: 'https://merchant.example/m',
    totalCents: 10000,
    participantIds: [buyer.id, member.id],
    allocation: { mode: 'custom', shares: [{ userId: buyer.id, amountCents: 10000 - memberShareCents }, { userId: member.id, amountCents: memberShareCents }] },
  };
  const created = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/proposals`, headers: buyer.headers, payload: draft });
  const proposalId = created.json().id as string;
  const base = `/api/proposals/${proposalId}`;
  await app.inject({ method: 'POST', url: `${base}/submit`, headers: buyer.headers, payload: { expectedVersion: 1 } });
  await app.inject({ method: 'PUT', url: `${base}/revision`, headers: buyer.headers, payload: { ...draft, expectedVersion: 2, buyerId: buyer.id } });
  await app.inject({ method: 'POST', url: `${base}/approve`, headers: buyer.headers, payload: { expectedVersion: 3 } });
  await app.inject({ method: 'POST', url: `${base}/approve`, headers: member.headers, payload: { expectedVersion: 3 } });
  return { proposalId, base, buyer, member, outsider };
}

describe('sandbox settlement and external payment reporting (#14)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('reimburses simulated buyer once idempotently and enforces sandbox invariants', async () => {
    const f = await createApprovedProposal(1);
    expect((await app.inject({ method: 'POST', url: `${f.base}/funding/start`, headers: f.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `st-${randomUUID()}` } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `${f.base}/funding/contributions`, headers: f.member.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `dp-${randomUUID()}` } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/open`, headers: f.buyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, idempotencyKey: `op-${randomUUID()}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/confirm`, headers: f.buyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'SIM-1', idempotencyKey: `cf-${randomUUID()}` } })).statusCode).toBe(201);

    // Non-buyer & outsider rejected
    expect((await app.inject({ method: 'GET', url: `${f.base}/settlement`, headers: f.outsider.headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `${f.base}/settlement/sandbox`, headers: f.member.headers, payload: { expectedVersion: 3, idempotencyKey: `nb-${randomUUID()}` } })).statusCode).toBe(403);

    const key = `stl-${randomUUID()}`;
    const race = await Promise.all([
      app.inject({ method: 'POST', url: `${f.base}/settlement/sandbox`, headers: f.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: key } }),
      app.inject({ method: 'POST', url: `${f.base}/settlement/sandbox`, headers: f.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: key } }),
    ]);
    expect(race.map(r => r.statusCode).sort()).toEqual([200, 201]);
    const summary = race[0].json();
    expect(summary).toMatchObject({ status: 'SETTLED', mode: 'sandbox', nonBuyerRequiredCents: 7000, sandboxSettledCents: 7000, isSimulated: true, verified: true });
    expect(summary.settlements).toHaveLength(1);

    // Second different key rejected with 409 (once-only sandbox settlement)
    expect((await app.inject({ method: 'POST', url: `${f.base}/settlement/sandbox`, headers: f.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `stl2-${randomUUID()}` } })).statusCode).toBe(409);

    // Append-only trigger blocks mutation/delete on settlement
    const sid = summary.settlements[0].id as string;
    await expect(pool.query('UPDATE "settlement" SET "amountCents" = 1 WHERE id = $1', [sid])).rejects.toThrow(/append-only/i);
    await expect(pool.query('DELETE FROM "settlement" WHERE id = $1', [sid])).rejects.toThrow(/append-only/i);
  }, 15_000);

  it('completes a zero reimbursement once and replays the same settlement', async () => {
    const f = await createApprovedProposal(3, 0);
    const post = (path: string, payload: Record<string, unknown>) => app.inject({
      method: 'POST', url: `${f.base}/${path}`, headers: f.buyer.headers,
      payload: { expectedVersion: 3, idempotencyKey: randomUUID(), ...payload },
    });
    expect((await post('funding/start', {})).statusCode).toBe(201);
    expect((await post('checkout/open', { mode: 'sandbox' })).statusCode).toBe(200);
    expect((await post('checkout/confirm', { mode: 'sandbox', finalTotalCents: 10000, receiptReference: 'ZERO-SIM' })).statusCode).toBe(201);

    const before = await app.inject({ url: `${f.base}/settlement`, headers: f.buyer.headers });
    expect(before.json()).toMatchObject({ status: 'PURCHASE_RECORDED', verified: false, nonBuyerRequiredCents: 0 });
    const payload = { idempotencyKey: randomUUID() };
    const results = await Promise.all([post('settlement/sandbox', payload), post('settlement/sandbox', payload)]);
    expect(results.map(result => result.statusCode).sort()).toEqual([200, 201]);
    expect(results[0].json()).toMatchObject({
      status: 'SETTLED', verified: true, sandboxSettledCents: 0,
      settlements: [{ amountCents: 0, reference: 'No simulated reimbursement due' }],
    });
    expect((await post('settlement/sandbox', { ...payload, reference: 'changed' })).statusCode).toBe(409);

    const pilot = await createApprovedProposal(4);
    expect((await app.inject({ method: 'POST', url: `${pilot.base}/checkout/open`, headers: pilot.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: randomUUID() } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${pilot.base}/checkout/confirm`, headers: pilot.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'PILOT-SAMPLE', idempotencyKey: randomUUID() } })).statusCode).toBe(201);
    expect((await app.inject({
      method: 'POST', url: `${pilot.base}/settlement/external`, headers: pilot.member.headers,
      payload: { ...payload, expectedVersion: 3, amountCents: 7000, reference: 'Sample payment' },
    })).statusCode).toBe(409);
    expect((await post('settlement/sandbox', payload)).statusCode).toBe(200);
  }, 25_000);

  it('records external pilot reimbursements strictly as self-reported and unverified', async () => {
    const f = await createApprovedProposal(2);
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/open`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: `op2-${randomUUID()}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/confirm`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'REAL-1', idempotencyKey: `cf2-${randomUUID()}` } })).statusCode).toBe(201);

    // Cannot trigger sandbox settlement on a pilot purchase
    expect((await app.inject({ method: 'POST', url: `${f.base}/settlement/sandbox`, headers: f.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `bad2-${randomUUID()}` } })).statusCode).toBe(409);
    // Buyer cannot self-report their own reimbursement
    expect((await app.inject({ method: 'POST', url: `${f.base}/settlement/external`, headers: f.buyer.headers, payload: { expectedVersion: 3, amountCents: 7000, reference: 'Cash', idempotencyKey: `bext-${randomUUID()}` } })).statusCode).toBe(403);

    const extKey = `ext-${randomUUID()}`;
    const reported = await app.inject({ method: 'POST', url: `${f.base}/settlement/external`, headers: f.member.headers, payload: { expectedVersion: 3, amountCents: 7000, reference: 'Venmo #42', idempotencyKey: extKey } });
    expect(reported.statusCode).toBe(201);
    expect(reported.json()).toMatchObject({
      status: 'EXTERNAL_SETTLEMENT_REPORTED',
      mode: 'pilot',
      externalReportedCents: 7000,
      remainingExternalUnreportedCents: 0,
      isSimulated: false,
      verified: false,
    });
    expect(reported.json().settlements[0]).toMatchObject({ status: 'self_reported_unverified', verified: false, isSimulated: false });
    expect(reported.json().warning).toMatch(/UNVERIFIED/i);

    // Idempotent replay -> 200; mismatched payload -> 409
    expect((await app.inject({ method: 'POST', url: `${f.base}/settlement/external`, headers: f.member.headers, payload: { expectedVersion: 3, amountCents: 7000, reference: 'Venmo #42', idempotencyKey: extKey } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${f.base}/settlement/external`, headers: f.member.headers, payload: { expectedVersion: 3, amountCents: 5000, reference: 'Venmo #42', idempotencyKey: extKey } })).statusCode).toBe(409);
  }, 15_000);
});
