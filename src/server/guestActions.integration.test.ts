import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { GUEST_SESSION_COOKIE_NAME } from '../shared/guest.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for guest actions integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);

async function signup(index: number) {
  const email = `guest-act-${randomUUID()}@example.test`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `203.0.113.${index + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `Member ${index}`, password: 'correct-horse-battery-staple' },
  });
  expect(res.statusCode).toBe(200);
  const id = res.json().user.id as string;
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : [String(raw ?? '')];
  const cookie = list.find(item => item.includes('session_token='))!.split(';')[0];
  return { id, email, cookie };
}

function guestCookiePair(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  const hit = list.find(item => item.startsWith(`${GUEST_SESSION_COOKIE_NAME}=`));
  if (!hit) throw new Error('Missing guest session cookie');
  return hit.split(';')[0];
}

function tokenFromLink(link: string): string {
  return new URLSearchParams(new URL(link).hash.slice(1)).get('guest')!;
}

describe('guest negotiation, approval, claim and external payment reporting (#93)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('runs mixed registered + guest negotiation, rounding, counteroffer, unanimous approval, and shared settlement reporting', async () => {
    const owner = await signup(0);
    const member = await signup(1);
    const outsider = await signup(2);

    const groupRes = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { name: 'Mixed Split Crew' },
    });
    expect(groupRes.statusCode).toBe(201);
    const groupId = groupRes.json().id as string;

    const grpInv = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    const grpTok = new URLSearchParams(new URL(grpInv.json().link).hash.slice(1)).get('invite')!;
    expect((await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: member.cookie, origin: baseURL }, payload: { token: grpTok } })).statusCode).toBe(200);

    // Create a $100.00 (10000 cents) proposal with owner + member, submit it (v2), and designate owner as buyer (v3).
    const createProp = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Patio Heater',
        budgetCents: 12000,
        requirements: 'Shared patio heater',
        productUrl: 'https://merchant.example/heater',
        totalCents: 10000,
        participantIds: [owner.id, member.id],
      },
    });
    expect(createProp.statusCode).toBe(201);
    const proposalId = createProp.json().id as string;

    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/submit`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/revision`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        expectedVersion: 2,
        item: 'Patio Heater',
        budgetCents: 12000,
        requirements: 'Shared patio heater',
        productUrl: 'https://merchant.example/heater',
        totalCents: 10000,
        participantIds: [owner.id, member.id],
        buyerId: owner.id,
        allocation: { mode: 'equal' },
      },
    })).statusCode).toBe(200);

    // Create guest slot and redeem signed out.
    const guestSlot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Jordan' },
    });
    expect(guestSlot.statusCode).toBe(201);
    const guestParticipantId = guestSlot.json().participant.id as string;
    const guestRedeem = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: tokenFromLink(guestSlot.json().invitation.link) },
    });
    expect(guestRedeem.statusCode).toBe(200);
    const guestCookie = guestCookiePair(guestRedeem.headers);

    // Unassigned guest cannot approve or respond yet (403).
    expect((await app.inject({ method: 'POST', url: '/api/guest/approve', headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 3 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/guest/respond', headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 3, type: 'decline' } })).statusCode).toBe(403);

    // Non-organizer and outsider cannot assign guests.
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests/${guestParticipantId}/assign`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 3 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests/${guestParticipantId}/assign`, headers: { cookie: outsider.cookie, origin: baseURL }, payload: { expectedVersion: 3 } })).statusCode).toBe(404);

    // Organizer assigns guest equally across 3 participants ($100.00 -> 3334/3333/3333 exact cents!) creating v4.
    const assigned = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests/${guestParticipantId}/assign`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 3 },
    });
    expect(assigned.statusCode).toBe(200);
    expect(assigned.json().version).toBe(4);

    const shareRows = await pool.query<{ participantId: string; amountCents: number }>(
      'SELECT pp."participantId", pp."amountCents" FROM "proposal_participant" pp JOIN "proposal_version" v ON v.id = pp."versionId" WHERE v."proposalId" = $1 AND v.version = 4',
      [proposalId],
    );
    expect(shareRows.rows).toHaveLength(3);
    expect(shareRows.rows.reduce((sum, r) => sum + Number(r.amountCents), 0)).toBe(10000);
    expect(shareRows.rows.every(r => r.amountCents === 3333 || r.amountCents === 3334)).toBe(true);

    // Registered detail view must NOT leak null into participantIds or miscompute unallocatedCents.
    const regDetail = await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}`, headers: { cookie: owner.cookie } });
    const v4 = regDetail.json().versions.find((v: { version: number }) => v.version === 4);
    expect(v4.participantIds).toEqual([owner.id, member.id].sort());
    expect(v4.unallocatedCents).toBe(0);

    // Guest checks scoped view (no groupId, no emails, no registered userIds).
    const gView = await app.inject({ method: 'GET', url: '/api/guest/proposal', headers: { cookie: guestCookie } });
    expect(gView.statusCode).toBe(200);
    expect(gView.json().yourParticipant.includedInCurrentVersion).toBe(true);
    expect(gView.json().participantCount).toBe(3);
    const gRaw = JSON.stringify(gView.json());
    expect(gRaw).not.toContain(groupId);
    expect(gRaw).not.toContain(owner.email);
    expect(gRaw).not.toContain(owner.id);

    // Origin check enforced on guest action endpoints.
    expect((await app.inject({ method: 'POST', url: '/api/guest/approve', headers: { cookie: guestCookie, origin: 'https://evil.invalid' }, payload: { expectedVersion: 4 } })).statusCode).toBe(403);

    // Stale approval rejected (409).
    expect((await app.inject({ method: 'POST', url: '/api/guest/approve', headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 3 } })).statusCode).toBe(409);

    // Guest submits counteroffer on v4.
    const counter = await app.inject({
      method: 'POST',
      url: '/api/guest/respond',
      headers: { cookie: guestCookie, origin: baseURL },
      payload: { expectedVersion: 4, type: 'counteroffer', amountCents: 2500 },
    });
    expect(counter.statusCode).toBe(200);
    expect(counter.json().status).toBe('NEGOTIATING');

    // Registered users approve v4 -> MUST remain NEGOTIATING until guest approves!
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 4 } })).json().status).toBe('NEGOTIATING');
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 4 } })).json().status).toBe('NEGOTIATING');

    // Guest approves v4 -> NOW unanimously APPROVED!
    const gApprove = await app.inject({
      method: 'POST',
      url: '/api/guest/approve',
      headers: { cookie: guestCookie, origin: baseURL },
      payload: { expectedVersion: 4 },
    });
    expect(gApprove.statusCode).toBe(200);
    expect(gApprove.json().status).toBe('APPROVED');

    // Guest cannot open merchant checkout or confirm purchase (buyer/registered only).
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/checkout/open`, headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 4, mode: 'pilot', idempotencyKey: randomUUID() } })).statusCode).toBe(401);

    // Cannot report external payment before pilot purchase is recorded.
    const guestShare = shareRows.rows.find(r => r.participantId === guestParticipantId)!.amountCents;
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/settlement/external',
      headers: { cookie: guestCookie, origin: baseURL },
      payload: { expectedVersion: 4, amountCents: guestShare, reference: 'Venmo-1', idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);

    // Buyer opens pilot checkout and confirms purchase.
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/checkout/open`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 4, mode: 'pilot', idempotencyKey: randomUUID() } })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/checkout/confirm`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 4, mode: 'pilot', finalTotalCents: 10000, receiptReference: 'ORDER-93', idempotencyKey: randomUUID() },
    })).statusCode).toBe(201);

    // Guest reports own external reimbursement in shared #14 settlement table (idempotent!).
    const idemKey = `guest-rep-${randomUUID()}`;
    const rep1 = await app.inject({
      method: 'POST',
      url: '/api/guest/settlement/external',
      headers: { cookie: guestCookie, origin: baseURL },
      payload: { expectedVersion: 4, amountCents: guestShare, reference: 'Venmo-93', idempotencyKey: idemKey },
    });
    expect(rep1.statusCode).toBe(201);
    expect(rep1.json().settlement.yourReportedCents).toBe(guestShare);
    expect(rep1.json().settlement.yourReports[0]).toMatchObject({
      status: 'self_reported_unverified',
      isSimulated: false,
      verified: false,
      reference: 'Venmo-93',
    });

    // Exact replay returns 200 without duplicating rows; mismatched payload returns 409.
    const replay = await app.inject({
      method: 'POST',
      url: '/api/guest/settlement/external',
      headers: { cookie: guestCookie, origin: baseURL },
      payload: { expectedVersion: 4, amountCents: guestShare, reference: 'Venmo-93', idempotencyKey: idemKey },
    });
    expect(replay.statusCode).toBe(200);
    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/guest/settlement/external',
      headers: { cookie: guestCookie, origin: baseURL },
      payload: { expectedVersion: 4, amountCents: guestShare + 1, reference: 'Venmo-93', idempotencyKey: idemKey },
    });
    expect(mismatch.statusCode).toBe(409);

    // Shared settlement table reflects guest report cleanly with no fake user account!
    const settRows = await pool.query<{ payerId: string | null; payerParticipantId: string | null; createdBy: string | null; status: string; verified: boolean }>(
      'SELECT "payerId", "payerParticipantId", "createdBy", status, verified FROM "settlement" WHERE "proposalId" = $1',
      [proposalId],
    );
    expect(settRows.rows).toHaveLength(1);
    expect(settRows.rows[0]).toEqual({
      payerId: null,
      payerParticipantId: guestParticipantId,
      createdBy: null,
      status: 'self_reported_unverified',
      verified: false,
    });

    // Organizer revokes guest session -> subsequent guest actions immediately return 401.
    expect((await app.inject({ method: 'DELETE', url: `/api/proposals/${proposalId}/guests/${guestParticipantId}/sessions`, headers: { cookie: owner.cookie, origin: baseURL } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/guest/proposal', headers: { cookie: guestCookie } })).statusCode).toBe(401);
  }, 20000);
});
