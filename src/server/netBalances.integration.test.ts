import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import type { NetBalancesResponse } from '../shared/netBalances.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for net balances integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const origin = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL: origin, secret: 'net-balances-fixture-not-a-production-secret' }), origin, pool);

afterAll(async () => {
  await app.close();
  await pool.end();
});

async function signup(index: number, label: string) {
  const email = `${randomUUID()}@example.test`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    headers: { origin },
    remoteAddress: `198.51.102.${index}`,
    payload: {
      name: label,
      email,
      password: 'correct-horse-battery-staple',
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  const cookies = response.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find(value => value?.includes('session_token='));
  if (!cookie) throw new Error('No session cookie');
  return { id: response.json().user.id as string, email, headers: { origin, cookie: cookie.split(';')[0] } };
}

it('enforces auth, isolates groups/modes/guests/PII, derives bilateral offsets, and invalidates fingerprints on updates', async () => {
  const [alice, bob, outsider] = await Promise.all([
    signup(20, 'Alice'),
    signup(21, 'Bob'),
    signup(22, 'Outsider'),
  ]);

  const g1Res = await app.inject({ method: 'POST', url: '/api/groups', headers: alice.headers, payload: { name: 'Apt 113' } });
  expect(g1Res.statusCode).toBe(201);
  const groupId = g1Res.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, bob.id]);

  const g2Res = await app.inject({ method: 'POST', url: '/api/groups', headers: alice.headers, payload: { name: 'Other Group' } });
  expect(g2Res.statusCode).toBe(201);
  const otherGroupId = g2Res.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [otherGroupId, bob.id]);

  const endpoint = `/api/groups/${groupId}/net-balances`;

  // Auth, anti-enumeration, and strict validation checks
  expect((await app.inject({ url: endpoint })).statusCode).toBe(401);
  expect((await app.inject({ url: endpoint, headers: outsider.headers })).statusCode).toBe(404);
  expect((await app.inject({ url: `/api/groups/${randomUUID()}/net-balances`, headers: alice.headers })).statusCode).toBe(404);
  expect((await app.inject({ url: `${endpoint}?mode=invalid`, headers: alice.headers })).statusCode).toBe(400);
  expect((await app.inject({ url: `${endpoint}?unexpected=1`, headers: alice.headers })).statusCode).toBe(400);

  const emptyRes = await app.inject({ url: endpoint, headers: alice.headers });
  expect(emptyRes.statusCode).toBe(200);
  expect(emptyRes.headers['cache-control']).toBe('private, no-store');
  expect(emptyRes.json<NetBalancesResponse>()).toMatchObject({
    groupId,
    mode: 'reported',
    currency: 'USD',
    bankVerified: false,
    isSimulated: false,
    offsetsDeferred: true,
    totals: { grossOwedCents: 0, grossReceivableCents: 0, netSumCents: 0, selfReportedPendingCents: 0, disputedCents: 0 },
    obligations: [],
    bilateralSuggestions: [],
  });

  async function createApprovedProposal(targetGroupId: string, opts: {
    item: string;
    totalCents: number;
    buyer: typeof alice;
    participants: typeof alice[];
    productUrl?: string;
    requirements?: string;
  }) {
    const productUrl = opts.productUrl ?? 'https://merchant.example/rent';
    const created = await app.inject({
      method: 'POST',
      url: `/api/groups/${targetGroupId}/proposals`,
      headers: opts.buyer.headers,
      payload: {
        item: opts.item,
        requirements: opts.requirements ?? 'SECRET-REQUIREMENT',
        budgetCents: opts.totalCents + 1000,
        totalCents: opts.totalCents,
        productUrl,
        participantIds: opts.participants.map(p => p.id),
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const base = `/api/proposals/${id}`;
    expect((await app.inject({ method: 'POST', url: `${base}/submit`, headers: opts.buyer.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'PUT',
      url: `${base}/revision`,
      headers: opts.buyer.headers,
      payload: {
        expectedVersion: 2,
        item: opts.item,
        requirements: opts.requirements ?? 'SECRET-REQUIREMENT',
        budgetCents: opts.totalCents + 1000,
        totalCents: opts.totalCents,
        productUrl,
        participantIds: opts.participants.map(p => p.id),
        buyerId: opts.buyer.id,
        allocation: { mode: 'equal' },
      },
    })).statusCode).toBe(200);
    for (const member of opts.participants) {
      expect((await app.inject({ method: 'POST', url: `${base}/approve`, headers: member.headers, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
    }
    return { id, base, version: 3 };
  }

  // 1) Rent proposal in group 1: $1,000 split equally ($500 each), Alice buyer -> Bob owes Alice $500
  const rent = await createApprovedProposal(groupId, {
    item: 'December Rent',
    totalCents: 100000,
    buyer: alice,
    participants: [alice, bob],
    productUrl: 'https://secret-merchant.example/private-rent-link',
  });
  expect((await app.inject({
    method: 'POST',
    url: `${rent.base}/checkout/open`,
    headers: alice.headers,
    payload: { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID() },
  })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST',
    url: `${rent.base}/checkout/confirm`,
    headers: alice.headers,
    payload: {
      expectedVersion: 3,
      mode: 'pilot',
      idempotencyKey: randomUUID(),
      finalTotalCents: 100000,
      receiptReference: 'SECRET-RECEIPT-REF',
      merchant: 'Landlord LLC',
      purchasedOn: '2026-12-01',
    },
  })).statusCode).toBe(201);

  // 2) Add a guest to a second pilot proposal in group 1 so guest isolation is verified
  const guestPropRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/proposals`,
    headers: alice.headers,
    payload: {
      item: 'Guest Chair',
      requirements: '',
      budgetCents: 10000,
      totalCents: 6000,
      productUrl: 'https://merchant.example/chair',
      participantIds: [alice.id],
    },
  });
  expect(guestPropRes.statusCode).toBe(201);
  const guestPropId = guestPropRes.json().id as string;
  const gBase = `/api/proposals/${guestPropId}`;
  expect((await app.inject({ method: 'POST', url: `${gBase}/submit`, headers: alice.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
  // Set Alice as buyer before assigning guest slot so buyer is locked while guest gets equal $30 share.
  const gRev = await app.inject({
    method: 'PUT',
    url: `${gBase}/revision`,
    headers: alice.headers,
    payload: {
      expectedVersion: 2,
      item: 'Guest Chair',
      requirements: '',
      budgetCents: 10000,
      totalCents: 6000,
      productUrl: 'https://merchant.example/chair',
      participantIds: [alice.id],
      buyerId: alice.id,
      allocation: { mode: 'equal' },
    },
  });
  expect(gRev.statusCode, gRev.body).toBe(200);
  const gSlot = await app.inject({
    method: 'POST',
    url: `${gBase}/guests`,
    headers: alice.headers,
    payload: { displayName: 'HIDDEN-GUEST-PERSON' },
  });
  expect(gSlot.statusCode, gSlot.body).toBe(201);
  const gParticipantId = gSlot.json().participant.id as string;
  const gInviteToken = (gSlot.json().invitation.link as string).split('#guest=')[1];
  const assignRes = await app.inject({
    method: 'POST',
    url: `${gBase}/guests/${gParticipantId}/assign`,
    headers: alice.headers,
    payload: { expectedVersion: 3 },
  });
  expect(assignRes.statusCode, assignRes.body).toBe(200);
  const gVer = assignRes.json().version as number;
  expect((await app.inject({ method: 'POST', url: `${gBase}/approve`, headers: alice.headers, payload: { expectedVersion: gVer } })).statusCode).toBe(200);
  const guestRedeem = await app.inject({ method: 'POST', url: '/api/guest/redeem', headers: { origin }, payload: { token: gInviteToken } });
  expect(guestRedeem.statusCode, guestRedeem.body).toBe(200);
  const guestCookieHeader = guestRedeem.headers['set-cookie'];
  const guestCookie = (Array.isArray(guestCookieHeader) ? guestCookieHeader : [guestCookieHeader])
    .find(c => c?.includes('guest_session'))!.split(';')[0];
  expect((await app.inject({
    method: 'POST',
    url: '/api/guest/approve',
    headers: { origin, cookie: guestCookie },
    payload: { expectedVersion: gVer },
  })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST',
    url: `${gBase}/checkout/open`,
    headers: alice.headers,
    payload: { expectedVersion: gVer, mode: 'pilot', idempotencyKey: randomUUID() },
  })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST',
    url: `${gBase}/checkout/confirm`,
    headers: alice.headers,
    payload: {
      expectedVersion: gVer,
      mode: 'pilot',
      idempotencyKey: randomUUID(),
      finalTotalCents: 6000,
      receiptReference: 'SECRET-GUEST-REF',
      merchant: 'Chair Co',
      purchasedOn: '2026-12-03',
    },
  })).statusCode).toBe(201);

  // 3) Finalized Internet receipt in group 1: $80 split equally ($40 each), Bob payer -> Alice owes Bob $40
  const rcptRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/receipt-expenses`,
    headers: bob.headers,
    payload: {
      merchant: 'Fiber Internet',
      purchasedOn: '2026-12-05',
      currency: 'USD',
      payerId: bob.id,
      participantIds: [alice.id, bob.id],
      items: [{ description: 'Monthly fiber plan', quantity: 1, unitCents: 8000, lineCents: 8000, discountCents: 0 }],
      discountCents: 0,
      taxCents: 0,
      feeCents: 0,
      tipCents: 0,
      totalCents: 8000,
    },
  });
  expect(rcptRes.statusCode, rcptRes.body).toBe(201);
  const rcptId = rcptRes.json().id as string;
  const rcptBase = `/api/receipt-expenses/${rcptId}`;
  const claimId = randomUUID();
  expect((await app.inject({
    method: 'POST',
    url: `${rcptBase}/claims`,
    headers: bob.headers,
    payload: { action: 'claim', expectedVersion: 1, claimId, lineIndex: 0, quantity: 1, shareWith: [alice.id] },
  })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST',
    url: `${rcptBase}/claims`,
    headers: alice.headers,
    payload: { action: 'accept', expectedVersion: 2, claimId },
  })).statusCode).toBe(200);
  const preview = await app.inject({ method: 'POST', url: `${rcptBase}/split-preview`, headers: bob.headers, payload: { expectedVersion: 3 } });
  expect(preview.statusCode).toBe(200);
  const splitKey = preview.json().splitKey as string;
  // Unconfirmed receipt must NOT yet appear in net balances!
  const beforeConfirm = (await app.inject({ url: endpoint, headers: alice.headers })).json<NetBalancesResponse>();
  expect(beforeConfirm.bilateralSuggestions).toHaveLength(0);

  expect((await app.inject({ method: 'POST', url: `${rcptBase}/confirm`, headers: bob.headers, payload: { expectedVersion: 3, splitKey, acceptPayerRole: true } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: `${rcptBase}/confirm`, headers: alice.headers, payload: { expectedVersion: 3, splitKey, acceptPayerRole: false } })).statusCode).toBe(200);

  // 4) Unrelated proposal in group 2 (must NEVER bleed into group 1)
  const otherProp = await createApprovedProposal(otherGroupId, {
    item: 'Other Group Couch',
    totalCents: 20000,
    buyer: bob,
    participants: [alice, bob],
  });
  expect((await app.inject({
    method: 'POST',
    url: `${otherProp.base}/checkout/open`,
    headers: bob.headers,
    payload: { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID() },
  })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST',
    url: `${otherProp.base}/checkout/confirm`,
    headers: bob.headers,
    payload: { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID(), finalTotalCents: 20000, receiptReference: 'OTHER-REF', merchant: 'Sofa Store', purchasedOn: '2026-12-06' },
  })).statusCode).toBe(201);

  // 5) Demo-offer pilot proposal in group 1 (defense-in-depth: even if a purchase_record exists, exclude from reported mode)
  const demoProp = await createApprovedProposal(groupId, {
    item: 'Demo Espresso',
    totalCents: 12000,
    buyer: bob,
    participants: [alice, bob],
    productUrl: 'https://northstar.example/espresso',
  });
  const demoV3 = await pool.query<{ id: string }>(
    'SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = 3',
    [demoProp.id],
  );
  await pool.query(
    `INSERT INTO "purchase_record" (
       id, "proposalId", "versionId", mode, "buyerId", "idempotencyKey", "requestHash",
       "approvedTotalCents", "finalTotalCents", currency, "merchantUrl", "receiptReference",
       "isSimulated", "verifiedFunds", "recordedBy", "purchasedOn"
     )
     VALUES ($1, $2, $3, 'pilot', $4, $5, $6, 12000, 12000, 'USD', 'https://northstar.example/espresso', 'DEMO-REF', false, false, $4, '2026-12-07')`,
    [randomUUID(), demoProp.id, demoV3.rows[0].id, bob.id, randomUUID(), 'demo-hash-113'],
  );
  await pool.query('UPDATE "proposal" SET status = $2, mode = $3 WHERE id = $1', [demoProp.id, 'PURCHASE_REPORTED', 'pilot']);

  // 6) Sandbox-funded proposal in group 1 (must appear ONLY in mode=sandbox)
  const sbxProp = await createApprovedProposal(groupId, {
    item: 'Sandbox Toaster',
    totalCents: 5000,
    buyer: bob,
    participants: [alice, bob],
  });
  expect((await app.inject({ method: 'POST', url: `${sbxProp.base}/funding/start`, headers: bob.headers, payload: { expectedVersion: 3, idempotencyKey: randomUUID() } })).statusCode).toBe(201);
  expect((await app.inject({ method: 'POST', url: `${sbxProp.base}/funding/contributions`, headers: alice.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: randomUUID() } })).statusCode).toBe(201);
  expect((await app.inject({ method: 'POST', url: `${sbxProp.base}/checkout/open`, headers: bob.headers, payload: { expectedVersion: 3, mode: 'sandbox', idempotencyKey: randomUUID() } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: `${sbxProp.base}/checkout/confirm`, headers: bob.headers, payload: { expectedVersion: 3, mode: 'sandbox', idempotencyKey: randomUUID(), finalTotalCents: 5000, receiptReference: 'SBX-REF' } })).statusCode).toBe(201);

  // 7) Pending approved proposal (must stay separate in pendingCommitments)
  await createApprovedProposal(groupId, {
    item: 'Pending Blender',
    totalCents: 7000,
    buyer: alice,
    participants: [alice, bob],
  });

  // Verify reported mode bilateral suggestion & isolation
  const reportedRes = await app.inject({ url: endpoint, headers: alice.headers });
  expect(reportedRes.statusCode).toBe(200);
  const rawBody = reportedRes.body;
  const reported = reportedRes.json<NetBalancesResponse>();

  // Zero PII / notes / references / handles / product URLs / guest tokens leaked!
  for (const forbidden of [
    alice.email,
    bob.email,
    'SECRET-REQUIREMENT',
    'SECRET-RECEIPT-REF',
    'SECRET-GUEST-REF',
    'secret-merchant.example',
    'HIDDEN-GUEST-PERSON',
    gInviteToken,
    'Other Group Couch',
    'Demo Espresso',
    'Sandbox Toaster',
  ]) {
    expect(rawBody).not.toContain(forbidden);
  }

  expect(reported.totals).toEqual({
    grossOwedCents: 54000,
    grossReceivableCents: 54000,
    netSumCents: 0,
    selfReportedPendingCents: 0,
    disputedCents: 0,
  });
  expect(reported.guestObligations).toMatchObject({ count: 1, confirmedRemainingCents: 3000 });
  expect(reported.pendingCommitments).toEqual({ count: 1, totalCents: 7000 });
  expect(reported.bilateralSuggestions).toHaveLength(1);
  const initialSuggestion = reported.bilateralSuggestions[0];
  expect(initialSuggestion).toMatchObject({
    suggestionOnly: true,
    offsetCents: 4000,
    netFromUserId: bob.id,
    netToUserId: alice.id,
    netAmountCents: 46000,
  });

  // Verify sandbox mode is strictly isolated
  const sandboxRes = await app.inject({ url: `${endpoint}?mode=sandbox`, headers: alice.headers });
  expect(sandboxRes.statusCode).toBe(200);
  const sandbox = sandboxRes.json<NetBalancesResponse>();
  expect(sandbox.isSimulated).toBe(true);
  expect(sandbox.obligations).toHaveLength(1);
  expect(sandbox.obligations[0]).toMatchObject({ title: 'Sandbox Toaster', owedCents: 2500, confirmedRemainingCents: 2500 });
  expect(sandbox.bilateralSuggestions).toEqual([]);

  // Bob reports $100 on rent -> self-reported pending separates cleanly and fingerprint changes
  const rentSettlement = (await app.inject({ url: `${rent.base}/settlement`, headers: alice.headers })).json();
  const bobPid = (rentSettlement.obligations as { participantId: string; userId: string }[]).find(o => o.userId === bob.id)!.participantId;

  expect((await app.inject({
    method: 'POST',
    url: `${rent.base}/settlement/report`,
    headers: bob.headers,
    payload: { expectedVersion: 3, amountCents: 10000, method: 'venmo', note: 'SECRET-BOB-NOTE', reference: 'SECRET-BOB-REF', idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);

  const afterReportRes = await app.inject({ url: endpoint, headers: alice.headers });
  expect(afterReportRes.body).not.toContain('SECRET-BOB-NOTE');
  expect(afterReportRes.body).not.toContain('SECRET-BOB-REF');
  const afterReport = afterReportRes.json<NetBalancesResponse>();
  expect(afterReport.totals.selfReportedPendingCents).toBe(10000);
  expect(afterReport.bilateralSuggestions[0].snapshotFingerprint).not.toBe(initialSuggestion.snapshotFingerprint);
  expect(afterReport.bilateralSuggestions[0].netAmountCents).toBe(36000);

  // Alice confirms $100 -> confirmedRemainingCents drops from $500 to $400 and fingerprint changes again
  expect((await app.inject({
    method: 'POST',
    url: `${rent.base}/settlement/confirm`,
    headers: alice.headers,
    payload: { expectedVersion: 3, payerParticipantId: bobPid, confirmedAmountCents: 10000, idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);
  const afterConfirm = (await app.inject({ url: endpoint, headers: alice.headers })).json<NetBalancesResponse>();
  expect(afterConfirm.totals.selfReportedPendingCents).toBe(0);
  expect(afterConfirm.totals.grossOwedCents).toBe(44000);
  expect(afterConfirm.bilateralSuggestions[0].snapshotFingerprint).not.toBe(afterReport.bilateralSuggestions[0].snapshotFingerprint);

  // Alice refunds $50 -> confirmedRemainingCents reopens to $450 and fingerprint changes again
  expect((await app.inject({
    method: 'POST',
    url: `${rent.base}/settlement/refund`,
    headers: alice.headers,
    payload: { expectedVersion: 3, payerParticipantId: bobPid, amountCents: 5000, note: 'SECRET-REFUND-NOTE', idempotencyKey: randomUUID() },
  })).statusCode).toBe(201);
  const afterRefund = (await app.inject({ url: endpoint, headers: alice.headers })).json<NetBalancesResponse>();
  expect(afterRefund.totals.grossOwedCents).toBe(49000);
  expect(afterRefund.bilateralSuggestions[0].netAmountCents).toBe(41000);
  expect(afterRefund.bilateralSuggestions[0].snapshotFingerprint).not.toBe(afterConfirm.bilateralSuggestions[0].snapshotFingerprint);

  // Archive group: existing members can still read net balances!
  const archiveRes = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/archive`, headers: alice.headers });
  expect(archiveRes.statusCode, archiveRes.body).toBe(200);
  const archivedView = await app.inject({ url: endpoint, headers: bob.headers });
  expect(archivedView.statusCode).toBe(200);
  expect(archivedView.json<NetBalancesResponse>().archivedAt).not.toBeNull();
  expect(archivedView.json<NetBalancesResponse>().bilateralSuggestions[0].netAmountCents).toBe(41000);
}, 20_000);
