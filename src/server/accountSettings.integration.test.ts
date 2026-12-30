import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for account settings integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);
const userIds: string[] = [];

function cookieFrom(headers: Record<string, unknown>): string {
  const values = headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='));
  if (!cookie) throw new Error('Missing session cookie');
  return cookie.split(';')[0];
}

async function signup(index: number) {
  const email = `acct-settings-${randomUUID()}@example.test`;
  const password = 'correct-horse-battery-staple';
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `192.0.2.${index + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `User ${index}`, password },
  });
  expect(res.statusCode).toBe(200);
  const id = res.json().user.id as string;
  userIds.push(id);
  return { id, email, password, cookie: cookieFrom(res.headers) };
}

describe('personal profile and account settings (#80)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    if (userIds.length) {
      await pool.query('DELETE FROM "proposal_decision" WHERE "userId" = ANY($1::text[])', [userIds]);
      await pool.query('DELETE FROM "proposal_participant" WHERE "userId" = ANY($1::text[])', [userIds]);
      await pool.query('DELETE FROM "transaction_participant" WHERE "createdBy" = ANY($1::text[]) OR "userId" = ANY($1::text[])', [userIds]);
      await pool.query('DELETE FROM "proposal_version" WHERE "createdBy" = ANY($1::text[])', [userIds]);
      await pool.query('DELETE FROM "proposal" WHERE "createdBy" = ANY($1::text[])', [userIds]);
      await pool.query('DELETE FROM "group" WHERE "ownerId" = ANY($1::text[])', [userIds]);
      await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [userIds]);
    }
    await app.close();
    await pool.end();
  });

  it('validates auth, origin, and input; updates display name and registered participant rows without affecting guests or other users', async () => {
    const [alice, bob] = await Promise.all([10, 11].map(signup));

    // Unauthenticated -> 401; untrusted origin -> 403; blank/extra fields -> 400.
    expect((await app.inject({ method: 'PATCH', url: '/api/account/profile', payload: { name: 'Nope' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PATCH', url: '/api/account/profile', headers: { cookie: alice.cookie, origin: 'https://evil.invalid' }, payload: { name: 'Nope' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: '/api/account/profile', headers: { cookie: alice.cookie, origin: baseURL }, payload: { name: '   ' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/account/profile', headers: { cookie: alice.cookie, origin: baseURL }, payload: { name: 'Alice', userId: bob.id } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/account/profile', headers: { cookie: alice.cookie, origin: baseURL }, payload: { name: 'a'.repeat(81) } })).statusCode).toBe(400);

    // Seed a group + registered participant row + converted guest participant row for Alice.
    const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: alice.cookie, origin: baseURL }, payload: { name: 'Settings Group' } });
    const groupId = groupRes.json().id as string;
    const propRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: {
        item: 'Lamp',
        budgetCents: 5000,
        requirements: '',
        productUrl: null,
        totalCents: 4000,
        participantIds: [alice.id],
      },
    });
    expect(propRes.statusCode).toBe(201);
    const proposalId = propRes.json().id as string;
    const secondPropRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: {
        item: 'Rug',
        budgetCents: 3000,
        requirements: '',
        productUrl: null,
        totalCents: 2000,
        participantIds: [alice.id],
      },
    });
    expect(secondPropRes.statusCode).toBe(201);
    const guestPropId = randomUUID();
    await pool.query(
      `INSERT INTO "proposal" (id, "groupId", status, "currentVersion", "createdBy")
       VALUES ($1, $2, 'DRAFT', 1, $3)`,
      [guestPropId, groupId, alice.id],
    );
    const guestPid = randomUUID();
    await pool.query(
      `INSERT INTO "transaction_participant" (id, "subjectType", "subjectId", "userId", kind, "displayName", status, "createdBy")
       VALUES ($1, 'proposal', $2, $3, 'guest', 'Former Guest Alice', 'converted', $3)`,
      [guestPid, guestPropId, alice.id],
    );

    const updated = await app.inject({
      method: 'PATCH',
      url: '/api/account/profile',
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: { name: '  Alice Renamed  ' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.headers['cache-control']).toBe('no-store');
    expect(updated.json()).toEqual({ user: { id: alice.id, name: 'Alice Renamed', email: alice.email } });

    const regRow = await pool.query<{ displayName: string }>(
      'SELECT "displayName" FROM "transaction_participant" WHERE "subjectId" = $1 AND kind = \'registered\' AND "userId" = $2',
      [proposalId, alice.id],
    );
    expect(regRow.rows[0]?.displayName).toBe('Alice Renamed');
    const guestRow = await pool.query<{ displayName: string }>(
      'SELECT "displayName" FROM "transaction_participant" WHERE id = $1',
      [guestPid],
    );
    expect(guestRow.rows[0]?.displayName).toBe('Former Guest Alice');

    // Bob's profile stays completely isolated.
    const bobMe = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: bob.cookie } });
    expect(bobMe.json().name).toBe('User 11');
  });

  it('changes password through Better Auth, revokes other sessions, and persists real notification preferences per user', async () => {
    const [alice, bob] = await Promise.all([12, 13].map(signup));

    // Second active session for Alice.
    const secondLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      remoteAddress: '192.0.2.14',
      headers: { origin: baseURL },
      payload: { email: alice.email, password: alice.password },
    });
    expect(secondLogin.statusCode).toBe(200);
    const secondCookie = cookieFrom(secondLogin.headers);

    // Wrong current password and short password rejected.
    expect((await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: { currentPassword: 'wrong-password-123', newPassword: 'new-strong-password-123', revokeOtherSessions: true },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: { currentPassword: alice.password, newPassword: 'short', revokeOtherSessions: true },
    })).statusCode).toBe(400);

    // Valid password change revokes the other session.
    const changed = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: { currentPassword: alice.password, newPassword: 'new-strong-password-123', revokeOtherSessions: true },
    });
    expect(changed.statusCode).toBe(200);
    const rotatedAliceCookie = cookieFrom(changed.headers);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: secondCookie } })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      remoteAddress: '192.0.2.15',
      headers: { origin: baseURL },
      payload: { email: alice.email, password: alice.password },
    })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      remoteAddress: '192.0.2.16',
      headers: { origin: baseURL },
      payload: { email: alice.email, password: 'new-strong-password-123' },
    })).statusCode).toBe(200);

    // Notification preferences persist per user and reject invalid ranges.
    const badPref = await app.inject({
      method: 'PATCH',
      url: '/api/account/notification-preferences',
      headers: { cookie: rotatedAliceCookie, origin: baseURL },
      payload: { reminderAfterHours: 999 },
    });
    expect(badPref.statusCode).toBe(400);
    const savedPref = await app.inject({
      method: 'PATCH',
      url: '/api/account/notification-preferences',
      headers: { cookie: rotatedAliceCookie, origin: baseURL },
      payload: { paymentActivityEnabled: false, reminderEnabled: true, reminderAfterHours: 48 },
    });
    expect(savedPref.statusCode).toBe(200);
    expect(savedPref.json().preferences).toMatchObject({
      paymentActivityEnabled: false,
      reminderEnabled: true,
      reminderAfterHours: 48,
    });
    const bobPref = await app.inject({
      method: 'GET',
      url: '/api/account/notification-preferences',
      headers: { cookie: bob.cookie },
    });
    expect(bobPref.json().preferences).toMatchObject({
      paymentActivityEnabled: true,
      reminderEnabled: true,
      reminderAfterHours: 24,
    });
  });
});
