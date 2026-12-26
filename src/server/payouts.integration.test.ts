import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { readRecipientSnapshot } from './payouts.js';
import { GUEST_SESSION_COOKIE_NAME } from '../shared/guest.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for payout integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);

let ipCounter = 120;

async function signup(label: string) {
  const ip = `198.51.100.${ipCounter++}`;
  const email = `payout-${label}-${randomUUID()}@example.test`;
  const result = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: ip,
    headers: { origin: baseURL },
    payload: { email, name: `Buyer ${label}`, password: 'correct-horse-battery-staple' },
  });
  expect(result.statusCode).toBe(200);
  const id = result.json().user.id as string;
  const rawCookies = result.headers['set-cookie'];
  const cookies = Array.isArray(rawCookies) ? rawCookies : [String(rawCookies ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='));
  if (!cookie) throw new Error('Missing auth session cookie');
  return { id, email, cookie: cookie.split(';')[0] };
}

async function createGroupAndInviteMember(ownerCookie: string, memberCookie: string) {
  const groupRes = await app.inject({
    method: 'POST',
    url: '/api/groups',
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: { name: `Payout Group ${randomUUID().slice(0, 6)}` },
  });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;

  const invRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/invitations`,
    headers: { cookie: ownerCookie, origin: baseURL },
  });
  expect(invRes.statusCode).toBe(201);
  const token = new URLSearchParams(new URL(invRes.json().link as string).hash.slice(1)).get('invite')!;

  const joinRes = await app.inject({
    method: 'POST',
    url: '/api/invitations/accept',
    headers: { cookie: memberCookie, origin: baseURL },
    payload: { token },
  });
  expect(joinRes.statusCode).toBe(200);
  return groupId;
}

async function createAndSubmitProposal(
  ownerCookie: string,
  groupId: string,
  participantIds: string[],
  buyerId: string,
  totalCents = 8000,
) {
  const propRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/proposals`,
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: {
      item: 'Shared Coffee Grinder',
      budgetCents: 12000,
      requirements: 'Flat burr grinder',
      productUrl: 'https://merchant.example/grinder',
      totalCents,
      participantIds,
    },
  });
  expect(propRes.statusCode).toBe(201);
  const proposalId = propRes.json().id as string;

  const submitRes = await app.inject({
    method: 'POST',
    url: `/api/proposals/${proposalId}/submit`,
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: { expectedVersion: 1 },
  });
  expect(submitRes.statusCode).toBe(200);

  const reviseRes = await app.inject({
    method: 'PUT',
    url: `/api/proposals/${proposalId}/revision`,
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: {
      expectedVersion: submitRes.json().version as number,
      item: 'Shared Coffee Grinder',
      budgetCents: 12000,
      requirements: 'Flat burr grinder',
      productUrl: 'https://merchant.example/grinder',
      totalCents,
      participantIds,
      buyerId,
      allocation: { mode: 'equal' },
    },
  });
  expect(reviseRes.statusCode).toBe(200);
  return { proposalId, version: reviseRes.json().version as number };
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
  const inviteToken = new URLSearchParams(new URL(created.json().invitation.link as string).hash.slice(1)).get('guest')!;

  const redeemed = await app.inject({
    method: 'POST',
    url: '/api/guest/redeem',
    headers: { origin: baseURL },
    payload: { token: inviteToken },
  });
  expect(redeemed.statusCode).toBe(200);
  const raw = redeemed.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : [String(raw ?? '')];
  const pair = list.find(item => item.startsWith(`${GUEST_SESSION_COOKIE_NAME}=`))!.split(';')[0];
  return { participantId, guestCookie: pair };
}

describe('payout methods and immutable recipient snapshots (#98)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('enforces auth, origin, headers, owner-only CRUD, default toggling, and soft-delete', async () => {
    const owner = await signup('crud-owner');
    const other = await signup('crud-other');

    // Unauthenticated -> 401 + security headers
    const unauth = await app.inject({ method: 'GET', url: '/api/account/payout-methods' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers['cache-control']).toBe('no-store');
    expect(unauth.headers['referrer-policy']).toBe('no-referrer');

    // Mismatched origin -> 403
    const badOrigin = await app.inject({
      method: 'POST',
      url: '/api/account/payout-methods',
      headers: { cookie: owner.cookie, origin: 'https://evil.invalid' },
      payload: { method: 'venmo', handle: '@alice_smith' },
    });
    expect(badOrigin.statusCode).toBe(403);

    // Invalid payload -> 400
    const badPayload = await app.inject({
      method: 'POST',
      url: '/api/account/payout-methods',
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { method: 'paypal_pool', handle: 'https://evil.com/pools/c/123' },
    });
    expect(badPayload.statusCode).toBe(400);

    // Create first method (default=true)
    const created1 = await app.inject({
      method: 'POST',
      url: '/api/account/payout-methods',
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { method: 'venmo', handle: '@alice_smith', label: 'Primary Venmo', isDefault: true },
    });
    expect(created1.statusCode).toBe(201);
    const id1 = created1.json().id as string;
    expect(created1.json().handle).toBe('alice_smith');
    expect(created1.json().isDefault).toBe(true);

    // Create second method with default=true clears first default atomically
    const created2 = await app.inject({
      method: 'POST',
      url: '/api/account/payout-methods',
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { method: 'cashapp', handle: '$AlicePay', label: 'Cash App', isDefault: true },
    });
    expect(created2.statusCode).toBe(201);
    const id2 = created2.json().id as string;

    const listOwner = await app.inject({
      method: 'GET',
      url: '/api/account/payout-methods',
      headers: { cookie: owner.cookie },
    });
    expect(listOwner.statusCode).toBe(200);
    const rows = listOwner.json().methods as { id: string; isDefault: boolean }[];
    expect(rows.find(r => r.id === id2)?.isDefault).toBe(true);
    expect(rows.find(r => r.id === id1)?.isDefault).toBe(false);

    // Other user cannot edit or delete owner's method -> 404
    const otherPatch = await app.inject({
      method: 'PATCH',
      url: `/api/account/payout-methods/${id1}`,
      headers: { cookie: other.cookie, origin: baseURL },
      payload: { handle: '@attacker_1' },
    });
    expect(otherPatch.statusCode).toBe(404);

    const otherDel = await app.inject({
      method: 'DELETE',
      url: `/api/account/payout-methods/${id1}`,
      headers: { cookie: other.cookie, origin: baseURL },
    });
    expect(otherDel.statusCode).toBe(404);

    // Owner updates method 1
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/account/payout-methods/${id1}`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: { handle: '@alice_updated', label: 'Updated Venmo' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().handle).toBe('alice_updated');
    expect(patched.json().label).toBe('Updated Venmo');

    // Soft-delete method 2 keeps DB row with deletedAt populated
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/account/payout-methods/${id2}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    });
    expect(deleted.statusCode).toBe(204);

    const dbRow = await pool.query<{ deletedAt: Date | null; isDefault: boolean }>(
      'SELECT "deletedAt", "isDefault" FROM "user_payout_method" WHERE id = $1',
      [id2],
    );
    expect(dbRow.rows[0].deletedAt).not.toBeNull();
    expect(dbRow.rows[0].isDefault).toBe(false);

    const afterDeleteList = await app.inject({
      method: 'GET',
      url: '/api/account/payout-methods',
      headers: { cookie: owner.cookie },
    });
    expect(afterDeleteList.json().methods.map((m: { id: string }) => m.id)).toEqual([id1]);
  });

  it('enforces snapshot authz, immutability, DB triggers, 409 conflicts, replay, and concurrency', async () => {
    const buyer = await signup('snap-buyer');
    const member = await signup('snap-member');
    const outsider = await signup('snap-outsider');
    const groupId = await createGroupAndInviteMember(buyer.cookie, member.cookie);
    const { proposalId, version } = await createAndSubmitProposal(
      buyer.cookie,
      groupId,
      [buyer.id, member.id],
      buyer.id,
    );

    const methodRes = await app.inject({
      method: 'POST',
      url: '/api/account/payout-methods',
      headers: { cookie: buyer.cookie, origin: baseURL },
      payload: { method: 'venmo', handle: '@buyer_original', label: 'Original' },
    });
    expect(methodRes.statusCode).toBe(201);
    const methodId = methodRes.json().id as string;

    // Unauthenticated GET/POST -> 401
    expect((await app.inject({ method: 'GET', url: `/api/proposals/${proposalId}/recipient-snapshot` })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/recipient-snapshot`,
      headers: { origin: baseURL },
      payload: { expectedVersion: version, methodIds: [methodId] },
    })).statusCode).toBe(401);

    // Outsider -> 404 anti-enumeration
    expect((await app.inject({
      method: 'GET',
      url: `/api/proposals/${proposalId}/recipient-snapshot`,
      headers: { cookie: outsider.cookie },
    })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/recipient-snapshot`,
      headers: { cookie: outsider.cookie, origin: baseURL },
      payload: { expectedVersion: version, methodIds: [methodId] },
    })).statusCode).toBe(404);

    // Non-buyer group member cannot create snapshot -> 403
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/recipient-snapshot`,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { expectedVersion: version, overrideMethods: [{ method: 'cashapp', handle: '$MemberTag' }] },
    })).statusCode).toBe(403);

    // Mismatched expectedVersion -> 409
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/recipient-snapshot`,
      headers: { cookie: buyer.cookie, origin: baseURL },
      payload: { expectedVersion: version + 1, methodIds: [methodId] },
    })).statusCode).toBe(409);

    // Concurrent identical snapshot creation -> exactly one 201 and rest 200
    const concurrent = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/proposals/${proposalId}/recipient-snapshot`,
        headers: { cookie: buyer.cookie, origin: baseURL },
        payload: { expectedVersion: version, methodIds: [methodId] },
      }),
      app.inject({
        method: 'POST',
        url: `/api/proposals/${proposalId}/recipient-snapshot`,
        headers: { cookie: buyer.cookie, origin: baseURL },
        payload: { expectedVersion: version, methodIds: [methodId] },
      }),
      app.inject({
        method: 'POST',
        url: `/api/proposals/${proposalId}/recipient-snapshot`,
        headers: { cookie: buyer.cookie, origin: baseURL },
        payload: { expectedVersion: version, methodIds: [methodId] },
      }),
    ]);
    const codes = concurrent.map(r => r.statusCode).sort();
    expect(codes).toEqual([200, 200, 201]);
    const snapshotId = concurrent[0].json().snapshot.id as string;
    expect(concurrent[1].json().snapshot.id).toBe(snapshotId);
    expect(concurrent[2].json().snapshot.id).toBe(snapshotId);

    // Audit event must NOT leak raw payout handle or label
    const auditRes = await pool.query<{ details: string }>(
      `SELECT details FROM "audit_event"
       WHERE "proposalId" = $1 AND action = 'payout.recipient_snapshot_created'`,
      [proposalId],
    );
    expect(auditRes.rowCount).toBe(1);
    expect(auditRes.rows[0].details).not.toContain('buyer_original');
    expect(auditRes.rows[0].details).not.toContain('Original');

    // Editing the buyer's profile payout method NEVER mutates existing snapshot
    const editRes = await app.inject({
      method: 'PATCH',
      url: `/api/account/payout-methods/${methodId}`,
      headers: { cookie: buyer.cookie, origin: baseURL },
      payload: { handle: '@buyer_changed', label: 'Changed' },
    });
    expect(editRes.statusCode).toBe(200);

    const readAfterEdit = await app.inject({
      method: 'GET',
      url: `/api/proposals/${proposalId}/recipient-snapshot`,
      headers: { cookie: member.cookie },
    });
    expect(readAfterEdit.statusCode).toBe(200);
    expect(readAfterEdit.json().snapshot.methods).toEqual([
      { method: 'venmo', handle: 'buyer_original', label: 'Original' },
    ]);

    // Attempting to overwrite snapshot with different destination returns 409
    const conflictRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/recipient-snapshot`,
      headers: { cookie: buyer.cookie, origin: baseURL },
      payload: { expectedVersion: version, methodIds: [methodId] },
    });
    expect(conflictRes.statusCode).toBe(409);

    // Soft-deleting the payout method also leaves snapshot intact and helper returns it
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/account/payout-methods/${methodId}`,
      headers: { cookie: buyer.cookie, origin: baseURL },
    })).statusCode).toBe(204);

    const verRes = await pool.query<{ id: string }>(
      'SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
      [proposalId, version],
    );
    const viaHelper = await readRecipientSnapshot(pool, 'proposal', proposalId, verRes.rows[0].id);
    expect(viaHelper?.id).toBe(snapshotId);
    expect(viaHelper?.methods).toEqual([
      { method: 'venmo', handle: 'buyer_original', label: 'Original' },
    ]);

    // DB trigger blocks direct UPDATE and DELETE on payment_recipient_snapshot
    await expect(
      pool.query('UPDATE "payment_recipient_snapshot" SET "recipientDisplayName" = $2 WHERE id = $1', [snapshotId, 'Tampered']),
    ).rejects.toThrow(/append-only/i);
    await expect(
      pool.query('DELETE FROM "payment_recipient_snapshot" WHERE id = $1', [snapshotId]),
    ).rejects.toThrow(/append-only/i);
  });

  it('rejects snapshot creation on closed/locked/settled proposals (409)', async () => {
    const buyer = await signup('locked-buyer');
    const member = await signup('locked-member');
    const groupId = await createGroupAndInviteMember(buyer.cookie, member.cookie);
    const { proposalId, version } = await createAndSubmitProposal(
      buyer.cookie,
      groupId,
      [buyer.id, member.id],
      buyer.id,
    );

    // Approve & cancel proposal
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/approve`,
      headers: { cookie: buyer.cookie, origin: baseURL },
      payload: { expectedVersion: version },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/approve`,
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { expectedVersion: version },
    })).statusCode).toBe(200);

    await pool.query('UPDATE "proposal" SET status = \'SETTLED\' WHERE id = $1', [proposalId]);
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/recipient-snapshot`,
      headers: { cookie: buyer.cookie, origin: baseURL },
      payload: { expectedVersion: version, overrideMethods: [{ method: 'paypal', handle: 'https://paypal.me/BuyerPay' }] },
    });
    expect(blocked.statusCode).toBe(409);
  });

  it('scopes GET /api/guest/recipient-snapshot strictly to included guest session with zero PII leaks', async () => {
    const buyer = await signup('guest-buyer');
    const member = await signup('guest-member');
    const groupId = await createGroupAndInviteMember(buyer.cookie, member.cookie);
    const { proposalId, version } = await createAndSubmitProposal(
      buyer.cookie,
      groupId,
      [buyer.id, member.id],
      buyer.id,
    );

    // Unauthenticated guest endpoint -> 401
    expect((await app.inject({ method: 'GET', url: '/api/guest/recipient-snapshot' })).statusCode).toBe(401);

    // Regular member auth cookie does NOT authorize guest endpoint -> 401
    expect((await app.inject({
      method: 'GET',
      url: '/api/guest/recipient-snapshot',
      headers: { cookie: buyer.cookie },
    })).statusCode).toBe(401);

    // Guest invited but NOT yet included in current version -> 403
    const guest = await createAndRedeemGuest(buyer.cookie, proposalId, 'Taylor Guest');
    const notIncluded = await app.inject({
      method: 'GET',
      url: '/api/guest/recipient-snapshot',
      headers: { cookie: guest.guestCookie },
    });
    expect(notIncluded.statusCode).toBe(403);

    // Assign guest into current proposal version (creates new version)
    const assigned = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/guests/${guest.participantId}/assign`,
      headers: { cookie: buyer.cookie, origin: baseURL },
      payload: { expectedVersion: version },
    });
    expect(assigned.statusCode).toBe(200);
    const newVersion = assigned.json().version as number;

    // Create snapshot on newVersion with PayPal Pool link
    const snapRes = await app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/recipient-snapshot`,
      headers: { cookie: buyer.cookie, origin: baseURL },
      payload: {
        expectedVersion: newVersion,
        overrideMethods: [
          { method: 'paypal_pool', handle: 'https://www.paypal.com/pools/c/8xAbCdEf12', label: 'Group pool' },
        ],
      },
    });
    expect(snapRes.statusCode).toBe(201);

    // Included guest reads ONLY safe projection (no recipientUserId, createdBy, email, groupId)
    const guestRead = await app.inject({
      method: 'GET',
      url: '/api/guest/recipient-snapshot',
      headers: { cookie: guest.guestCookie },
    });
    expect(guestRead.statusCode).toBe(200);
    expect(guestRead.headers['cache-control']).toBe('no-store');
    expect(guestRead.headers['referrer-policy']).toBe('no-referrer');
    const body = guestRead.json();
    expect(body.subjectId).toBe(proposalId);
    expect(body.version).toBe(newVersion);
    expect(body.snapshot.methods).toEqual([
      { method: 'paypal_pool', handle: 'https://www.paypal.com/pools/c/8xAbCdEf12', label: 'Group pool' },
    ]);
    expect(body.snapshot.recipientUserId).toBeUndefined();
    expect(body.snapshot.createdBy).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(buyer.id);
    expect(JSON.stringify(body)).not.toContain(buyer.email);
    expect(JSON.stringify(body)).not.toContain(groupId);
  });
});
