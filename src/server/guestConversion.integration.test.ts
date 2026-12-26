import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { GUEST_SESSION_COOKIE_NAME } from '../shared/guest.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for guest conversion integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);

let ipCounter = 10;

async function signup(label: string) {
  const ip = `198.51.100.${ipCounter++}`;
  const email = `guest-conv-${label}-${randomUUID()}@example.test`;
  const result = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: ip,
    headers: { origin: baseURL },
    payload: { email, name: `User ${label}`, password: 'correct-horse-battery-staple' },
  });
  expect(result.statusCode).toBe(200);
  const id = result.json().user.id as string;
  const rawCookies = result.headers['set-cookie'];
  const cookies = Array.isArray(rawCookies) ? rawCookies : [String(rawCookies ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='));
  if (!cookie) throw new Error('Missing auth session cookie');
  return { id, email, cookie: cookie.split(';')[0] };
}

function extractGuestCookie(headers: Record<string, unknown>): { header: string; pair: string } {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  const header = list.find(item => item.startsWith(`${GUEST_SESSION_COOKIE_NAME}=`));
  if (!header) throw new Error('Missing guest session cookie');
  return { header, pair: header.split(';')[0] };
}

function tokenFromGuestLink(link: string): string {
  return new URLSearchParams(new URL(link).hash.slice(1)).get('guest')!;
}

async function createGroupAndProposal(ownerCookie: string, memberIds: string[], item = 'Shared Espresso Grinder', totalCents = 9000) {
  const groupRes = await app.inject({
    method: 'POST',
    url: '/api/groups',
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: { name: `Conversion Group ${randomUUID().slice(0, 6)}` },
  });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;

  const propRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/proposals`,
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: {
      item,
      budgetCents: 15000,
      requirements: 'Conical burr grinder',
      productUrl: 'https://merchant.example/grinder',
      totalCents,
      participantIds: memberIds,
    },
  });
  expect(propRes.statusCode).toBe(201);
  return { groupId, proposalId: propRes.json().id as string };
}

async function createAndRedeemGuest(ownerCookie: string, proposalId: string, displayName: string) {
  const created = await app.inject({
    method: 'POST',
    url: `/api/proposals/${proposalId}/guests`,
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: { displayName },
  });
  expect(created.statusCode).toBe(201);
  const participantId = created.json().participant.id as string;
  const inviteId = created.json().invitation.id as string;
  const inviteToken = tokenFromGuestLink(created.json().invitation.link);

  const redeemed = await app.inject({
    method: 'POST',
    url: '/api/guest/redeem',
    headers: { origin: baseURL },
    payload: { token: inviteToken },
  });
  expect(redeemed.statusCode).toBe(200);
  const guestCookie = extractGuestCookie(redeemed.headers).pair;
  return { participantId, inviteId, inviteToken, guestCookie };
}

describe('guest-to-account conversion and participation history (#92)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('requires both active guest session and signed-in account, enforces origin and strict confirm body', async () => {
    const owner = await signup('auth-owner');
    const convertUser = await signup('auth-target');
    const { proposalId } = await createGroupAndProposal(owner.cookie, [owner.id]);
    const guest = await createAndRedeemGuest(owner.cookie, proposalId, 'Jordan');

    // Mismatched origin -> 403
    const badOrigin = await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: 'https://evil.invalid', cookie: `${convertUser.cookie}; ${guest.guestCookie}` },
      payload: { confirm: true },
    });
    expect(badOrigin.statusCode).toBe(403);

    // Missing both cookies -> 401
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL },
      payload: { confirm: true },
    })).statusCode).toBe(401);

    // Missing guest session -> 401
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: convertUser.cookie },
      payload: { confirm: true },
    })).statusCode).toBe(401);

    // Missing auth session -> 401
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: guest.guestCookie },
      payload: { confirm: true },
    })).statusCode).toBe(401);

    // Missing or false confirm -> 400
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: `${convertUser.cookie}; ${guest.guestCookie}` },
      payload: {},
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: `${convertUser.cookie}; ${guest.guestCookie}` },
      payload: { confirm: false },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: `${convertUser.cookie}; ${guest.guestCookie}` },
      payload: { confirm: true, extra: 'nope' },
    })).statusCode).toBe(400);

    // History endpoint requires auth session (guest cookie alone -> 401)
    expect((await app.inject({ method: 'GET', url: '/api/account/converted-activity' })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'GET',
      url: '/api/account/converted-activity',
      headers: { cookie: guest.guestCookie },
    })).statusCode).toBe(401);
  });

  it('rejects revoked or expired guest sessions with 401', async () => {
    const owner = await signup('exp-owner');
    const target = await signup('exp-target');
    const { proposalId } = await createGroupAndProposal(owner.cookie, [owner.id]);

    const revokedGuest = await createAndRedeemGuest(owner.cookie, proposalId, 'Revoked Guest');
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${revokedGuest.participantId}/sessions`,
      headers: { origin: baseURL, cookie: owner.cookie },
    });
    expect(revokeRes.statusCode).toBe(204);
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: `${target.cookie}; ${revokedGuest.guestCookie}` },
      payload: { confirm: true },
    })).statusCode).toBe(401);

    const expiredGuest = await createAndRedeemGuest(owner.cookie, proposalId, 'Expired Guest');
    await pool.query(
      `UPDATE "guest_session"
       SET "createdAt" = clock_timestamp() - INTERVAL '2 hours',
           "expiresAt" = clock_timestamp() - INTERVAL '1 hour'
       WHERE "participantId" = $1`,
      [expiredGuest.participantId],
    );
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: `${target.cookie}; ${expiredGuest.guestCookie}` },
      payload: { confirm: true },
    })).statusCode).toBe(401);
  });

  it('atomically converts guest identity, preserves amounts/decisions, revokes guest credentials, grants no group membership, and isolates history', async () => {
    const owner = await signup('conv-owner');
    const guestAccount = await signup('conv-guest');
    const otherUser = await signup('conv-other');
    const { groupId, proposalId } = await createGroupAndProposal(owner.cookie, [owner.id], 'Cast Iron Dutch Oven', 12000);
    const { proposalId: unrelatedProposalId } = await createGroupAndProposal(owner.cookie, [owner.id], 'Unrelated Blender', 8000);
    const guest = await createAndRedeemGuest(owner.cookie, proposalId, 'Alex Guest');

    // Seed versioned guest allocation and decision (guest userId IS NULL before conversion).
    const vRes = await pool.query<{ id: string }>(
      'SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = 1',
      [proposalId],
    );
    const versionId = vRes.rows[0].id;
    await pool.query(
      'INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents") VALUES ($1, $2, NULL, $3)',
      [versionId, guest.participantId, 4525],
    );
    await pool.query(
      'INSERT INTO "proposal_decision" ("versionId", "participantId", "userId", type, "amountCents") VALUES ($1, $2, NULL, $3, $4)',
      [versionId, guest.participantId, 'approve', 4525],
    );
    // Also insert an unredeemed invitation row to verify conversion revokes it cleanly.
    const strayInviteId = randomUUID();
    await pool.query(
      `INSERT INTO "guest_invitation" (id, "participantId", "subjectType", "subjectId", "tokenHash", purpose, "createdBy", "expiresAt")
       VALUES ($1, $2, 'proposal', $3, $4, 'recovery', $5, clock_timestamp() + INTERVAL '24 hours')`,
      [strayInviteId, guest.participantId, proposalId, `unredeemed-hash-${strayInviteId}`, owner.id],
    );

    const convertRes = await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: `${guestAccount.cookie}; ${guest.guestCookie}` },
      payload: { confirm: true },
    });
    expect(convertRes.statusCode).toBe(200);
    expect(convertRes.headers['cache-control']).toBe('no-store');
    expect(convertRes.headers['referrer-policy']).toBe('no-referrer');
    expect(convertRes.json()).toEqual({
      participantId: guest.participantId,
      subjectType: 'proposal',
      subjectId: proposalId,
      status: 'converted',
      convertedToUserId: guestAccount.id,
      groupMembershipGranted: false,
    });

    // Cookie cleared immediately.
    const cleared = extractGuestCookie(convertRes.headers).header;
    expect(cleared).toContain('Max-Age=0');

    // Stable participantId, amounts, and decision attribution preserved.
    const tpRow = await pool.query<{ kind: string; status: string; userId: string }>(
      'SELECT kind, status, "userId" FROM "transaction_participant" WHERE id = $1',
      [guest.participantId],
    );
    expect(tpRow.rows[0]).toEqual({ kind: 'guest', status: 'converted', userId: guestAccount.id });

    const ppRow = await pool.query<{ participantId: string; userId: string | null; amountCents: number }>(
      'SELECT "participantId", "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 AND "participantId" = $2',
      [versionId, guest.participantId],
    );
    expect(ppRow.rows[0]).toEqual({ participantId: guest.participantId, userId: null, amountCents: 4525 });

    const pdRow = await pool.query<{ participantId: string; userId: string | null; type: string; amountCents: number }>(
      'SELECT "participantId", "userId", type, "amountCents" FROM "proposal_decision" WHERE "versionId" = $1 AND "participantId" = $2',
      [versionId, guest.participantId],
    );
    expect(pdRow.rows[0]).toEqual({ participantId: guest.participantId, userId: null, type: 'approve', amountCents: 4525 });

    // Non-member converted guest's userId MUST NOT leak in GET /api/proposals/:id,
    // and mixed-proposal guards (revision & sandbox funding) must still reject cleanly with 409.
    const propDetail = await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}`, headers: { cookie: owner.cookie } });
    expect(propDetail.statusCode).toBe(200);
    expect(JSON.stringify(propDetail.json())).not.toContain(guestAccount.id);

    const revAttempt = await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/revision`,
      headers: { origin: baseURL, cookie: owner.cookie },
      payload: {
        expectedVersion: 1,
        item: 'Converted Chair',
        budgetCents: 10000,
        requirements: 'Updated',
        productUrl: 'https://merchant.example/chair',
        totalCents: 9050,
        participantIds: [owner.id],
        buyerId: owner.id,
        allocation: { mode: 'equal' },
      },
    });
    expect(revAttempt.statusCode).toBe(409);

    const fundAttempt = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/funding/start`,
      headers: { origin: baseURL, cookie: owner.cookie },
      payload: { expectedVersion: 1, idempotencyKey: `conv-fund-${randomUUID()}` },
    });
    expect(fundAttempt.statusCode).toBe(409);

    // Guest session revoked immediately with reason converted_to_account.
    const sessRow = await pool.query<{ revokedAt: Date | null; revokedReason: string | null }>(
      'SELECT "revokedAt", "revokedReason" FROM "guest_session" WHERE "participantId" = $1',
      [guest.participantId],
    );
    expect(sessRow.rows.every(r => r.revokedAt !== null && r.revokedReason === 'converted_to_account')).toBe(true);

    // Unredeemed guest invitations revoked immediately with revokedBy = converted user.
    const strayInviteRow = await pool.query<{ revokedAt: Date | null; revokedBy: string | null }>(
      'SELECT "revokedAt", "revokedBy" FROM "guest_invitation" WHERE id = $1',
      [strayInviteId],
    );
    expect(strayInviteRow.rows[0].revokedAt).not.toBeNull();
    expect(strayInviteRow.rows[0].revokedBy).toBe(guestAccount.id);

    // Superseded guest session can no longer access guest routes or re-convert.
    expect((await app.inject({
      method: 'GET',
      url: '/api/guest/transaction',
      headers: { cookie: guest.guestCookie },
    })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: `${guestAccount.cookie}; ${guest.guestCookie}` },
      payload: { confirm: true },
    })).statusCode).toBe(401);

    // Audit event recorded without secrets/PII.
    const auditRes = await pool.query<{ action: string; actorId: string; environment: string; isSimulated: boolean; details: string }>(
      `SELECT action, "actorId", environment, "isSimulated", details
       FROM "audit_event"
       WHERE "proposalId" = $1 AND action = 'guest.converted_to_account'`,
      [proposalId],
    );
    expect(auditRes.rowCount).toBe(1);
    expect(auditRes.rows[0]).toMatchObject({
      action: 'guest.converted_to_account',
      actorId: guestAccount.id,
      environment: 'pilot',
      isSimulated: false,
    });
    expect(auditRes.rows[0].details).toContain(guest.participantId);
    expect(auditRes.rows[0].details).not.toContain(guestAccount.email);
    expect(auditRes.rows[0].details).not.toContain('Alex Guest');

    // NO membership row created; group and unrelated proposals remain inaccessible.
    const membershipRes = await pool.query(
      'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2',
      [groupId, guestAccount.id],
    );
    expect(membershipRes.rowCount).toBe(0);
    expect((await app.inject({
      method: 'GET',
      url: `/api/groups/${groupId}`,
      headers: { cookie: guestAccount.cookie },
    })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'GET',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: guestAccount.cookie },
    })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'GET',
      url: `/api/proposals/${unrelatedProposalId}`,
      headers: { cookie: guestAccount.cookie },
    })).statusCode).toBe(404);

    // Converted history returns safe scoped fields ONLY to the converted user.
    const ownHistory = await app.inject({
      method: 'GET',
      url: '/api/account/converted-activity',
      headers: { cookie: guestAccount.cookie },
    });
    expect(ownHistory.statusCode).toBe(200);
    expect(ownHistory.headers['cache-control']).toBe('no-store');
    const items = ownHistory.json().items as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      participantId: guest.participantId,
      subjectType: 'proposal',
      subjectId: proposalId,
      displayName: 'Alex Guest',
      item: 'Cast Iron Dutch Oven',
      status: 'DRAFT',
      currentVersion: 1,
      totalCents: 12000,
      yourShareCents: 4525,
    });
    expect(typeof items[0].convertedAt).toBe('string');
    expect(items[0]).not.toHaveProperty('groupId');
    expect(items[0]).not.toHaveProperty('groupName');
    expect(JSON.stringify(items[0])).not.toContain(owner.email);
    expect(JSON.stringify(items[0])).not.toContain(owner.id);

    // Other accounts see zero converted rows from guestAccount.
    const otherHistory = await app.inject({
      method: 'GET',
      url: '/api/account/converted-activity',
      headers: { cookie: otherUser.cookie },
    });
    expect(otherHistory.statusCode).toBe(200);
    expect(otherHistory.json().items).toEqual([]);
  });

  it('prevents concurrent double conversion and participant collisions', async () => {
    const owner = await signup('race-owner');
    const target = await signup('race-target');
    const { proposalId } = await createGroupAndProposal(owner.cookie, [owner.id]);

    // Participant collision: owner already has a registered transaction_participant row on this proposal.
    const collisionGuest = await createAndRedeemGuest(owner.cookie, proposalId, 'Collision Guest');
    const collisionRes = await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { origin: baseURL, cookie: `${owner.cookie}; ${collisionGuest.guestCookie}` },
      payload: { confirm: true },
    });
    expect(collisionRes.statusCode).toBe(409);
    expect(collisionRes.json().code).toBe('already_participant');

    // Verify collision left the guest slot intact and unconverted.
    const stillGuest = await pool.query<{ status: string; userId: string | null }>(
      'SELECT status, "userId" FROM "transaction_participant" WHERE id = $1',
      [collisionGuest.participantId],
    );
    expect(stillGuest.rows[0]).toEqual({ status: 'active', userId: null });

    // Concurrent conversion race on same guest session -> single 200, loser 409 (or 401 if checked after revoke).
    const raceGuest = await createAndRedeemGuest(owner.cookie, proposalId, 'Race Guest');
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/guest/convert',
        headers: { origin: baseURL, cookie: `${target.cookie}; ${raceGuest.guestCookie}` },
        payload: { confirm: true },
      }),
      app.inject({
        method: 'POST',
        url: '/api/guest/convert',
        headers: { origin: baseURL, cookie: `${target.cookie}; ${raceGuest.guestCookie}` },
        payload: { confirm: true },
      }),
    ]);
    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses[0]).toBe(200);
    expect([401, 409]).toContain(statuses[1]);

    const audits = await pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM "audit_event"
       WHERE "proposalId" = $1 AND action = 'guest.converted_to_account' AND details LIKE $2`,
      [proposalId, `%${raceGuest.participantId}%`],
    );
    expect(audits.rows[0].cnt).toBe(1);
  });
});
