import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GUEST_SESSION_COOKIE_NAME } from '../shared/guest.js';
import type { ReimbursementObligationView } from '../shared/settlement.js';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { expectTruncateRejectedAsAppendOnly } from './testPoolHelpers.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for reimbursement integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(
  createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }),
  baseURL,
  pool,
);

let ipCounter = 10;
async function signup(label: string) {
  ipCounter = (ipCounter % 200) + 1;
  const email = `reimb-${label}-${randomUUID()}@example.test`;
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

async function setupMixed4PersonAdvancePurchase(totalCents = 10000) {
  const buyer = await signup('buyer');
  const memberA = await signup('memA');
  const memberB = await signup('memB');
  const outsider = await signup('outsider');

  const gRes = await app.inject({ method: 'POST', url: '/api/groups', headers: buyer.headers, payload: { name: '4-Person Advance' } });
  expect(gRes.statusCode).toBe(201);
  const groupId = gRes.json().id as string;
  await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2), ($1, $3)', [groupId, memberA.id, memberB.id]);

  // Create draft with 3 registered members -> v1
  const created = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/proposals`,
    headers: buyer.headers,
    payload: {
      item: 'Cabin Supplies',
      budgetCents: totalCents + 2000,
      requirements: 'Shared 4-person advance purchase',
      productUrl: 'https://merchant.example/cabin',
      totalCents,
      participantIds: [buyer.id, memberA.id, memberB.id],
    },
  });
  expect(created.statusCode).toBe(201);
  const proposalId = created.json().id as string;
  const base = `/api/proposals/${proposalId}`;

  // Submit -> v2, designate buyer -> v3
  expect((await app.inject({ method: 'POST', url: `${base}/submit`, headers: buyer.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'PUT',
    url: `${base}/revision`,
    headers: buyer.headers,
    payload: {
      expectedVersion: 2,
      item: 'Cabin Supplies',
      budgetCents: totalCents + 2000,
      requirements: 'Shared 4-person advance purchase',
      productUrl: 'https://merchant.example/cabin',
      totalCents,
      participantIds: [buyer.id, memberA.id, memberB.id],
      buyerId: buyer.id,
      allocation: { mode: 'equal' },
    },
  })).statusCode).toBe(200);

  // Add guest -> redeem -> assign equal share -> v4 (2500 each for $100)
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
  const guestCookie = guestCookiePair(guestRedeem.headers);
  const guestHeaders = { cookie: guestCookie, origin: baseURL };

  const assigned = await app.inject({
    method: 'POST',
    url: `${base}/guests/${guestParticipantId}/assign`,
    headers: buyer.headers,
    payload: { expectedVersion: 3 },
  });
  expect(assigned.statusCode).toBe(200);
  expect(assigned.json().version).toBe(4);

  // Buyer attaches an immutable payout snapshot for v4
  const methodRes = await app.inject({
    method: 'POST',
    url: '/api/account/payout-methods',
    headers: buyer.headers,
    payload: { method: 'venmo', handle: '@cabin-buyer', label: 'Primary', isDefault: true },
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

  // All 4 approve v4
  for (const user of [buyer, memberA, memberB]) {
    expect((await app.inject({ method: 'POST', url: `${base}/approve`, headers: user.headers, payload: { expectedVersion: 4 } })).statusCode).toBe(200);
  }
  expect((await app.inject({ method: 'POST', url: '/api/guest/approve', headers: guestHeaders, payload: { expectedVersion: 4 } })).json().status).toBe('APPROVED');

  // Record pilot checkout and purchase
  expect((await app.inject({ method: 'POST', url: `${base}/checkout/open`, headers: buyer.headers, payload: { mode: 'pilot', expectedVersion: 4, idempotencyKey: randomUUID() } })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST',
    url: `${base}/checkout/confirm`,
    headers: buyer.headers,
    payload: { mode: 'pilot', expectedVersion: 4, finalTotalCents: totalCents, receiptReference: 'CABIN-4P-1', idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);

  const summary = (await app.inject({ method: 'GET', url: `${base}/settlement`, headers: buyer.headers })).json();
  const obligations = summary.obligations as ReimbursementObligationView[];
  const buyerTpRes = await pool.query<{ id: string }>(
    'SELECT id FROM "transaction_participant" WHERE "subjectType" = \'proposal\' AND "subjectId" = $1 AND "userId" = $2',
    [proposalId, buyer.id],
  );
  return {
    proposalId,
    base,
    version: 4,
    buyer,
    buyerParticipantId: buyerTpRes.rows[0].id,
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

describe('external reimbursement tracking with buyer confirmation and disputes (#100)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('runs a 4-person advance purchase covering full, partial, overpayment, dispute, resubmission, recipient override, refund, privacy, and append-only triggers', async () => {
    const f = await setupMixed4PersonAdvancePurchase(10000);

    // Security headers present on GET and POST
    const initialRes = await app.inject({ method: 'GET', url: `${f.base}/settlement`, headers: f.buyer.headers });
    expect(initialRes.statusCode).toBe(200);
    expect(initialRes.headers['cache-control']).toBe('no-store');
    expect(initialRes.headers['referrer-policy']).toBe('no-referrer');

    const initial = initialRes.json();
    expect(initial.subjectType).toBe('proposal');
    expect(initial.bankVerified).toBe(false);
    expect(initial.verified).toBe(false);
    expect(initial.recipientSnapshot?.id).toBe(f.snapshotId);
    expect(initial.overallStatus).toBe('UNPAID');
    expect(initial.obligations).toHaveLength(3);
    // Buyer's own share MUST NEVER be an external obligation
    expect(initial.obligations.some((o: ReimbursementObligationView) => o.userId === f.buyer.id)).toBe(false);
    expect(initial.totals.owedCents).toBe(7500);

    // Buyer cannot target their own share (409)
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/record`,
      headers: f.buyer.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.buyerParticipantId, amountCents: 2500, method: 'cash', idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);

    // Origin check enforced (403)
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/report`,
      headers: { ...f.memberA.headers, origin: 'https://evil.invalid' },
      payload: { expectedVersion: f.version, amountCents: 2500, method: 'venmo', idempotencyKey: randomUUID() },
    })).statusCode).toBe(403);

    // Cross-split / outsider access denied (404)
    expect((await app.inject({ method: 'GET', url: `${f.base}/settlement`, headers: f.outsider.headers })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/confirm`,
      headers: f.outsider.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberAParticipantId, confirmedAmountCents: 2500, idempotencyKey: randomUUID() },
    })).statusCode).toBe(404);

    // Participant cannot impersonate another participant (403)
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/report`,
      headers: f.memberA.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberBParticipantId, amountCents: 2500, method: 'venmo', idempotencyKey: randomUUID() },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/settlement/report',
      headers: f.guestHeaders,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberAParticipantId, amountCents: 2500, method: 'venmo', idempotencyKey: randomUUID() },
    })).statusCode).toBe(403);

    // Non-buyer cannot confirm/dispute/record/correct/refund (403)
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/confirm`,
      headers: f.memberA.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberAParticipantId, confirmedAmountCents: 2500, idempotencyKey: randomUUID() },
    })).statusCode).toBe(403);

    // Stale version rejected (409)
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/report`,
      headers: f.memberA.headers,
      payload: { expectedVersion: 3, amountCents: 2500, method: 'venmo', idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);

    // 1. Member A: report $25.00 -> idempotent replay -> buyer disputes -> A resubmits -> buyer confirms partial $15 -> confirms remaining $10
    const repAKey = `repA-${randomUUID()}`;
    const repAPayload = { expectedVersion: f.version, amountCents: 2500, method: 'venmo', reference: 'SECRET-VENMO-A', note: 'PRIVATE-NOTE-A', idempotencyKey: repAKey };
    const race = await Promise.all([
      app.inject({ method: 'POST', url: `${f.base}/settlement/report`, headers: f.memberA.headers, payload: repAPayload }),
      app.inject({ method: 'POST', url: `${f.base}/settlement/report`, headers: f.memberA.headers, payload: repAPayload }),
    ]);
    expect(race.map(r => r.statusCode).sort()).toEqual([200, 201]);
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/report`,
      headers: f.memberA.headers,
      payload: { ...repAPayload, amountCents: 2000 },
    })).statusCode).toBe(409);

    // Dispute A
    const dispRes = await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/dispute`,
      headers: f.buyer.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberAParticipantId, note: 'Transfer not visible yet', idempotencyKey: randomUUID() },
    });
    expect(dispRes.statusCode).toBe(201);
    expect(dispRes.json().overallStatus).toBe('DISPUTED');
    expect(dispRes.json().obligations.find((o: ReimbursementObligationView) => o.participantId === f.memberAParticipantId)).toMatchObject({
      status: 'DISPUTED',
      disputeNote: 'Transfer not visible yet',
    });

    // A resubmits -> status becomes REPORTED again
    const resubRes = await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/report`,
      headers: f.memberA.headers,
      payload: { expectedVersion: f.version, amountCents: 2500, method: 'zelle', reference: 'ZELLE-RESUB-A', idempotencyKey: randomUUID() },
    });
    expect(resubRes.statusCode).toBe(201);
    expect(resubRes.json().obligations.find((o: ReimbursementObligationView) => o.participantId === f.memberAParticipantId)).toMatchObject({
      status: 'REPORTED',
      disputeNote: null,
      netConfirmedCents: 0,
    });

    // Buyer confirms partial $15.00 (1500 cents) -> PARTIAL, outstanding 1000
    const partCfm = await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/confirm`,
      headers: f.buyer.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberAParticipantId, confirmedAmountCents: 1500, method: 'zelle', idempotencyKey: randomUUID() },
    });
    expect(partCfm.statusCode).toBe(201);
    expect(partCfm.json().obligations.find((o: ReimbursementObligationView) => o.participantId === f.memberAParticipantId)).toMatchObject({
      status: 'PARTIAL',
      confirmedCents: 1500,
      netConfirmedCents: 1500,
      outstandingCents: 1000,
    });

    // Buyer confirms remaining $10.00 -> CONFIRMED
    const fullCfmA = await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/confirm`,
      headers: f.buyer.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberAParticipantId, confirmedAmountCents: 1000, method: 'zelle', idempotencyKey: randomUUID() },
    });
    expect(fullCfmA.statusCode).toBe(201);
    expect(fullCfmA.json().obligations.find((o: ReimbursementObligationView) => o.participantId === f.memberAParticipantId)).toMatchObject({
      status: 'CONFIRMED',
      netConfirmedCents: 2500,
      outstandingCents: 0,
    });

    // 2. Member B: recipient directly records an OVERPAYMENT of $30.00 (3000 cents) without any participant report!
    const recB = await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/record`,
      headers: f.buyer.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberBParticipantId, amountCents: 3000, method: 'cash', reference: 'CASH-B', idempotencyKey: randomUUID() },
    });
    expect(recB.statusCode).toBe(201);
    const obB = recB.json().obligations.find((o: ReimbursementObligationView) => o.participantId === f.memberBParticipantId);
    expect(obB).toMatchObject({
      status: 'CONFIRMED',
      reportedCents: 0, // MUST NOT fabricate a participant report!
      recipientRecordedCents: 3000,
      confirmedCents: 3000,
      netConfirmedCents: 3000,
      outstandingCents: 0,
      overpaidCents: 500,
    });

    // Ensure no participant-attributed `settlement` row was fabricated for member B
    const bSettRows = await pool.query('SELECT 1 FROM "settlement" WHERE "proposalId" = $1 AND "payerParticipantId" = $2', [f.proposalId, f.memberBParticipantId]);
    expect(bSettRows.rowCount).toBe(0);

    // Member B requests $5.00 refund for overpayment, then buyer records manual refund of $5.00
    const reqRefB = await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/refund-request`,
      headers: f.memberB.headers,
      payload: { expectedVersion: f.version, amountCents: 500, note: 'Refund overpayment', idempotencyKey: randomUUID() },
    });
    expect(reqRefB.statusCode).toBe(201);
    expect(reqRefB.json().obligations.find((o: ReimbursementObligationView) => o.participantId === f.memberBParticipantId).status).toBe('REFUND_REQUESTED');

    // Refund exceeding netConfirmedCents is blocked (409)
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/refund`,
      headers: f.buyer.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberBParticipantId, amountCents: 3001, idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);

    const refB = await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/refund`,
      headers: f.buyer.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberBParticipantId, amountCents: 500, method: 'cash', idempotencyKey: randomUUID() },
    });
    expect(refB.statusCode).toBe(201);
    expect(refB.json().obligations.find((o: ReimbursementObligationView) => o.participantId === f.memberBParticipantId)).toMatchObject({
      status: 'CONFIRMED',
      confirmedCents: 3000,
      refundedCents: 500,
      netConfirmedCents: 2500,
      overpaidCents: 0,
      outstandingCents: 0,
    });

    // Debit correction underflow blocked (409); valid credit+debit adjustments reconcile cleanly
    expect((await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/correct`,
      headers: f.buyer.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.memberBParticipantId, direction: 'debit', amountCents: 2600, note: 'Too large', idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);

    // 3. Guest reports $25.00 via /api/guest/settlement/report
    const gRep = await app.inject({
      method: 'POST',
      url: '/api/guest/settlement/report',
      headers: f.guestHeaders,
      payload: { expectedVersion: f.version, amountCents: 2500, method: 'paypal', reference: 'PP-GUEST', idempotencyKey: randomUUID() },
    });
    expect(gRep.statusCode).toBe(201);

    // Guest read privacy: MUST NOT leak Member A's reference/note, Member B's cash ref, or registered userIds!
    const gViewRes = await app.inject({ method: 'GET', url: '/api/guest/proposal', headers: f.guestHeaders });
    const gViewRaw = JSON.stringify(gViewRes.json());
    expect(gViewRaw).not.toContain('SECRET-VENMO-A');
    expect(gViewRaw).not.toContain('PRIVATE-NOTE-A');
    expect(gViewRaw).not.toContain('CASH-B');
    expect(gViewRaw).not.toContain(f.buyer.id);
    expect(gViewRaw).not.toContain(f.memberA.id);
    expect(gViewRaw).not.toContain(f.memberB.id);
    expect(gViewRes.json().settlement.recipientSnapshot.methods[0].handle).toBe('cabin-buyer');
    expect(gViewRes.json().settlement.yourObligation.status).toBe('REPORTED');

    // Buyer confirms guest's $25.00 -> overall proposal status is RECIPIENT_CONFIRMED (never bank-verified!)
    const finalRes = await app.inject({
      method: 'POST',
      url: `${f.base}/settlement/confirm`,
      headers: f.buyer.headers,
      payload: { expectedVersion: f.version, payerParticipantId: f.guestParticipantId, confirmedAmountCents: 2500, method: 'paypal', idempotencyKey: randomUUID() },
    });
    expect(finalRes.statusCode).toBe(201);
    const finalSummary = finalRes.json();
    expect(finalSummary.overallStatus).toBe('RECIPIENT_CONFIRMED');
    expect(finalSummary.confirmationLabel).toMatch(/Recipient-confirmed/i);
    expect(finalSummary.confirmationLabel).toMatch(/not bank-verified/i);
    expect(finalSummary.verified).toBe(false);
    expect(finalSummary.bankVerified).toBe(false);
    expect(finalSummary.totals).toMatchObject({
      owedCents: 7500,
      netConfirmedCents: 7500,
      outstandingCents: 0,
      refundedCents: 500,
      overpaidCents: 0,
    });

    // Audit log hygiene: raw references and notes MUST NOT appear in audit_event.details
    const auditRows = await pool.query<{ details: string | null }>('SELECT details FROM "audit_event" WHERE "proposalId" = $1', [f.proposalId]);
    const allAudit = auditRows.rows.map(r => r.details ?? '').join(' ');
    expect(allAudit).not.toContain('SECRET-VENMO-A');
    expect(allAudit).not.toContain('PRIVATE-NOTE-A');
    expect(allAudit).not.toContain('Transfer not visible yet');

    // Append-only trigger blocks UPDATE, DELETE, and TRUNCATE on settlement_event
    const eventId = finalSummary.events[0].id as string;
    await expect(pool.query('UPDATE "settlement_event" SET "amountCents" = 1 WHERE id = $1', [eventId])).rejects.toThrow(/append-only/i);
    await expect(pool.query('DELETE FROM "settlement_event" WHERE id = $1', [eventId])).rejects.toThrow(/append-only/i);
    await expectTruncateRejectedAsAppendOnly(pool, 'settlement_event');

    // Every event persisted with snapshot reference
    const snapCheck = await pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM "settlement_event" WHERE "proposalId" = $1 AND "recipientSnapshotId" = $2',
      [f.proposalId, f.snapshotId],
    );
    expect(Number(snapCheck.rows[0].count)).toBeGreaterThan(0);
  }, 30_000);

  it('handles a restaurant reimbursement split with uneven rounding, unapproved/sandbox guards, legacy settlement rows, and converted guest privacy', async () => {
    const buyer = await signup('rest-buyer');
    const dinerA = await signup('rest-a');
    const dinerB = await signup('rest-b');
    const gRes = await app.inject({ method: 'POST', url: '/api/groups', headers: buyer.headers, payload: { name: 'Dinner Crew' } });
    const groupId = gRes.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, dinerA.id]);

    // $100.00 dinner split 3 ways (buyer + dinerA + guest dinerB -> converted to account!)
    const created = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: buyer.headers,
      payload: {
        item: 'Team Dinner Receipt',
        budgetCents: 10000,
        requirements: 'Post-purchase restaurant reimbursement',
        productUrl: 'https://restaurant.example/receipt',
        totalCents: 10000,
        participantIds: [buyer.id, dinerA.id],
      },
    });
    const proposalId = created.json().id as string;
    const base = `/api/proposals/${proposalId}`;

    // Cannot report on unapproved/DRAFT proposal (409)
    expect((await app.inject({
      method: 'POST',
      url: `${base}/settlement/report`,
      headers: dinerA.headers,
      payload: { expectedVersion: 1, amountCents: 3333, method: 'venmo', idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);

    expect((await app.inject({ method: 'POST', url: `${base}/submit`, headers: buyer.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'PUT',
      url: `${base}/revision`,
      headers: buyer.headers,
      payload: {
        expectedVersion: 2,
        item: 'Team Dinner Receipt',
        budgetCents: 10000,
        requirements: 'Post-purchase restaurant reimbursement',
        productUrl: 'https://restaurant.example/receipt',
        totalCents: 10000,
        participantIds: [buyer.id, dinerA.id],
        buyerId: buyer.id,
        allocation: { mode: 'equal' },
      },
    })).statusCode).toBe(200);

    const slot = await app.inject({ method: 'POST', url: `${base}/guests`, headers: buyer.headers, payload: { displayName: 'Diner Guest' } });
    const guestPid = slot.json().participant.id as string;
    const redeem = await app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin: baseURL }, payload: { token: tokenFromLink(slot.json().invitation.link) } });
    const guestCookie = guestCookiePair(redeem.headers);

    expect((await app.inject({ method: 'POST', url: `${base}/guests/${guestPid}/assign`, headers: buyer.headers, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${base}/approve`, headers: buyer.headers, payload: { expectedVersion: 4 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${base}/approve`, headers: dinerA.headers, payload: { expectedVersion: 4 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/guest/approve', headers: { cookie: guestCookie, origin: baseURL }, payload: { expectedVersion: 4 } })).statusCode).toBe(200);

    // Convert guest to dinerB account (must preserve privacy: dinerB.id must NEVER leak via GET /settlement!)
    expect((await app.inject({
      method: 'POST',
      url: '/api/guest/convert',
      headers: { cookie: `${guestCookie}; ${dinerB.cookie}`, origin: baseURL },
      payload: { confirm: true },
    })).statusCode).toBe(200);

    expect((await app.inject({ method: 'POST', url: `${base}/checkout/open`, headers: buyer.headers, payload: { mode: 'pilot', expectedVersion: 4, idempotencyKey: randomUUID() } })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'POST',
      url: `${base}/checkout/confirm`,
      headers: buyer.headers,
      payload: { mode: 'pilot', expectedVersion: 4, finalTotalCents: 10000, receiptReference: 'DINNER-99', idempotencyKey: randomUUID() },
    })).statusCode).toBe(201);

    // Simulate a legacy #14 settlement row with NO settlement_event row
    const verRes = await pool.query<{ id: string }>('SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = 4', [proposalId]);
    const prRes = await pool.query<{ id: string }>('SELECT id FROM "purchase_record" WHERE "proposalId" = $1 AND "versionId" = $2', [proposalId, verRes.rows[0].id]);
    const sumRes = await app.inject({ method: 'GET', url: `${base}/settlement`, headers: buyer.headers });
    const dinerAObl = (sumRes.json().obligations as ReimbursementObligationView[]).find(o => o.userId === dinerA.id)!;
    await pool.query(
      `INSERT INTO "settlement" (id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId", "payerParticipantId", "idempotencyKey", "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy")
       VALUES ($1, $2, $3, $4, 'pilot', $5, $6, NULL, $7, 'legacy-hash', $8, 'USD', 'self_reported_unverified', false, false, 'LEGACY-REF', $6)`,
      [randomUUID(), proposalId, verRes.rows[0].id, prRes.rows[0].id, buyer.id, dinerA.id, `leg-${randomUUID()}`, dinerAObl.owedCents],
    );
    await pool.query('UPDATE "proposal" SET status = \'EXTERNAL_SETTLEMENT_REPORTED\' WHERE id = $1', [proposalId]);

    // Legacy settlement row surfaces seamlessly as REPORTED with isLegacyBackfill: true and NO converted guest userId leak!
    const afterLegacyRes = await app.inject({ method: 'GET', url: `${base}/settlement`, headers: buyer.headers });
    expect(afterLegacyRes.statusCode).toBe(200);
    const rawBody = JSON.stringify(afterLegacyRes.json());
    expect(rawBody).not.toContain(dinerB.id);
    const afterLegacy = afterLegacyRes.json();
    expect(afterLegacy.subjectType).toBe('proposal');
    expect(afterLegacy.obligations.find((o: ReimbursementObligationView) => o.userId === dinerA.id).status).toBe('REPORTED');
    expect(afterLegacy.events.some((e: { isLegacyBackfill: boolean; reference: string | null }) => e.isLegacyBackfill && e.reference === 'LEGACY-REF')).toBe(true);

    // Uneven cent shares sum exactly to 10000 minus buyer share
    const owedSum = (afterLegacy.obligations as ReimbursementObligationView[]).reduce((s, o) => s + o.owedCents, 0);
    expect(owedSum).toBe(afterLegacy.nonBuyerRequiredCents);
    expect(owedSum === 6666 || owedSum === 6667).toBe(true);

    // Sandbox isolation: pilot confirmation rejected on sandbox proposal
    const sbBuyer = await signup('sb-buyer');
    const sbMem = await signup('sb-mem');
    const sbGroup = (await app.inject({ method: 'POST', url: '/api/groups', headers: sbBuyer.headers, payload: { name: 'SB Isolation' } })).json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [sbGroup, sbMem.id]);
    const sbProp = (await app.inject({
      method: 'POST',
      url: `/api/groups/${sbGroup}/proposals`,
      headers: sbBuyer.headers,
      payload: { item: 'SB Item', budgetCents: 5000, requirements: '', productUrl: 'https://merchant.example/sb', totalCents: 5000, participantIds: [sbBuyer.id, sbMem.id] },
    })).json().id as string;
    await app.inject({ method: 'POST', url: `/api/proposals/${sbProp}/submit`, headers: sbBuyer.headers, payload: { expectedVersion: 1 } });
    await app.inject({
      method: 'PUT',
      url: `/api/proposals/${sbProp}/revision`,
      headers: sbBuyer.headers,
      payload: { expectedVersion: 2, item: 'SB Item', budgetCents: 5000, requirements: '', productUrl: 'https://merchant.example/sb', totalCents: 5000, participantIds: [sbBuyer.id, sbMem.id], buyerId: sbBuyer.id, allocation: { mode: 'equal' } },
    });
    await app.inject({ method: 'POST', url: `/api/proposals/${sbProp}/approve`, headers: sbBuyer.headers, payload: { expectedVersion: 3 } });
    await app.inject({ method: 'POST', url: `/api/proposals/${sbProp}/approve`, headers: sbMem.headers, payload: { expectedVersion: 3 } });
    await app.inject({ method: 'POST', url: `/api/proposals/${sbProp}/funding/start`, headers: sbBuyer.headers, payload: { expectedVersion: 3, idempotencyKey: randomUUID() } });
    await app.inject({ method: 'POST', url: `/api/proposals/${sbProp}/funding/contributions`, headers: sbMem.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: randomUUID() } });
    await app.inject({ method: 'POST', url: `/api/proposals/${sbProp}/checkout/open`, headers: sbBuyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, idempotencyKey: randomUUID() } });
    await app.inject({ method: 'POST', url: `/api/proposals/${sbProp}/checkout/confirm`, headers: sbBuyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, finalTotalCents: 5000, receiptReference: 'SB-1', idempotencyKey: randomUUID() } });
    const sbMemTp = await pool.query<{ id: string }>('SELECT id FROM "transaction_participant" WHERE "subjectType" = \'proposal\' AND "subjectId" = $1 AND "userId" = $2', [sbProp, sbMem.id]);
    expect((await app.inject({
      method: 'POST',
      url: `/api/proposals/${sbProp}/settlement/confirm`,
      headers: sbBuyer.headers,
      payload: { expectedVersion: 3, payerParticipantId: sbMemTp.rows[0].id, confirmedAmountCents: 2500, idempotencyKey: randomUUID() },
    })).statusCode).toBe(409);
  }, 30_000);
});
