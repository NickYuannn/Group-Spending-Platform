import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalPair } from '../shared/contracts.js';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for social integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }), baseURL, pool);
const userIds: string[] = [];

async function signup(index: number, name: string) {
  const email = `social-${randomUUID()}@example.test`;
  const result = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `192.0.2.${index + 40}`,
    headers: { origin: baseURL },
    payload: { email, name, password: 'correct-horse-battery-staple' },
  });
  expect(result.statusCode).toBe(200);
  const id = result.json().user.id as string;
  userIds.push(id);
  const values = result.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='))!.split(';')[0];
  return { id, email, name, cookie };
}

describe('social menu: friendships and direct group invites', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    if (userIds.length) {
      await pool.query('DELETE FROM "group" WHERE "ownerId" = ANY($1::text[])', [userIds]);
      await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [userIds]);
    }
    await app.close();
    await pool.end();
  });

  it('orders canonical user pairs symmetrically by Unicode code point', () => {
    expect(canonicalPair('b', 'a')).toEqual(['a', 'b']);
    expect(canonicalPair('a', 'B')).toEqual(['B', 'a']);
  });

  it('enforces auth, origin checks, anti-enumeration, consent, owner permissions, and expiry after lock', async () => {
    const [alice, bob, stranger] = await Promise.all([
      signup(0, 'Alice'),
      signup(1, 'Bob'),
      signup(2, 'Stranger'),
    ]);
    const ah = { cookie: alice.cookie, origin: baseURL };
    const bh = { cookie: bob.cookie, origin: baseURL };
    const sh = { cookie: stranger.cookie, origin: baseURL };

    // Auth and origin checks
    expect((await app.inject({ method: 'GET', url: '/api/friends' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/group-invites' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/friends/requests', headers: { cookie: alice.cookie, origin: 'https://attacker.invalid' }, payload: { email: bob.email } })).statusCode).toBe(403);

    // Anti-enumeration: identical 202 payload for existing, unknown, and self email
    const existingRes = await app.inject({ method: 'POST', url: '/api/friends/requests', headers: ah, payload: { email: bob.email } });
    const unknownRes = await app.inject({ method: 'POST', url: '/api/friends/requests', headers: ah, payload: { email: `nobody-${randomUUID()}@example.test` } });
    const selfRes = await app.inject({ method: 'POST', url: '/api/friends/requests', headers: ah, payload: { email: alice.email } });
    expect(existingRes.statusCode).toBe(202);
    expect(unknownRes.statusCode).toBe(202);
    expect(selfRes.statusCode).toBe(202);
    expect(existingRes.json()).toEqual(unknownRes.json());
    expect(existingRes.json()).toEqual(selfRes.json());
    expect(existingRes.headers['cache-control']).toBe('no-store');
    // GET /api/friends must not reveal pending outgoing targets (existence, name, or userId).
    const aliceAfterRequest = (await app.inject({ method: 'GET', url: '/api/friends', headers: ah })).json();
    expect(aliceAfterRequest).toEqual({ friends: [], incoming: [] });

    // Concurrent reverse request cannot create a duplicate row
    await app.inject({ method: 'POST', url: '/api/friends/requests', headers: bh, payload: { email: alice.email } });
    const [low, high] = canonicalPair(alice.id, bob.id);
    const pairCount = await pool.query('SELECT count(*)::int AS count FROM "friendship" WHERE "pairLow" = $1 AND "pairHigh" = $2', [low, high]);
    expect(pairCount.rows[0].count).toBe(1);

    // Bob sees incoming request (no email exposed); Alice cannot accept her own sent request
    const bobList = (await app.inject({ method: 'GET', url: '/api/friends', headers: bh })).json();
    expect(bobList.incoming).toHaveLength(1);
    expect(bobList.incoming[0]).not.toHaveProperty('email');
    const requestId = bobList.incoming[0].id as string;
    expect((await app.inject({ method: 'POST', url: `/api/friends/requests/${requestId}/accept`, headers: ah })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/friends/requests/${requestId}/accept`, headers: bh })).statusCode).toBe(200);

    // Alice creates group; non-friend cannot be direct-invited; non-owner cannot direct-invite
    const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: ah, payload: { name: 'Apartment 4B' } });
    const groupId = groupRes.json().id as string;
    expect((await app.inject({ method: 'POST', url: `/api/groups/${groupId}/direct-invites`, headers: ah, payload: { inviteeId: stranger.id } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${groupId}/direct-invites`, headers: sh, payload: { inviteeId: bob.id } })).statusCode).toBe(404);

    // Alice sends direct invite to Bob; Bob sees it and accepts explicitly
    const inviteRes = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/direct-invites`, headers: ah, payload: { inviteeId: bob.id } });
    expect(inviteRes.statusCode).toBe(201);
    const inviteId = inviteRes.json().id as string;
    // Duplicate pending invite rejected
    expect((await app.inject({ method: 'POST', url: `/api/groups/${groupId}/direct-invites`, headers: ah, payload: { inviteeId: bob.id } })).statusCode).toBe(409);
    // Stranger cannot respond to Bob's invite
    expect((await app.inject({ method: 'POST', url: `/api/group-invites/${inviteId}/respond`, headers: sh, payload: { action: 'accept' } })).statusCode).toBe(404);
    // Bob accepts
    const bobInvites = (await app.inject({ method: 'GET', url: '/api/group-invites', headers: bh })).json();
    expect(bobInvites.invites).toHaveLength(1);
    const respondRes = await app.inject({ method: 'POST', url: `/api/group-invites/${inviteId}/respond`, headers: bh, payload: { action: 'accept' } });
    expect(respondRes.statusCode).toBe(200);
    expect(respondRes.json()).toMatchObject({ groupId, groupName: 'Apartment 4B', status: 'ACCEPTED' });
    // Bob is now a member; removing friend cancels any pending direct invite in another group without removing existing membership
    const secondGroupId = (await app.inject({ method: 'POST', url: '/api/groups', headers: ah, payload: { name: 'Pending Cancel Test' } })).json().id as string;
    const pendingInviteId = (await app.inject({ method: 'POST', url: `/api/groups/${secondGroupId}/direct-invites`, headers: ah, payload: { inviteeId: bob.id } })).json().id as string;
    expect((await app.inject({ method: 'DELETE', url: `/api/friends/${requestId}`, headers: ah })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${groupId}`, headers: bh })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/group-invites/${pendingInviteId}/respond`, headers: bh, payload: { action: 'accept' } })).statusCode).toBe(409);
  });

  it('rejects a direct group invite that expires while waiting for a database lock', async () => {
    const [owner, friend] = await Promise.all([signup(10, 'Owner'), signup(11, 'Friend')]);
    const oh = { cookie: owner.cookie, origin: baseURL };
    const fh = { cookie: friend.cookie, origin: baseURL };
    await app.inject({ method: 'POST', url: '/api/friends/requests', headers: oh, payload: { email: friend.email } });
    const incoming = (await app.inject({ method: 'GET', url: '/api/friends', headers: fh })).json().incoming[0];
    await app.inject({ method: 'POST', url: `/api/friends/requests/${incoming.id}/accept`, headers: fh });
    const groupId = (await app.inject({ method: 'POST', url: '/api/groups', headers: oh, payload: { name: 'Lock test' } })).json().id as string;
    const inviteId = (await app.inject({ method: 'POST', url: `/api/groups/${groupId}/direct-invites`, headers: oh, payload: { inviteeId: friend.id } })).json().id as string;
    await pool.query('UPDATE "direct_group_invite" SET "expiresAt" = NOW() + INTERVAL \'1 second\' WHERE id = $1', [inviteId]);
    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM "direct_group_invite" WHERE id = $1 FOR UPDATE', [inviteId]);
      const pending = app.inject({ method: 'POST', url: `/api/group-invites/${inviteId}/respond`, headers: fh, payload: { action: 'accept' } });
      await new Promise(resolve => setTimeout(resolve, 1500));
      await locker.query('COMMIT');
      expect((await pending).statusCode).toBe(409);
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }
  }, 10000);
});
