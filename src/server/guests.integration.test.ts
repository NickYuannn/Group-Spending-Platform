import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { GUEST_SESSION_COOKIE_NAME } from '../shared/guest.js';
import { generateGuestToken, hashGuestToken, tokenHashesEqual } from './guests.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for guest identity integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);
const userIds: string[] = [];
const groupIds: string[] = [];

async function signup(index: number) {
  const email = `guest-id-${randomUUID()}@example.test`;
  const result = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `198.51.100.${index + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `User ${index}`, password: 'correct-horse-battery-staple' },
  });
  expect(result.statusCode).toBe(200);
  const id = result.json().user.id as string;
  userIds.push(id);
  const rawCookies = result.headers['set-cookie'];
  const cookies = Array.isArray(rawCookies) ? rawCookies : [String(rawCookies ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='));
  if (!cookie) throw new Error('Missing auth session cookie');
  return { id, email, cookie: cookie.split(';')[0] };
}

function extractGuestCookie(headers: Record<string, unknown>): { header: string; pair: string; value: string } {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  const header = list.find(item => item.startsWith(`${GUEST_SESSION_COOKIE_NAME}=`));
  if (!header) throw new Error('Missing guest session cookie');
  const pair = header.split(';')[0];
  const value = decodeURIComponent(pair.slice(GUEST_SESSION_COOKIE_NAME.length + 1));
  return { header, pair, value };
}

function tokenFromGuestLink(link: string): string {
  return new URLSearchParams(new URL(link).hash.slice(1)).get('guest')!;
}

async function createGroupAndProposal(ownerCookie: string, memberIds: string[], item = 'Coffee Maker') {
  const groupRes = await app.inject({
    method: 'POST',
    url: '/api/groups',
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: { name: `Guest Test Group ${randomUUID().slice(0, 6)}` },
  });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  groupIds.push(groupId);
  const propRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/proposals`,
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: {
      item,
      budgetCents: 10000,
      requirements: 'Shared coffee maker',
      productUrl: 'https://merchant.example/coffee',
      totalCents: 6000,
      participantIds: memberIds,
    },
  });
  expect(propRes.statusCode).toBe(201);
  return { groupId, proposalId: propRes.json().id as string };
}

describe('scoped guest participant identity and sessions', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    if (groupIds.length) {
      const propIdsRes = await pool.query<{ id: string }>('SELECT id FROM "proposal" WHERE "groupId" = ANY($1::text[])', [groupIds]);
      const propIds = propIdsRes.rows.map(r => r.id);
      await pool.query('DELETE FROM "proposal" WHERE "groupId" = ANY($1::text[])', [groupIds]);
      if (propIds.length) {
        await pool.query('DELETE FROM "transaction_preview_link" WHERE "subjectType" = \'proposal\' AND "subjectId" = ANY($1::text[])', [propIds]);
        await pool.query('DELETE FROM "transaction_participant" WHERE "subjectType" = \'proposal\' AND "subjectId" = ANY($1::text[])', [propIds]);
      }
      await pool.query('DELETE FROM "group" WHERE id = ANY($1::text[])', [groupIds]);
    }
    if (userIds.length) {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [userIds]);
    }
    await app.close();
    await pool.end();
  });

  it('uses 256-bit entropy tokens and constant-time hash comparison', () => {
    const a = generateGuestToken();
    const b = generateGuestToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(tokenHashesEqual(hashGuestToken(a), hashGuestToken(a))).toBe(true);
    expect(tokenHashesEqual(hashGuestToken(a), hashGuestToken(b))).toBe(false);
    expect(tokenHashesEqual(hashGuestToken(a), 'short')).toBe(false);
  });

  it('backfills legacy proposal participants and decisions while preserving IDs, amounts and approvals', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const schema = `guest_migration_${randomUUID().replaceAll('-', '')}`;
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      await client.query(`
        CREATE TABLE "user" (id text PRIMARY KEY, name text NOT NULL);
        CREATE TABLE "proposal" (id text PRIMARY KEY, "createdBy" text NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now());
        CREATE TABLE "proposal_version" (id text PRIMARY KEY, "proposalId" text NOT NULL);
        CREATE TABLE "proposal_participant" ("versionId" text NOT NULL, "userId" text NOT NULL REFERENCES "user"(id), "amountCents" integer);
        CREATE TABLE "proposal_decision" ("versionId" text NOT NULL, "userId" text NOT NULL REFERENCES "user"(id), type text NOT NULL, "amountCents" integer, "createdAt" timestamptz NOT NULL DEFAULT now());
      `);
      await client.query(`INSERT INTO "user" (id, name) VALUES ('u1', 'Alex'), ('u2', 'Sam'), ('u3', '   ')`);
      await client.query(`INSERT INTO "proposal" (id, "createdBy") VALUES ('p1', 'u1')`);
      await client.query(`INSERT INTO "proposal_version" (id, "proposalId") VALUES ('v1', 'p1'), ('v2', 'p1')`);
      await client.query(`INSERT INTO "proposal_participant" ("versionId", "userId", "amountCents") VALUES ('v1', 'u1', 2500), ('v1', 'u2', 2500), ('v2', 'u1', 3000), ('v2', 'u2', 2000)`);
      await client.query(`INSERT INTO "proposal_decision" ("versionId", "userId", type, "amountCents") VALUES ('v1', 'u1', 'approve', NULL), ('v1', 'u2', 'counteroffer', 2000), ('v1', 'u3', 'decline', NULL)`);

      const migrationSql = await readFile(new URL('../../drizzle/0011_guest_participant_identity.sql', import.meta.url), 'utf8');
      for (const stmt of migrationSql.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) await client.query(trimmed.replaceAll('"public"."', `"${schema}"."`));
      }

      const tpRows = await client.query<{ id: string; userId: string; kind: string; displayName: string }>(
        'SELECT id, "userId", kind, "displayName" FROM "transaction_participant" ORDER BY "userId"',
      );
      expect(tpRows.rows).toHaveLength(3);
      expect(tpRows.rows.map(r => r.userId)).toEqual(['u1', 'u2', 'u3']);
      expect(tpRows.rows.find(r => r.userId === 'u3')!.displayName).toBe('Participant');
      expect(tpRows.rows.every(r => r.kind === 'registered')).toBe(true);

      // Stable participantId reused across v1 and v2; exact amounts and approvals preserved.
      const ppRows = await client.query<{ versionId: string; userId: string; participantId: string; amountCents: number }>(
        'SELECT "versionId", "userId", "participantId", "amountCents" FROM "proposal_participant" ORDER BY "versionId", "userId"',
      );
      expect(ppRows.rows).toHaveLength(4);
      expect(ppRows.rows.find(r => r.versionId === 'v1' && r.userId === 'u1')!.participantId)
        .toBe(ppRows.rows.find(r => r.versionId === 'v2' && r.userId === 'u1')!.participantId);
      expect(ppRows.rows.find(r => r.versionId === 'v2' && r.userId === 'u1')!.amountCents).toBe(3000);

      const pdRows = await client.query<{ userId: string; type: string; amountCents: number | null; participantId: string }>(
        'SELECT "userId", type, "amountCents", "participantId" FROM "proposal_decision" ORDER BY "userId"',
      );
      expect(pdRows.rows).toHaveLength(3);
      expect(pdRows.rows[0]).toMatchObject({ userId: 'u1', type: 'approve', amountCents: null });
      expect(pdRows.rows[1]).toMatchObject({ userId: 'u2', type: 'counteroffer', amountCents: 2000 });
      expect(pdRows.rows[2]).toMatchObject({ userId: 'u3', type: 'decline', amountCents: null });
      expect((await client.query('SELECT count(*)::int AS count FROM "user"')).rows[0].count).toBe(3);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('enforces token hashing, scoped cookies, origin checks, isolation, no fake users and unchanged registered flows', async () => {
    const owner = await signup(0);
    const member = await signup(1);
    const outsider = await signup(2);
    const { groupId, proposalId } = await createGroupAndProposal(owner.cookie, [owner.id]);
    const { proposalId: otherProposalId } = await createGroupAndProposal(owner.cookie, [owner.id], 'Toaster');

    // Add member to group via existing account-only group invitation flow (must remain unchanged).
    const grpInvite = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    expect(grpInvite.statusCode).toBe(201);
    const grpToken = new URLSearchParams(new URL(grpInvite.json().link).hash.slice(1)).get('invite')!;
    expect((await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: member.cookie, origin: baseURL }, payload: { token: grpToken } })).statusCode).toBe(200);

    // Authorization checks on guest slot creation
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { origin: baseURL }, payload: { displayName: 'Jordan' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: outsider.cookie, origin: baseURL }, payload: { displayName: 'Jordan' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: member.cookie, origin: baseURL }, payload: { displayName: 'Jordan' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: 'https://evil.invalid' }, payload: { displayName: 'Jordan' } })).statusCode).toBe(403);

    const created = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Jordan Guest' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.headers['referrer-policy']).toBe('no-referrer');
    const participantId = created.json().participant.id as string;
    const inviteToken = tokenFromGuestLink(created.json().invitation.link);

    // Raw token MUST NOT be stored in DB.
    const invDb = await pool.query('SELECT "tokenHash" FROM "guest_invitation" WHERE id = $1', [created.json().invitation.id]);
    expect(invDb.rows[0].tokenHash).not.toContain(inviteToken);
    expect(invDb.rows[0].tokenHash).toBe(hashGuestToken(inviteToken));

    // Unauthenticated cross-origin redeem blocked.
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: 'https://evil.invalid' },
      payload: { token: inviteToken },
    })).statusCode).toBe(403);

    // Forged participantId rejected by strict schema.
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: inviteToken, participantId: owner.id },
    })).statusCode).toBe(400);

    // Redeem signed-out.
    const redeemed = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: inviteToken, displayName: 'Jordan' },
    });
    expect(redeemed.statusCode).toBe(200);
    expect(redeemed.headers['cache-control']).toBe('no-store');
    expect(redeemed.headers['referrer-policy']).toBe('no-referrer');
    expect(redeemed.json()).toMatchObject({
      participantId,
      subjectType: 'proposal',
      subjectId: proposalId,
      displayName: 'Jordan',
      resumed: false,
      conflictWithSignedInUser: false,
    });
    const guestCookie = extractGuestCookie(redeemed.headers);
    expect(guestCookie.header).toContain('HttpOnly');
    expect(guestCookie.header).toContain('SameSite=Lax');
    expect(guestCookie.header).toContain('Path=/api/guest');

    // Session token MUST NOT be stored raw in DB.
    const sessDb = await pool.query('SELECT "tokenHash" FROM "guest_session" WHERE "participantId" = $1', [participantId]);
    expect(sessDb.rows[0].tokenHash).not.toContain(guestCookie.value);
    expect(sessDb.rows[0].tokenHash).toBe(hashGuestToken(guestCookie.value));

    // No fake registered user account created and no group membership granted.
    const guestTp = await pool.query<{ kind: string; userId: string | null }>('SELECT kind, "userId" FROM "transaction_participant" WHERE id = $1', [participantId]);
    expect(guestTp.rows[0]).toEqual({ kind: 'guest', userId: null });
    expect((await pool.query('SELECT count(*)::int AS count FROM "user" WHERE id = $1 OR name ILIKE \'%Jordan%\'', [participantId])).rows[0].count).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM "membership" WHERE "groupId" = $1', [groupId])).rows[0].count).toBe(2);

    // Repeat visit from SAME active guest session resumes cleanly.
    const resumed = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { cookie: guestCookie.pair, origin: baseURL },
      payload: { token: inviteToken },
    });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().resumed).toBe(true);

    // Forwarded/replayed link from another device WITHOUT matching cookie is denied.
    const replay = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: inviteToken },
    });
    expect(replay.statusCode).toBe(409);

    // Strict isolation: guest cookie denied on registered routes; Better Auth session denied on guest routes.
    for (const url of ['/api/me', '/api/groups', `/api/groups/${groupId}`, `/api/proposals/${proposalId}`, `/api/proposals/${otherProposalId}`]) {
      expect((await app.inject({ method: 'GET', url, headers: { cookie: guestCookie.pair } })).statusCode).toBe(401);
    }
    expect((await app.inject({ method: 'GET', url: '/api/guest/session', headers: { cookie: owner.cookie } })).statusCode).toBe(401);

    // Cross-transaction probing returns 404.
    expect((await app.inject({ method: 'GET', url: `/api/guest/transactions/proposal/${otherProposalId}`, headers: { cookie: guestCookie.pair } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/guest/transactions/receipt/${proposalId}`, headers: { cookie: guestCookie.pair } })).statusCode).toBe(404);

    // Scoped transaction view contains ONLY permitted fields (no groupId, emails, registered userIds).
    const scoped = await app.inject({ method: 'GET', url: '/api/guest/transaction', headers: { cookie: guestCookie.pair, 'x-participant-id': owner.id } });
    expect(scoped.statusCode).toBe(200);
    const body = scoped.json();
    expect(body.subjectId).toBe(proposalId);
    expect(body.yourParticipant.participantId).toBe(participantId);
    const rawJson = JSON.stringify(body);
    expect(rawJson).not.toContain(owner.email);
    expect(rawJson).not.toContain(owner.id);
    expect(rawJson).not.toContain(groupId);
  });

  it('handles concurrent redemption, session expiry across time zones, lock-wait expiry and lost-device recovery', async () => {
    const owner = await signup(10);
    const { proposalId } = await createGroupAndProposal(owner.cookie, [owner.id], 'Kettle');

    // Concurrent redemption: exactly one 200 and one 409, one active session.
    const slot1 = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Race Guest' },
    });
    const tok1 = tokenFromGuestLink(slot1.json().invitation.link);
    const [r1, r2] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: tok1 } }),
      app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: tok1 } }),
    ]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
    const activeWinner = r1.statusCode === 200 ? r1 : r2;
    const activeCookie = extractGuestCookie(activeWinner.headers);
    const p1Id = slot1.json().participant.id as string;

    // Coexistence conflict warning when a signed-in user cookie is also present.
    const conflictCheck = await app.inject({
      method: 'GET',
      url: '/api/guest/session',
      headers: { cookie: `${owner.cookie}; ${activeCookie.pair}` },
    });
    expect(conflictCheck.statusCode).toBe(200);
    expect(conflictCheck.json().conflictWithSignedInUser).toBe(true);

    // Lost-device recovery: issuing a recovery invite immediately revokes old active session.
    const recRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests/${p1Id}/invitations`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {},
    });
    expect(recRes.statusCode).toBe(201);
    expect(recRes.json().purpose).toBe('recovery');
    expect((await app.inject({ method: 'GET', url: '/api/guest/session', headers: { cookie: activeCookie.pair } })).statusCode).toBe(401);

    const recToken = tokenFromGuestLink(recRes.json().link);
    const recRedeem = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: recToken },
    });
    expect(recRedeem.statusCode).toBe(200);
    const recoveredCookie = extractGuestCookie(recRedeem.headers);
    expect((await app.inject({ method: 'GET', url: '/api/guest/session', headers: { cookie: recoveredCookie.pair } })).statusCode).toBe(200);
    // DB enforces at most one active session per participant.
    const activeCount = await pool.query('SELECT count(*)::int AS count FROM "guest_session" WHERE "participantId" = $1 AND "revokedAt" IS NULL', [p1Id]);
    expect(activeCount.rows[0].count).toBe(1);

    // Explicit organizer session revocation takes effect immediately.
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${p1Id}/sessions`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/guest/session', headers: { cookie: recoveredCookie.pair } })).statusCode).toBe(401);

    // Revoking an unredeemed invitation immediately blocks redemption.
    const slot2 = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Revoked Guest' },
    });
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${slot2.json().participant.id}/invitations/${slot2.json().invitation.id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(204);
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: tokenFromGuestLink(slot2.json().invitation.link) },
    })).statusCode).toBe(409);

    // Expiry across lock wait uses clock_timestamp(), not transaction-start NOW().
    const slot3 = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Expiring Guest' },
    });
    await pool.query('UPDATE "guest_invitation" SET "expiresAt" = clock_timestamp() + INTERVAL \'1 second\' WHERE id = $1', [slot3.json().invitation.id]);
    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM "guest_invitation" WHERE id = $1 FOR UPDATE', [slot3.json().invitation.id]);
      const pending = app.inject({
        method: 'POST',
        url: '/api/guest/redeem',
        headers: { origin: baseURL },
        payload: { token: tokenFromGuestLink(slot3.json().invitation.link) },
      });
      await new Promise(resolve => setTimeout(resolve, 1500));
      await locker.query('COMMIT');
      expect((await pending).statusCode).toBe(409);
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }

    // Session expiry is evaluated strictly via timestamptz against clock_timestamp() across time zones.
    const slot4 = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'TZ Guest' },
    });
    const r4 = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: tokenFromGuestLink(slot4.json().invitation.link) },
    });
    const tzCookie = extractGuestCookie(r4.headers);
    await pool.query(
      'UPDATE "guest_session" SET "createdAt" = clock_timestamp() - INTERVAL \'2 hours\', "expiresAt" = (clock_timestamp() AT TIME ZONE \'America/New_York\' - INTERVAL \'1 second\') AT TIME ZONE \'America/New_York\' WHERE "participantId" = $1',
      [slot4.json().participant.id],
    );
    expect((await app.inject({ method: 'GET', url: '/api/guest/session', headers: { cookie: tzCookie.pair } })).statusCode).toBe(401);

    // Guest logout revokes session server-side and clears cookie.
    const slot5 = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Logout Guest' },
    });
    const r5 = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: tokenFromGuestLink(slot5.json().invitation.link) },
    });
    const logoutCookie = extractGuestCookie(r5.headers);
    const out = await app.inject({ method: 'POST', url: '/api/guest/logout', headers: { cookie: logoutCookie.pair, origin: baseURL } });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await app.inject({ method: 'GET', url: '/api/guest/session', headers: { cookie: logoutCookie.pair } })).statusCode).toBe(401);
  }, 15000);

  it('rejects repeat-visit resume if session is revoked while redeem waits for lock, and avoids deadlocks against recovery issuance', async () => {
    const owner = await signup(15);
    const { proposalId } = await createGroupAndProposal(owner.cookie, [owner.id], 'Espresso');

    // Regression for Finding 1: session revoked while repeat-visit redeem is waiting on lock.
    const slot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Resume Race Guest' },
    });
    const pId = slot.json().participant.id as string;
    const tok = tokenFromGuestLink(slot.json().invitation.link);
    const firstRedeem = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: tok },
    });
    expect(firstRedeem.statusCode).toBe(200);
    const cookie = extractGuestCookie(firstRedeem.headers);

    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM "guest_invitation" WHERE id = $1 FOR UPDATE', [slot.json().invitation.id]);
      const pendingResume = app.inject({
        method: 'POST',
        url: '/api/guest/redeem',
        headers: { cookie: cookie.pair, origin: baseURL },
        payload: { token: tok },
      });
      await new Promise(resolve => setTimeout(resolve, 150));
      // Revoke the session directly while redeem is blocked on lock.
      await locker.query('UPDATE "guest_session" SET "revokedAt" = clock_timestamp(), "revokedReason" = \'test_race\' WHERE "participantId" = $1 AND "revokedAt" IS NULL', [pId]);
      await locker.query('COMMIT');
      const resumeRes = await pendingResume;
      expect(resumeRes.statusCode).toBe(409);
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }

    // Concurrent recovery issuance vs. redemption must never deadlock (no 500 responses).
    const slot2 = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Lock Order Guest' },
    });
    const p2Id = slot2.json().participant.id as string;
    const tok2 = tokenFromGuestLink(slot2.json().invitation.link);
    const [redeemRes, recoveryRes] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: tok2 } }),
      app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests/${p2Id}/invitations`, headers: { cookie: owner.cookie, origin: baseURL }, payload: {} }),
    ]);
    expect([200, 409]).toContain(redeemRes.statusCode);
    expect(recoveryRes.statusCode).toBe(201);
  }, 15000);

  it('supports organizer guest listing, invite-preview states, separate non-authorizing preview links and closed proposal guard', async () => {
    const owner = await signup(20);
    const member = await signup(21);
    const outsider = await signup(22);
    const { groupId, proposalId } = await createGroupAndProposal(owner.cookie, [owner.id], 'Blender');

    // Join member via standard account-only group invite.
    const grpInv = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    const grpTok = new URLSearchParams(new URL(grpInv.json().link).hash.slice(1)).get('invite')!;
    expect((await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: member.cookie, origin: baseURL }, payload: { token: grpTok } })).statusCode).toBe(200);

    // Organizer-only GET /api/proposals/:id/guests
    expect((await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}/guests` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: outsider.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: member.cookie } })).statusCode).toBe(403);

    const slot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Casey' },
    });
    expect(slot.statusCode).toBe(201);
    const inviteToken = tokenFromGuestLink(slot.json().invitation.link);

    // Listing exposes metadata only — never raw tokens or hashes.
    const listRes = await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie } });
    expect(listRes.statusCode).toBe(200);
    const listRaw = JSON.stringify(listRes.json());
    expect(listRaw).not.toContain(inviteToken);
    expect(listRaw).not.toContain(hashGuestToken(inviteToken));
    expect(listRes.json().guests).toHaveLength(1);
    expect(listRes.json().guests[0].displayName).toBe('Casey');

    // Invite-preview (valid, signed out, no sensitive fields).
    const invPrev = await app.inject({ method: 'POST', url: '/api/guest/invite-preview', headers: { origin: baseURL }, payload: { token: inviteToken } });
    expect(invPrev.statusCode).toBe(200);
    expect(invPrev.json()).toMatchObject({ state: 'valid', item: 'Blender', participantDisplayName: 'Casey', conflictWithSignedInUser: false });
    const invPrevRaw = JSON.stringify(invPrev.json());
    expect(invPrevRaw).not.toContain(owner.email);
    expect(invPrevRaw).not.toContain(owner.id);
    expect(invPrevRaw).not.toContain(groupId);
    expect(invPrevRaw).not.toContain('merchant.example');

    // Invalid token state.
    const badPrev = await app.inject({ method: 'POST', url: '/api/guest/invite-preview', headers: { origin: baseURL }, payload: { token: generateGuestToken() } });
    expect(badPrev.statusCode).toBe(409);
    expect(badPrev.json().state).toBe('invalid');

    // Redeem then verify resumable vs already_redeemed.
    const red = await app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: inviteToken, displayName: 'Casey B' } });
    expect(red.statusCode).toBe(200);
    const guestCookie = extractGuestCookie(red.headers);
    const resumable = await app.inject({ method: 'POST', url: '/api/guest/invite-preview', headers: { cookie: guestCookie.pair, origin: baseURL }, payload: { token: inviteToken } });
    expect(resumable.statusCode).toBe(200);
    expect(resumable.json().state).toBe('resumable');
    const replayed = await app.inject({ method: 'POST', url: '/api/guest/invite-preview', headers: { origin: baseURL }, payload: { token: inviteToken } });
    expect(replayed.statusCode).toBe(409);
    expect(replayed.json().state).toBe('already_redeemed');

    // Revoked and expired invite-preview states.
    const revSlot = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'Rev' } });
    await app.inject({ method: 'DELETE', url: `/api/proposals/${proposalId}/guests/${revSlot.json().participant.id}/invitations/${revSlot.json().invitation.id}`, headers: { cookie: owner.cookie, origin: baseURL } });
    const revPrev = await app.inject({ method: 'POST', url: '/api/guest/invite-preview', headers: { origin: baseURL }, payload: { token: tokenFromGuestLink(revSlot.json().invitation.link) } });
    expect(revPrev.statusCode).toBe(409);
    expect(revPrev.json().state).toBe('revoked');

    const expSlot = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'Exp' } });
    await pool.query('UPDATE "guest_invitation" SET "createdAt" = clock_timestamp() - INTERVAL \'2 hours\', "expiresAt" = clock_timestamp() - INTERVAL \'1 second\' WHERE id = $1', [expSlot.json().invitation.id]);
    const expPrev = await app.inject({ method: 'POST', url: '/api/guest/invite-preview', headers: { origin: baseURL }, payload: { token: tokenFromGuestLink(expSlot.json().invitation.link) } });
    expect(expPrev.statusCode).toBe(409);
    expect(expPrev.json().state).toBe('expired');

    // Separate read-only preview link: minimal fields only, CANNOT redeem!
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/preview-link`, headers: { cookie: member.cookie, origin: baseURL }, payload: {} })).statusCode).toBe(403);
    const pvRes = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/preview-link`, headers: { cookie: owner.cookie, origin: baseURL }, payload: {} });
    expect(pvRes.statusCode).toBe(201);
    const pvToken = new URLSearchParams(new URL(pvRes.json().link).hash.slice(1)).get('preview')!;
    const pvBody = await app.inject({ method: 'POST', url: '/api/guest/preview', headers: { origin: baseURL }, payload: { token: pvToken } });
    expect(pvBody.statusCode).toBe(200);
    expect(pvBody.json()).toMatchObject({ state: 'valid', item: 'Blender', totalCents: 6000, currency: 'USD', participantCount: 1 });
    const pvRaw = JSON.stringify(pvBody.json());
    expect(pvRaw).not.toContain('Casey');
    expect(pvRaw).not.toContain(owner.email);
    expect(pvRaw).not.toContain('merchant.example');
    expect(pvRaw).not.toContain(groupId);
    // Preview token MUST NOT redeem a guest slot.
    expect((await app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: pvToken } })).statusCode).toBe(409);
    // Invalid preview token state.
    expect((await app.inject({ method: 'POST', url: '/api/guest/preview', headers: { origin: baseURL }, payload: { token: generateGuestToken() } })).json().state).toBe('invalid');
    // Rotating preview link invalidates previous token.
    const pvRes2 = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/preview-link`, headers: { cookie: owner.cookie, origin: baseURL }, payload: {} });
    expect(pvRes2.statusCode).toBe(201);
    const pvToken2 = new URLSearchParams(new URL(pvRes2.json().link).hash.slice(1)).get('preview')!;
    expect((await app.inject({ method: 'POST', url: '/api/guest/preview', headers: { origin: baseURL }, payload: { token: pvToken } })).json().state).toBe('revoked');
    // Expired preview token state.
    await pool.query('UPDATE "transaction_preview_link" SET "createdAt" = clock_timestamp() - INTERVAL \'2 hours\', "expiresAt" = clock_timestamp() - INTERVAL \'1 second\' WHERE id = $1', [pvRes2.json().id]);
    expect((await app.inject({ method: 'POST', url: '/api/guest/preview', headers: { origin: baseURL }, payload: { token: pvToken2 } })).json().state).toBe('expired');
    // Revoke a fresh preview link.
    const pvRes3 = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/preview-link`, headers: { cookie: owner.cookie, origin: baseURL }, payload: {} });
    const pvToken3 = new URLSearchParams(new URL(pvRes3.json().link).hash.slice(1)).get('preview')!;
    expect((await app.inject({ method: 'DELETE', url: `/api/proposals/${proposalId}/preview-link`, headers: { cookie: owner.cookie, origin: baseURL } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/api/guest/preview', headers: { origin: baseURL }, payload: { token: pvToken3 } })).json().state).toBe('revoked');

    // Closed/settled proposal status guard blocks new guest slot creation.
    await pool.query('UPDATE "proposal" SET status = \'SETTLED\' WHERE id = $1', [proposalId]);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'Late Guest' } })).statusCode).toBe(409);
  }, 15000);
});
