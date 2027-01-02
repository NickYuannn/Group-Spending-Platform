import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { GUEST_SESSION_COOKIE_NAME } from '../shared/guest.js';
import {
  allocateEqualByParticipantId,
  evaluateGuestRemovalEligibility,
} from './guestManagement.js';
import { hashGuestToken } from './guests.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for guest management integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);

async function signup(index: number, name = `Manager User ${index}`) {
  const email = `guest-mgmt-${randomUUID()}@example.test`;
  const result = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `198.51.101.${(index % 250) + 1}`,
    headers: { origin: baseURL },
    payload: { email, name, password: 'correct-horse-battery-staple' },
  });
  expect(result.statusCode).toBe(200);
  const id = result.json().user.id as string;
  const rawCookies = result.headers['set-cookie'];
  const cookies = Array.isArray(rawCookies) ? rawCookies : [String(rawCookies ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='));
  if (!cookie) throw new Error('Missing auth session cookie');
  return { id, email, name, cookie: cookie.split(';')[0] };
}

function extractGuestCookie(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  const header = list.find(item => item.startsWith(`${GUEST_SESSION_COOKIE_NAME}=`));
  if (!header) throw new Error('Missing guest session cookie');
  return header.split(';')[0];
}

function tokenFromGuestLink(link: string): string {
  return new URLSearchParams(new URL(link).hash.slice(1)).get('guest')!;
}

async function joinGroup(ownerCookie: string, groupId: string, memberCookie: string) {
  const grpInvite = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/invitations`,
    headers: { cookie: ownerCookie, origin: baseURL },
  });
  expect(grpInvite.statusCode).toBe(201);
  const grpToken = new URLSearchParams(new URL(grpInvite.json().link).hash.slice(1)).get('invite')!;
  const accepted = await app.inject({
    method: 'POST',
    url: '/api/invitations/accept',
    headers: { cookie: memberCookie, origin: baseURL },
    payload: { token: grpToken },
  });
  expect(accepted.statusCode).toBe(200);
}

async function createGroupAndProposal(
  ownerCookie: string,
  memberIds: string[],
  options?: { item?: string; totalCents?: number | null; submit?: boolean },
) {
  const groupRes = await app.inject({
    method: 'POST',
    url: '/api/groups',
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: { name: `Guest Mgmt Group ${randomUUID().slice(0, 6)}` },
  });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  const propRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/proposals`,
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: {
      item: options?.item ?? 'Stand Mixer',
      budgetCents: 20000,
      requirements: 'Shared kitchen stand mixer',
      productUrl: 'https://merchant.example/mixer',
      totalCents: options?.totalCents === undefined ? 10001 : options.totalCents,
      participantIds: memberIds,
    },
  });
  expect(propRes.statusCode).toBe(201);
  const proposalId = propRes.json().id as string;
  let version = propRes.json().version as number;
  if (options?.submit) {
    const subRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/submit`,
      headers: { cookie: ownerCookie, origin: baseURL },
      payload: { expectedVersion: version },
    });
    expect(subRes.statusCode).toBe(200);
    version = subRes.json().version as number;
  }
  return { groupId, proposalId, version };
}

async function addGuestToCurrentVersion(proposalId: string, participantId: string, amountCents: number | null) {
  const ver = await pool.query<{ id: string }>(
    `SELECT v.id FROM "proposal_version" v
     JOIN "proposal" p ON p.id = v."proposalId" AND p."currentVersion" = v.version
     WHERE p.id = $1`,
    [proposalId],
  );
  const versionId = ver.rows[0].id;
  await pool.query(
    `INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents")
     VALUES ($1, $2, NULL, $3)`,
    [versionId, participantId, amountCents],
  );
  return versionId;
}

describe('guest management pure helpers', () => {
  it('allocates exact integer cents deterministically by participantId order', () => {
    const a = allocateEqualByParticipantId(10001, ['p-c', 'p-a', 'p-b']);
    const b = allocateEqualByParticipantId(10001, ['p-b', 'p-c', 'p-a']);
    expect([...a.entries()]).toEqual([...b.entries()]);
    expect(a.get('p-a')).toBe(3334);
    expect(a.get('p-b')).toBe(3334);
    expect(a.get('p-c')).toBe(3333);
    expect([...a.values()].reduce((s, n) => s + n, 0)).toBe(10001);
  });

  it('evaluates removal eligibility across lifecycle and obligation guards', () => {
    const base = {
      proposalStatus: 'NEGOTIATING',
      participantStatus: 'active',
      hasAnyDecision: false,
      hasSettlement: false,
      hasPurchaseRecord: false,
      hasCurrentVersionFundingOrLedger: false,
      includedInCurrentVersion: false,
      currentVersionParticipantCount: 2,
    };
    expect(evaluateGuestRemovalEligibility(base)).toEqual({ canRemove: true, reason: null, createsRevision: false });
    expect(evaluateGuestRemovalEligibility({ ...base, includedInCurrentVersion: true }).createsRevision).toBe(true);
    expect(evaluateGuestRemovalEligibility({ ...base, proposalStatus: 'SETTLED' }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, proposalStatus: 'CANCELLED' }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, proposalStatus: 'EXPIRED' }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, proposalStatus: 'AWAITING_FUNDING' }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, participantStatus: 'removed' }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, participantStatus: 'converted' }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, hasAnyDecision: true }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, hasSettlement: true }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, hasPurchaseRecord: true }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, hasCurrentVersionFundingOrLedger: true }).canRemove).toBe(false);
    expect(evaluateGuestRemovalEligibility({ ...base, includedInCurrentVersion: true, currentVersionParticipantCount: 1 }).canRemove).toBe(false);
  });
});

describe('organizer guest management, revocation and recovery', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('enforces organizer authz (401/404/403), origin checks (403), strict schemas, no impersonation, and no token leaks', async () => {
    const owner = await signup(0, 'Owner');
    const creator = await signup(1, 'Creator');
    const member = await signup(2, 'Member');
    const outsider = await signup(3, 'Outsider');

    const { groupId, proposalId } = await createGroupAndProposal(owner.cookie, [owner.id], { submit: true });
    await joinGroup(owner.cookie, groupId, creator.cookie);
    await joinGroup(owner.cookie, groupId, member.cookie);

    const creatorPropRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: creator.cookie, origin: baseURL },
      payload: {
        item: 'Kettle',
        budgetCents: 8000,
        requirements: 'Electric kettle',
        productUrl: 'https://merchant.example/kettle',
        totalCents: 5000,
        participantIds: [creator.id],
      },
    });
    expect(creatorPropRes.statusCode).toBe(201);
    const creatorPropId = creatorPropRes.json().id as string;

    const slot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Jordan' },
    });
    expect(slot.statusCode).toBe(201);
    const guestId = slot.json().participant.id as string;
    const rawToken = tokenFromGuestLink(slot.json().invitation.link);

    // 401 unauthenticated, 404 outsider, 403 non-organizer member
    for (const req of [
      { method: 'GET' as const, url: `/api/proposals/${proposalId}/guests/manage` },
      { method: 'PATCH' as const, url: `/api/proposals/${proposalId}/guests/${guestId}`, payload: { displayName: 'X' } },
      { method: 'DELETE' as const, url: `/api/proposals/${proposalId}/guests/${guestId}` },
    ]) {
      expect((await app.inject({ ...req, headers: { origin: baseURL } })).statusCode).toBe(401);
      expect((await app.inject({ ...req, headers: { cookie: outsider.cookie, origin: baseURL } })).statusCode).toBe(404);
      expect((await app.inject({ ...req, headers: { cookie: member.cookie, origin: baseURL } })).statusCode).toBe(403);
    }

    // Origin 403 on mutating routes
    expect((await app.inject({
      method: 'PATCH',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: 'https://evil.invalid' },
      payload: { displayName: 'Spoofed' },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: 'https://evil.invalid' },
    })).statusCode).toBe(403);

    // Strict schema rejects extra/forged fields
    expect((await app.inject({
      method: 'PATCH',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Jordan', status: 'active' },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { force: true },
    })).statusCode).toBe(400);

    // No impersonation endpoints exist
    for (const action of ['approve', 'respond', 'impersonate', 'mark-paid']) {
      expect((await app.inject({
        method: 'POST',
        url: `/api/proposals/${proposalId}/guests/${guestId}/${action}`,
        headers: { cookie: owner.cookie, origin: baseURL },
        payload: {},
      })).statusCode).toBe(404);
    }
    // Forged participantId rejected on standard proposal approve
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/approve`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 2, participantId: guestId },
    })).statusCode).toBe(400);

    // Creator (non-owner organizer) can manage their own proposal's guests
    const creatorManage = await app.inject({
      method: 'GET',
      url: `/api/proposals/${creatorPropId}/guests/manage`,
      headers: { cookie: creator.cookie },
    });
    expect(creatorManage.statusCode).toBe(200);
    expect(creatorManage.headers['cache-control']).toBe('no-store');
    expect(creatorManage.headers['referrer-policy']).toBe('no-referrer');

    // Registered participant cannot be targeted by guest management routes
    const regTp = await pool.query<{ id: string }>(
      `SELECT id FROM "transaction_participant"
       WHERE "subjectType" = 'proposal' AND "subjectId" = $1 AND "userId" = $2`,
      [proposalId, owner.id],
    );
    expect((await app.inject({
      method: 'PATCH',
      url: `/api/proposals/${proposalId}/guests/${regTp.rows[0].id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Renamed Owner' },
    })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${regTp.rows[0].id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(404);

    // Manage view returns metadata only — zero raw tokens or hashes
    const manageRes = await app.inject({
      method: 'GET',
      url: `/api/proposals/${proposalId}/guests/manage`,
      headers: { cookie: owner.cookie },
    });
    expect(manageRes.statusCode).toBe(200);
    expect(manageRes.headers['cache-control']).toBe('no-store');
    expect(manageRes.headers['referrer-policy']).toBe('no-referrer');
    const rawJson = JSON.stringify(manageRes.json());
    expect(rawJson).not.toContain(rawToken);
    expect(rawJson).not.toContain(hashGuestToken(rawToken));
    expect(manageRes.json().guests[0]).toMatchObject({
      participantId: guestId,
      displayName: 'Jordan',
      status: 'invited',
      hasActiveSession: false,
      approvalState: 'not_included',
      hasAnyDecision: false,
      removal: { canRemove: true, reason: null, createsRevision: false },
    });
  }, 15000);

  it('edits display names with organizer audit attribution without altering historical decisions, and removes invited-only slots safely', async () => {
    const owner = await signup(10, 'Organizer');
    const { proposalId } = await createGroupAndProposal(owner.cookie, [owner.id], { submit: true });

    const slot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Alex Temp' },
    });
    const guestId = slot.json().participant.id as string;
    const tok = tokenFromGuestLink(slot.json().invitation.link);

    const redeemed = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: tok },
    });
    expect(redeemed.statusCode).toBe(200);
    const guestCookie = extractGuestCookie(redeemed.headers);

    // Edit display name -> recorded in audit_event attributed to organizer
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Alex Rivera' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      participantId: guestId,
      displayName: 'Alex Rivera',
      unchanged: false,
    });

    // Idempotent no-op edit does not create a duplicate audit event
    const patchedSame = await app.inject({
      method: 'PATCH',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Alex Rivera' },
    });
    expect(patchedSame.statusCode).toBe(200);
    expect(patchedSame.json().unchanged).toBe(true);

    const auditsAfterEdit = await pool.query<{ actorId: string; action: string; details: string }>(
      `SELECT "actorId", action, details FROM "audit_event" WHERE "proposalId" = $1 ORDER BY "createdAt" ASC`,
      [proposalId],
    );
    expect(auditsAfterEdit.rowCount).toBe(1);
    expect(auditsAfterEdit.rows[0].actorId).toBe(owner.id);
    expect(auditsAfterEdit.rows[0].action).toBe('guest_display_name_updated');
    expect(JSON.parse(auditsAfterEdit.rows[0].details)).toMatchObject({
      attributedTo: 'organizer',
      organizerId: owner.id,
      participantId: guestId,
      previousDisplayName: 'Alex Temp',
      displayName: 'Alex Rivera',
    });

    // Remove invited-only slot: no revision created, active session immediately revoked
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: 2 },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toMatchObject({
      participantId: guestId,
      status: 'removed',
      createdRevision: false,
      version: 2,
      proposalStatus: 'NEGOTIATING',
      revokedInvitations: 0,
      revokedSessions: 1,
    });

    // Guest session immediately rejected
    expect((await app.inject({
      method: 'GET',
      url: '/api/guest/session',
      headers: { cookie: guestCookie },
    })).statusCode).toBe(401);

    // Editing or removing again returns 409
    expect((await app.inject({
      method: 'PATCH',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'After Removal' },
    })).statusCode).toBe(409);
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(409);

    // Recovery invite for removed guest rejected
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests/${guestId}/invitations`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {},
    })).statusCode).toBe(409);

    // Remove invited-only unredeemed slot -> revokes pending invitation immediately
    const unredeemedSlot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Unredeemed Slot' },
    });
    const unredeemedId = unredeemedSlot.json().participant.id as string;
    const unredeemedTok = tokenFromGuestLink(unredeemedSlot.json().invitation.link);
    const delUnredeemed = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${unredeemedId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    });
    expect(delUnredeemed.statusCode).toBe(200);
    expect(delUnredeemed.json()).toMatchObject({
      participantId: unredeemedId,
      status: 'removed',
      createdRevision: false,
      revokedInvitations: 1,
      revokedSessions: 0,
    });
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: unredeemedTok },
    })).statusCode).toBe(409);

    // Manage view shows audit trail and revocation stats with organizer attribution
    const manageRes = await app.inject({
      method: 'GET',
      url: `/api/proposals/${proposalId}/guests/manage`,
      headers: { cookie: owner.cookie },
    });
    expect(manageRes.statusCode).toBe(200);
    expect(manageRes.json().auditEvents).toHaveLength(3);
    expect(manageRes.json().auditEvents.map((e: { action: string }) => e.action).sort()).toEqual([
      'guest_display_name_updated',
      'guest_removed',
      'guest_removed',
    ]);
    const unredeemedView = manageRes.json().guests.find((g: { participantId: string }) => g.participantId === unredeemedId);
    expect(unredeemedView.invitationStats).toMatchObject({ total: 1, revokedCount: 1, activeCount: 0 });
    const alexView = manageRes.json().guests.find((g: { participantId: string }) => g.participantId === guestId);
    expect(alexView.sessionStats).toMatchObject({ total: 1, activeCount: 0, revokedCount: 1 });
  }, 15000);

  it('creates a new immutable revision, re-splits equally, and invalidates consent when removing an active uncommitted participant', async () => {
    const owner = await signup(20, 'Owner');
    const member = await signup(21, 'Member');
    const groupRes = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { name: `Guest Mgmt Group ${randomUUID().slice(0, 6)}` },
    });
    expect(groupRes.statusCode).toBe(201);
    const groupId = groupRes.json().id as string;
    await joinGroup(owner.cookie, groupId, member.cookie);

    const propRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Stand Mixer',
        budgetCents: 20000,
        requirements: 'Shared kitchen stand mixer',
        productUrl: 'https://merchant.example/mixer',
        totalCents: 10001,
        participantIds: [owner.id, member.id],
      },
    });
    expect(propRes.statusCode).toBe(201);
    const proposalId = propRes.json().id as string;
    const subRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/submit`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: propRes.json().version as number },
    });
    expect(subRes.statusCode).toBe(200);
    const version = subRes.json().version as number;

    // Owner approves v2 before the uncommitted guest is removed
    const ownerApprove = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/approve`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: version },
    });
    // Owner is the default buyer on submitted proposals, so approval succeeds immediately.
    expect(ownerApprove.statusCode).toBe(200);
    const revRes = await app.inject({
      method: 'PUT',
      url: `/api/proposals/${proposalId}/revision`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        expectedVersion: version,
        item: 'Stand Mixer',
        budgetCents: 20000,
        requirements: 'Shared kitchen stand mixer',
        productUrl: 'https://merchant.example/mixer',
        totalCents: 10001,
        participantIds: [owner.id, member.id],
        buyerId: owner.id,
        allocation: { mode: 'equal' },
      },
    });
    expect(revRes.statusCode).toBe(200);
    const v3 = revRes.json().version as number;

    const ownerApproveV3 = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/approve`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: v3 },
    });
    expect(ownerApproveV3.statusCode).toBe(200);

    // Create guest slot, redeem it, and include guest in v3 without any guest decision
    const slot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Uncommitted Guest' },
    });
    const guestId = slot.json().participant.id as string;
    const tok = tokenFromGuestLink(slot.json().invitation.link);
    const redeemed = await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: tok },
    });
    const guestCookie = extractGuestCookie(redeemed.headers);
    const v3Id = await addGuestToCurrentVersion(proposalId, guestId, 3333);

    // Stale expectedVersion returns 409 (both body and query)
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: v3 - 1 },
    })).statusCode).toBe(409);
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${guestId}?expectedVersion=${v3 - 1}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(409);

    // Remove uncommitted guest from v3 -> creates v4 with equal split and NEGOTIATING status
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${guestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { expectedVersion: v3 },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toMatchObject({
      participantId: guestId,
      status: 'removed',
      createdRevision: true,
      version: v3 + 1,
      proposalStatus: 'NEGOTIATING',
      revokedSessions: 1,
    });

    // Guest session immediately invalidated
    expect((await app.inject({
      method: 'GET',
      url: '/api/guest/session',
      headers: { cookie: guestCookie },
    })).statusCode).toBe(401);

    // Verify new version v4 has only remaining 2 participants with equal cent split summing to 10001
    const v4Res = await pool.query<{ id: string; allocationMode: string; buyerId: string }>(
      `SELECT id, "allocationMode", "buyerId" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2`,
      [proposalId, v3 + 1],
    );
    expect(v4Res.rowCount).toBe(1);
    expect(v4Res.rows[0].allocationMode).toBe('equal');
    expect(v4Res.rows[0].buyerId).toBe(owner.id);

    const v4Parts = await pool.query<{ userId: string; amountCents: number }>(
      `SELECT "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "amountCents" DESC`,
      [v4Res.rows[0].id],
    );
    expect(v4Parts.rows).toHaveLength(2);
    expect(v4Parts.rows.map(r => r.amountCents)).toEqual([5001, 5000]);

    // Owner's v3 approval does NOT carry over to v4 (must re-consent)
    const v4Decs = await pool.query('SELECT * FROM "proposal_decision" WHERE "versionId" = $1', [v4Res.rows[0].id]);
    expect(v4Decs.rowCount).toBe(0);

    // Historical v3 participant and owner decision remain intact
    const v3Parts = await pool.query('SELECT * FROM "proposal_participant" WHERE "versionId" = $1', [v3Id]);
    expect(v3Parts.rowCount).toBe(3);
    const v3Decs = await pool.query('SELECT "userId", type FROM "proposal_decision" WHERE "versionId" = $1', [v3Id]);
    expect(v3Decs.rows).toEqual([{ userId: owner.id, type: 'approve' }]);
  }, 15000);

  it('blocks removal after decisions, settlements, purchase records, funding/ledger activity, or locked statuses, and handles concurrent recovery/removal races', async () => {
    const owner = await signup(30, 'Owner');
    const convertedUser = await signup(31, 'Converted');
    const { proposalId } = await createGroupAndProposal(owner.cookie, [owner.id], { submit: true });

    // Guest with recorded decision cannot be removed (and renaming still preserves decision untouched)
    const decidedSlot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Decided Guest' },
    });
    const decidedId = decidedSlot.json().participant.id as string;
    const vId = await addGuestToCurrentVersion(proposalId, decidedId, 2000);
    await pool.query(
      `INSERT INTO "proposal_decision" ("versionId", "participantId", "userId", type, "amountCents")
       VALUES ($1, $2, NULL, 'approve', NULL)`,
      [vId, decidedId],
    );

    const manageDecided = await app.inject({
      method: 'GET',
      url: `/api/proposals/${proposalId}/guests/manage`,
      headers: { cookie: owner.cookie },
    });
    const decidedView = manageDecided.json().guests.find((g: { participantId: string }) => g.participantId === decidedId);
    expect(decidedView.approvalState).toBe('approved');
    expect(decidedView.hasAnyDecision).toBe(true);
    expect(decidedView.removal.canRemove).toBe(false);

    // Blocked on DELETE with 409
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${decidedId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(409);

    // Counteroffer decision also blocks removal
    const counterSlot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Counter Guest' },
    });
    const counterId = counterSlot.json().participant.id as string;
    await addGuestToCurrentVersion(proposalId, counterId, 1500);
    await pool.query(
      `INSERT INTO "proposal_decision" ("versionId", "participantId", "userId", type, "amountCents")
       VALUES ($1, $2, NULL, 'counteroffer', 1200)`,
      [vId, counterId],
    );
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${counterId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(409);

    // Editing display name leaves historical decision completely untouched
    expect((await app.inject({
      method: 'PATCH',
      url: `/api/proposals/${proposalId}/guests/${decidedId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Decided Renamed' },
    })).statusCode).toBe(200);
    const preservedDec = await pool.query<{ type: string; amountCents: number | null }>(
      `SELECT type, "amountCents" FROM "proposal_decision" WHERE "versionId" = $1 AND "participantId" = $2`,
      [vId, decidedId],
    );
    expect(preservedDec.rows).toEqual([{ type: 'approve', amountCents: null }]);

    // Converted guest cannot be edited or removed
    const convSlot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Soon Converted' },
    });
    const convId = convSlot.json().participant.id as string;
    await pool.query(
      `UPDATE "transaction_participant" SET status = 'converted', "userId" = $2 WHERE id = $1`,
      [convId, convertedUser.id],
    );
    expect((await app.inject({
      method: 'PATCH',
      url: `/api/proposals/${proposalId}/guests/${convId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Nope' },
    })).statusCode).toBe(409);
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${proposalId}/guests/${convId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(409);

    // Concurrent recovery issuance vs removal must never deadlock or leave active session
    const raceSlot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Race Guest' },
    });
    const raceId = raceSlot.json().participant.id as string;
    const raceTok = tokenFromGuestLink(raceSlot.json().invitation.link);
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/redeem',
      headers: { origin: baseURL },
      payload: { token: raceTok },
    })).statusCode).toBe(200);

    const [recoveryRes, removeRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/proposals/${proposalId}/guests/${raceId}/invitations`,
        headers: { cookie: owner.cookie, origin: baseURL },
        payload: {},
      }),
      app.inject({
        method: 'DELETE',
        url: `/api/proposals/${proposalId}/guests/${raceId}`,
        headers: { cookie: owner.cookie, origin: baseURL },
      }),
    ]);
    expect([201, 409]).toContain(recoveryRes.statusCode);
    expect(removeRes.statusCode).toBe(200);
    const activeRaceSessions = await pool.query(
      `SELECT 1 FROM "guest_session" WHERE "participantId" = $1 AND "revokedAt" IS NULL`,
      [raceId],
    );
    expect(activeRaceSessions.rowCount).toBe(0);
    const activeRaceInvites = await pool.query(
      `SELECT 1 FROM "guest_invitation" WHERE "participantId" = $1 AND "redeemedAt" IS NULL AND "revokedAt" IS NULL`,
      [raceId],
    );
    expect(activeRaceInvites.rowCount).toBe(0);

    // Test funding/settlement/purchase/locked guards on a fresh proposal
    const { proposalId: lockPropId } = await createGroupAndProposal(owner.cookie, [owner.id], { submit: true });
    const lockSlot = await app.inject({
      method: 'POST',
      url: `/api/proposals/${lockPropId}/guests`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { displayName: 'Locked Guest' },
    });
    const lockGuestId = lockSlot.json().participant.id as string;
    const lockVer = await pool.query<{ id: string }>(
      `SELECT v.id FROM "proposal_version" v JOIN "proposal" p ON p.id = v."proposalId" AND p."currentVersion" = v.version WHERE p.id = $1`,
      [lockPropId],
    );
    const lockVerId = lockVer.rows[0].id;

    // Funding event blocks removal even if proposal status were still NEGOTIATING
    await pool.query(
      `INSERT INTO "funding_event" (id, "proposalId", "versionId", "contributionId", "userId", "idempotencyKey", "requestHash", "providerRef", "eventType", "amountCents", "createdBy")
       VALUES ($1, $2, $3, $4, $5, $6, 'hash', 'prov-1', 'pending', 1000, $5)`,
      [randomUUID(), lockPropId, lockVerId, randomUUID(), owner.id, `idem-fe-${randomUUID()}`],
    );
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${lockPropId}/guests/${lockGuestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(409);

    // Purchase record + settlement block removal
    const purchaseId = randomUUID();
    await pool.query(
      `INSERT INTO "purchase_record" (id, "proposalId", "versionId", mode, "buyerId", "idempotencyKey", "requestHash", "approvedTotalCents", "finalTotalCents", "merchantUrl", "receiptReference", "isSimulated", "verifiedFunds", "recordedBy")
       VALUES ($1, $2, $3, 'pilot', $4, $5, 'hash', 10001, 10001, 'https://merchant.example/mixer', 'ORD-1', false, false, $4)`,
      [purchaseId, lockPropId, lockVerId, owner.id, `idem-pr-${randomUUID()}`],
    );
    await pool.query(
      `INSERT INTO "settlement" (id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId", "payerParticipantId", "idempotencyKey", "requestHash", "amountCents", status, "isSimulated", verified, "createdBy", "createdByParticipantId")
       VALUES ($1, $2, $3, $4, 'pilot', $5, NULL, $6, $7, 'hash', 5000, 'self_reported_unverified', false, false, NULL, $6)`,
      [randomUUID(), lockPropId, lockVerId, purchaseId, owner.id, lockGuestId, `idem-st-${randomUUID()}`],
    );
    const manageAfterSettlement = await app.inject({
      method: 'GET',
      url: `/api/proposals/${lockPropId}/guests/manage`,
      headers: { cookie: owner.cookie },
    });
    expect(manageAfterSettlement.statusCode).toBe(200);
    const guestWithReport = manageAfterSettlement.json().guests.find((g: { participantId: string }) => g.participantId === lockGuestId);
    expect(guestWithReport.paymentReports).toHaveLength(1);
    expect(guestWithReport.paymentReports[0]).toMatchObject({ amountCents: 5000, status: 'self_reported_unverified', verified: false });
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/proposals/${lockPropId}/guests/${lockGuestId}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    })).statusCode).toBe(409);

    // Locked statuses block edit & removal
    for (const status of ['AWAITING_FUNDING', 'SETTLED', 'CANCELLED', 'EXPIRED']) {
      await pool.query('UPDATE "proposal" SET status = $2 WHERE id = $1', [lockPropId, status]);
      expect((await app.inject({
        method: 'DELETE',
        url: `/api/proposals/${lockPropId}/guests/${lockGuestId}`,
        headers: { cookie: owner.cookie, origin: baseURL },
      })).statusCode).toBe(409);
      expect((await app.inject({
        method: 'PATCH',
        url: `/api/proposals/${lockPropId}/guests/${lockGuestId}`,
        headers: { cookie: owner.cookie, origin: baseURL },
        payload: { displayName: 'Blocked' },
      })).statusCode).toBe(409);
    }
  }, 20000);
});
