import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { checkProposalDeletable } from './deletionGuards.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for proposal lifecycle integration tests');

const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);

async function signup(index: number) {
  const email = `prop-life-${randomUUID()}@example.test`;
  const result = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `198.51.102.${(index % 200) + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `LifeUser ${index}`, password: 'correct-horse-battery-staple' },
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
  return res.json() as { id: string; name: string; ownerId: string };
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

async function createDraft(
  cookie: string,
  groupId: string,
  participantIds: string[],
  overrides: Partial<{
    item: string;
    totalCents: number | null;
    productUrl: string | null;
  }> = {},
) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/proposals`,
    headers: { cookie, origin: baseURL },
    payload: {
      item: overrides.item ?? 'Espresso Grinder',
      budgetCents: 12000,
      requirements: 'Matte black, 110V',
      productUrl: overrides.productUrl === undefined ? 'https://example.com/grinder' : overrides.productUrl,
      totalCents: overrides.totalCents === undefined ? 10000 : overrides.totalCents,
      participantIds,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; version: number; status: string };
}

async function submitProposal(cookie: string, proposalId: string, expectedVersion: number) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/proposals/${proposalId}/submit`,
    headers: { cookie, origin: baseURL },
    payload: { expectedVersion },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as { id: string; version: number; status: string };
}

async function setBuyerAndApprove(
  buyerCookie: string,
  otherCookies: string[],
  proposalId: string,
  version: number,
  participantIds: string[],
  buyerId: string,
) {
  const rev = await app.inject({
    method: 'PUT',
    url: `/api/proposals/${proposalId}/revision`,
    headers: { cookie: buyerCookie, origin: baseURL },
    payload: {
      expectedVersion: version,
      item: 'Espresso Grinder',
      budgetCents: 12000,
      requirements: 'Matte black, 110V',
      productUrl: 'https://example.com/grinder',
      totalCents: 10000,
      participantIds,
      buyerId,
      allocation: { mode: 'equal' },
    },
  });
  expect(rev.statusCode).toBe(200);
  const nextVersion = rev.json().version as number;
  for (const cookie of [buyerCookie, ...otherCookies]) {
    const appRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/approve`,
      headers: { cookie, origin: baseURL },
      payload: { expectedVersion: nextVersion },
    });
    expect(appRes.statusCode).toBe(200);
  }
  return nextVersion;
}

describe('Proposal lifecycle (delete draft, cancel, archive/restore)', () => {
  let owner: Awaited<ReturnType<typeof signup>>;
  let creator: Awaited<ReturnType<typeof signup>>;
  let member: Awaited<ReturnType<typeof signup>>;
  let outsider: Awaited<ReturnType<typeof signup>>;

  beforeAll(async () => {
    owner = await signup(1);
    creator = await signup(2);
    member = await signup(3);
    outsider = await signup(4);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('enforces auth, origin, membership, role, and stale expectedVersion on draft deletion', async () => {
    const group = await createGroup(owner.cookie, `Authz Group ${randomUUID().slice(0, 6)}`);
    await addMember(owner.cookie, creator.cookie, group.id);
    await addMember(owner.cookie, member.cookie, group.id);
    const otherGroup = await createGroup(outsider.cookie, `Other Group ${randomUUID().slice(0, 6)}`);
    expect(otherGroup.id).toBeTruthy();

    const draft = await createDraft(creator.cookie, group.id, [owner.id, creator.id, member.id]);

    // Unauthenticated -> 401
    const unauth = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${draft.id}`,
      headers: { origin: baseURL },
      payload: { expectedVersion: 1 },
    });
    expect(unauth.statusCode).toBe(401);

    // Forbidden origin -> 403
    const badOrigin = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${draft.id}`,
      headers: { cookie: creator.cookie, origin: 'https://evil.example' },
      payload: { expectedVersion: 1 },
    });
    expect(badOrigin.statusCode).toBe(403);

    // Cross-group non-member -> 404 anti-enumeration
    const crossGroup = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${draft.id}`,
      headers: { cookie: outsider.cookie, origin: baseURL },
      payload: { expectedVersion: 1 },
    });
    expect(crossGroup.statusCode).toBe(404);

    // Non-creator, non-owner group member -> 403
    const nonCreator = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${draft.id}`,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { expectedVersion: 1 },
    });
    expect(nonCreator.statusCode).toBe(403);

    // Stale expectedVersion -> 409
    const stale = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${draft.id}`,
      headers: { cookie: creator.cookie, origin: baseURL },
      payload: { expectedVersion: 99 },
    });
    expect(stale.statusCode).toBe(409);

    // Creator deletes draft cleanly; unrelated proposal in same group is preserved
    const keeper = await createDraft(owner.cookie, group.id, [owner.id, creator.id], { item: 'Keep Me' });
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${draft.id}`,
      headers: { cookie: creator.cookie, origin: baseURL },
      payload: { expectedVersion: draft.version },
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ deleted: true, id: draft.id });

    const getDeleted = await app.inject({
      method: 'GET',
      url: `/api/proposals/${draft.id}`,
      headers: { cookie: owner.cookie },
    });
    expect(getDeleted.statusCode).toBe(404);

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/groups/${group.id}/proposals`,
      headers: { cookie: owner.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    expect((listRes.json().proposals as Array<{ id: string }>).map(p => p.id)).toEqual([keeper.id]);
  });

  it('deletes a draft with guest invitations and preview links while revoking guest access', async () => {
    const group = await createGroup(owner.cookie, `Guest Draft ${randomUUID().slice(0, 6)}`);
    await addMember(owner.cookie, member.cookie, group.id);
    const draft = await createDraft(owner.cookie, group.id, [owner.id, member.id]);

    const guestInv = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Draft Guest' },
    });
    expect(guestInv.statusCode).toBe(201);
    const guestToken = tokenFrom(guestInv.json().invitation.link, 'guest');

    const preview = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/preview-link`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {},
    });
    expect(preview.statusCode).toBe(201);
    const previewToken = tokenFrom(preview.json().link, 'preview');

    const guardBefore = await checkProposalDeletable(pool, draft.id);
    expect(guardBefore.canDelete).toBe(true);

    const del = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${draft.id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: draft.version },
    });
    expect(del.statusCode).toBe(200);

    // Guest invite and preview link are gone and cannot be redeemed
    const redeemRes = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: guestToken },
    });
    expect(redeemRes.statusCode).toBe(409);

    const previewRes = await app.inject({
      method: 'POST',
      url: '/api/guest/preview',
      headers: { origin: baseURL },
      payload: { token: previewToken },
    });
    expect(previewRes.statusCode).toBe(409);

    const leftoverParticipants = await pool.query(
      'SELECT 1 FROM "transaction_participant" WHERE "subjectType" = \'proposal\' AND "subjectId" = $1',
      [draft.id],
    );
    expect(leftoverParticipants.rowCount).toBe(0);
  });

  it('cancels submitted & approved-but-unpaid proposals, closes join requests, revokes unused guest invites, preserves active guest read access & decisions, and notifies participants', async () => {
    const group = await createGroup(owner.cookie, `Cancel Group ${randomUUID().slice(0, 6)}`);
    await addMember(owner.cookie, creator.cookie, group.id);
    await addMember(owner.cookie, member.cookie, group.id);

    // Create draft with owner + creator (member will request to join after submit)
    const draft = await createDraft(creator.cookie, group.id, [owner.id, creator.id]);
    const submitted = await submitProposal(creator.cookie, draft.id, draft.version);

    // Cannot delete submitted proposal
    const delSubmitted = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${draft.id}`,
      headers: { cookie: creator.cookie, origin: baseURL },
      payload: { expectedVersion: submitted.version },
    });
    expect(delSubmitted.statusCode).toBe(409);

    // Add two guests: one redeems session (active), one stays unredeemed (invited)
    const activeGuestInv = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/guests`,
      headers: { cookie: creator.cookie, origin: baseURL },
      payload: { displayName: 'Active Guest' },
    });
    expect(activeGuestInv.statusCode).toBe(201);
    const activeGuestToken = tokenFrom(activeGuestInv.json().invitation.link, 'guest');
    const activeGuestRedeem = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: activeGuestToken },
    });
    expect(activeGuestRedeem.statusCode).toBe(200);
    const activeGuestCookie = String(activeGuestRedeem.headers['set-cookie']).split(';')[0];
    const assignRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/guests/${activeGuestInv.json().participant.id}/assign`,
      headers: { cookie: creator.cookie, origin: baseURL },
      payload: { expectedVersion: submitted.version },
    });
    expect(assignRes.statusCode).toBe(200);
    const assignedVersion = assignRes.json().version as number;

    const unusedGuestInv = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/guests`,
      headers: { cookie: creator.cookie, origin: baseURL },
      payload: { displayName: 'Unused Guest' },
    });
    expect(unusedGuestInv.statusCode).toBe(201);
    const unusedGuestToken = tokenFrom(unusedGuestInv.json().invitation.link, 'guest');

    // Member submits a join request
    const joinReq = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/join-requests`,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { expectedVersion: assignedVersion },
    });
    expect(joinReq.statusCode).toBe(201);

    // Cancel submitted proposal with reason
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/cancel`,
      headers: { cookie: creator.cookie, origin: baseURL },
      payload: { expectedVersion: assignedVersion, reason: 'Found a better price locally' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().status).toBe('CANCELLED');
    expect(cancelRes.json().cancellationReason).toBe('Found a better price locally');

    // Idempotent retry returns 200
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/cancel`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: assignedVersion, reason: 'Different reason ignored' },
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json().cancellationReason).toBe('Found a better price locally');

    // Pending join request is closed ('stale')
    const jrRows = await pool.query<{ status: string }>(
      'SELECT status FROM "proposal_join_request" WHERE "proposalId" = $1',
      [draft.id],
    );
    expect(jrRows.rows[0]?.status).toBe('stale');

    // Unused guest invitation is revoked and cannot be redeemed
    const unusedRedeem = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: unusedGuestToken },
    });
    expect(unusedRedeem.statusCode).toBe(409);

    // Active guest retains limited read access, but cannot approve/respond/invite
    const guestRead = await app.inject({
      method: 'GET',
      url: '/api/guest/transaction',
      headers: { cookie: activeGuestCookie },
    });
    expect(guestRead.statusCode).toBe(200);
    expect(guestRead.json().status).toBe('CANCELLED');

    const guestApprove = await app.inject({
      method: 'POST',
      url: '/api/guest/approve',
      headers: { cookie: activeGuestCookie, origin: baseURL },
      payload: { expectedVersion: assignedVersion },
    });
    expect(guestApprove.statusCode).toBe(409);

    // New invitations, approvals, and join requests are blocked
    const newGuest = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Late Guest' },
    });
    expect(newGuest.statusCode).toBe(409);

    const newApprove = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/approve`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: assignedVersion },
    });
    expect(newApprove.statusCode).toBe(409);

    const newJoin = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/join-requests`,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { expectedVersion: assignedVersion },
    });
    expect(newJoin.statusCode).toBe(409);

    // Audit event, purchase_activity, and in_app_notification were recorded
    const auditRes = await pool.query('SELECT action FROM "audit_event" WHERE "proposalId" = $1', [draft.id]);
    expect(auditRes.rows.map(r => r.action)).toContain('proposal.cancelled');

    const actRes = await pool.query('SELECT action FROM "purchase_activity" WHERE "proposalId" = $1', [draft.id]);
    expect(actRes.rows.map(r => r.action)).toContain('proposal_cancelled');

    const notifRes = await pool.query(
      'SELECT type, "userId" FROM "in_app_notification" WHERE "proposalId" = $1 AND type = \'proposal_cancelled\'',
      [draft.id],
    );
    expect(notifRes.rows.map(r => r.userId)).toEqual([owner.id]);

    // Also test APPROVED-but-unpaid cancellation preserves historical proposal_decision
    const draft2 = await createDraft(owner.cookie, group.id, [owner.id, member.id], { item: 'Kettle' });
    const sub2 = await submitProposal(owner.cookie, draft2.id, draft2.version);
    const approvedVersion = await setBuyerAndApprove(owner.cookie, [member.cookie], draft2.id, sub2.version, [owner.id, member.id], owner.id);

    const cancelApproved = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft2.id}/cancel`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: approvedVersion },
    });
    expect(cancelApproved.statusCode).toBe(200);
    expect(cancelApproved.json().status).toBe('CANCELLED');

    const decisions = await pool.query(
      `SELECT d.type FROM "proposal_decision" d
       JOIN "proposal_version" v ON v.id = d."versionId"
       WHERE v."proposalId" = $1`,
      [draft2.id],
    );
    expect(decisions.rowCount).toBe(2);
  });

  it('blocks simple cancellation when sandbox funding or pilot purchase/settlement activity exists', async () => {
    const group = await createGroup(owner.cookie, `Financial Group ${randomUUID().slice(0, 6)}`);
    await addMember(owner.cookie, member.cookie, group.id);

    // 1) Sandbox funding active -> 409 directing to funding/cancel
    const sbDraft = await createDraft(owner.cookie, group.id, [owner.id, member.id], { item: 'Sandbox Item' });
    const sbSub = await submitProposal(owner.cookie, sbDraft.id, sbDraft.version);
    const sbVer = await setBuyerAndApprove(owner.cookie, [member.cookie], sbDraft.id, sbSub.version, [owner.id, member.id], owner.id);

    const startFunding = await app.inject({
      method: 'POST',
      url: `/api/proposals/${sbDraft.id}/funding/start`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: sbVer, idempotencyKey: randomUUID() },
    });
    expect(startFunding.statusCode).toBe(201);

    const cancelFunded = await app.inject({
      method: 'POST',
      url: `/api/proposals/${sbDraft.id}/cancel`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: sbVer },
    });
    expect(cancelFunded.statusCode).toBe(409);
    expect(cancelFunded.json().error).toMatch(/funding/i);

    // 2) Pilot checkout + purchase recorded -> 409 directing to checkout/reconciliation
    const pilotDraft = await createDraft(owner.cookie, group.id, [owner.id, member.id], { item: 'Pilot Item' });
    const pilotSub = await submitProposal(owner.cookie, pilotDraft.id, pilotDraft.version);
    const pilotVer = await setBuyerAndApprove(owner.cookie, [member.cookie], pilotDraft.id, pilotSub.version, [owner.id, member.id], owner.id);

    const openCo = await app.inject({
      method: 'POST',
      url: `/api/proposals/${pilotDraft.id}/checkout/open`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { mode: 'pilot', expectedVersion: pilotVer, idempotencyKey: randomUUID() },
    });
    expect(openCo.statusCode).toBe(200);

    const confirmCo = await app.inject({
      method: 'POST',
      url: `/api/proposals/${pilotDraft.id}/checkout/confirm`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        mode: 'pilot',
        expectedVersion: pilotVer,
        finalTotalCents: 10000,
        receiptReference: 'ORD-130',
        idempotencyKey: randomUUID(),
      },
    });
    expect(confirmCo.statusCode).toBe(201);

    const cancelPurchased = await app.inject({
      method: 'POST',
      url: `/api/proposals/${pilotDraft.id}/cancel`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: pilotVer },
    });
    expect(cancelPurchased.statusCode).toBe(409);
    expect(cancelPurchased.json().error).toMatch(/reconciliation|checkout|refund/i);

    // Cannot archive active negotiating/draft proposals, CAN archive cancelled or purchased proposals,
    // and outstanding obligations remain visible even when archived!
    const archivePurchased = await app.inject({
      method: 'POST',
      url: `/api/proposals/${pilotDraft.id}/archive`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: pilotVer },
    });
    expect(archivePurchased.statusCode).toBe(200);
    expect(archivePurchased.json().archivedAt).toBeTruthy();

    // Purchased proposal with unpaid external obligation MUST still appear even with includeArchived=false
    const activeOnly = await app.inject({
      method: 'GET',
      url: `/api/groups/${group.id}/proposals?includeArchived=false`,
      headers: { cookie: member.cookie },
    });
    expect(activeOnly.statusCode).toBe(200);
    expect((activeOnly.json().proposals as Array<{ id: string }>).some(p => p.id === pilotDraft.id)).toBe(true);

    // Restore works cleanly
    const unarchive = await app.inject({
      method: 'POST',
      url: `/api/proposals/${pilotDraft.id}/unarchive`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: pilotVer },
    });
    expect(unarchive.statusCode).toBe(200);
    expect(unarchive.json().archivedAt).toBeNull();
  });

  it('archives and restores cancelled proposals and excludes them from includeArchived=false', async () => {
    const group = await createGroup(owner.cookie, `Archive Cancel ${randomUUID().slice(0, 6)}`);
    await addMember(owner.cookie, member.cookie, group.id);
    const draft = await createDraft(owner.cookie, group.id, [owner.id, member.id], { item: 'Archivable Cancelled' });

    // Cannot archive a draft
    const archDraft = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/archive`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: draft.version },
    });
    expect(archDraft.statusCode).toBe(409);

    const sub = await submitProposal(owner.cookie, draft.id, draft.version);
    const cancel = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/cancel`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: sub.version },
    });
    expect(cancel.statusCode).toBe(200);

    const arch = await app.inject({
      method: 'POST',
      url: `/api/proposals/${draft.id}/archive`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: sub.version },
    });
    expect(arch.statusCode).toBe(200);
    expect(arch.json().archivedAt).toBeTruthy();

    const filtered = await app.inject({
      method: 'GET',
      url: `/api/groups/${group.id}/proposals?includeArchived=false`,
      headers: { cookie: owner.cookie },
    });
    expect(filtered.statusCode).toBe(200);
    expect((filtered.json().proposals as Array<{ id: string }>).some(p => p.id === draft.id)).toBe(false);

    const all = await app.inject({
      method: 'GET',
      url: `/api/groups/${group.id}/proposals?includeArchived=true`,
      headers: { cookie: owner.cookie },
    });
    expect(all.statusCode).toBe(200);
    expect((all.json().proposals as Array<{ id: string; archivedAt: string | null }>).find(p => p.id === draft.id)?.archivedAt).toBeTruthy();
  });

  it('serializes concurrent draft submit vs delete and approval vs cancel without corrupting state', async () => {
    const group = await createGroup(owner.cookie, `Race Group ${randomUUID().slice(0, 6)}`);
    await addMember(owner.cookie, member.cookie, group.id);

    // 1) Concurrent submit vs delete on draft
    const draft1 = await createDraft(owner.cookie, group.id, [owner.id, member.id], { item: 'Race Draft' });
    const [submitAttempt, deleteAttempt] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/proposals/${draft1.id}/submit`,
        headers: { cookie: owner.cookie, origin: baseURL },
        payload: { expectedVersion: draft1.version },
      }),
      app.inject({
        method: 'DELETE',
        url: `/api/proposals/${draft1.id}`,
        headers: { cookie: owner.cookie, origin: baseURL },
        payload: { expectedVersion: draft1.version },
      }),
    ]);
    const codes1 = [submitAttempt.statusCode, deleteAttempt.statusCode].sort();
    expect(codes1).toEqual([200, 404].length === 2 && codes1[1] === 404 ? [200, 404] : [200, 409]);

    // 2) Concurrent revision/approve vs cancel on submitted proposal
    const draft2 = await createDraft(owner.cookie, group.id, [owner.id, member.id], { item: 'Race Cancel' });
    const sub2 = await submitProposal(owner.cookie, draft2.id, draft2.version);
    const [revAttempt, cancelAttempt] = await Promise.all([
      app.inject({
        method: 'PUT',
        url: `/api/proposals/${draft2.id}/revision`,
        headers: { cookie: owner.cookie, origin: baseURL },
        payload: {
          expectedVersion: sub2.version,
          item: 'Race Cancel Edited',
          budgetCents: 12000,
          requirements: 'Updated',
          productUrl: 'https://example.com/grinder',
          totalCents: 10000,
          participantIds: [owner.id, member.id],
          buyerId: owner.id,
          allocation: { mode: 'equal' },
        },
      }),
      app.inject({
        method: 'POST',
        url: `/api/proposals/${draft2.id}/cancel`,
        headers: { cookie: owner.cookie, origin: baseURL },
        payload: { expectedVersion: sub2.version },
      }),
    ]);
    expect([revAttempt.statusCode, cancelAttempt.statusCode].sort()).toEqual([200, 409]);
  });
});
