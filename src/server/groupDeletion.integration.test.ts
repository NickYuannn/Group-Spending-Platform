import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { GROUP_ARCHIVED_ERROR, checkProposalDeletable, checkReceiptDeletable } from './deletionGuards.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for group deletion integration tests');

const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);

async function signup(index: number) {
  const email = `group-del-${randomUUID()}@example.test`;
  const result = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `198.51.100.${index + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `DelUser ${index}`, password: 'correct-horse-battery-staple' },
  });
  expect(result.statusCode).toBe(200);
  const id = result.json().user.id as string;
  const values = result.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='));
  if (!cookie) throw new Error('Missing session cookie');
  return { id, email, cookie: cookie.split(';')[0] };
}

function tokenFrom(link: string, param = 'invite') {
  return new URLSearchParams(new URL(link).hash.slice(1)).get(param)!;
}

async function createGroup(cookie: string, name: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/groups',
    headers: { cookie, origin: baseURL },
    payload: { name },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; name: string; ownerId: string; archivedAt: string | null };
}

async function addMember(ownerCookie: string, memberCookie: string, groupId: string) {
  const inv = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/invitations`,
    headers: { cookie: ownerCookie, origin: baseURL },
  });
  expect(inv.statusCode).toBe(201);
  const accept = await app.inject({
    method: 'POST',
    url: '/api/invitations/accept',
    headers: { cookie: memberCookie, origin: baseURL },
    payload: { token: tokenFrom(inv.json().link) },
  });
  expect(accept.statusCode).toBe(200);
}

async function makeFriends(a: { id: string; email: string; cookie: string }, b: { id: string; email: string; cookie: string }) {
  const req = await app.inject({
    method: 'POST',
    url: '/api/friends/requests',
    headers: { cookie: a.cookie, origin: baseURL },
    payload: { email: b.email },
  });
  expect(req.statusCode).toBe(202);
  const list = await app.inject({ method: 'GET', url: '/api/friends', headers: { cookie: b.cookie } });
  const incoming = (list.json().incoming as Array<{ id: string; userId: string }>).find(row => row.userId === a.id);
  expect(incoming).toBeDefined();
  const accept = await app.inject({
    method: 'POST',
    url: `/api/friends/requests/${incoming!.id}/accept`,
    headers: { cookie: b.cookie, origin: baseURL },
  });
  expect(accept.statusCode).toBe(200);
}

function makeDraftReceipt(payerId: string, participantIds: string[]) {
  return {
    merchant: 'Corner Market',
    purchasedOn: '2026-12-01',
    currency: 'USD' as const,
    payerId,
    participantIds,
    items: [{ description: 'Milk', quantity: 1, unitCents: 500, lineCents: 500, discountCents: 0 }],
    discountCents: 0,
    taxCents: 0,
    feeCents: 0,
    tipCents: 0,
    totalCents: 500,
  };
}

describe('group deletion and archiving (#53)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    // Disposable test database retains protected proposal/activity history rows.
    await app.close();
    await pool.end();
  });

  it('enforces auth (401), origin (403), owner-only (404), cache-control, and exact confirmName (400)', async () => {
    const owner = await signup(0);
    const member = await signup(1);
    const stranger = await signup(2);
    const grp = await createGroup(owner.cookie, 'Guard Group');
    await addMember(owner.cookie, member.cookie, grp.id);

    // Unauthenticated -> 401
    expect((await app.inject({ method: 'GET', url: `/api/groups/${grp.id}/deletion-status` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/archive` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/restore` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}`, payload: { confirmName: 'Guard Group' } })).statusCode).toBe(401);

    // Untrusted origin -> 403
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/archive`, headers: { cookie: owner.cookie, origin: 'https://evil.invalid' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/restore`, headers: { cookie: owner.cookie, origin: 'https://evil.invalid' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}`, headers: { cookie: owner.cookie, origin: 'https://evil.invalid' }, payload: { confirmName: 'Guard Group' } })).statusCode).toBe(403);

    // Non-owner member and stranger -> 404
    for (const cookie of [member.cookie, stranger.cookie]) {
      expect((await app.inject({ method: 'GET', url: `/api/groups/${grp.id}/deletion-status`, headers: { cookie } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/archive`, headers: { cookie, origin: baseURL } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/restore`, headers: { cookie, origin: baseURL } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}`, headers: { cookie, origin: baseURL }, payload: { confirmName: 'Guard Group' } })).statusCode).toBe(404);
    }

    // Cache-control: no-store
    const statusRes = await app.inject({ method: 'GET', url: `/api/groups/${grp.id}/deletion-status`, headers: { cookie: owner.cookie } });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.headers['cache-control']).toBe('no-store');
    expect(statusRes.json().canDelete).toBe(true);

    // Wrong or missing confirmName -> 400
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}`, headers: { cookie: owner.cookie, origin: baseURL } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { confirmName: 'guard group' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { confirmName: ' Guard Group ' } })).statusCode).toBe(400);

    // Exact match deletes empty group and preserves other accounts
    const del = await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { confirmName: 'Guard Group' } });
    expect(del.statusCode).toBe(200);
    expect(del.headers['cache-control']).toBe('no-store');
    expect(del.json().deleted).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${grp.id}`, headers: { cookie: owner.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: member.cookie } })).statusCode).toBe(200);
  });

  it('deletes an unused group with members, all invite types, draft proposals, draft receipts, and revokes guest tokens while preserving other groups', async () => {
    const owner = await signup(3);
    const member = await signup(4);
    const friend = await signup(5);
    await makeFriends(owner, friend);

    const keepGroup = await createGroup(owner.cookie, 'Keep Group');
    const delGroup = await createGroup(owner.cookie, 'Disposable Group');
    await addMember(owner.cookie, member.cookie, delGroup.id);

    // Create pending link invite, direct invite, and private invite + group guest member + failed attempt
    const linkInv = await app.inject({ method: 'POST', url: `/api/groups/${delGroup.id}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    expect(linkInv.statusCode).toBe(201);
    const directInv = await app.inject({ method: 'POST', url: `/api/groups/${delGroup.id}/direct-invites`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { inviteeId: friend.id } });
    expect(directInv.statusCode).toBe(201);
    const privateInv = await app.inject({ method: 'POST', url: `/api/groups/${delGroup.id}/private-invites`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { mode: 'link_only', maxUses: 5 } });
    expect(privateInv.statusCode).toBe(201);
    const privateToken = tokenFrom(privateInv.json().link, 'group-guest');
    const guestJoin = await app.inject({ method: 'POST', url: '/api/group-guest/join', headers: { origin: baseURL }, payload: { token: privateToken, displayName: 'Temp Guest' } });
    expect(guestJoin.statusCode).toBe(200);
    const guestCookie = String(guestJoin.headers['set-cookie']).split(';')[0];
    expect((await app.inject({ method: 'GET', url: '/api/group-guest/session', headers: { cookie: guestCookie } })).statusCode).toBe(200);

    // Create draft proposal with manual offer + guest invitation/session + preview link
    const propRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${delGroup.id}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Draft Lamp',
        budgetCents: 4000,
        requirements: 'Warm light',
        productUrl: 'https://shop.example/lamp',
        totalCents: 3000,
        participantIds: [owner.id, member.id],
        offer: {
          source: 'manual',
          offer: {
            title: 'Lamp',
            merchant: 'Example Shop',
            url: 'https://shop.example/lamp',
            priceCents: 3000,
            currency: 'USD',
            shipping: { status: 'unknown' },
            tax: { status: 'unknown' },
          },
        },
      },
    });
    expect(propRes.statusCode).toBe(201);
    const proposalId = propRes.json().id as string;

    // Seed draft proposal preview link + guest slot + session directly to verify FK-safe cleanup
    const propGuestId = randomUUID();
    const propGuestInvId = randomUUID();
    await pool.query(
      `INSERT INTO "transaction_participant" (id, "subjectType", "subjectId", kind, "userId", "displayName", status, "createdBy")
       VALUES ($1, 'proposal', $2, 'guest', NULL, 'Prop Guest', 'active', $3)`,
      [propGuestId, proposalId, owner.id],
    );
    await pool.query(
      `INSERT INTO "guest_invitation" (id, "participantId", "subjectType", "subjectId", "tokenHash", purpose, "createdBy", "expiresAt", "redeemedAt")
       VALUES ($1, $2, 'proposal', $3, $4, 'initial', $5, clock_timestamp() + INTERVAL '1 hour', clock_timestamp())`,
      [propGuestInvId, propGuestId, proposalId, `hash-${randomUUID()}`, owner.id],
    );
    await pool.query(
      `INSERT INTO "guest_session" (id, "participantId", "subjectType", "subjectId", "invitationId", "tokenHash", "expiresAt")
       VALUES ($1, $2, 'proposal', $3, $4, $5, clock_timestamp() + INTERVAL '1 hour')`,
      [randomUUID(), propGuestId, proposalId, propGuestInvId, `sess-${randomUUID()}`],
    );
    await pool.query(
      `INSERT INTO "transaction_preview_link" (id, "subjectType", "subjectId", "tokenHash", "createdBy", "expiresAt")
       VALUES ($1, 'proposal', $2, $3, $4, clock_timestamp() + INTERVAL '1 hour')`,
      [randomUUID(), proposalId, `prev-${randomUUID()}`, owner.id],
    );

    // Create unconfirmed draft receipt
    const receiptRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${delGroup.id}/receipt-expenses`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: makeDraftReceipt(owner.id, [owner.id, member.id]),
    });
    expect(receiptRes.statusCode).toBe(201);
    const receiptId = receiptRes.json().id as string;

    expect((await checkProposalDeletable(pool, proposalId)).canDelete).toBe(true);
    expect((await checkReceiptDeletable(pool, receiptId)).canDelete).toBe(true);

    const statusRes = await app.inject({ method: 'GET', url: `/api/groups/${delGroup.id}/deletion-status`, headers: { cookie: owner.cookie } });
    expect(statusRes.statusCode).toBe(200);
    const status = statusRes.json();
    expect(status.canDelete).toBe(true);
    expect(status.counts).toMatchObject({
      members: 2,
      pendingLinkInvites: 1,
      pendingDirectInvites: 1,
      pendingPrivateInvites: 1,
      pendingInvites: 3,
      groupGuestMembers: 1,
      draftProposals: 1,
      draftReceipts: 1,
      protectedProposals: 0,
      protectedReceipts: 0,
      outstandingCents: 0,
    });

    // Delete the group
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/groups/${delGroup.id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { confirmName: 'Disposable Group' },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);

    // Group guest token is revoked immediately (401)
    expect((await app.inject({ method: 'GET', url: '/api/group-guest/session', headers: { cookie: guestCookie } })).statusCode).toBe(401);

    // Detached analytics_event survived with NULL groupId/proposalId
    const analytics = await pool.query<{ groupId: string | null; proposalId: string | null }>(
      'SELECT "groupId", "proposalId" FROM "analytics_event" WHERE "eventKey" = $1',
      [`proposal_created:none:${proposalId}`],
    );
    expect(analytics.rows[0]).toEqual({ groupId: null, proposalId: null });

    // Other group is untouched
    expect((await app.inject({ method: 'GET', url: `/api/groups/${keepGroup.id}`, headers: { cookie: owner.cookie } })).statusCode).toBe(200);
  });

  it('blocks deletion (409) for approved-unpaid proposals, confirmed receipts, and stale eligibility', async () => {
    const owner = await signup(6);
    const member = await signup(7);

    // 1. Stale eligibility -> submitted proposal -> approved-but-unpaid proposal
    const propGroup = await createGroup(owner.cookie, 'Protected Proposal Group');
    await addMember(owner.cookie, member.cookie, propGroup.id);
    const draft = await app.inject({
      method: 'POST',
      url: `/api/groups/${propGroup.id}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Microwave',
        budgetCents: 12000,
        requirements: 'Compact',
        productUrl: 'https://shop.example/microwave',
        totalCents: 10000,
        participantIds: [owner.id, member.id],
      },
    });
    const proposalId = draft.json().id as string;

    // Initially eligible (stale snapshot)
    const before = await app.inject({ method: 'GET', url: `/api/groups/${propGroup.id}/deletion-status`, headers: { cookie: owner.cookie } });
    expect(before.json().canDelete).toBe(true);

    // Submit proposal -> now protected
    const submitted = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/submit`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 1 },
    });
    expect(submitted.statusCode).toBe(200);

    // Delete with stale UI expectation fails with 409 and returns fresh status
    const staleDel = await app.inject({
      method: 'DELETE',
      url: `/api/groups/${propGroup.id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { confirmName: 'Protected Proposal Group' },
    });
    expect(staleDel.statusCode).toBe(409);
    expect(staleDel.json().status.canDelete).toBe(false);
    expect(staleDel.json().status.counts.protectedProposals).toBe(1);

    // Revise with buyer & approve both -> approved but unpaid -> still 409 with outstandingCents = 5000
    const revised = await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/revision`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        expectedVersion: 2,
        item: 'Microwave',
        budgetCents: 12000,
        requirements: 'Compact',
        productUrl: 'https://shop.example/microwave',
        totalCents: 10000,
        participantIds: [owner.id, member.id],
        buyerId: owner.id,
        allocation: { mode: 'equal' },
      },
    });
    expect(revised.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 3 } })).statusCode).toBe(200);

    const approvedStatus = await app.inject({ method: 'GET', url: `/api/groups/${propGroup.id}/deletion-status`, headers: { cookie: owner.cookie } });
    expect(approvedStatus.json().canDelete).toBe(false);
    expect(approvedStatus.json().counts.outstandingCents).toBe(5000);

    const buyerHeaders = { cookie: owner.cookie, origin: baseURL };
    const proposalPath = `/api/proposals/${proposalId}`;
    const postAsBuyer = (path: string, body: object) => app.inject({ method: 'POST', url: proposalPath + path, headers: buyerHeaders,
      payload: { ...body, expectedVersion: 3, idempotencyKey: randomUUID() } });
    expect((await postAsBuyer('/checkout/open', { mode: 'pilot' })).statusCode).toBe(200);
    expect((await postAsBuyer('/checkout/confirm', { mode: 'pilot', finalTotalCents: 10000, receiptReference: 'Test receipt' })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${propGroup.id}/archive`, headers: buyerHeaders })).statusCode).toBe(200);
    const settlement = await app.inject({ url: proposalPath + '/settlement', headers: buyerHeaders });
    const payerParticipantId = settlement.json().obligations[0].participantId as string;
    expect((await postAsBuyer('/settlement/record', { payerParticipantId, amountCents: 5000, method: 'cash' })).statusCode).toBe(201);
    expect((await postAsBuyer('/settlement/refund-request', { payerParticipantId, amountCents: 500, note: 'Refund requested' })).statusCode).toBe(201);
    const pendingRefund = await app.inject({ url: `/api/groups/${propGroup.id}/deletion-status`, headers: buyerHeaders });
    expect(pendingRefund.json()).toMatchObject({ counts: { outstandingCents: 0, externalPendingRefundCents: 500 } });
    expect((await postAsBuyer('/settlement/refund', { payerParticipantId, amountCents: 500, method: 'cash', note: 'Test refund' })).statusCode).toBe(201);
    const afterRefund = await app.inject({ url: `/api/groups/${propGroup.id}/deletion-status`, headers: buyerHeaders });
    expect(afterRefund.json()).toMatchObject({ canDelete: false, counts: { outstandingCents: 500 } });

    // 2. Confirmed receipt blocks deletion with 409 and counts outstandingCents
    const rcptGroup = await createGroup(owner.cookie, 'Protected Receipt Group');
    await addMember(owner.cookie, member.cookie, rcptGroup.id);
    const receiptRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${rcptGroup.id}/receipt-expenses`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: makeDraftReceipt(owner.id, [owner.id, member.id]),
    });
    expect(receiptRes.statusCode).toBe(201);
    const receiptId = receiptRes.json().id as string;
    const claimId = randomUUID();
    expect((await app.inject({
      method: 'POST',
      url: `/api/receipt-expenses/${receiptId}/claims`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { action: 'claim', expectedVersion: 1, claimId, lineIndex: 0, quantity: 1, shareWith: [member.id] },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'POST',
      url: `/api/receipt-expenses/${receiptId}/claims`,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { action: 'accept', expectedVersion: 2, claimId },
    })).statusCode).toBe(200);
    const preview = await app.inject({
      method: 'POST',
      url: `/api/receipt-expenses/${receiptId}/split-preview`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 3 },
    });
    expect(preview.statusCode).toBe(200);
    const splitKey = preview.json().splitKey as string;
    expect(splitKey).toMatch(/^[0-9a-f]{64}$/);
    expect((await app.inject({
      method: 'POST',
      url: `/api/receipt-expenses/${receiptId}/confirm`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 3, splitKey, acceptPayerRole: true },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'POST',
      url: `/api/receipt-expenses/${receiptId}/confirm`,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { expectedVersion: 3, splitKey, acceptPayerRole: false },
    })).statusCode).toBe(200);

    const rcptStatus = await app.inject({ method: 'GET', url: `/api/groups/${rcptGroup.id}/deletion-status`, headers: { cookie: owner.cookie } });
    expect(rcptStatus.json().canDelete).toBe(false);
    expect(rcptStatus.json().counts.protectedReceipts).toBe(1);
    expect(rcptStatus.json().counts.outstandingCents).toBe(250);
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/groups/${rcptGroup.id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { confirmName: 'Protected Receipt Group' },
    })).statusCode).toBe(409);

    // 3. Report reimbursement on archived group still succeeds, preserving obligations
    expect((await app.inject({ method: 'POST', url: `/api/groups/${rcptGroup.id}/archive`, headers: { cookie: owner.cookie, origin: baseURL } })).statusCode).toBe(200);
    const report = await app.inject({
      method: 'POST',
      url: `/api/receipt-expenses/${receiptId}/reimbursements`,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: {
        action: 'report',
        expectedVersion: 3,
        amountCents: 250,
        method: 'venmo',
        idempotencyKey: `rep-${randomUUID()}`,
      },
    });
    expect(report.statusCode).toBe(201);
    const reimbursementPath = `/api/receipt-expenses/${receiptId}/reimbursements`;
    const review = (action: object) => app.inject({ method: 'POST', url: reimbursementPath,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { ...action, payerId: member.id, expectedVersion: 3, idempotencyKey: randomUUID() } });
    expect((await review({ action: 'dispute', note: 'Payment not located' })).statusCode).toBe(201);
    const retry = await app.inject({ method: 'POST', url: reimbursementPath,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { action: 'report', expectedVersion: 3, amountCents: 250, method: 'cash', idempotencyKey: randomUUID() } });
    expect(retry.statusCode).toBe(201);
    expect((await review({ action: 'confirm', confirmedAmountCents: 250 })).statusCode).toBe(201);
    const afterReview = await app.inject({ url: `/api/groups/${rcptGroup.id}/deletion-status`, headers: { cookie: owner.cookie } });
    expect(afterReview.json()).toMatchObject({ canDelete: false, counts: { outstandingCents: 0, settlementEvents: 4 } });
  });

  it('archives/restores idempotently, blocks new activity/invites, and preserves expired/revoked invites', async () => {
    const owner = await signup(8);
    const member = await signup(9);
    const friend = await signup(10);
    const newcomer = await signup(11);
    await makeFriends(owner, friend);

    const grp = await createGroup(owner.cookie, 'Archive Me');
    await addMember(owner.cookie, member.cookie, grp.id);

    // Create active invites BEFORE archiving, plus one revoked invite
    const activeLink = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    const revokedLink = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}/invitations/${revokedLink.json().id}`, headers: { cookie: owner.cookie, origin: baseURL } })).statusCode).toBe(204);
    const direct = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/direct-invites`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { inviteeId: friend.id } });
    const priv = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/private-invites`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { mode: 'approval_required' } });
    const privToken = tokenFrom(priv.json().link, 'group-guest');
    const pendingGuest = await app.inject({ method: 'POST', url: '/api/group-guest/join', headers: { origin: baseURL }, payload: { token: privToken, displayName: 'Waiting Guest' } });
    expect(pendingGuest.statusCode).toBe(200);
    const guestList = await app.inject({ method: 'GET', url: `/api/groups/${grp.id}/guest-members`, headers: { cookie: owner.cookie } });
    const guestMemberId = guestList.json().guestMembers[0].id as string;

    const proposal = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { item: 'Private item', budgetCents: 1000, requirements: '', productUrl: 'https://example.test/item',
        totalCents: 1000, participantIds: [owner.id] },
    });
    expect(proposal.statusCode).toBe(201);
    const proposalPath = `/api/proposals/${proposal.json().id}`;
    const previewLink = await app.inject({ method: 'POST', url: proposalPath + '/preview-link',
      headers: { cookie: owner.cookie, origin: baseURL } });
    expect(previewLink.statusCode).toBe(201);
    const preview = () => app.inject({ method: 'POST', url: '/api/guest/preview', headers: { origin: baseURL },
      payload: { token: tokenFrom(previewLink.json().link, 'preview') } });
    expect((await preview()).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: proposalPath + '/submit',
      headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
    const join = await app.inject({ method: 'POST', url: proposalPath + '/join-requests',
      headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 2 } });
    expect(join.statusCode).toBe(201);

    const draftReceipt = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/receipt-expenses`,
      headers: { cookie: owner.cookie, origin: baseURL }, payload: makeDraftReceipt(owner.id, [owner.id]) });
    expect(draftReceipt.statusCode).toBe(201);

    // Archive is idempotent
    const arch1 = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/archive`, headers: { cookie: owner.cookie, origin: baseURL } });
    expect(arch1.statusCode).toBe(200);
    const arch2 = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/archive`, headers: { cookie: owner.cookie, origin: baseURL } });
    expect(arch2.statusCode).toBe(200);
    expect(arch2.json().archivedAt).toBe(arch1.json().archivedAt);
    expect((await preview()).json()).toMatchObject({ state: 'invalid', error: 'Transaction unavailable.' });
    const decision = await app.inject({ method: 'POST', url: proposalPath + '/join-requests/' + join.json().id + '/decision',
      headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 2, action: 'accept' } });
    expect(decision.json()).toMatchObject({ error: GROUP_ARCHIVED_ERROR });
    expect(decision.statusCode).toBe(409);
    const proposalRevision = await app.inject({ method: 'PUT', url: proposalPath + '/revision',
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 2, item: 'Private item', budgetCents: 1000, requirements: '', productUrl: 'https://example.test/item',
        totalCents: 1000, participantIds: [owner.id, member.id], buyerId: owner.id, allocation: { mode: 'equal' } } });
    expect(proposalRevision.statusCode).toBe(409);
    expect(proposalRevision.json()).toMatchObject({ error: GROUP_ARCHIVED_ERROR });
    const receiptRevision = await app.inject({ method: 'PUT', url: `/api/receipt-expenses/${draftReceipt.json().id}/revision`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 1, receipt: makeDraftReceipt(owner.id, [owner.id, member.id]) } });
    expect(receiptRevision.statusCode).toBe(409);
    expect(receiptRevision.json()).toMatchObject({ error: GROUP_ARCHIVED_ERROR });

    // Default listing hides archived; includeArchived=true shows it
    expect((await app.inject({ method: 'GET', url: '/api/groups', headers: { cookie: member.cookie } })).json().groups).toHaveLength(0);
    const withArchived = (await app.inject({ method: 'GET', url: '/api/groups?includeArchived=true', headers: { cookie: member.cookie } })).json().groups;
    expect(withArchived).toHaveLength(1);
    expect(withArchived[0].archivedAt).toBeTruthy();

    // All new mutations & admissions return 409
    const blocked = [
      await app.inject({
        method: 'POST', url: `/api/groups/${grp.id}/proposals`, headers: { cookie: owner.cookie, origin: baseURL },
        payload: { item: 'Blocked', budgetCents: 1000, requirements: '', productUrl: null, totalCents: null, participantIds: [owner.id] },
      }),
      await app.inject({
        method: 'POST', url: `/api/groups/${grp.id}/receipt-expenses`, headers: { cookie: owner.cookie, origin: baseURL },
        payload: makeDraftReceipt(owner.id, [owner.id]),
      }),
      await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } }),
      await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/direct-invites`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { inviteeId: friend.id } }),
      await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/private-invites`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { mode: 'link_only' } }),
      await app.inject({ method: 'POST', url: '/api/invitations/preview', headers: { cookie: newcomer.cookie, origin: baseURL }, payload: { token: tokenFrom(activeLink.json().link) } }),
      await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: newcomer.cookie, origin: baseURL }, payload: { token: tokenFrom(activeLink.json().link) } }),
      await app.inject({ method: 'POST', url: `/api/group-invites/${direct.json().id}/respond`, headers: { cookie: friend.cookie, origin: baseURL }, payload: { action: 'accept' } }),
      await app.inject({ method: 'POST', url: '/api/group-guest/preview', headers: { origin: baseURL }, payload: { token: privToken } }),
      await app.inject({ method: 'POST', url: '/api/group-guest/join', headers: { origin: baseURL }, payload: { token: privToken, displayName: 'Late Guest' } }),
      await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/guest-members/${guestMemberId}/approve`, headers: { cookie: owner.cookie, origin: baseURL } }),
    ];
    for (const res of blocked) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe(GROUP_ARCHIVED_ERROR);
    }

    // Existing member can still read group details & lists
    expect((await app.inject({ method: 'GET', url: `/api/groups/${grp.id}`, headers: { cookie: member.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${grp.id}/proposals`, headers: { cookie: member.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${grp.id}/receipt-expenses`, headers: { cookie: member.cookie } })).statusCode).toBe(200);

    // Restore clears archivedAt, re-enables proposals, and keeps revoked invites revoked
    const restored = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/restore`, headers: { cookie: owner.cookie, origin: baseURL } });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().archivedAt).toBeNull();
    expect((await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: newcomer.cookie, origin: baseURL }, payload: { token: tokenFrom(revokedLink.json().link) } })).statusCode).toBe(409);
    expect((await app.inject({
      method: 'POST', url: `/api/groups/${grp.id}/proposals`, headers: { cookie: owner.cookie, origin: baseURL },
      payload: { item: 'Allowed again', budgetCents: 1000, requirements: '', productUrl: null, totalCents: null, participantIds: [owner.id] },
    })).statusCode).toBe(201);
  });

  it('rolls back draft and membership cleanup when the final group delete fails', async () => {
    const owner = await signup(52);
    const group = await createGroup(owner.cookie, 'Rollback Group');
    const proposal = await app.inject({ method: 'POST', url: `/api/groups/${group.id}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { item: 'Retained draft', budgetCents: 1000, requirements: '', productUrl: null,
        totalCents: null, participantIds: [owner.id] } });
    expect(proposal.statusCode).toBe(201);
    await pool.query('CREATE TABLE group_deletion_test_blocker (id text PRIMARY KEY REFERENCES "group"(id))');
    try {
      await pool.query('INSERT INTO group_deletion_test_blocker VALUES ($1)', [group.id]);
      const remove = () => app.inject({ method: 'DELETE', url: `/api/groups/${group.id}`,
        headers: { cookie: owner.cookie, origin: baseURL }, payload: { confirmName: 'Rollback Group' } });
      expect((await remove()).statusCode).toBe(500);
      expect((await app.inject({ url: `/api/proposals/${proposal.json().id}`, headers: { cookie: owner.cookie } })).statusCode).toBe(200);
      await pool.query('DELETE FROM group_deletion_test_blocker WHERE id = $1', [group.id]);
      expect((await remove()).statusCode).toBe(200);
    } finally {
      await pool.query('DROP TABLE group_deletion_test_blocker');
    }
  });

  it('serializes concurrent proposal submission and deletion so no protected record is erased', async () => {
    const owner = await signup(12);
    const grp = await createGroup(owner.cookie, 'Race Group');
    const draft = await app.inject({
      method: 'POST',
      url: `/api/groups/${grp.id}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Race Item',
        budgetCents: 5000,
        requirements: '',
        productUrl: 'https://shop.example/race',
        totalCents: 2500,
        participantIds: [owner.id],
      },
    });
    const proposalId = draft.json().id as string;

    const [submitRes, deleteRes] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/submit`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 1 } }),
      app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { confirmName: 'Race Group' } }),
    ]);

    expect([[200, 409], [404, 200]]).toContainEqual([submitRes.statusCode, deleteRes.statusCode]);

    const groupRow = await pool.query('SELECT id FROM "group" WHERE id = $1', [grp.id]);
    const propRow = await pool.query('SELECT status FROM "proposal" WHERE id = $1', [proposalId]);
    if (deleteRes.statusCode === 200) {
      expect(groupRow.rowCount).toBe(0);
      expect(propRow.rowCount).toBe(0);
    } else {
      expect(groupRow.rowCount).toBe(1);
      expect(propRow.rows[0]?.status).toBe('NEGOTIATING');
    }
  });

  it('blocks a proposal waiting on a group lock when the group is archived before commit', async () => {
    const owner = await signup(13);
    const grp = await createGroup(owner.cookie, 'Archive Lock Race');
    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM "group" WHERE id = $1 FOR UPDATE', [grp.id]);
      const pendingProposal = app.inject({
        method: 'POST',
        url: `/api/groups/${grp.id}/proposals`,
        headers: { cookie: owner.cookie, origin: baseURL },
        payload: { item: 'Late Proposal', budgetCents: 1000, requirements: '', productUrl: null, totalCents: null, participantIds: [owner.id] },
      });
      await new Promise(resolve => setTimeout(resolve, 250));
      await locker.query('UPDATE "group" SET "archivedAt" = clock_timestamp() WHERE id = $1', [grp.id]);
      await locker.query('COMMIT');
      const result = await pendingProposal;
      expect(result.statusCode).toBe(409);
      expect(result.json().error).toBe(GROUP_ARCHIVED_ERROR);
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }
  });

  it('prevents anti-enumeration leaks (404 before 409) and hides archived status from invalid/expired/revoked tokens', async () => {
    const owner = await signup(14);
    const member = await signup(15);
    const stranger = await signup(16);
    const friend = await signup(17);
    await makeFriends(owner, friend);

    const grp = await createGroup(owner.cookie, 'Archived Privacy');
    await addMember(owner.cookie, member.cookie, grp.id);

    const draft = await app.inject({
      method: 'POST',
      url: `/api/groups/${grp.id}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Private Draft',
        budgetCents: 2000,
        requirements: '',
        productUrl: 'https://shop.example/private',
        totalCents: 1500,
        participantIds: [owner.id],
      },
    });
    const proposalId = draft.json().id as string;

    // Create a revoked link invite, an expired private invite, and a revoked guest invite
    const revokedLink = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}/invitations/${revokedLink.json().id}`, headers: { cookie: owner.cookie, origin: baseURL } });
    const expiredPriv = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/private-invites`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { mode: 'link_only' } });
    await pool.query('UPDATE "private_group_invite" SET "createdAt" = clock_timestamp() - INTERVAL \'10 seconds\', "expiresAt" = clock_timestamp() - INTERVAL \'1 second\' WHERE id = $1', [expiredPriv.json().id]);
    const validGuestInv = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'Guest One' } });
    expect(validGuestInv.statusCode).toBe(201);
    const validGuestToken = tokenFrom(validGuestInv.json().invitation.link, 'guest');
    const revokedGuestInv = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'Guest Two' } });
    const revokedGuestToken = tokenFrom(revokedGuestInv.json().invitation.link, 'guest');
    await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${revokedGuestInv.json().participant.id}/invitations/${revokedGuestInv.json().invitation.id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    });

    const directInv = await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/direct-invites`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { inviteeId: friend.id } });
    await app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}/direct-invites/${directInv.json().id}`, headers: { cookie: owner.cookie, origin: baseURL } });

    const existingGuest = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'Existing participant' } });
    expect(existingGuest.statusCode).toBe(201);
    const existingId = existingGuest.json().participant.id as string;
    const redeemGuest = (token: string) => app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token } });
    expect((await redeemGuest(tokenFrom(existingGuest.json().invitation.link, 'guest'))).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests/${existingId}/assign`,
      headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 1 } })).statusCode).toBe(200);

    // Archive the group
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/archive`, headers: { cookie: owner.cookie, origin: baseURL } })).statusCode).toBe(200);
    const recover = (participantId: string) => app.inject({ method: 'POST',
      url: `/api/proposals/${proposalId}/guests/${participantId}/invitations`, headers: { cookie: owner.cookie, origin: baseURL } });
    expect((await recover(validGuestInv.json().participant.id)).statusCode).toBe(409);
    const recovery = await recover(existingId);
    expect(recovery.statusCode).toBe(201);
    const recoveryToken = tokenFrom(recovery.json().link, 'guest');
    expect((await app.inject({ method: 'POST', url: '/api/guest/invite-preview', headers: { origin: baseURL },
      payload: { token: recoveryToken } })).statusCode).toBe(200);
    const restoredGuest = await redeemGuest(recoveryToken);
    expect(restoredGuest.statusCode).toBe(200);
    expect(restoredGuest.json()).toMatchObject({ participantId: existingId, subjectId: proposalId });

    // Non-owner / stranger MUST receive 404 (never 409) on archived group endpoints
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/invitations`, headers: { cookie: member.cookie, origin: baseURL } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/invitations`, headers: { cookie: stranger.cookie, origin: baseURL } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/private-invites`, headers: { cookie: member.cookie, origin: baseURL }, payload: { mode: 'link_only' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/direct-invites`, headers: { cookie: stranger.cookie, origin: baseURL }, payload: { inviteeId: member.id } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${grp.id}/receipt-expenses`, headers: { cookie: stranger.cookie, origin: baseURL }, payload: makeDraftReceipt(stranger.id, [stranger.id]) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/preview-link`, headers: { cookie: stranger.cookie, origin: baseURL } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: stranger.cookie, origin: baseURL }, payload: { displayName: 'Probe' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/join-requests`, headers: { cookie: stranger.cookie, origin: baseURL }, payload: { expectedVersion: 1 } })).statusCode).toBe(404);

    // Invalid/expired/revoked tokens MUST return unavailable/revoked/expired (NOT GROUP_ARCHIVED_ERROR)
    const revAccept = await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: stranger.cookie, origin: baseURL }, payload: { token: tokenFrom(revokedLink.json().link) } });
    expect(revAccept.statusCode).toBe(409);
    expect(revAccept.json().error).not.toBe(GROUP_ARCHIVED_ERROR);

    const expPrivPreview = await app.inject({ method: 'POST', url: '/api/group-guest/preview', headers: { origin: baseURL }, payload: { token: tokenFrom(expiredPriv.json().link, 'group-guest') } });
    expect(expPrivPreview.statusCode).toBe(409);
    expect(expPrivPreview.json().error).not.toBe(GROUP_ARCHIVED_ERROR);

    const expPrivJoin = await app.inject({ method: 'POST', url: '/api/group-guest/join', headers: { origin: baseURL }, payload: { token: tokenFrom(expiredPriv.json().link, 'group-guest'), displayName: 'Late' } });
    expect(expPrivJoin.statusCode).toBe(409);
    expect(expPrivJoin.json().error).not.toBe(GROUP_ARCHIVED_ERROR);

    const revDirectAccept = await app.inject({ method: 'POST', url: `/api/group-invites/${directInv.json().id}/respond`, headers: { cookie: friend.cookie, origin: baseURL }, payload: { action: 'accept' } });
    expect(revDirectAccept.statusCode).toBe(409);
    expect(revDirectAccept.json().error).not.toBe(GROUP_ARCHIVED_ERROR);

    const revGuestPreview = await app.inject({ method: 'POST', url: '/api/guest/invite-preview', headers: { origin: baseURL }, payload: { token: revokedGuestToken } });
    expect(revGuestPreview.statusCode).toBe(409);
    expect(revGuestPreview.json().error).not.toBe(GROUP_ARCHIVED_ERROR);

    const revGuestRedeem = await app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: revokedGuestToken } });
    expect(revGuestRedeem.statusCode).toBe(409);
    expect(revGuestRedeem.json().error).not.toBe(GROUP_ARCHIVED_ERROR);

    // Valid unredeemed guest token + draft edit/submit + preview-link/guests/join-requests DO return 409 GROUP_ARCHIVED_ERROR for authorized users
    const validGuestPrev = await app.inject({ method: 'POST', url: '/api/guest/invite-preview', headers: { origin: baseURL }, payload: { token: validGuestToken } });
    expect(validGuestPrev.statusCode).toBe(409);
    expect(validGuestPrev.json().error).toBe(GROUP_ARCHIVED_ERROR);

    const validGuestRedeem = await app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: validGuestToken } });
    expect(validGuestRedeem.statusCode).toBe(409);
    expect(validGuestRedeem.json().error).toBe(GROUP_ARCHIVED_ERROR);

    const draftSubmit = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/submit`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 1 } });
    expect(draftSubmit.statusCode).toBe(409);
    expect(draftSubmit.json().error).toBe(GROUP_ARCHIVED_ERROR);

    const draftEdit = await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/draft`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 1, item: 'Edited', budgetCents: 2000, requirements: '', productUrl: 'https://shop.example/private', totalCents: 1500, participantIds: [owner.id] },
    });
    expect(draftEdit.statusCode).toBe(409);
    expect(draftEdit.json().error).toBe(GROUP_ARCHIVED_ERROR);

    const previewLinkRes = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/preview-link`, headers: { cookie: owner.cookie, origin: baseURL } });
    expect(previewLinkRes.statusCode).toBe(409);
    expect(previewLinkRes.json().error).toBe(GROUP_ARCHIVED_ERROR);

    const guestSlotRes = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/guests`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { displayName: 'New Guest' } });
    expect(guestSlotRes.statusCode).toBe(409);
    expect(guestSlotRes.json().error).toBe(GROUP_ARCHIVED_ERROR);

    const joinReqRes = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/join-requests`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 1 } });
    expect(joinReqRes.statusCode).toBe(409);
    expect(joinReqRes.json().error).toBe(GROUP_ARCHIVED_ERROR);
  });

  it('counts outstandingCents for PURCHASE_REPORTED and partial/unconfirmed EXTERNAL_SETTLEMENT_REPORTED even when settledAt is set', async () => {
    const owner = await signup(18);
    const member = await signup(19);
    const grp = await createGroup(owner.cookie, 'Pilot Debt Group');
    await addMember(owner.cookie, member.cookie, grp.id);

    const draft = await app.inject({
      method: 'POST',
      url: `/api/groups/${grp.id}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Toaster',
        budgetCents: 10000,
        requirements: '',
        productUrl: 'https://shop.example/toaster',
        totalCents: 10000,
        participantIds: [owner.id, member.id],
      },
    });
    const proposalId = draft.json().id as string;
    await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/submit`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 1 } });
    await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/revision`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        expectedVersion: 2,
        item: 'Toaster',
        budgetCents: 10000,
        requirements: '',
        productUrl: 'https://shop.example/toaster',
        totalCents: 10000,
        participantIds: [owner.id, member.id],
        buyerId: owner.id,
        allocation: { mode: 'equal' },
      },
    });
    await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { expectedVersion: 3 } });
    await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/approve`, headers: { cookie: member.cookie, origin: baseURL }, payload: { expectedVersion: 3 } });

    // Simulate PURCHASE_REPORTED state
    await pool.query('UPDATE "proposal" SET status = \'PURCHASE_REPORTED\', mode = \'pilot\', "purchaseRecordedAt" = clock_timestamp() WHERE id = $1', [proposalId]);
    const reportedStatus = await app.inject({ method: 'GET', url: `/api/groups/${grp.id}/deletion-status`, headers: { cookie: owner.cookie } });
    expect(reportedStatus.json().canDelete).toBe(false);
    expect(reportedStatus.json().counts.outstandingCents).toBe(5000);

    // Simulate EXTERNAL_SETTLEMENT_REPORTED with settledAt ALREADY set on first self-reported (unconfirmed) payment
    await pool.query('UPDATE "proposal" SET status = \'EXTERNAL_SETTLEMENT_REPORTED\', "settledAt" = clock_timestamp() WHERE id = $1', [proposalId]);
    const extStatus = await app.inject({ method: 'GET', url: `/api/groups/${grp.id}/deletion-status`, headers: { cookie: owner.cookie } });
    expect(extStatus.json().canDelete).toBe(false);
    expect(extStatus.json().counts.outstandingCents).toBe(5000);
  });

  it('serializes concurrent DELETE /api/groups/:id vs POST /api/proposals/:id/preview-link with zero orphaned polymorphic rows', async () => {
    const owner = await signup(20);
    const grp = await createGroup(owner.cookie, 'Preview Race Group');
    const draft = await app.inject({
      method: 'POST',
      url: `/api/groups/${grp.id}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Preview Race Item',
        budgetCents: 2000,
        requirements: '',
        productUrl: 'https://shop.example/race2',
        totalCents: 1000,
        participantIds: [owner.id],
      },
    });
    const proposalId = draft.json().id as string;

    const [previewRes, deleteRes] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/preview-link`, headers: { cookie: owner.cookie, origin: baseURL } }),
      app.inject({ method: 'DELETE', url: `/api/groups/${grp.id}`, headers: { cookie: owner.cookie, origin: baseURL }, payload: { confirmName: 'Preview Race Group' } }),
    ]);

    expect(deleteRes.statusCode).toBe(200);
    expect([201, 404]).toContain(previewRes.statusCode);

    const orphanLinks = await pool.query(
      'SELECT id FROM "transaction_preview_link" WHERE "subjectType" = \'proposal\' AND "subjectId" = $1',
      [proposalId],
    );
    expect(orphanLinks.rowCount).toBe(0);
  });
});
