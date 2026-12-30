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

  it('allows a current guest to accept a scoped join request while preserving odd-cent splits and identity', async () => {
    const [owner, member, requester, converted, nextRequester] = await Promise.all([22, 23, 24, 25, 26].map(signup));
    const post = (cookie: string, url: string, payload: object = {}) =>
      app.inject({ method: 'POST', url, headers: { cookie, origin: baseURL }, payload });
    const group = await post(owner.cookie, '/api/groups', { name: 'Guest join requests' });
    expect(group.statusCode).toBe(201);
    const groupId = group.json().id;
    await pool.query(
      'INSERT INTO "membership" ("groupId", "userId") SELECT $1, unnest($2::text[])',
      [groupId, [member.id, requester.id, converted.id, nextRequester.id]],
    );
    const draft = {
      item: 'Guest lamp', budgetCents: 12002, requirements: '',
      productUrl: 'https://merchant.example/lamp', totalCents: 12002,
      participantIds: [owner.id, member.id], allocation: { mode: 'equal' },
    };
    const created = await post(owner.cookie, '/api/groups/' + groupId + '/proposals', draft);
    expect(created.statusCode).toBe(201);
    const url = '/api/proposals/' + created.json().id;
    expect((await post(owner.cookie, url + '/submit', { expectedVersion: 1 })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'PUT', url: url + '/revision', headers: { cookie: owner.cookie, origin: baseURL },
      payload: { ...draft, expectedVersion: 2, buyerId: owner.id },
    })).statusCode).toBe(200);
    const slot = await post(owner.cookie, url + '/guests', { displayName: 'Guest reviewer' });
    expect(slot.statusCode).toBe(201);
    const guestId = slot.json().participant.id;
    const redeem = await app.inject({
      method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL },
      payload: { token: tokenFromLink(slot.json().invitation.link) },
    });
    expect(redeem.statusCode).toBe(200);
    const guest = guestCookiePair(redeem.headers);
    expect((await post(guest, url + '/join-requests', { expectedVersion: 3 })).statusCode).toBe(401);
    const requested = await post(requester.cookie, url + '/join-requests', { expectedVersion: 3 });
    expect(requested.statusCode).toBe(201);
    const decision = '/api/guest/proposal/join-requests/' + requested.json().id + '/decision';
    expect((await post(guest, decision, { expectedVersion: 3, action: 'accept' })).statusCode).toBe(403);
    expect((await post(owner.cookie, url + '/guests/' + guestId + '/assign', { expectedVersion: 3 })).statusCode).toBe(200);
    const fresh = await post(requester.cookie, url + '/join-requests', { expectedVersion: 4 });
    expect(fresh.statusCode).toBe(201);
    const view = await app.inject({ url: '/api/guest/proposal', headers: { cookie: guest } });
    expect(view.json().participants.every((person: object) => !('amountCents' in person))).toBe(true);
    expect(view.json()).not.toHaveProperty('customJoinShares');
    expect(view.json().joinRequests).toEqual([{
      id: fresh.json().id,
      requesterName: 'Member 24',
      revisedShares: expect.arrayContaining([{ name: 'Member 24', amountCents: expect.any(Number) }]),
    }]);
    const accept = await post(guest, '/api/guest/proposal/join-requests/' + fresh.json().id + '/decision',
      { expectedVersion: 4, action: 'accept' });
    expect(accept.statusCode).toBe(200);
    const detail = (await app.inject({ url, headers: { cookie: owner.cookie } })).json();
    expect(detail.proposal).toMatchObject({ currentVersion: 5, status: 'NEGOTIATING' });
    const previous = detail.versions[3];
    const current = detail.versions[4];
    expect(previous.guestParticipants[0].participantId).toBe(guestId);
    expect(current.guestParticipants[0]).toMatchObject({ participantId: guestId, approved: false });
    expect(current.participantIds.sort()).toEqual([owner.id, member.id, requester.id].sort());
    expect([...current.allocation.shares.map((share: { amountCents: number }) => share.amountCents),
      current.guestParticipants[0].amountCents].sort()).toEqual([3000, 3000, 3001, 3001]);
    const conversion = await post(converted.cookie + '; ' + guest, '/api/guest/convert', { confirm: true });
    expect(conversion.statusCode).toBe(200);
    expect((await post(converted.cookie, url + '/join-requests', { expectedVersion: 5 })).statusCode).toBe(409);
    const convertedView = await app.inject({ url, headers: { cookie: converted.cookie } });
    expect(convertedView.json().alreadyLinkedAsGuest).toBe(true);
    const next = await post(nextRequester.cookie, url + '/join-requests', { expectedVersion: 5 });
    expect(next.statusCode).toBe(201);
    const denied = await post(owner.cookie, url + '/join-requests/' + next.json().id + '/decision',
      { expectedVersion: 5, action: 'accept' });
    expect(denied.statusCode).toBe(409);
    expect(denied.json().error).toContain('existing guest cannot approve');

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
    expect(v4.guestParticipants).toHaveLength(1);
    expect(v4.guestParticipants[0]).toMatchObject({
      participantId: guestParticipantId,
      displayName: 'Jordan',
      approved: false,
      responses: [],
    });
    expect(Object.keys(v4.guestParticipants[0]).sort()).toEqual(['amountCents', 'approved', 'displayName', 'participantId', 'responses']);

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

    // Registered GET /api/proposals/:id/settlement surfaces guest report attribution cleanly (no null string mismatch).
    const regSettlement = await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}/settlement`, headers: { cookie: owner.cookie } });
    expect(regSettlement.statusCode).toBe(200);
    expect(regSettlement.json().settlements).toHaveLength(1);
    expect(regSettlement.json().settlements[0]).toMatchObject({
      payerId: null,
      payerParticipantId: guestParticipantId,
      createdBy: null,
      createdByParticipantId: guestParticipantId,
      status: 'self_reported_unverified',
      verified: false,
    });

    const attachment = '/api/guest/proposal/purchase-evidence';
    const history = '/api/guest/proposal/purchase-activity';
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
    expect((await app.inject({ method: 'PUT', url: `/api/proposals/${proposalId}/purchase-evidence`,
      headers: { cookie: owner.cookie, origin: baseURL }, payload: { pngBase64, redacted: true } })).statusCode).toBe(200);
    const purchase = await app.inject({ url: '/api/guest/proposal', headers: { cookie: guestCookie } });
    expect(purchase.json().purchaseSummary).toMatchObject({ ownShareCents: guestShare, hasAttachment: true });
    expect(purchase.body).not.toContain('ORDER-93');
    expect((await app.inject({ url: attachment, headers: { cookie: guestCookie } })).statusCode).toBe(200);
    const memberReport = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/settlement/external`,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { expectedVersion: 4, amountCents: 100, reference: 'member-private-note', idempotencyKey: randomUUID() } });
    expect(memberReport.statusCode).toBe(201);
    const activity = await app.inject({ url: history, headers: { cookie: guestCookie } });
    expect(activity.statusCode).toBe(200);
    expect(activity.body).not.toMatch(/Venmo-93|member-private-note/);
    expect(activity.json().entries.filter((entry: { action: string }) => entry.action === 'payment.reported'))
      .toEqual([expect.objectContaining({ byViewer: true, actorRole: 'guest', mode: 'pilot' })]);

    // Organizer revokes guest session -> subsequent guest actions immediately return 401.
    expect((await app.inject({ method: 'DELETE', url: `/api/proposals/${proposalId}/guests/${guestParticipantId}/sessions`, headers: { cookie: owner.cookie, origin: baseURL } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/guest/proposal', headers: { cookie: guestCookie } })).statusCode).toBe(401);
    expect((await app.inject({ url: attachment, headers: { cookie: guestCookie } })).statusCode).toBe(401);
    expect((await app.inject({ url: history, headers: { cookie: guestCookie } })).statusCode).toBe(401);
  }, 20000);

  it('handles mixed registered + guest proposals safely across submit, revision, accept-counteroffer, claim, reopen-price-change and sandbox funding', async () => {
    const owner = await signup(10);
    const member = await signup(11);
    const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: owner.cookie, origin: baseURL }, payload: { name: 'Mixed Edge Crew' } });
    const groupId = groupRes.json().id as string;
    const grpInv = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    const grpTok = new URLSearchParams(new URL(grpInv.json().link).hash.slice(1)).get('invite')!;
    expect((await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: member.cookie, origin: baseURL }, payload: { token: grpTok } })).statusCode).toBe(200);

    // Draft proposal with guest assigned BEFORE submit.
    const propRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Camp Stove',
        budgetCents: 12000,
        requirements: 'Shared stove',
        productUrl: 'https://merchant.example/stove',
        totalCents: 9000,
        participantIds: [owner.id, member.id],
      },
    });
    const proposalId = propRes.json().id as string;
    const slot = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'Alex' } });
    const guestPid = slot.json().participant.id as string;
    const guestRedeem = await app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: tokenFromLink(slot.json().invitation.link) } });
    const guestCookie = guestCookiePair(guestRedeem.headers);

    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests/${guestPid}/assign`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 1 } })).statusCode).toBe(200);

    // Submit draft containing a guest -> succeeds and preserves all 3 participants (v3)!
    const subRes = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/submit`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 2 } });
    expect(subRes.statusCode).toBe(200);
    expect(subRes.json()).toMatchObject({ version: 3, status: 'NEGOTIATING' });
    const v3Parts = await pool.query('SELECT count(*)::int AS count FROM "proposal_participant" pp JOIN "proposal_version" v ON v.id = pp."versionId" WHERE v."proposalId" = $1 AND v.version = 3', [proposalId]);
    expect(v3Parts.rows[0].count).toBe(3);

    // Registered-only PUT /revision rejects cleanly (409) instead of silently dropping guest.
    expect((await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/revision`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        expectedVersion: 3,
        item: 'Camp Stove',
        budgetCents: 12000,
        requirements: 'Shared stove',
        productUrl: 'https://merchant.example/stove',
        totalCents: 9000,
        participantIds: [owner.id, member.id],
        buyerId: owner.id,
        allocation: { mode: 'equal' },
      },
    })).statusCode).toBe(409);

    // Member counteroffers lower -> owner accepts counteroffer -> creates v4 with unallocated cents, NO 500!
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/respond`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 3, type: 'counteroffer', amountCents: 2000 } })).statusCode).toBe(200);
    const acceptRes = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/accept-counteroffer`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 3, userId: member.id } });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json()).toMatchObject({ version: 4, unallocatedCents: 1000 });

    // Owner claims remaining 1000 cents on mixed proposal -> v5, NO 500!
    const claimRes = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/claim`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 4 } });
    expect(claimRes.statusCode).toBe(200);
    expect(claimRes.json()).toMatchObject({ version: 5, unallocatedCents: 0 });

    // Sandbox funding fails closed with 409 (no 500!) on mixed guest proposals.
    const fundStart = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/funding/start`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 5, idempotencyKey: `fund-${randomUUID()}` } });
    expect(fundStart.statusCode).toBe(409);

    // Designate buyer for v5 (direct DB fixture for reopen test), approve all, open pilot checkout, reopen-price-change -> preserves guest!
    await pool.query('UPDATE "proposal_version" SET "buyerId" = $2 WHERE "proposalId" = $1 AND version = 5', [proposalId, owner.id]);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 5 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 5 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/guest/approve', headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 5 } })).json().status).toBe('APPROVED');
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/checkout/open`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 5, mode: 'pilot', idempotencyKey: `open-${randomUUID()}` } })).statusCode).toBe(200);

    const reopenRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/checkout/reopen-price-change`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 5, newTotalCents: 9900, reason: 'Price increase', idempotencyKey: `reopen-${randomUUID()}` },
    });
    expect(reopenRes.statusCode).toBe(200);
    expect(reopenRes.json().version).toBe(6);
    const v6Parts = await pool.query<{ amountCents: number }>('SELECT pp."amountCents" FROM "proposal_participant" pp JOIN "proposal_version" v ON v.id = pp."versionId" WHERE v."proposalId" = $1 AND v.version = 6', [proposalId]);
    expect(v6Parts.rows).toHaveLength(3);
    expect(v6Parts.rows.reduce((sum, r) => sum + Number(r.amountCents), 0)).toBe(9900);
  }, 20000);

  it('lets the group owner accept a guest counteroffer via participantId leaving exact unallocated cents', async () => {
    const owner = await signup(20);
    const member = await signup(21);
    const outsider = await signup(22);

    const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: owner.cookie, origin: baseURL }, payload: { name: 'Guest Counter Crew' } });
    expect(groupRes.statusCode).toBe(201);
    const groupId = groupRes.json().id as string;
    const grpInv = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    const grpTok = new URLSearchParams(new URL(grpInv.json().link).hash.slice(1)).get('invite')!;
    expect((await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: member.cookie, origin: baseURL }, payload: { token: grpTok } })).statusCode).toBe(200);

    const propRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Cooler',
        budgetCents: 12000,
        requirements: 'Shared cooler',
        productUrl: 'https://merchant.example/cooler',
        totalCents: 9000,
        participantIds: [owner.id, member.id],
      },
    });
    expect(propRes.statusCode).toBe(201);
    const proposalId = propRes.json().id as string;
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/submit`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/revision`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        expectedVersion: 2,
        item: 'Cooler',
        budgetCents: 12000,
        requirements: 'Shared cooler',
        productUrl: 'https://merchant.example/cooler',
        totalCents: 9000,
        participantIds: [owner.id, member.id],
        buyerId: owner.id,
        allocation: { mode: 'equal' },
      },
    })).statusCode).toBe(200);

    const slot = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'Sam' } });
    const guestPid = slot.json().participant.id as string;
    const guestRedeem = await app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: tokenFromLink(slot.json().invitation.link) } });
    const guestCookie = guestCookiePair(guestRedeem.headers);

    // Assign guest equally across 3 participants ($90.00 -> $30/$30/$30) on v4.
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests/${guestPid}/assign`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 3 } })).statusCode).toBe(200);

    // Member also submits a counteroffer so we can verify participantId never matches a registered user's decision.
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/respond`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 4, type: 'counteroffer', amountCents: 2500 } })).statusCode).toBe(200);
    const memberPidRow = await pool.query<{ id: string }>(
      'SELECT id FROM "transaction_participant" WHERE "subjectType" = \'proposal\' AND "subjectId" = $1 AND "userId" = $2',
      [proposalId, member.id],
    );
    const memberPid = memberPidRow.rows[0].id;

    // Guest submits a lower counteroffer ($20.00 vs $30.00 -> $10.00 unallocated).
    expect((await app.inject({ method: 'POST', url: '/api/guest/respond', headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 4, type: 'counteroffer', amountCents: 2000 } })).statusCode).toBe(200);

    // XOR validation rejects neither and both with 400.
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/accept-counteroffer`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 4 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/accept-counteroffer`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 4, userId: member.id, participantId: guestPid } })).statusCode).toBe(400);

    // Authz: unauth 401, outsider 404, non-owner member 403.
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/accept-counteroffer`, headers: { origin: baseURL }, payload: { expectedVersion: 4, participantId: guestPid } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/accept-counteroffer`, headers: { cookie: outsider.cookie, origin: baseURL }, payload: { expectedVersion: 4, participantId: guestPid } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/accept-counteroffer`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 4, participantId: guestPid } })).statusCode).toBe(403);

    // Passing a registered member's participantId fails with 404 (never touches registered user rows).
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/accept-counteroffer`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 4, participantId: memberPid } })).statusCode).toBe(404);

    // Owner accepts guest counteroffer -> v5 has guest at 2000 and unallocatedCents = 1000.
    const accepted = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/accept-counteroffer`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 4, participantId: guestPid },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({ id: proposalId, version: 5, status: 'NEGOTIATING', unallocatedCents: 1000 });

    const detail = await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}`, headers: { cookie: owner.cookie } });
    const v5 = detail.json().versions.find((v: { version: number }) => v.version === 5);
    expect(v5.unallocatedCents).toBe(1000);
    expect(v5.guestParticipants[0]).toMatchObject({ participantId: guestPid, amountCents: 2000, approved: false });
    expect(Object.keys(v5.guestParticipants[0]).sort()).toEqual(['amountCents', 'approved', 'displayName', 'participantId', 'responses']);

    // Member picks up the remaining $10.00 -> v6 is fully allocated.
    const claim = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/claim`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 5 } });
    expect(claim.statusCode).toBe(200);
    expect(claim.json()).toMatchObject({ version: 6, status: 'NEGOTIATING', unallocatedCents: 0 });

    // All three re-approve v6 -> APPROVED.
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 6 } })).json().status).toBe('NEGOTIATING');
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 6 } })).json().status).toBe('NEGOTIATING');
    expect((await app.inject({ method: 'POST', url: '/api/guest/approve', headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 6 } })).json().status).toBe('APPROVED');
  }, 20000);

  it('blocks guest approval when a current version is under- or over-allocated (#159)', async () => {
    const owner = await signup(30);
    const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: owner.cookie, origin: baseURL }, payload: { name: 'Guest incomplete' } });
    const groupId = groupRes.json().id as string;
    const created = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Cooler',
        budgetCents: 25000,
        requirements: '',
        productUrl: 'https://merchant.example/cooler',
        totalCents: 20000,
        participantIds: [owner.id],
      },
    });
    const proposalId = created.json().id as string;
    await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/submit`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 1 } });
    await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/revision`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        expectedVersion: 2,
        item: 'Cooler',
        budgetCents: 25000,
        requirements: '',
        productUrl: 'https://merchant.example/cooler',
        totalCents: 20000,
        participantIds: [owner.id],
        buyerId: owner.id,
        allocation: { mode: 'equal' },
      },
    });
    const slot = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'Jordan' } });
    expect(slot.statusCode).toBe(201);
    const guestPid = slot.json().participant.id as string;
    const guestRedeem = await app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: tokenFromLink(slot.json().invitation.link) } });
    const guestCookie = guestCookiePair(guestRedeem.headers);
    const assign = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests/${guestPid}/assign`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 3 },
    });
    expect(assign.statusCode).toBe(200);
    const v4Id = (await pool.query<{ id: string }>('SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = 4', [proposalId])).rows[0].id;

    // Under-allocated state ($180 of $200): guest cannot approve and canApprove is false.
    await pool.query('UPDATE "proposal_version" SET "allocationMode" = \'custom\' WHERE id = $1', [v4Id]);
    await pool.query('UPDATE "proposal_participant" SET "amountCents" = 9000 WHERE "versionId" = $1', [v4Id]);
    const viewUnder = await app.inject({ method: 'GET', url: '/api/guest/proposal', headers: { cookie: guestCookie } });
    expect(viewUnder.json().unallocatedCents).toBe(2000);
    expect(viewUnder.json().permissions.canApprove).toBe(false);
    const approveUnder = await app.inject({ method: 'POST', url: '/api/guest/approve', headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 4 } });
    expect(approveUnder.statusCode).toBe(409);

    // Over-allocated state ($210 of $200): guest cannot approve and canApprove is false.
    await pool.query('UPDATE "proposal_participant" SET "amountCents" = 10500 WHERE "versionId" = $1', [v4Id]);
    const viewOver = await app.inject({ method: 'GET', url: '/api/guest/proposal', headers: { cookie: guestCookie } });
    expect(viewOver.json().unallocatedCents).toBe(-1000);
    expect(viewOver.json().permissions.canApprove).toBe(false);
    const approveOver = await app.inject({ method: 'POST', url: '/api/guest/approve', headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 4 } });
    expect(approveOver.statusCode).toBe(409);
    expect(approveOver.json().error).toMatch(/overallocated/i);
  }, 20000);
});
