import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for needs integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const origin = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL: origin, secret: 'needs-fixture-not-a-production-secret' }), origin, pool);

afterAll(async () => {
  await app.close();
  await pool.end();
});

type Account = { id: string; headers: { origin: string; cookie: string } };

async function signup(index: number, label: string): Promise<Account> {
  const response = await app.inject({
    method: 'POST', url: '/api/auth/sign-up/email', headers: { origin },
    remoteAddress: `198.51.106.${index}`,
    payload: { name: label, email: `${randomUUID()}@example.test`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode, response.body).toBe(200);
  const cookies = response.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find(value => value?.includes('session_token='));
  if (!cookie) throw new Error('No session cookie');
  return { id: response.json().user.id as string, headers: { origin, cookie: cookie.split(';')[0] } };
}

it('creates, edits, claims, releases, and deletes Looking to Buy needs with no obligation', async () => {
  const [owner, member, outsider, third] = await Promise.all([60, 61, 62, 63].map((n, i) => signup(n, ['Owner', 'Member', 'Outsider', 'Third'][i])));
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers, payload: { name: 'Needs Apt' } });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, third.id]);
  const needsUrl = `/api/groups/${groupId}/needs`;

  // Auth and validation.
  expect((await app.inject({ method: 'POST', url: needsUrl, payload: { item: 'Vacuum' } })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: needsUrl, headers: outsider.headers, payload: { item: 'Vacuum' } })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: needsUrl, headers: owner.headers, payload: { item: '' } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: needsUrl, headers: owner.headers, payload: { item: 'X', budgetCents: -5 } })).statusCode).toBe(400);

  // Title-only creation with optional notes and rough budget.
  const created = await app.inject({ method: 'POST', url: needsUrl, headers: owner.headers, payload: { item: 'Vacuum cleaner', notes: 'cordless preferred', budgetCents: 15000 } });
  expect(created.statusCode).toBe(201);
  expect(created.json()).toMatchObject({ version: 1, status: 'NEEDED' });
  const needId = created.json().id as string;
  const base = `/api/proposals/${needId}`;

  // A title-only need with no budget is allowed (budget optional).
  const minimal = await app.inject({ method: 'POST', url: needsUrl, headers: member.headers, payload: { item: 'Dish soap' } });
  expect(minimal.statusCode).toBe(201);

  // The need appears on the board in NEEDED status; it has no total, buyer, or participants yet.
  const list1 = await app.inject({ url: `/api/groups/${groupId}/proposals`, headers: owner.headers });
  const needRow = list1.json().proposals.find((p: { id: string }) => p.id === needId);
  expect(needRow).toMatchObject({ status: 'NEEDED', item: 'Vacuum cleaner', totalCents: null, buyerId: null, claimedBy: null });
  expect(needRow.participantCount).toBe(0);

  // Edit the need in place (same version, no history).
  const edited = await app.inject({ method: 'PUT', url: `${base}/need`, headers: owner.headers, payload: { expectedVersion: 1, item: 'Robot vacuum', budgetCents: 20000 } });
  expect(edited.statusCode).toBe(200);
  expect((await app.inject({ method: 'PUT', url: `${base}/need`, headers: owner.headers, payload: { expectedVersion: 5, item: 'Stale' } })).statusCode).toBe(409);
  // Outsiders cannot edit.
  expect((await app.inject({ method: 'PUT', url: `${base}/need`, headers: outsider.headers, payload: { expectedVersion: 1, item: 'Hijack' } })).statusCode).toBe(404);

  // A member claims the need: it becomes a DRAFT with the claimer as a participant; no obligation exists.
  const claim = await app.inject({ method: 'POST', url: `${base}/claim-need`, headers: member.headers, payload: { expectedVersion: 1 } });
  expect(claim.statusCode).toBe(200);
  expect(claim.json()).toMatchObject({ status: 'DRAFT', claimedBy: member.id });
  // One active claim per need: claiming again (now DRAFT) is rejected.
  expect((await app.inject({ method: 'POST', url: `${base}/claim-need`, headers: owner.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(409);
  const list2 = await app.inject({ url: `/api/groups/${groupId}/proposals`, headers: member.headers });
  const claimedRow = list2.json().proposals.find((p: { id: string }) => p.id === needId);
  expect(claimedRow).toMatchObject({ status: 'DRAFT', claimedBy: member.id, isParticipant: true });
  // No settlement/obligation rows were created by planning or claiming.
  const obligations = await pool.query('SELECT 1 FROM "settlement" WHERE "proposalId" = $1', [needId]);
  expect(obligations.rowCount).toBe(0);

  // Release the claim: it returns to NEEDED, preserving the logical item, and drops working participants.
  // A member who is neither the claimer nor the group owner cannot release someone else's claim.
  expect((await app.inject({ method: 'POST', url: `${base}/release-need`, headers: third.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: `${base}/release-need`, headers: outsider.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(404);
  const release = await app.inject({ method: 'POST', url: `${base}/release-need`, headers: member.headers, payload: { expectedVersion: 1 } });
  expect(release.statusCode).toBe(200);
  expect(release.json()).toMatchObject({ status: 'NEEDED' });
  const list3 = await app.inject({ url: `/api/groups/${groupId}/proposals`, headers: owner.headers });
  const releasedRow = list3.json().proposals.find((p: { id: string }) => p.id === needId);
  expect(releasedRow).toMatchObject({ status: 'NEEDED', claimedBy: null });
  expect(releasedRow.participantCount).toBe(0);

  // A claimed-then-released need carries activity history (the status change was recorded), so it
  // is protected from permanent deletion — consistent with the append-only purchase activity log.
  const protectedDelete = await app.inject({ method: 'DELETE', url: base, headers: owner.headers, payload: { expectedVersion: 1 } });
  expect(protectedDelete.statusCode).toBe(409);

  // A never-claimed (uncommitted) need can be deleted by its creator; outsiders cannot.
  const freshNeed = await app.inject({ method: 'POST', url: needsUrl, headers: owner.headers, payload: { item: 'Paper towels' } });
  const freshId = freshNeed.json().id as string;
  const freshBase = `/api/proposals/${freshId}`;
  expect((await app.inject({ method: 'DELETE', url: freshBase, headers: outsider.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(404);
  const del = await app.inject({ method: 'DELETE', url: freshBase, headers: owner.headers, payload: { expectedVersion: 1 } });
  expect(del.statusCode, del.body).toBe(200);
  expect((await app.inject({ url: `/api/groups/${groupId}/proposals`, headers: owner.headers })).json().proposals.find((p: { id: string }) => p.id === freshId)).toBeUndefined();
});
