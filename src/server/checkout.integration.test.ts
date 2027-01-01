import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { OfferSelection } from '../shared/discovery.js';
import { createAuth } from './auth.js';
import { buildSyntheticCatalog } from './syntheticCatalog.js';
import { catalogProvider, DiscoveryService } from './discovery.js';
import { expectTruncateRejectedAsAppendOnly } from './testPoolHelpers.js';

const demoCatalog = buildSyntheticCatalog().catalog;

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for checkout integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(
  createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }),
  baseURL,
  pool,
  new DiscoveryService(catalogProvider(demoCatalog)),
);

async function signup(index: number) {
  const email = `checkout-${randomUUID()}@example.test`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `203.0.113.${(index % 200) + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `BuyerTest ${index}`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='))?.split(';')[0];
  if (!cookie) throw new Error('Missing session cookie');
  return { id, cookie, headers: { cookie, origin: baseURL } };
}

async function createApprovedProposal(seed: number, totalCents = 10000, buyerShare = 3000, offer?: OfferSelection, productUrl: string | null = 'https://merchant.example/microwave') {  const buyer = await signup(seed * 10 + 1);
  const member = await signup(seed * 10 + 2);
  const outsider = await signup(seed * 10 + 3);
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: buyer.headers, payload: { name: 'Checkout Group' } });
  const groupId = groupRes.json().id as string;
  await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  const draft = {
    item: 'Microwave',
    budgetCents: totalCents + 2000,
    requirements: '',
    productUrl,
    ...(offer ? { offer } : {}),
    totalCents,
    participantIds: [buyer.id, member.id],
    allocation: {
      mode: 'custom',
      shares: [
        { userId: buyer.id, amountCents: buyerShare },
        { userId: member.id, amountCents: totalCents - buyerShare },
      ],
    },
  };
  const created = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/proposals`, headers: buyer.headers, payload: draft });
  const proposalId = created.json().id as string;
  const base = `/api/proposals/${proposalId}`;
  expect((await app.inject({ method: 'POST', url: `${base}/submit`, headers: buyer.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'PUT', url: `${base}/revision`, headers: buyer.headers, payload: { ...draft, expectedVersion: 2, buyerId: buyer.id } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: `${base}/approve`, headers: buyer.headers, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: `${base}/approve`, headers: member.headers, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
  return { proposalId, base, groupId, buyer, member, outsider };
}

describe('manual merchant checkout and purchase confirmation (#13)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('keeps purchase evidence and activity scoped to split participants', async () => {
    const f = await createApprovedProposal(19, 10000, 3000, { source: 'manual', offer: {
      title: 'Microwave', merchant: 'Estimate merchant', url: 'https://merchant.example/microwave', priceCents: 9800,
      currency: 'USD', shipping: { status: 'unknown' }, tax: { status: 'known', cents: 200 },
    } });
    const evidence = `${f.base}/purchase-evidence`;
    const activity = `${f.base}/purchase-activity`;
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
    const upload = (headers = f.buyer.headers, image = pngBase64) =>
      app.inject({ method: 'PUT', url: evidence, headers, payload: { redacted: true, pngBase64: image } });
    expect((await upload()).statusCode).toBe(404);
    expect((await app.inject({ url: activity })).statusCode).toBe(401);
    expect((await app.inject({ url: activity, headers: f.outsider.headers })).statusCode).toBe(404);
    await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [f.groupId, f.outsider.id]);
    expect((await app.inject({ url: activity, headers: f.outsider.headers })).statusCode).toBe(404);
    await expect(pool.query('DELETE FROM proposal WHERE id = $1', [f.proposalId]))
      .rejects.toMatchObject({ code: '23503' });
    const open = await app.inject({ method: 'POST', url: f.base + '/checkout/open',
      headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: randomUUID() } });
    expect(open.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: f.base + '/checkout/confirm', headers: f.buyer.headers,
      payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 10000, purchasedOn: '0000-01-01',
        receiptReference: 'test reference', idempotencyKey: randomUUID() } })).statusCode).toBe(400);
    const confirm = await app.inject({ method: 'POST', url: f.base + '/checkout/confirm', headers: f.buyer.headers,
      payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 10000, merchant: 'Appliances Example', purchasedOn: '2026-12-28',
        receiptReference: 'private reference', note: 'private note', idempotencyKey: randomUUID() } });
    expect(confirm.statusCode).toBe(201);
    expect(confirm.json().purchaseSummary).toMatchObject({ totalCents: 10000, ownShareCents: 3000,
      merchant: 'Appliances Example', purchasedOn: '2026-12-28', contributionsCents: 7000, hasAttachment: false,
      offerEstimate: { priceCents: 9800, shippingCents: null, taxCents: 200 } });
    const history = await app.inject({ url: activity, headers: f.member.headers });
    expect(history.statusCode).toBe(200);
    expect(history.headers['cache-control']).toBe('no-store');
    expect(history.body).not.toMatch(/private reference|private note/);
    const events = history.json().entries;
    expect(events.map((entry: { action: string }) => entry.action)).toEqual([
      'checkout.purchase_reported', 'checkout.opened', 'proposal.approval_status',
      'decision.approve', 'decision.approve', 'proposal.revised', 'proposal.submitted',
    ]);
    expect(events[0]).toMatchObject({ previousStatus: 'CHECKOUT_OPENED', nextStatus: 'PURCHASE_REPORTED' });
    expect(events[1]).toMatchObject({ previousStatus: 'APPROVED', nextStatus: 'CHECKOUT_OPENED' });
    expect(events[3]).toMatchObject({ byViewer: true, actorRole: 'participant', version: 3 });
    expect(events[2]).toMatchObject({ previousStatus: 'NEGOTIATING', nextStatus: 'APPROVED' });
    await expect(pool.query('DELETE FROM purchase_activity WHERE "proposalId" = $1', [f.proposalId]))
      .rejects.toThrow(/append-only/i);
    expect((await upload({ ...f.buyer.headers, origin: 'https://untrusted.example' })).statusCode).toBe(403);
    expect((await upload(f.member.headers)).statusCode).toBe(403);
    expect((await upload(f.outsider.headers)).statusCode).toBe(404);
    expect((await upload(f.buyer.headers, 'aGVsbG8=')).statusCode).toBe(400);
    expect((await upload(f.buyer.headers, 'A'.repeat(1_420_000))).statusCode).toBe(413);
    expect((await upload()).statusCode).toBe(200);
    expect((await app.inject({ url: evidence, headers: f.outsider.headers })).statusCode).toBe(404);
    const download = await app.inject({ url: evidence, headers: f.member.headers });
    expect(download.statusCode).toBe(200);
    expect(download.headers).toMatchObject({
      'cache-control': 'private, no-store', 'content-disposition': 'attachment; filename="purchase-evidence.png"',
      'x-content-type-options': 'nosniff',
    });
    const observed = await app.inject({ url: f.base + '/checkout', headers: f.member.headers });
    expect(observed.json().purchaseSummary).toMatchObject({ ownShareCents: 7000, hasAttachment: true });
    await pool.query('UPDATE purchase_attachment SET "expiresAt" = clock_timestamp() WHERE "purchaseRecordId" = $1',
      [confirm.json().purchaseRecord.id]);
    expect((await app.inject({ url: evidence, headers: f.member.headers })).statusCode).toBe(404);
    expect((await upload()).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: evidence, headers: f.buyer.headers })).statusCode).toBe(200);
    expect((await app.inject({ url: evidence, headers: f.member.headers })).statusCode).toBe(404);
  });

  it('attributes automatic expiry to the system when a participant refreshes funding', async () => {
    const f = await createApprovedProposal(18);
    expect((await app.inject({ method: 'POST', url: f.base + '/funding/start', headers: f.buyer.headers,
      payload: { expectedVersion: 3, idempotencyKey: randomUUID() } })).statusCode).toBe(201);
    await pool.query('UPDATE proposal SET "fundingExpiresAt" = clock_timestamp() WHERE id = $1', [f.proposalId]);
    expect((await app.inject({ url: f.base + '/funding', headers: f.member.headers })).statusCode).toBe(200);
    const history = await app.inject({ url: f.base + '/purchase-activity', headers: f.member.headers });
    expect(history.json().entries[0]).toMatchObject({ action: 'funding.expired', actorRole: 'system', byViewer: false,
      previousStatus: 'AWAITING_FUNDING', nextStatus: 'EXPIRED' });
  });

  it('rejects pilot checkout for a saved demo offer and permits simulated checkout', async () => {
    const f = await createApprovedProposal(8, 10000, 3000, { source: 'catalog', offerId: demoCatalog.offers[0].id });
    const read = () => app.inject({ url: f.base + '/checkout', headers: f.buyer.headers });
    const open = (mode: 'pilot' | 'sandbox') => app.inject({
      method: 'POST', url: f.base + '/checkout/open', headers: f.buyer.headers,
      payload: { mode, expectedVersion: 3, idempotencyKey: randomUUID() },
    });
    expect((await read()).json()).toMatchObject({ canOpenPilot: false, merchantUrl: null });
    expect((await open('pilot')).statusCode).toBe(409);
    expect((await read()).json()).toMatchObject({ status: 'APPROVED', mode: null });
    expect((await app.inject({ method: 'POST', url: f.base + '/funding/start', headers: f.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: randomUUID() } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: f.base + '/funding/contributions', headers: f.member.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: randomUUID() } })).statusCode).toBe(201);
    const sandbox = await open('sandbox');
    expect(sandbox.statusCode).toBe(200);
    expect(sandbox.json()).toMatchObject({ mode: 'sandbox', isSimulated: true, merchantUrl: null });
  });

  it('still blocks pilot checkout when the synthetic URL is entered manually', async () => {
    const { title, merchant, url, priceCents, currency, shipping, tax } = demoCatalog.offers[0];
    const manual: OfferSelection = { source: 'manual', offer: { title, merchant, url, priceCents, currency, shipping, tax } };
    for (const [index, selection] of [manual, undefined].entries()) {
      const f = await createApprovedProposal(9 + index, 10000, 3000, selection, url);
      const open = await app.inject({
        method: 'POST', url: f.base + '/checkout/open', headers: f.buyer.headers,
        payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: randomUUID() },
      });
      expect(open.statusCode).toBe(409);
      expect(open.json().error).toMatch(/only eligible for simulated checkout/);
      await pool.query(`UPDATE "proposal" SET mode = 'pilot', status = 'CHECKOUT_OPENED',
        "checkoutOpenedAt" = clock_timestamp() WHERE id = $1`, [f.proposalId]);
      const confirmation = await app.inject({
        method: 'POST', url: f.base + '/checkout/confirm', headers: f.buyer.headers,
        payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'LEGACY-DEMO', idempotencyKey: randomUUID() },
      });
      expect(confirmation.statusCode).toBe(409);
      expect(confirmation.json().error).toMatch(/only eligible for simulated checkout/);
      expect((await pool.query('SELECT id FROM "purchase_record" WHERE "proposalId" = $1', [f.proposalId])).rows).toEqual([]);
    }
  });

  it('keeps sandbox and pilot modes separated, enforces buyer role, gates price changes, and records idempotent immutable purchase records', async () => {
    const f = await createApprovedProposal(1, 10000, 3000);

    // Unauthenticated & outsider blocked
    expect((await app.inject({ method: 'GET', url: `${f.base}/checkout` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `${f.base}/checkout`, headers: f.outsider.headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/open`, headers: { cookie: f.buyer.cookie, origin: 'https://evil.invalid' }, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: `evil-${randomUUID()}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/open`, headers: f.member.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: `nonbuy-${randomUUID()}` } })).statusCode).toBe(403);

    // Cannot open sandbox checkout directly from APPROVED without simulated funding
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/open`, headers: f.buyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, idempotencyKey: `sbxbad-${randomUUID()}` } })).statusCode).toBe(409);

    // Open pilot checkout -> never claims verifiedFunds
    const openKey = `open-p-${randomUUID()}`;
    const opened = await app.inject({ method: 'POST', url: `${f.base}/checkout/open`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: openKey } });
    expect(opened.statusCode).toBe(200);
    expect(opened.headers['cache-control']).toBe('no-store');
    expect(opened.json()).toMatchObject({
      mode: 'pilot',
      status: 'CHECKOUT_OPENED',
      isSimulated: false,
      verifiedFunds: false,
    });
    expect(opened.json().warning).toMatch(/NOT verified or guaranteed/i);

    // Cannot confirm pilot checkout in sandbox mode
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/confirm`, headers: f.buyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'RCP-1', idempotencyKey: `cross-${randomUUID()}` } })).statusCode).toBe(409);

    // Cannot start sandbox funding once pilot checkout is open
    expect((await app.inject({ method: 'POST', url: `${f.base}/funding/start`, headers: f.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `fsbx-${randomUUID()}` } })).statusCode).toBe(409);

    // Price increase rejected with code: price_changed
    const higher = await app.inject({ method: 'POST', url: `${f.base}/checkout/confirm`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 11200, receiptReference: 'RCP-HI', idempotencyKey: `hi-${randomUUID()}` } });
    expect(higher.statusCode).toBe(409);
    expect(higher.json()).toMatchObject({ code: 'price_changed', approvedTotalCents: 10000, finalTotalCents: 11200, deltaCents: 1200, direction: 'higher' });

    // Price decrease also requires renewed agreement
    const lower = await app.inject({ method: 'POST', url: `${f.base}/checkout/confirm`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 9500, receiptReference: 'RCP-LO', idempotencyKey: `lo-${randomUUID()}` } });
    expect(lower.statusCode).toBe(409);
    expect(lower.json()).toMatchObject({ code: 'price_changed', deltaCents: -500, direction: 'lower' });

    // Second /checkout/open with a different key is rejected (never overwrites checkoutOpenedAt)
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/open`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: `open-dup-${randomUUID()}` } })).statusCode).toBe(409);
    // Exact replay of /checkout/open returns 200
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/open`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: openKey } })).statusCode).toBe(200);

    // Pilot audit event is stored with environment='pilot', isSimulated=false (never misclassified as sandbox)
    const pilotAudit = await pool.query('SELECT environment, "isSimulated" FROM "audit_event" WHERE "proposalId" = $1 AND action = \'checkout.opened\'', [f.proposalId]);
    expect(pilotAudit.rows[0]).toEqual({ environment: 'pilot', isSimulated: false });

    // Confirm exact approved total -> PURCHASE_REPORTED with verifiedFunds: false
    const confirmKey = `conf-p-${randomUUID()}`;
    const confirmed = await app.inject({ method: 'POST', url: `${f.base}/checkout/confirm`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'ORD-9876', idempotencyKey: confirmKey } });
    expect(confirmed.statusCode).toBe(201);
    expect(confirmed.json()).toMatchObject({
      mode: 'pilot',
      status: 'PURCHASE_REPORTED',
      isSimulated: false,
      verifiedFunds: false,
      purchaseRecord: {
        mode: 'pilot',
        finalTotalCents: 10000,
        receiptReference: 'ORD-9876',
        isSimulated: false,
        verifiedFunds: false,
      },
    });

    // Idempotent replay -> 200; mismatched payload -> 409
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/confirm`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'ORD-9876', idempotencyKey: confirmKey } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${f.base}/checkout/confirm`, headers: f.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'ORD-DIFF', idempotencyKey: confirmKey } })).statusCode).toBe(409);

    // DB constraints reject verifiedFunds=true on pilot, mismatched prices, settlement/analytics/affiliate invariants, and append-only mutations
    const recId = confirmed.json().purchaseRecord.id as string;
    const versionRow = await pool.query('SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = 3', [f.proposalId]);
    const vId = versionRow.rows[0].id as string;
    await expect(pool.query('UPDATE "purchase_record" SET "receiptReference" = \'MUTATED\' WHERE id = $1', [recId])).rejects.toThrow(/append-only/i);
    await expect(pool.query('DELETE FROM "purchase_record" WHERE id = $1', [recId])).rejects.toThrow(/append-only/i);
    await expectTruncateRejectedAsAppendOnly(pool, 'purchase_record');
    await expect(pool.query(
      `INSERT INTO "purchase_record" (id, "proposalId", "versionId", mode, "buyerId", "idempotencyKey", "requestHash", "approvedTotalCents", "finalTotalCents", currency, "merchantUrl", "receiptReference", "isSimulated", "verifiedFunds", "recordedBy")
       VALUES ($1, $2, $3, 'pilot', $4, $5, 'h', 10000, 10000, 'USD', 'https://merchant.example/x', 'R', false, true, $4)`,
      [randomUUID(), f.proposalId, vId, f.buyer.id, `badflag-${randomUUID()}`],
    )).rejects.toThrow();
    await expect(pool.query(
      `INSERT INTO "purchase_record" (id, "proposalId", "versionId", mode, "buyerId", "idempotencyKey", "requestHash", "approvedTotalCents", "finalTotalCents", currency, "merchantUrl", "receiptReference", "isSimulated", "verifiedFunds", "recordedBy")
       VALUES ($1, $2, $3, 'pilot', $4, $5, 'h', 10000, 10001, 'USD', 'https://merchant.example/x', 'R', false, false, $4)`,
      [randomUUID(), f.proposalId, vId, f.buyer.id, `badprice-${randomUUID()}`],
    )).rejects.toThrow();
    await expect(pool.query(
      `INSERT INTO "settlement" (id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "idempotencyKey", "requestHash", "amountCents", currency, status, "isSimulated", verified, "createdBy")
       VALUES ($1, $2, $3, $4, 'pilot', $5, $6, 'h', 1000, 'USD', 'self_reported_unverified', false, true, $5)`,
      [randomUUID(), f.proposalId, vId, recId, f.buyer.id, `badset-${randomUUID()}`],
    )).rejects.toThrow();
    await expect(pool.query(
      `INSERT INTO "analytics_event" (id, "eventKey", "eventName", mode, "isSimulated")
       VALUES ($1, $2, 'purchase_reported', 'sandbox', false)`,
      [randomUUID(), `badan-${randomUUID()}`],
    )).rejects.toThrow();
    await expect(pool.query(
      `INSERT INTO "affiliate_link_event" (id, "eventKind", merchant, "isAffiliate", "destinationUrl", "commissionCents", currency, "idempotencyKey")
       VALUES ($1, 'click', 'Store', true, 'https://store.example/x', 100, 'USD', $2)`,
      [randomUUID(), `badaff-${randomUUID()}`],
    )).rejects.toThrow();
    await expect(pool.query(
      `INSERT INTO "audit_event" (id, "proposalId", "actorId", action, environment, "isSimulated")
       VALUES ($1, $2, $3, 'bad.flag', 'pilot', true)`,
      [randomUUID(), f.proposalId, f.buyer.id],
    )).rejects.toThrow();
  }, 15_000);

  it('reopens pilot checkout for renewed approval on price change, and runs sandbox checkout from READY_FOR_CHECKOUT', async () => {
    // Pilot price-change reopen resets approvals on new version
    const p = await createApprovedProposal(2, 10000, 3000);
    expect((await app.inject({ method: 'POST', url: `${p.base}/checkout/open`, headers: p.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: `op2-${randomUUID()}` } })).statusCode).toBe(200);
    // Non-buyer cannot reopen; same total rejected with 400; idempotent replay returns 200
    expect((await app.inject({ method: 'POST', url: `${p.base}/checkout/reopen-price-change`, headers: p.member.headers, payload: { expectedVersion: 3, newTotalCents: 11000, idempotencyKey: `rpnb-${randomUUID()}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${p.base}/checkout/reopen-price-change`, headers: p.buyer.headers, payload: { expectedVersion: 3, newTotalCents: 10000, idempotencyKey: `rpsame-${randomUUID()}` } })).statusCode).toBe(400);
    const reopenKey = `rp2-${randomUUID()}`;
    const reopened = await app.inject({ method: 'POST', url: `${p.base}/checkout/reopen-price-change`, headers: p.buyer.headers, payload: { expectedVersion: 3, newTotalCents: 11000, reason: 'Tax increased', idempotencyKey: reopenKey } });
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json()).toMatchObject({ version: 4, status: 'NEGOTIATING', totalCents: 11000, allocationMode: 'equal' });
    // Exact replay returns 200 with allocationMode; mismatched payload with same key returns 409
    const replayed = await app.inject({ method: 'POST', url: `${p.base}/checkout/reopen-price-change`, headers: p.buyer.headers, payload: { expectedVersion: 3, newTotalCents: 11000, reason: 'Tax increased', idempotencyKey: reopenKey } });
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json()).toMatchObject({ version: 4, status: 'NEGOTIATING', totalCents: 11000, allocationMode: 'equal', replayed: true });
    expect((await app.inject({ method: 'POST', url: `${p.base}/checkout/reopen-price-change`, headers: p.buyer.headers, payload: { expectedVersion: 3, newTotalCents: 12000, reason: 'Tax increased', idempotencyKey: reopenKey } })).statusCode).toBe(409);
    const detail = (await app.inject({ method: 'GET', url: p.base, headers: p.buyer.headers })).json();
    expect(detail.versions[3].approvals).toHaveLength(0);

    // Sandbox checkout flow from READY_FOR_CHECKOUT
    const s = await createApprovedProposal(3, 10000, 3000);
    expect((await app.inject({ method: 'POST', url: `${s.base}/funding/start`, headers: s.buyer.headers, payload: { expectedVersion: 3, idempotencyKey: `st3-${randomUUID()}` } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `${s.base}/funding/contributions`, headers: s.member.headers, payload: { expectedVersion: 3, outcome: 'succeeded', idempotencyKey: `dp3-${randomUUID()}` } })).statusCode).toBe(201);
    // Pilot checkout blocked when sandbox funding is active
    expect((await app.inject({ method: 'POST', url: `${s.base}/checkout/open`, headers: s.buyer.headers, payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: `blk3-${randomUUID()}` } })).statusCode).toBe(409);
    // Reopen-price-change blocked in sandbox until refunded
    const sReopen = await app.inject({ method: 'POST', url: `${s.base}/checkout/reopen-price-change`, headers: s.buyer.headers, payload: { expectedVersion: 3, newTotalCents: 11000, idempotencyKey: `srp3-${randomUUID()}` } });
    expect(sReopen.statusCode).toBe(409);
    expect(sReopen.json().code).toBe('refund_required_for_revision');

    const sOpen = await app.inject({ method: 'POST', url: `${s.base}/checkout/open`, headers: s.buyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, idempotencyKey: `so3-${randomUUID()}` } });
    expect(sOpen.statusCode).toBe(200);
    expect(sOpen.json()).toMatchObject({ mode: 'sandbox', isSimulated: true, verifiedFunds: true });

    const sConf = await app.inject({ method: 'POST', url: `${s.base}/checkout/confirm`, headers: s.buyer.headers, payload: { mode: 'sandbox', expectedVersion: 3, finalTotalCents: 10000, receiptReference: 'SIM-ORD-1', idempotencyKey: `sc3-${randomUUID()}` } });
    expect(sConf.statusCode).toBe(201);
    expect(sConf.json()).toMatchObject({ mode: 'sandbox', status: 'PURCHASE_RECORDED', isSimulated: true, verifiedFunds: true });
  }, 15_000);

  it('requires confirmation of the changed booking total and creates a separate reviewed offer', async () => {
    const url = 'https://booking.example/stays/cabin';
    const booking = await createApprovedProposal(12, 10000, 3000, {
      source: 'manual', bookingTotalConfirmed: true,
      offer: { title: 'Cabin', merchant: 'Fixture inn', url, priceCents: 10000, currency: 'USD', shipping: { status: 'unknown' }, tax: { status: 'unknown' } },
    }, url);
    const open = await app.inject({
      method: 'POST', url: booking.base + '/checkout/open', headers: booking.buyer.headers,
      payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: randomUUID() },
    });
    expect(open.statusCode).toBe(200);
    expect(open.json().isBooking).toBe(true);

    const changed = { expectedVersion: 3, newTotalCents: 11001, idempotencyKey: randomUUID() };
    const reopen = (payload: object) => app.inject({
      method: 'POST', url: booking.base + '/checkout/reopen-price-change', headers: booking.buyer.headers, payload,
    });
    expect((await reopen(changed)).statusCode).toBe(400);
    const confirmed = { ...changed, bookingTotalConfirmed: true };
    expect((await reopen(confirmed)).json()).toMatchObject({ version: 4, status: 'NEGOTIATING', totalCents: 11001 });
    expect((await reopen(confirmed)).json()).toMatchObject({ version: 4, replayed: true });
    expect((await reopen(changed)).statusCode).toBe(409);

    const versions = (await app.inject({ url: booking.base, headers: booking.buyer.headers })).json().versions;
    expect(versions[2].offer.priceCents).toBe(10000);
    expect(versions[3].offer.id).not.toBe(versions[2].offer.id);
    expect(versions[3]).toMatchObject({ totalCents: 11001, offer: { priceCents: 11001, provenance: { sourceUrl: url, verified: false } }, approvals: [] });
    expect(versions[3].allocation.shares.map((share: { amountCents: number }) => share.amountCents).sort()).toEqual([5500, 5501]);
  });

  it('supports linkless proposals (e.g. Uber rides) through submit, revise, approve, pilot checkout, and confirmation', async () => {
    const ride = await createApprovedProposal(13, 4800, 2400, undefined, null);
    const summaryRes = await app.inject({ method: 'GET', url: `${ride.base}/checkout`, headers: ride.buyer.headers });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.json()).toMatchObject({
      merchantUrl: null,
      affiliateLink: null,
      canOpenPilot: true,
      canOpenSandbox: false,
    });

    const open = await app.inject({
      method: 'POST', url: `${ride.base}/checkout/open`, headers: ride.buyer.headers,
      payload: { mode: 'pilot', expectedVersion: 3, idempotencyKey: `uber-open-${randomUUID()}` },
    });
    expect(open.statusCode).toBe(200);
    expect(open.json()).toMatchObject({ status: 'CHECKOUT_OPENED', mode: 'pilot', merchantUrl: null, affiliateLink: null });

    const confirm = await app.inject({
      method: 'POST', url: `${ride.base}/checkout/confirm`, headers: ride.buyer.headers,
      payload: { mode: 'pilot', expectedVersion: 3, finalTotalCents: 4800, receiptReference: 'UBER-987', idempotencyKey: `uber-conf-${randomUUID()}` },
    });
    expect(confirm.statusCode).toBe(201);
    expect(confirm.json()).toMatchObject({
      status: 'PURCHASE_REPORTED',
      mode: 'pilot',
      merchantUrl: null,
      purchaseRecord: { merchantUrl: null, receiptReference: 'UBER-987' },
      purchaseSummary: { merchant: 'Manual purchase', totalCents: 4800 },
    });
  });
});
