import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GUEST_SESSION_COOKIE_NAME } from '../shared/guest.js';
import type { InAppNotificationView, ReadinessObligationView } from '../shared/readiness.js';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { expectTruncateRejectedAsAppendOnly } from './testPoolHelpers.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for readiness integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(
  createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }),
  baseURL,
  pool,
);

let ipCounter = 30;
async function signup(label: string) {
  ipCounter = (ipCounter % 200) + 1;
  const email = `ready-${label}-${randomUUID()}@example.test`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `203.0.113.${ipCounter}`,
    headers: { origin: baseURL },
    payload: { email, name: `User ${label}`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='))?.split(';')[0];
  if (!cookie) throw new Error('Missing session cookie');
  return { id, email, cookie, headers: { cookie, origin: baseURL } };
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

async function setup4PersonPilotProposal(totalCents = 10000, purchaseImmediately = true) {
  const buyer = await signup('buyer');
  const memberA = await signup('memA');
  const memberB = await signup('memB');
  const outsider = await signup('outsider');

  const gRes = await app.inject({ method: 'POST', url: '/api/groups', headers: buyer.headers, payload: { name: 'Readiness Group' } });
  expect(gRes.statusCode).toBe(201);
  const groupId = gRes.json().id as string;
  await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2), ($1, $3)', [groupId, memberA.id, memberB.id]);

  const created = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/proposals`,
    headers: buyer.headers,
    payload: {
      item: 'Espresso Grinder',
      budgetCents: totalCents + 2000,
      requirements: 'Shared 4-person purchase',
      productUrl: 'https://merchant.example/grinder',
      totalCents,
      participantIds: [buyer.id, memberA.id, memberB.id],
    },
  });
  expect(created.statusCode).toBe(201);
  const proposalId = created.json().id as string;
  const base = `/api/proposals/${proposalId}`;

  expect((await app.inject({ method: 'POST', url: `${base}/submit`, headers: buyer.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'PUT',
    url: `${base}/revision`,
    headers: buyer.headers,
    payload: {
      expectedVersion: 2,
      item: 'Espresso Grinder',
      budgetCents: totalCents + 2000,
      requirements: 'Shared 4-person purchase',
      productUrl: 'https://merchant.example/grinder',
      totalCents,
      participantIds: [buyer.id, memberA.id, memberB.id],
      buyerId: buyer.id,
      allocation: { mode: 'equal' },
    },
  })).statusCode).toBe(200);

  const guestSlot = await app.inject({
    method: 'POST',
    url: `${base}/guests`,
    headers: buyer.headers,
    payload: { displayName: 'Guest Pat' },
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
  const guestHeaders = { cookie: guestCookiePair(guestRedeem.headers), origin: baseURL };

  const assigned = await app.inject({
    method: 'POST',
    url: `${base}/guests/${guestParticipantId}/assign`,
    headers: buyer.headers,
    payload: { expectedVersion: 3 },
  });
  expect(assigned.statusCode).toBe(200);

  const methodRes = await app.inject({
    method: 'POST',
    url: '/api/account/payout-methods',
    headers: buyer.headers,
    payload: { method: 'venmo', handle: '@secret-buyer-handle', label: 'Primary', isDefault: true },
  });
  expect(methodRes.statusCode).toBe(201);
  const snapRes = await app.inject({
    method: 'POST',
    url: `${base}/recipient-snapshot`,
    headers: buyer.headers,
    payload: { expectedVersion: 4, methodIds: [methodRes.json().id] },
  });
  expect(snapRes.statusCode).toBe(201);
  const snapshotId = snapRes.json().snapshot.id as string;

  for (const u of [buyer, memberA, memberB]) {
    expect((await app.inject({ method: 'POST', url: `${base}/approve`, headers: u.headers, payload: { expectedVersion: 4 } })).statusCode).toBe(200);
  }
  expect((await app.inject({ method: 'POST', url: '/api/guest/approve', headers: guestHeaders, payload: { expectedVersion: 4 } })).json().status).toBe('APPROVED');

  if (purchaseImmediately) {
    expect((await app.inject({ method: 'POST', url: `${base}/checkout/open`, headers: buyer.headers, payload: { mode: 'pilot', expectedVersion: 4, idempotencyKey: randomUUID() } })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'POST',
      url: `${base}/checkout/confirm`,
      headers: buyer.headers,
      payload: { mode: 'pilot', expectedVersion: 4, finalTotalCents: totalCents, receiptReference: 'GRIND-4P-1', idempotencyKey: randomUUID() },
    })).statusCode).toBe(201);
  }

  const ready = (await app.inject({ method: 'GET', url: `${base}/readiness`, headers: buyer.headers })).json();
  const obligations = ready.obligations as ReadinessObligationView[];

  return {
    groupId,
    proposalId,
    base,
    version: 4,
    buyer,
    memberA,
    memberAParticipantId: obligations.find(o => o.userId === memberA.id)!.participantId,
    memberB,
    memberBParticipantId: obligations.find(o => o.userId === memberB.id)!.participantId,
    guestParticipantId,
    guestHeaders,
    outsider,
    snapshotId,
  };
}

describe('manual purchase readiness, early ack, and deduplicated reminders (#101)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('handles 4-person advance purchase, early-purchase ack immutability, lazy 24h reminder dedupe, privacy, preferences, and late reimbursement', async () => {
    const f = await setup4PersonPilotProposal(10000, true);

    // Unauthenticated (401), outsider (404), origin check (403)
    expect((await app.inject({ method: 'GET', url: `${f.base}/readiness` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `${f.base}/readiness`, headers: f.outsider.headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/notifications' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/account/notification-preferences' })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/readiness/acknowledge-early`,
      headers: { cookie: f.buyer.cookie, origin: 'https://evil.example' },
      payload: { expectedVersion: 4, idempotencyKey: randomUUID() },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'PATCH',
      url: '/api/account/notification-preferences',
      headers: { cookie: f.buyer.cookie, origin: 'https://evil.example' },
      payload: { reminderEnabled: false },
    })).statusCode).toBe(403);

    // Security headers and initial readiness breakdown
    const initRes = await app.inject({ method: 'GET', url: `${f.base}/readiness`, headers: f.buyer.headers });
    expect(initRes.statusCode).toBe(200);
    expect(initRes.headers['cache-control']).toBe('no-store');
    expect(initRes.headers['referrer-policy']).toBe('no-referrer');
    const init = initRes.json();
    expect(init.subjectType).toBe('proposal');
    expect(init.bankVerified).toBe(false);
    expect(init.buyerShareCents).toBe(2500);
    expect(init.obligations).toHaveLength(3);
    expect(init.obligations.some((o: ReadinessObligationView) => o.userId === f.buyer.id)).toBe(false);
    expect(init.totals.owedCents).toBe(7500);
    expect(init.totals.outstandingCents).toBe(7500);
    expect(init.unpaidCount).toBe(3);
    expect(init.isReadyToPurchase).toBe(false);
    expect(init.needsEarlyPurchaseAck).toBe(true);
    expect(init.canAcknowledgeEarly).toBe(true);

    // Non-buyer cannot acknowledge early (403); stale version (409)
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/readiness/acknowledge-early`,
      headers: f.memberA.headers,
      payload: { expectedVersion: 4, idempotencyKey: randomUUID() },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/readiness/acknowledge-early`,
      headers: f.buyer.headers,
      payload: { expectedVersion: 3, idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);

    // Buyer acknowledges early purchase -> 201, idempotent replay -> 200, mismatch -> 409
    const ackKey = randomUUID();
    const ackRes = await app.inject({
      method: 'POST',
      url: `${f.base}/readiness/acknowledge-early`,
      headers: f.buyer.headers,
      payload: { expectedVersion: 4, idempotencyKey: ackKey, reason: 'Locking sale price; reimbursing Friday' },
    });
    expect(ackRes.statusCode).toBe(201);
    const ackBody = ackRes.json();
    expect(ackBody.earlyAck.outstandingCents).toBe(7500);
    expect(ackBody.earlyAck.unpaidCount).toBe(3);
    expect(ackBody.earlyAck.reason).toBe('Locking sale price; reimbursing Friday');
    expect(ackBody.totals.outstandingCents).toBe(7500);

    const ackReplay = await app.inject({
      method: 'POST',
      url: `${f.base}/readiness/acknowledge-early`,
      headers: f.buyer.headers,
      payload: { expectedVersion: 4, idempotencyKey: ackKey, reason: 'Locking sale price; reimbursing Friday' },
    });
    expect(ackReplay.statusCode).toBe(200);
    expect(ackReplay.json().earlyAckHistory).toHaveLength(1);

    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/readiness/acknowledge-early`,
      headers: f.buyer.headers,
      payload: { expectedVersion: 4, idempotencyKey: ackKey, reason: 'Different reason' },
    })).statusCode).toBe(409);

    // Checkout summary surfaces backward-compatible earlyPurchaseAck metadata
    const checkoutRes = await app.inject({ method: 'GET', url: `${f.base}/checkout`, headers: f.buyer.headers });
    expect(checkoutRes.statusCode).toBe(200);
    expect(checkoutRes.json().earlyPurchaseAck.id).toBe(ackBody.earlyAck.id);

    // Append-only triggers block UPDATE / DELETE / TRUNCATE on purchase_early_ack
    await expect(pool.query('UPDATE "purchase_early_ack" SET reason = $1 WHERE id = $2', ['tamper', ackBody.earlyAck.id])).rejects.toThrow(/append-only/i);
    await expect(pool.query('DELETE FROM "purchase_early_ack" WHERE id = $1', [ackBody.earlyAck.id])).rejects.toThrow(/append-only/i);
    await expectTruncateRejectedAsAppendOnly(pool, 'purchase_early_ack');

    // Member A reports payment via API -> generates payment_reported notification for buyer, NO reminder yet (0h old)
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/report`,
      headers: f.memberA.headers,
      payload: { expectedVersion: 4, amountCents: 2500, method: 'venmo', reference: 'V-123', idempotencyKey: randomUUID() },
    })).statusCode).toBe(201);

    const notifEarly = await app.inject({ method: 'GET', url: '/api/notifications', headers: f.buyer.headers });
    expect(notifEarly.statusCode).toBe(200);
    expect(notifEarly.headers['cache-control']).toBe('no-store');
    expect(notifEarly.headers['referrer-policy']).toBe('no-referrer');
    const earlyItems = notifEarly.json().notifications as InAppNotificationView[];
    expect(earlyItems.filter(n => n.type === 'payment_reported')).toHaveLength(1);
    expect(earlyItems.filter(n => n.type === 'unreviewed_report_reminder')).toHaveLength(0);

    // Privacy: notification content never leaks payout handle or emails
    for (const n of earlyItems) {
      expect(n.title + n.body).not.toContain('@secret-buyer-handle');
      expect(n.title + n.body).not.toContain(f.buyer.email);
      expect(n.title + n.body).not.toContain(f.memberA.email);
    }

    const v4Res = await pool.query<{ id: string }>(
      'SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = 4',
      [f.proposalId],
    );
    const v4Id = v4Res.rows[0].id;

    // Insert immutable report for Member B aged 23h59m -> still NOT eligible
    await pool.query(
      `INSERT INTO "settlement_event" (
         id, "subjectType", "subjectId", "proposalId", "versionId",
         "recipientSnapshotId", "payerParticipantId", "recipientUserId",
         "eventType", attribution, direction, "amountCents", currency, mode,
         "isSimulated", "bankVerified", method, "actorUserId", "actorParticipantId",
         "idempotencyKey", "requestHash", "createdAt"
       ) VALUES (
         $1, 'proposal', $2, $2, $3,
         $4, $5, $6,
         'reported', 'participant_reported', 'memo', 2500, 'USD', 'pilot',
         false, false, 'zelle', $7, $5,
         $8, $9, clock_timestamp() - interval '23 hours 59 minutes'
       )`,
      [randomUUID(), f.proposalId, v4Id, f.snapshotId, f.memberBParticipantId, f.buyer.id, f.memberB.id, randomUUID(), 'test-hash-23h59m'],
    );
    const at23h59m = (await app.inject({ method: 'GET', url: `${f.base}/readiness`, headers: f.buyer.headers })).json();
    expect(at23h59m.reminderEligibleCount).toBe(0);
    expect(((await app.inject({ method: 'GET', url: '/api/notifications', headers: f.buyer.headers })).json().notifications as InAppNotificationView[]).filter(n => n.type === 'unreviewed_report_reminder')).toHaveLength(0);

    // Insert immutable report for Guest Pat aged 24h01m -> generates EXACTLY 1 deduplicated reminder across repeated reads!
    await pool.query(
      `INSERT INTO "settlement_event" (
         id, "subjectType", "subjectId", "proposalId", "versionId",
         "recipientSnapshotId", "payerParticipantId", "recipientUserId",
         "eventType", attribution, direction, "amountCents", currency, mode,
         "isSimulated", "bankVerified", method, "actorUserId", "actorParticipantId",
         "idempotencyKey", "requestHash", "createdAt"
       ) VALUES (
         $1, 'proposal', $2, $2, $3,
         $4, $5, $6,
         'reported', 'participant_reported', 'memo', 2500, 'USD', 'pilot',
         false, false, 'cash', NULL, $5,
         $7, $8, clock_timestamp() - interval '24 hours 1 minute'
       )`,
      [randomUUID(), f.proposalId, v4Id, f.snapshotId, f.guestParticipantId, f.buyer.id, randomUUID(), 'test-hash-24h01m'],
    );
    const at24h1 = await app.inject({ method: 'GET', url: `${f.base}/readiness`, headers: f.buyer.headers });
    expect(at24h1.json().reminderEligibleCount).toBe(1);
    await app.inject({ method: 'GET', url: `${f.base}/readiness`, headers: f.buyer.headers });
    const notifs1 = await app.inject({ method: 'GET', url: '/api/notifications', headers: f.buyer.headers });
    const notifs2 = await app.inject({ method: 'GET', url: '/api/notifications', headers: f.buyer.headers });
    const reminders = (notifs2.json().notifications as InAppNotificationView[]).filter(n => n.type === 'unreviewed_report_reminder');
    expect(reminders).toHaveLength(1);
    expect((notifs1.json().notifications as InAppNotificationView[]).filter(n => n.type === 'unreviewed_report_reminder')).toHaveLength(1);

    // Mark reminder as read; outsider/memberA gets 404 trying to mark buyer's notification
    const reminderId = reminders[0].id;
    expect((await app.inject({ method: 'POST', url: `/api/notifications/${reminderId}/read`, headers: f.memberA.headers })).statusCode).toBe(404);
    const marked = await app.inject({ method: 'POST', url: `/api/notifications/${reminderId}/read`, headers: f.buyer.headers });
    expect(marked.statusCode).toBe(200);
    expect(marked.json().notification.readAt).toBeTruthy();

    // Buyer confirms Member A, records Member B and Guest Pat -> transitions to isReadyToPurchase: true
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/confirm`,
      headers: f.buyer.headers,
      payload: { expectedVersion: 4, payerParticipantId: f.memberAParticipantId, confirmedAmountCents: 2500, idempotencyKey: randomUUID() },
    })).statusCode).toBe(201);
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/record`,
      headers: f.buyer.headers,
      payload: { expectedVersion: 4, payerParticipantId: f.memberBParticipantId, amountCents: 2500, method: 'zelle', idempotencyKey: randomUUID() },
    })).statusCode).toBe(201);
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/record`,
      headers: f.buyer.headers,
      payload: { expectedVersion: 4, payerParticipantId: f.guestParticipantId, amountCents: 2500, method: 'cash', idempotencyKey: randomUUID() },
    })).statusCode).toBe(201);

    const finalReady = (await app.inject({ method: 'GET', url: `${f.base}/readiness`, headers: f.buyer.headers })).json();
    expect(finalReady.isReadyToPurchase).toBe(true);
    expect(finalReady.needsEarlyPurchaseAck).toBe(false);
    expect(finalReady.totals.outstandingCents).toBe(0);
    expect(finalReady.totals.netConfirmedCents).toBe(7500);

    // Member A receives payment_confirmed notification
    const memANotifs = (await app.inject({ method: 'GET', url: '/api/notifications', headers: f.memberA.headers })).json().notifications as InAppNotificationView[];
    expect(memANotifs.some(n => n.type === 'payment_confirmed')).toBe(true);

    // Already ready -> early ack returns 409
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/readiness/acknowledge-early`,
      headers: f.buyer.headers,
      payload: { expectedVersion: 4, idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);
  }, 20000);

  it('rejects early-purchase ack on unapproved proposals and honors preference opt-out', async () => {
    const buyer = await signup('pref-buyer');
    const member = await signup('pref-mem');
    const gRes = await app.inject({ method: 'POST', url: '/api/groups', headers: buyer.headers, payload: { name: 'Pref Group' } });
    const groupId = gRes.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);

    const pRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: buyer.headers,
      payload: {
        item: 'Lamp',
        budgetCents: 6000,
        requirements: 'Desk lamp',
        productUrl: 'https://merchant.example/lamp',
        totalCents: 5000,
        participantIds: [buyer.id, member.id],
      },
    });
    const proposalId = pRes.json().id as string;
    const base = `/api/proposals/${proposalId}`;
    await app.inject({ method: 'POST', url: `${base}/submit`, headers: buyer.headers, payload: { expectedVersion: 1 } });
    await app.inject({
      method: 'PUT',
      url: `${base}/revision`,
      headers: buyer.headers,
      payload: {
        expectedVersion: 2,
        item: 'Lamp',
        budgetCents: 6000,
        requirements: 'Desk lamp',
        productUrl: 'https://merchant.example/lamp',
        totalCents: 5000,
        participantIds: [buyer.id, member.id],
        buyerId: buyer.id,
        allocation: { mode: 'equal' },
      },
    });

    // Cannot bypass unanimous participant consent (status is NEGOTIATING, not APPROVED)
    expect((await app.inject({
      method: 'POST',
      url: `${base}/readiness/acknowledge-early`,
      headers: buyer.headers,
      payload: { expectedVersion: 3, idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);

    // Invalid reminderAfterHours -> 400
    expect((await app.inject({
      method: 'PATCH',
      url: '/api/account/notification-preferences',
      headers: buyer.headers,
      payload: { reminderAfterHours: 0 },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'PATCH',
      url: '/api/account/notification-preferences',
      headers: buyer.headers,
      payload: { reminderAfterHours: 200 },
    })).statusCode).toBe(400);

    // Buyer opts out of BOTH payment activity and reminders
    const updatedPref = await app.inject({
      method: 'PATCH',
      url: '/api/account/notification-preferences',
      headers: buyer.headers,
      payload: { paymentActivityEnabled: false, reminderEnabled: false, reminderAfterHours: 1 },
    });
    expect(updatedPref.statusCode).toBe(200);
    expect(updatedPref.json().preferences).toMatchObject({
      paymentActivityEnabled: false,
      reminderEnabled: false,
      reminderAfterHours: 1,
    });

    // Approve & purchase pilot, insert immutable 2h-old report -> ZERO notifications created for opted-out buyer
    await app.inject({ method: 'POST', url: `${base}/approve`, headers: buyer.headers, payload: { expectedVersion: 3 } });
    await app.inject({ method: 'POST', url: `${base}/approve`, headers: member.headers, payload: { expectedVersion: 3 } });
    await app.inject({ method: 'POST', url: `${base}/checkout/open`, headers: buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: randomUUID() } });
    await app.inject({ method: 'POST', url: `${base}/checkout/confirm`, headers: buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 5000, receiptReference: 'LAMP-1', idempotencyKey: randomUUID() } });

    const prefReady = (await app.inject({ method: 'GET', url: `${base}/readiness`, headers: buyer.headers })).json();
    const memberPid = (prefReady.obligations as ReadinessObligationView[]).find(o => o.userId === member.id)!.participantId;
    await pool.query(
      `INSERT INTO "settlement_event" (
         id, "subjectType", "subjectId", "proposalId", "versionId",
         "payerParticipantId", "recipientUserId",
         "eventType", attribution, direction, "amountCents", currency, mode,
         "isSimulated", "bankVerified", method, "actorUserId", "actorParticipantId",
         "idempotencyKey", "requestHash", "createdAt"
       ) VALUES (
         $1, 'proposal', $2, $2, $3,
         $4, $5,
         'reported', 'participant_reported', 'memo', 2500, 'USD', 'pilot',
         false, false, 'venmo', $6, $4,
         $7, $8, clock_timestamp() - interval '2 hours'
       )`,
      [randomUUID(), proposalId, prefReady.versionId, memberPid, buyer.id, member.id, randomUUID(), 'test-hash-opt-out'],
    );

    await app.inject({ method: 'GET', url: `${base}/readiness`, headers: buyer.headers });
    const buyerNotifs = await app.inject({ method: 'GET', url: '/api/notifications', headers: buyer.headers });
    expect(buyerNotifs.json().notifications).toEqual([]);
    expect(buyerNotifs.json().unreadCount).toBe(0);
  }, 15000);

  it('strictly isolates sandbox proposals and detects prior-version price/snapshot changes', async () => {
    // 1. Sandbox isolation
    const buyer = await signup('sb-buyer');
    const member = await signup('sb-mem');
    const gRes = await app.inject({ method: 'POST', url: '/api/groups', headers: buyer.headers, payload: { name: 'Sandbox Group' } });
    const groupId = gRes.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);

    const sbProp = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: buyer.headers,
      payload: {
        item: 'Sandbox Chair',
        budgetCents: 6000,
        requirements: 'Simulated',
        productUrl: 'https://demo.merchant.example/chair',
        totalCents: 5000,
        participantIds: [buyer.id, member.id],
      },
    });
    const sbId = sbProp.json().id as string;
    const sbBase = `/api/proposals/${sbId}`;
    await app.inject({ method: 'POST', url: `${sbBase}/submit`, headers: buyer.headers, payload: { expectedVersion: 1 } });
    await app.inject({
      method: 'PUT',
      url: `${sbBase}/revision`,
      headers: buyer.headers,
      payload: {
        expectedVersion: 2,
        item: 'Sandbox Chair',
        budgetCents: 6000,
        requirements: 'Simulated',
        productUrl: 'https://demo.merchant.example/chair',
        totalCents: 5000,
        participantIds: [buyer.id, member.id],
        buyerId: buyer.id,
        allocation: { mode: 'equal' },
      },
    });
    await pool.query('UPDATE "proposal" SET mode = \'sandbox\' WHERE id = $1', [sbId]);

    const sbReady = await app.inject({ method: 'GET', url: `${sbBase}/readiness`, headers: buyer.headers });
    expect(sbReady.statusCode).toBe(200);
    expect(sbReady.json().sandboxIsolated).toBe(true);
    expect(sbReady.json().isReadyToPurchase).toBe(false);
    expect(sbReady.json().needsEarlyPurchaseAck).toBe(false);
    expect(sbReady.json().obligations).toEqual([]);
    expect((await app.inject({
      method: 'POST',
      url: `${sbBase}/readiness/acknowledge-early`,
      headers: buyer.headers,
      payload: { expectedVersion: 3, idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);

    // 2. Changed price / version preserving prior confirmed event
    const f = await setup4PersonPilotProposal(10000, true);
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/record`,
      headers: f.buyer.headers,
      payload: { expectedVersion: 4, payerParticipantId: f.memberAParticipantId, amountCents: 2500, method: 'venmo', idempotencyKey: randomUUID() },
    })).statusCode).toBe(201);

    // Simulate a revised v5 with higher price ($120) — prior v4 event MUST remain preserved and flagged
    const v5Id = randomUUID();
    await pool.query(
      `INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "allocationMode", "buyerId", "createdBy")
       VALUES ($1, $2, 5, 'Espresso Grinder', 14000, 'Price increased', 'https://merchant.example/grinder', 12000, 'equal', $3, $3)`,
      [v5Id, f.proposalId, f.buyer.id],
    );
    await pool.query(
      `INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents")
       SELECT $1, "participantId", "userId", 3000
       FROM "proposal_participant"
       WHERE "versionId" = (SELECT id FROM "proposal_version" WHERE "proposalId" = $2 AND version = 4)`,
      [v5Id, f.proposalId],
    );
    await pool.query('UPDATE "proposal" SET "currentVersion" = 5, status = \'NEGOTIATING\' WHERE id = $1', [f.proposalId]);

    const changed = (await app.inject({ method: 'GET', url: `${f.base}/readiness`, headers: f.buyer.headers })).json();
    expect(changed.isReadyToPurchase).toBe(false);
    expect(changed.priceOrDestinationChange.hasChange).toBe(true);
    expect(changed.priceOrDestinationChange.priceChanged).toBe(true);
    expect(changed.priceOrDestinationChange.versionChanged).toBe(true);
    expect(changed.priceOrDestinationChange.destinationChanged).toBe(true);
    expect(changed.priceOrDestinationChange.deltaCents).toBe(2000);
    expect(changed.priceOrDestinationChange.priorConfirmedCents).toBe(2500);
    expect(changed.priceOrDestinationChange.requiresReapproval).toBe(true);
    expect(changed.priceOrDestinationChange.requiresReconciliation).toBe(true);
  }, 15000);
});
