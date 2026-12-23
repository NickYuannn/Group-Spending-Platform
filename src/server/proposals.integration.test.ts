import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for proposal integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }), baseURL, pool);
const users: string[] = [];

async function signup(index: number) {
  const email = `proposal-${randomUUID()}@example.test`;
  const response = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', remoteAddress: `192.0.2.${index + 100}`, headers: { origin: baseURL }, payload: { email, name: `Person ${index}`, password: 'correct-horse-battery-staple' } });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  users.push(id);
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='));
  if (!cookie) throw new Error('Missing session cookie');
  return { id, cookie: cookie.split(';')[0] };
}

describe('purchase proposals', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    if (users.length) {
      await pool.query('DELETE FROM "proposal" WHERE "createdBy" = ANY($1::text[])', [users]);
      await pool.query('DELETE FROM "group" WHERE "ownerId" = ANY($1::text[])', [users]);
      await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [users]);
    }
    await app.close(); await pool.end();
  });
  it('requires version-specific unanimous approval and handles decisions and racing revisions', async () => {
    const [owner, member, outsider] = await Promise.all([5, 6, 7].map(signup));
    const headers = { cookie: owner.cookie, origin: baseURL };
    const memberHeaders = { cookie: member.cookie, origin: baseURL };
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers, payload: { name: 'Negotiation' } });
    const groupId = group.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
    const draft = { item: 'Item', budgetCents: 100, requirements: '', productUrl: 'https://merchant.example/item', totalCents: 100, participantIds: [owner.id, member.id], allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 50 }, { userId: member.id, amountCents: 50 }] } };
    const created = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/proposals`, headers, payload: draft });
    const url = `/api/proposals/${created.json().id}`;
    expect((await app.inject({ method: 'POST', url: `${url}/submit`, headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers, payload: { expectedVersion: 2 } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: memberHeaders, payload: { expectedVersion: 2, type: 'counteroffer', amountCents: 25 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: { cookie: outsider.cookie }, payload: { expectedVersion: 2, type: 'decline' } })).statusCode).toBe(404);
    const revision = { ...draft, expectedVersion: 2, buyerId: owner.id, allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 75 }, { userId: member.id, amountCents: 25 }] } };
    expect((await app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: { ...revision, buyerId: outsider.id } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: { ...revision, allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 50 }, { userId: member.id, amountCents: 25 }] } } })).statusCode).toBe(400);
    const revise = () => app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: revision });
    expect((await Promise.all([revise(), revise()])).map(r => r.statusCode).sort()).toEqual([200, 409]);
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers, payload: { expectedVersion: 2 } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: memberHeaders, payload: { expectedVersion: 3 } })).json().status).toBe('NEGOTIATING');
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers, payload: { expectedVersion: 3 } })).json().status).toBe('APPROVED');
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: memberHeaders, payload: { expectedVersion: 3, type: 'decline' } })).json().status).toBe('NEGOTIATING');
    const detail = (await app.inject({ method: 'GET', url, headers })).json();
    expect(detail.versions[1].responses).toEqual([{ userId: member.id, type: 'counteroffer', amountCents: 25 }]);
    expect(detail.versions[2]).toMatchObject({ buyerId: owner.id, approvals: [{ userId: owner.id }], responses: [{ userId: member.id, type: 'decline', amountCents: null }] });
    const next = { ...revision, expectedVersion: 3 };
    expect((await app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: next })).statusCode).toBe(200);
    const approvals = await Promise.all([headers, memberHeaders].map(h => app.inject({ method: 'POST', url: `${url}/approve`, headers: h, payload: { expectedVersion: 4 } })));
    expect(approvals.map(r => r.statusCode)).toEqual([200, 200]);
    const final = (await app.inject({ method: 'GET', url, headers })).json();
    expect(final.proposal.status).toBe('APPROVED');
    expect(final.versions[3].approvals).toHaveLength(2);
  });
  it('enforces membership, persists immutable revisions and rejects concurrent stale edits', async () => {
    const [owner, member, outsider] = await Promise.all([0, 1, 2].map(signup));
    const headers = { cookie: owner.cookie, origin: baseURL };
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers, payload: { name: 'Proposal group' } });
    const groupId = group.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
    const draft = { item: 'Microwave', budgetCents: 12000, requirements: 'Compact', productUrl: null, totalCents: null, participantIds: [owner.id, member.id] };
    const createUrl = `/api/groups/${groupId}/proposals`;
    expect((await app.inject({ method: 'POST', url: createUrl, payload: draft })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: createUrl, headers: { cookie: outsider.cookie }, payload: draft })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: createUrl, headers: { cookie: owner.cookie, origin: 'https://attacker.invalid' }, payload: draft })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: createUrl, headers, payload: { ...draft, participantIds: [outsider.id] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: createUrl, headers, payload: { ...draft, budgetCents: -1 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: createUrl, headers, payload: { ...draft, productUrl: 'javascript:alert(1)' } })).statusCode).toBe(400);
    const created = await app.inject({ method: 'POST', url: createUrl, headers, payload: draft });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const proposalUrl = `/api/proposals/${id}`;
    expect((await app.inject({ method: 'GET', url: proposalUrl, headers: { cookie: outsider.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: createUrl, headers: { cookie: outsider.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `${proposalUrl}/submit`, headers, payload: { expectedVersion: 1 } })).statusCode).toBe(400);
    const edit = (item: string) => app.inject({ method: 'PUT', url: `${proposalUrl}/draft`, headers, payload: { ...draft, item, expectedVersion: 1 } });
    const edits = await Promise.all([edit('Option A'), edit('Option B')]);
    expect(edits.map(result => result.statusCode).sort()).toEqual([200, 409]);
    const before = await app.inject({ method: 'GET', url: proposalUrl, headers: { cookie: member.cookie } });
    expect(before.json().versions).toHaveLength(2);
    expect(before.json().versions[0]).toMatchObject({ version: 1, item: 'Microwave', budgetCents: 12000, totalCents: null, currency: 'USD' });
    const revised = { ...draft, item: 'Selected microwave', productUrl: 'https://merchant.example/item', totalCents: 10000, expectedVersion: 2 };
    expect((await app.inject({ method: 'PUT', url: `${proposalUrl}/draft`, headers, payload: revised })).statusCode).toBe(200);
    const submit = () => app.inject({ method: 'POST', url: `${proposalUrl}/submit`, headers, payload: { expectedVersion: 3 } });
    expect((await Promise.all([submit(), submit()])).map(result => result.statusCode).sort()).toEqual([200, 409]);
    expect((await app.inject({ method: 'PUT', url: `${proposalUrl}/draft`, headers, payload: { ...revised, expectedVersion: 4 } })).statusCode).toBe(409);
    const detail = await app.inject({ method: 'GET', url: proposalUrl, headers: { cookie: member.cookie } });
    expect(detail.json().proposal).toMatchObject({ status: 'NEGOTIATING', currentVersion: 4 });
    expect(detail.json().versions).toHaveLength(4);
    expect(detail.json().versions[2]).toMatchObject({ version: 3, item: 'Selected microwave', totalCents: 10000 });
    expect(detail.json().versions[3]).toMatchObject({ version: 4, item: 'Selected microwave', totalCents: 10000 });
    expect(detail.json().versions[3].participantIds.sort()).toEqual([owner.id, member.id].sort());
    expect(detail.json().versions[3].allocation).toMatchObject({ mode: 'equal', shares: expect.arrayContaining([
      { userId: owner.id, amountCents: 5000 }, { userId: member.id, amountCents: 5000 },
    ]) });
    expect((await app.inject({ method: 'GET', url: createUrl, headers })).json().proposals).toHaveLength(1);
  });
  it('validates, versions and preserves custom shares through submission', async () => {
    const [owner, member] = await Promise.all([3, 4].map(signup));
    const headers = { cookie: owner.cookie, origin: baseURL };
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers, payload: { name: 'Split group' } });
    const groupId = group.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
    const shares = [{ userId: member.id, amountCents: 99 }, { userId: owner.id, amountCents: 1 }];
    const draft = { item: 'Item', budgetCents: 200, requirements: '', productUrl: 'https://merchant.example/item', totalCents: 100, participantIds: [owner.id, member.id], allocation: { mode: 'custom', shares } };
    const createUrl = `/api/groups/${groupId}/proposals`;
    for (const badShares of [shares.slice(0, 1), [{ userId: owner.id, amountCents: -1 }, { userId: member.id, amountCents: 101 }], [{ userId: owner.id, amountCents: 0 }, { userId: member.id, amountCents: 99 }]]) {
      expect((await app.inject({ method: 'POST', url: createUrl, headers, payload: { ...draft, allocation: { mode: 'custom', shares: badShares } } })).statusCode).toBe(400);
    }
    const created = await app.inject({ method: 'POST', url: createUrl, headers, payload: draft });
    expect(created.statusCode).toBe(201);
    const url = `/api/proposals/${created.json().id}`;
    const equal = { ...draft, totalCents: 101, allocation: { mode: 'equal' }, expectedVersion: 1 };
    expect((await app.inject({ method: 'PUT', url: `${url}/draft`, headers, payload: equal })).statusCode).toBe(200);
    const invalidEdit = { ...draft, totalCents: 101, expectedVersion: 2 };
    expect((await app.inject({ method: 'PUT', url: `${url}/draft`, headers, payload: invalidEdit })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `${url}/draft`, headers, payload: { ...draft, expectedVersion: 2 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/submit`, headers, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
    const detail = (await app.inject({ method: 'GET', url, headers })).json();
    expect(detail.versions).toHaveLength(4);
    for (const index of [0, 2, 3]) expect(detail.versions[index].allocation).toEqual({ mode: 'custom', shares: expect.arrayContaining(shares) });
    expect(detail.versions[1].allocation.mode).toBe('equal');
    expect(detail.versions[1].allocation.shares.map((share: { amountCents: number }) => share.amountCents)).toEqual([51, 50]);
  });
});
