import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for account data integration tests');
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
  const email = `acct-data-${randomUUID()}@example.test`;
  const password = 'correct-horse-battery-staple';
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `192.0.2.${index + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `Privacy User ${index}`, password },
  });
  expect(res.statusCode).toBe(200);
  const id = res.json().user.id as string;
  userIds.push(id);
  return { id, email, password, cookie: cookieFrom(res.headers) };
}

describe('account deletion and personal data export (#82)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('enforces auth, origin, and password reauth for export and excludes secrets and other users private data', async () => {
    const [alice, bob] = await Promise.all([40, 41].map(signup));

    expect((await app.inject({ method: 'POST', url: '/api/account/export', payload: { password: alice.password } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/account/export', headers: { cookie: alice.cookie, origin: 'https://evil.invalid' }, payload: { password: alice.password } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/account/export', headers: { cookie: alice.cookie, origin: baseURL }, payload: { password: 'wrong-password-123' } })).statusCode).toBe(401);

    // Seed Bob payout method and outgoing friend request from Alice -> Bob (must not leak Bob email/handle or outgoing pending).
    await app.inject({ method: 'POST', url: '/api/account/payout-methods', headers: { cookie: bob.cookie, origin: baseURL }, payload: { method: 'venmo', handle: '@bob-private', label: 'Bob Venmo', isDefault: true } });
    await app.inject({ method: 'POST', url: '/api/friends/request', headers: { cookie: alice.cookie, origin: baseURL }, payload: { email: bob.email } });
    await app.inject({ method: 'POST', url: '/api/account/payout-methods', headers: { cookie: alice.cookie, origin: baseURL }, payload: { method: 'venmo', handle: '@alice-own', label: 'Alice Venmo', isDefault: true } });

    const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: alice.cookie, origin: baseURL }, payload: { name: 'Export Group' } });
    const groupId = groupRes.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, bob.id]);
    await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: {
        item: 'Tent',
        budgetCents: 20000,
        requirements: '',
        productUrl: 'https://merchant.example/tent',
        totalCents: 18000,
        participantIds: [alice.id, bob.id],
      },
    });

    const exported = await app.inject({
      method: 'POST',
      url: '/api/account/export',
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: { password: alice.password },
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['cache-control']).toBe('no-store');
    expect(exported.headers['referrer-policy']).toBe('no-referrer');
    expect(String(exported.headers['content-disposition'])).toMatch(/^attachment; filename="account-export-\d{4}-\d{2}-\d{2}\.json"$/);
    const body = exported.json();
    expect(body.profile.email).toBe(alice.email);
    expect(body.groups).toHaveLength(1);
    expect(body.payoutMethods).toHaveLength(1);
    expect(body.payoutMethods[0].handle).toBe('alice-own');
    expect(body.proposals).toHaveLength(1);
    expect(body.proposals[0].item).toBe('Tent');
    expect(body.friends.accepted).toEqual([]);
    expect(body.friends.incomingRequests).toEqual([]);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(bob.email);
    expect(raw).not.toContain('bob-private');
    expect(raw).not.toContain(alice.password);
    expect(raw).not.toContain('session_token');
  });

  it('blocks deletion for multi-member owned groups, transfers ownership safely, deletes/anonymizes account, preserves shared history, and revokes all sessions', async () => {
    const [alice, bob, carol] = await Promise.all([42, 43, 44].map(signup));

    const secondLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      remoteAddress: '192.0.2.45',
      headers: { origin: baseURL },
      payload: { email: alice.email, password: alice.password },
    });
    const secondAliceCookie = cookieFrom(secondLogin.headers);

    // Owned shared group with Bob and an approved proposal.
    const sharedRes = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: alice.cookie, origin: baseURL }, payload: { name: 'Shared Trip' } });
    const sharedGroupId = sharedRes.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [sharedGroupId, bob.id]);
    const propRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${sharedGroupId}/proposals`,
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: {
        item: 'Shared Grill',
        budgetCents: 15000,
        requirements: '',
        productUrl: 'https://merchant.example/grill',
        totalCents: 12000,
        participantIds: [alice.id, bob.id],
      },
    });
    const proposalId = propRes.json().id as string;
    await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/submit`, headers: { cookie: alice.cookie, origin: baseURL }, payload: { expectedVersion: 1 } });
    await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/revision`,
      headers: { cookie: alice.cookie, origin: baseURL },
      payload: {
        expectedVersion: 2,
        item: 'Shared Grill',
        budgetCents: 15000,
        requirements: '',
        productUrl: 'https://merchant.example/grill',
        totalCents: 12000,
        participantIds: [alice.id, bob.id],
        buyerId: bob.id,
        allocation: { mode: 'equal' },
      },
    });
    await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: alice.cookie, origin: baseURL }, payload: { expectedVersion: 3 } });
    await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: bob.cookie, origin: baseURL }, payload: { expectedVersion: 3 } });

    // Unused solo group owned by Alice (should be deleted cleanly).
    const soloRes = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: alice.cookie, origin: baseURL }, payload: { name: 'Solo Unused' } });
    const soloGroupId = soloRes.json().id as string;

    // Payout method and notification pref for Alice.
    await app.inject({ method: 'POST', url: '/api/account/payout-methods', headers: { cookie: alice.cookie, origin: baseURL }, payload: { method: 'venmo', handle: '@alice-del', label: 'Temp', isDefault: true } });
    await app.inject({ method: 'PATCH', url: '/api/account/notification-preferences', headers: { cookie: alice.cookie, origin: baseURL }, payload: { paymentActivityEnabled: false, reminderEnabled: false, reminderAfterHours: 12 } });

    // Deletion status blocks while Alice owns Shared Trip.
    const statusBlocked = await app.inject({ method: 'GET', url: '/api/account/deletion-status', headers: { cookie: alice.cookie } });
    expect(statusBlocked.statusCode).toBe(200);
    expect(statusBlocked.json().canDelete).toBe(false);
    expect(statusBlocked.json().blockers.map((b: { groupId: string }) => b.groupId)).toEqual([sharedGroupId]);
    expect(statusBlocked.json().soloGroups).toMatchObject([{ groupId: soloGroupId, action: 'delete' }]);

    // Wrong password / missing DELETE / blocked ownership / bad origin / non-owner transfer rejected.
    expect((await app.inject({ method: 'POST', url: '/api/account/delete', headers: { cookie: alice.cookie, origin: 'https://evil.invalid' }, payload: { password: alice.password, confirm: 'DELETE' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/account/delete', headers: { cookie: alice.cookie, origin: baseURL }, payload: { password: 'wrong-password-123', confirm: 'DELETE' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/account/delete', headers: { cookie: alice.cookie, origin: baseURL }, payload: { password: alice.password, confirm: 'nope' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/account/delete', headers: { cookie: alice.cookie, origin: baseURL }, payload: { password: alice.password, confirm: 'DELETE' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${sharedGroupId}/transfer-ownership`, headers: { cookie: carol.cookie, origin: baseURL }, payload: { newOwnerId: bob.id } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${sharedGroupId}/transfer-ownership`, headers: { cookie: bob.cookie, origin: baseURL }, payload: { newOwnerId: bob.id } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${sharedGroupId}/transfer-ownership`, headers: { cookie: alice.cookie, origin: baseURL }, payload: { newOwnerId: carol.id } })).statusCode).toBe(400);

    // Transfer ownership to Bob -> Alice can delete.
    const transferred = await app.inject({ method: 'POST', url: `/api/groups/${sharedGroupId}/transfer-ownership`, headers: { cookie: alice.cookie, origin: baseURL }, payload: { newOwnerId: bob.id } });
    expect(transferred.statusCode).toBe(200);
    expect(transferred.json()).toEqual({ groupId: sharedGroupId, ownerId: bob.id });

    const deleted = await app.inject({ method: 'POST', url: '/api/account/delete', headers: { cookie: alice.cookie, origin: baseURL }, payload: { password: alice.password, confirm: 'DELETE' } });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: true, alreadyDeleted: false });

    // Both Alice sessions are immediately revoked and sign-in fails.
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: alice.cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: secondAliceCookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', remoteAddress: '192.0.2.46', headers: { origin: baseURL }, payload: { email: alice.email, password: alice.password } })).statusCode).toBe(401);

    // Private records purged, solo group deleted, user & participant anonymized.
    expect((await pool.query('SELECT 1 FROM "group" WHERE id = $1', [soloGroupId])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM "account" WHERE "userId" = $1', [alice.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM "user_payout_method" WHERE "userId" = $1', [alice.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM "notification_preference" WHERE "userId" = $1', [alice.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM "membership" WHERE "userId" = $1', [alice.id])).rowCount).toBe(0);
    const tombstone = await pool.query<{ name: string; email: string; deletedAt: Date | null }>('SELECT name, email, "deletedAt" FROM "user" WHERE id = $1', [alice.id]);
    expect(tombstone.rows[0].name).toBe('Deleted user');
    expect(tombstone.rows[0].email).toBe(`deleted+${alice.id}@deleted.invalid`);
    expect(tombstone.rows[0].deletedAt).not.toBeNull();

    // Shared group and approved proposal stay intact for Bob with Alice shown as Deleted user.
    const bobProp = await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}`, headers: { cookie: bob.cookie } });
    expect(bobProp.statusCode).toBe(200);
    expect(bobProp.json().proposal.status).toBe('APPROVED');
    expect(bobProp.json().versions[2].totalCents).toBe(12000);
    const tpRow = await pool.query<{ displayName: string }>(
      'SELECT "displayName" FROM "transaction_participant" WHERE "subjectId" = $1 AND "userId" = $2',
      [proposalId, alice.id],
    );
    expect(tpRow.rows[0]?.displayName).toBe('Deleted user');

    // Carol (unrelated account) is untouched; friend request to deleted email does not create a friendship.
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: carol.cookie } })).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: '/api/friends/request', headers: { cookie: carol.cookie, origin: baseURL }, payload: { email: alice.email } });
    expect((await pool.query('SELECT 1 FROM "friendship" WHERE "addresseeId" = $1', [alice.id])).rowCount).toBe(0);
  });

  it('prevents concurrent ownership transfer to a user being deleted', async () => {
    const [bob, target] = await Promise.all([48, 49].map(signup));
    const grpRes = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: bob.cookie, origin: baseURL }, payload: { name: 'Race Group' } });
    const groupId = grpRes.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, target.id]);

    // Simulate concurrent account deletion holding FOR UPDATE on target user.
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [target.id]);
      const transferPromise = app.inject({
        method: 'POST',
        url: `/api/groups/${groupId}/transfer-ownership`,
        headers: { cookie: bob.cookie, origin: baseURL },
        payload: { newOwnerId: target.id },
      });
      await new Promise(resolve => setTimeout(resolve, 150));
      await blocker.query('DELETE FROM "membership" WHERE "userId" = $1', [target.id]);
      await blocker.query('UPDATE "user" SET name = \'Deleted user\', email = $2, "deletedAt" = clock_timestamp() WHERE id = $1', [target.id, `deleted+${target.id}@deleted.invalid`]);
      await blocker.query('COMMIT');

      const transferRes = await transferPromise;
      expect(transferRes.statusCode).toBe(400);
      const ownerRow = await pool.query<{ ownerId: string }>('SELECT "ownerId" FROM "group" WHERE id = $1', [groupId]);
      expect(ownerRow.rows[0]?.ownerId).toBe(bob.id);
    } finally {
      blocker.release();
    }
  });
});
