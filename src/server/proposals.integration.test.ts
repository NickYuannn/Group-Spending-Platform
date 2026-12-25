import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { catalogProvider, DiscoveryService } from './discovery.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for proposal integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }), baseURL, pool);
const users: string[] = [];

async function signup(index: number) {
  const email = `proposal-${randomUUID()}@example.test`;
  const response = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', remoteAddress: `192.0.2.${index + 100}`, headers: { origin: baseURL }, payload: { email, name: `Person ${index}`, password: 'correct-horse-battery-staple' } });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  users.push(id);
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='));
  if (!cookie) throw new Error('Missing session cookie');
  return { id, cookie: cookie.split(';')[0] };
}

describe('purchase proposals', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    if (users.length) {
      await pool.query('DELETE FROM "proposal" WHERE "createdBy" = ANY($1::text[])', [users]);
      await pool.query('DELETE FROM "transaction_participant" WHERE "userId" = ANY($1::text[]) OR "createdBy" = ANY($1::text[])', [users]);
      await pool.query('DELETE FROM "group" WHERE "ownerId" = ANY($1::text[])', [users]);
      await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [users]);
    }
    await app.close(); await pool.end();
  });
  it('requires version-specific unanimous approval and handles decisions and racing revisions', async () => {
    const [owner, member, outsider] = await Promise.all([5, 6, 7].map(signup));
    const headers = { cookie: owner.cookie, origin: baseURL };
    const memberHeaders = { cookie: member.cookie, origin: baseURL };
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers, payload: { name: 'Negotiation' } });
    const groupId = group.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
    const draft = { item: 'Item', budgetCents: 100, requirements: '', productUrl: 'https://merchant.example/item', totalCents: 100, participantIds: [owner.id, member.id], allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 50 }, { userId: member.id, amountCents: 50 }] } };
    const created = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/proposals`, headers, payload: draft });
    const url = `/api/proposals/${created.json().id}`;
    expect((await app.inject({ method: 'POST', url: `${url}/submit`, headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers, payload: { expectedVersion: 2 } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: memberHeaders, payload: { expectedVersion: 2, type: 'counteroffer', amountCents: 25 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: { cookie: outsider.cookie }, payload: { expectedVersion: 2, type: 'decline' } })).statusCode).toBe(404);
    const revision = { ...draft, expectedVersion: 2, buyerId: owner.id, allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 75 }, { userId: member.id, amountCents: 25 }] } };
    expect((await app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: { ...revision, buyerId: outsider.id } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: { ...revision, allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 50 }, { userId: member.id, amountCents: 25 }] } } })).statusCode).toBe(400);
    const revise = () => app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: revision });
    expect((await Promise.all([revise(), revise()])).map(r => r.statusCode).sort()).toEqual([200, 409]);
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers, payload: { expectedVersion: 2 } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: memberHeaders, payload: { expectedVersion: 3 } })).json().status).toBe('NEGOTIATING');
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers, payload: { expectedVersion: 3 } })).json().status).toBe('APPROVED');
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: memberHeaders, payload: { expectedVersion: 3, type: 'decline' } })).json().status).toBe('NEGOTIATING');
    const detail = (await app.inject({ method: 'GET', url, headers })).json();
    expect(detail.versions[1].responses).toEqual([{ userId: member.id, type: 'counteroffer', amountCents: 25 }]);
    expect(detail.versions[2]).toMatchObject({ buyerId: owner.id, approvals: [{ userId: owner.id }], responses: [{ userId: member.id, type: 'decline', amountCents: null }] });
    const next = { ...revision, expectedVersion: 3 };
    expect((await app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: next })).statusCode).toBe(200);
    const approvals = await Promise.all([headers, memberHeaders].map(h => app.inject({ method: 'POST', url: `${url}/approve`, headers: h, payload: { expectedVersion: 4 } })));
    expect(approvals.map(r => r.statusCode)).toEqual([200, 200]);
    const final = (await app.inject({ method: 'GET', url, headers })).json();
    expect(final.proposal.status).toBe('APPROVED');
    expect(final.versions[3].approvals).toHaveLength(2);
  });
  it('enforces membership, persists immutable revisions and rejects concurrent stale edits', async () => {
    const [owner, member, outsider] = await Promise.all([0, 1, 2].map(signup));
    const headers = { cookie: owner.cookie, origin: baseURL };
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers, payload: { name: 'Proposal group' } });
    const groupId = group.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
    const draft = { item: 'Microwave', budgetCents: 12000, requirements: 'Compact', productUrl: null, totalCents: null, participantIds: [owner.id, member.id] };
    const createUrl = `/api/groups/${groupId}/proposals`;
    expect((await app.inject({ method: 'POST', url: createUrl, payload: draft })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: createUrl, headers: { cookie: outsider.cookie }, payload: draft })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: createUrl, headers: { cookie: owner.cookie, origin: 'https://attacker.invalid' }, payload: draft })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: createUrl, headers, payload: { ...draft, participantIds: [outsider.id] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: createUrl, headers, payload: { ...draft, budgetCents: -1 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: createUrl, headers, payload: { ...draft, productUrl: 'javascript:alert(1)' } })).statusCode).toBe(400);
    const created = await app.inject({ method: 'POST', url: createUrl, headers, payload: draft });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const proposalUrl = `/api/proposals/${id}`;
    expect((await app.inject({ method: 'GET', url: proposalUrl, headers: { cookie: outsider.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: createUrl, headers: { cookie: outsider.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `${proposalUrl}/submit`, headers, payload: { expectedVersion: 1 } })).statusCode).toBe(400);
    const edit = (item: string) => app.inject({ method: 'PUT', url: `${proposalUrl}/draft`, headers, payload: { ...draft, item, expectedVersion: 1 } });
    const edits = await Promise.all([edit('Option A'), edit('Option B')]);
    expect(edits.map(result => result.statusCode).sort()).toEqual([200, 409]);
    const before = await app.inject({ method: 'GET', url: proposalUrl, headers: { cookie: member.cookie } });
    expect(before.json().versions).toHaveLength(2);
    expect(before.json().versions[0]).toMatchObject({ version: 1, item: 'Microwave', budgetCents: 12000, totalCents: null, currency: 'USD' });
    const revised = { ...draft, item: 'Selected microwave', productUrl: 'https://merchant.example/item', totalCents: 10000, expectedVersion: 2 };
    expect((await app.inject({ method: 'PUT', url: `${proposalUrl}/draft`, headers, payload: revised })).statusCode).toBe(200);
    const submit = () => app.inject({ method: 'POST', url: `${proposalUrl}/submit`, headers, payload: { expectedVersion: 3 } });
    expect((await Promise.all([submit(), submit()])).map(result => result.statusCode).sort()).toEqual([200, 409]);
    expect((await app.inject({ method: 'PUT', url: `${proposalUrl}/draft`, headers, payload: { ...revised, expectedVersion: 4 } })).statusCode).toBe(409);
    const detail = await app.inject({ method: 'GET', url: proposalUrl, headers: { cookie: member.cookie } });
    expect(detail.json().proposal).toMatchObject({ status: 'NEGOTIATING', currentVersion: 4 });
    expect(detail.json().versions).toHaveLength(4);
    expect(detail.json().versions[2]).toMatchObject({ version: 3, item: 'Selected microwave', totalCents: 10000 });
    expect(detail.json().versions[3]).toMatchObject({ version: 4, item: 'Selected microwave', totalCents: 10000 });
    expect(detail.json().versions[3].participantIds.sort()).toEqual([owner.id, member.id].sort());
    expect(detail.json().versions[3].allocation).toMatchObject({ mode: 'equal', shares: expect.arrayContaining([
      { userId: owner.id, amountCents: 5000 }, { userId: member.id, amountCents: 5000 },
    ]) });
    expect((await app.inject({ method: 'GET', url: createUrl, headers })).json().proposals).toMatchObject([
      { id, currentVersion: 4, yourShareCents: 5000, isSimulated: false },
    ]);
  });
  it('validates, versions and preserves custom shares through submission', async () => {
    const [owner, member] = await Promise.all([3, 4].map(signup));
    const headers = { cookie: owner.cookie, origin: baseURL };
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers, payload: { name: 'Split group' } });
    const groupId = group.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
    const shares = [{ userId: member.id, amountCents: 99 }, { userId: owner.id, amountCents: 1 }];
    const draft = { item: 'Item', budgetCents: 200, requirements: '', productUrl: 'https://merchant.example/item', totalCents: 100, participantIds: [owner.id, member.id], allocation: { mode: 'custom', shares } };
    const createUrl = `/api/groups/${groupId}/proposals`;
    for (const badShares of [shares.slice(0, 1), [{ userId: owner.id, amountCents: -1 }, { userId: member.id, amountCents: 101 }], [{ userId: owner.id, amountCents: 0 }, { userId: member.id, amountCents: 99 }]]) {
      expect((await app.inject({ method: 'POST', url: createUrl, headers, payload: { ...draft, allocation: { mode: 'custom', shares: badShares } } })).statusCode).toBe(400);
    }
    const created = await app.inject({ method: 'POST', url: createUrl, headers, payload: draft });
    expect(created.statusCode).toBe(201);
    const url = `/api/proposals/${created.json().id}`;
    const listFor = async (cookie: string) => (
      await app.inject({ url: createUrl, headers: { cookie } })
    ).json().proposals;
    expect(await listFor(owner.cookie)).toMatchObject([{ currentVersion: 1, yourShareCents: 1 }]);
    expect(await listFor(member.cookie)).toMatchObject([{ currentVersion: 1, yourShareCents: 99 }]);
    const equal = { ...draft, totalCents: 101, allocation: { mode: 'equal' }, expectedVersion: 1 };
    expect((await app.inject({ method: 'PUT', url: `${url}/draft`, headers, payload: equal })).statusCode).toBe(200);
    const invalidEdit = { ...draft, totalCents: 101, expectedVersion: 2 };
    expect((await app.inject({ method: 'PUT', url: `${url}/draft`, headers, payload: invalidEdit })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `${url}/draft`, headers, payload: { ...draft, expectedVersion: 2 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/submit`, headers, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
    const detail = (await app.inject({ method: 'GET', url, headers })).json();
    expect(detail.versions).toHaveLength(4);
    for (const index of [0, 2, 3]) expect(detail.versions[index].allocation).toEqual({ mode: 'custom', shares: expect.arrayContaining(shares) });
    expect(detail.versions[1].allocation.mode).toBe('equal');
    expect(detail.versions[1].allocation.shares.map((share: { amountCents: number }) => share.amountCents)).toEqual([51, 50]);
  });
  it('persists server-verified catalog and manual offer snapshots, isolates proposals, and avoids orphan rows on stale revisions', async () => {
    const catalog = {
      sourceName: 'Test-only catalog',
      permission: { basis: 'owned', reference: 'Integration test fixture' },
      offers: [{
        id: 'offer-microwave',
        title: 'Fixture Microwave',
        merchant: 'Example Store',
        url: 'https://retailer.example/microwave',
        sourceUrl: 'https://retailer.example/catalog',
        observedAt: '2026-12-01T12:00:00.000Z',
        priceCents: 8900,
        currency: 'USD' as const,
        shipping: { status: 'known' as const, cents: 500 },
        tax: { status: 'unknown' as const },
      }],
    };
    const discoveryApp = buildApp(createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }), baseURL, pool, new DiscoveryService(catalogProvider(catalog)));
    await discoveryApp.ready();
    try {
      const [owner, member, outsider] = await Promise.all([8, 9, 10].map(signup));
      const headers = { cookie: owner.cookie, origin: baseURL };
      const group = await discoveryApp.inject({ method: 'POST', url: '/api/groups', headers, payload: { name: 'Discovery group' } });
      const groupId = group.json().id as string;
      await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
      const createUrl = `/api/groups/${groupId}/proposals`;
      const baseDraft = { item: 'Fixture Microwave', budgetCents: 12000, requirements: '', productUrl: 'https://spoofed.example/wrong', totalCents: 10000, participantIds: [owner.id, member.id] };

      // Outsider cannot probe catalog offer IDs
      expect((await discoveryApp.inject({ method: 'POST', url: createUrl, headers: { cookie: outsider.cookie, origin: baseURL }, payload: { ...baseDraft, offer: { source: 'catalog', offerId: 'offer-microwave' } } })).statusCode).toBe(404);
      // Missing catalog offer fails cleanly
      expect((await discoveryApp.inject({ method: 'POST', url: createUrl, headers, payload: { ...baseDraft, offer: { source: 'catalog', offerId: 'does-not-exist' } } })).statusCode).toBe(400);
      // Spoofed provenance/verified fields rejected
      expect((await discoveryApp.inject({ method: 'POST', url: createUrl, headers, payload: { ...baseDraft, offer: { source: 'manual', provenance: { kind: 'catalog', verified: true }, offer: { title: 'Spoof', merchant: 'Store', url: 'https://retailer.example/item', priceCents: 100, currency: 'USD', shipping: { status: 'unknown' }, tax: { status: 'unknown' } } } } })).statusCode).toBe(400);

      // Attach catalog offer; server enforces canonical URL and unknown tax stays null
      const created = await discoveryApp.inject({ method: 'POST', url: createUrl, headers, payload: { ...baseDraft, offer: { source: 'catalog', offerId: 'offer-microwave' } } });
      expect(created.statusCode).toBe(201);
      const proposalId = created.json().id as string;
      const proposalUrl = `/api/proposals/${proposalId}`;

      // Submit preserves the attached offer snapshot
      expect((await discoveryApp.inject({ method: 'POST', url: `${proposalUrl}/submit`, headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
      const afterSubmit = (await discoveryApp.inject({ method: 'GET', url: proposalUrl, headers })).json();
      expect(afterSubmit.versions[0].productUrl).toBe('https://retailer.example/microwave');
      expect(afterSubmit.versions[1].offer).toMatchObject({
        externalId: 'offer-microwave',
        priceCents: 8900,
        shipping: { status: 'known', cents: 500 },
        tax: { status: 'unknown' },
        provenance: { kind: 'catalog', sourceName: 'Test-only catalog', sourceUrl: 'https://retailer.example/catalog', verified: false },
      });
      const catalogOfferDbId = afterSubmit.versions[1].offer.id as string;

      // Cross-proposal existing offer reference is rejected
      const other = await discoveryApp.inject({ method: 'POST', url: createUrl, headers, payload: { ...baseDraft, offer: { source: 'existing', id: catalogOfferDbId } } });
      expect(other.statusCode).toBe(400);

      // Revise with manual offer (forces manual provenance & verified: false)
      const manualOffer = { title: 'Manual Microwave', merchant: 'Local Shop', url: 'https://local.example/m', priceCents: 9500, currency: 'USD', shipping: { status: 'known', cents: 0 }, tax: { status: 'unknown' } };
      const revision = {
        ...baseDraft,
        item: 'Manual Microwave',
        expectedVersion: 2,
        buyerId: owner.id,
        allocation: { mode: 'equal' },
        offer: { source: 'manual', offer: manualOffer },
      };
      const revised = await discoveryApp.inject({ method: 'PUT', url: `${proposalUrl}/revision`, headers, payload: revision });
      expect(revised.statusCode).toBe(200);

      // Stale concurrent revision with a new manual offer returns 409 and leaves no orphan product_offer row
      const stale = await discoveryApp.inject({ method: 'PUT', url: `${proposalUrl}/revision`, headers, payload: revision });
      expect(stale.statusCode).toBe(409);
      const countResult = await pool.query('SELECT count(*)::int AS count FROM "product_offer" WHERE "proposalId" = $1', [proposalId]);
      expect(countResult.rows[0].count).toBe(2);

      // Version history retains original catalog offer alongside revised manual offer
      const detail = (await discoveryApp.inject({ method: 'GET', url: proposalUrl, headers })).json();
      expect(detail.versions[1].offer.provenance.kind).toBe('catalog');
      expect(detail.versions[2].productUrl).toBe('https://local.example/m');
      expect(detail.versions[2].offer).toMatchObject({
        title: 'Manual Microwave',
        priceCents: 9500,
        shipping: { status: 'known', cents: 0 },
        tax: { status: 'unknown' },
        provenance: { kind: 'manual', sourceName: 'User-entered estimate', sourceUrl: 'https://local.example/m', verified: false },
      });

      // DB check constraint rejects unknown fee with non-null cents or verified=true
      await expect(pool.query(
        `INSERT INTO "product_offer" (id, "proposalId", title, merchant, url, "priceCents", currency, "shippingStatus", "shippingCents", "taxStatus", "taxCents", "observedAt", "retrievedAt", "provenanceKind", "sourceName", "sourceUrl", verified, "createdBy")
         VALUES ($1,$2,'Bad','M','https://x.example',100,'USD','unknown',0,'unknown',NULL,NOW(),NOW(),'manual','S','https://x.example',false,$3)`,
        [randomUUID(), proposalId, owner.id],
      )).rejects.toThrow();
      await expect(pool.query(
        `INSERT INTO "product_offer" (id, "proposalId", title, merchant, url, "priceCents", currency, "shippingStatus", "shippingCents", "taxStatus", "taxCents", "observedAt", "retrievedAt", "provenanceKind", "sourceName", "sourceUrl", verified, "createdBy")
         VALUES ($1,$2,'Bad','M','https://x.example',100,'USD','unknown',NULL,'unknown',NULL,NOW(),NOW(),'manual','S','https://x.example',true,$3)`,
        [randomUUID(), proposalId, owner.id],
      )).rejects.toThrow();
    } finally {
      await discoveryApp.close();
    }
  });
  it('lets group owner accept a counteroffer into an unallocated version, blocks approval until claimed, and enforces permissions', async () => {
    const [owner, member, outsider] = await Promise.all([11, 12, 13].map(signup));
    const ownerHeaders = { cookie: owner.cookie, origin: baseURL };
    const memberHeaders = { cookie: member.cookie, origin: baseURL };
    const outsiderHeaders = { cookie: outsider.cookie, origin: baseURL };
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers: ownerHeaders, payload: { name: 'Counteroffer group' } });
    const groupId = group.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
    const draft = {
      item: 'Toaster',
      budgetCents: 12000,
      requirements: '',
      productUrl: 'https://merchant.example/toaster',
      totalCents: 10000,
      participantIds: [owner.id, member.id],
    };
    const created = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/proposals`, headers: ownerHeaders, payload: draft });
    const url = `/api/proposals/${created.json().id}`;
    await app.inject({ method: 'POST', url: `${url}/submit`, headers: ownerHeaders, payload: { expectedVersion: 1 } });
    await app.inject({ method: 'PUT', url: `${url}/revision`, headers: ownerHeaders, payload: { ...draft, expectedVersion: 2, buyerId: owner.id, allocation: { mode: 'equal' } } });

    // Owner approves v3, then member counteroffers $30 (leaving $20 unallocated if accepted)
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: ownerHeaders, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: memberHeaders, payload: { expectedVersion: 3, type: 'counteroffer', amountCents: 3000 } })).statusCode).toBe(200);

    // Non-owner gets 403, outsider gets 404
    expect((await app.inject({ method: 'POST', url: `${url}/accept-counteroffer`, headers: memberHeaders, payload: { expectedVersion: 3, userId: member.id } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${url}/accept-counteroffer`, headers: outsiderHeaders, payload: { expectedVersion: 3, userId: member.id } })).statusCode).toBe(404);

    // Owner accepts counteroffer -> v4 with $20 unallocated, approvals reset, status NEGOTIATING
    const accepted = await app.inject({ method: 'POST', url: `${url}/accept-counteroffer`, headers: ownerHeaders, payload: { expectedVersion: 3, userId: member.id } });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ version: 4, status: 'NEGOTIATING', unallocatedCents: 2000 });

    // Stale accept-counteroffer fails 409
    expect((await app.inject({ method: 'POST', url: `${url}/accept-counteroffer`, headers: ownerHeaders, payload: { expectedVersion: 3, userId: member.id } })).statusCode).toBe(409);

    // Approval strictly blocked while unallocatedCents > 0
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: ownerHeaders, payload: { expectedVersion: 4 } })).statusCode).toBe(409);
    const detailV4 = (await app.inject({ method: 'GET', url, headers: ownerHeaders })).json();
    expect(detailV4.proposal.groupOwnerId).toBe(owner.id);
    expect(detailV4.versions[3].unallocatedCents).toBe(2000);
    expect(detailV4.versions[3].approvals).toEqual([]);

    // Outsider cannot claim; over-claim fails 409; partial claim $8 leaves $12; final claim $12 closes gap
    expect((await app.inject({ method: 'POST', url: `${url}/claim`, headers: outsiderHeaders, payload: { expectedVersion: 4, amountCents: 800 } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `${url}/claim`, headers: ownerHeaders, payload: { expectedVersion: 4, amountCents: 2500 } })).statusCode).toBe(409);
    const claim1 = await app.inject({ method: 'POST', url: `${url}/claim`, headers: ownerHeaders, payload: { expectedVersion: 4, amountCents: 800 } });
    expect(claim1.statusCode).toBe(200);
    expect(claim1.json()).toMatchObject({ version: 5, status: 'NEGOTIATING', unallocatedCents: 1200 });
    const claim2 = await app.inject({ method: 'POST', url: `${url}/claim`, headers: ownerHeaders, payload: { expectedVersion: 5, amountCents: 1200 } });
    expect(claim2.statusCode).toBe(200);
    expect(claim2.json()).toMatchObject({ version: 6, status: 'NEGOTIATING', unallocatedCents: 0 });

    // Counteroffer exceeding remaining total returns 409 (owner is at $70, member tries $40 -> $110 > $100)
    await app.inject({ method: 'POST', url: `${url}/respond`, headers: memberHeaders, payload: { expectedVersion: 6, type: 'counteroffer', amountCents: 4000 } });
    expect((await app.inject({ method: 'POST', url: `${url}/accept-counteroffer`, headers: ownerHeaders, payload: { expectedVersion: 6, userId: member.id } })).statusCode).toBe(409);

    // Once unallocated is $0, unanimous approval succeeds
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: ownerHeaders, payload: { expectedVersion: 6 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: memberHeaders, payload: { expectedVersion: 6 } })).statusCode).toBe(200);
    const approved = (await app.inject({ method: 'GET', url, headers: ownerHeaders })).json();
    expect(approved.proposal.status).toBe('APPROVED');
  });
});
