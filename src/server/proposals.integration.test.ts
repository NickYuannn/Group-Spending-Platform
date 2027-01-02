import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { catalogProvider, DiscoveryService } from './discovery.js';
import { LinkImportService } from './linkImport.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for proposal integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const secret = 'test-only-secret-123456789012345678901234567890';
const links = new LinkImportService([
  { host: 'booking.example', pathPrefix: '/stays/', kind: 'booking', merchant: 'Fixture inn', permissionReference: 'Local test fixture' },
], secret, async () => [{ address: '93.184.215.14', family: 4 }],
async () => '<title>Fixture stay</title><meta property="product:price:amount" content="35"><meta property="product:price:currency" content="USD">');
const app = buildApp(createAuth(pool, { baseURL, secret }), baseURL, pool, new DiscoveryService(undefined, undefined, undefined, links));

async function signup(index: number) {
  const email = `proposal-${randomUUID()}@example.test`;
  const response = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', remoteAddress: `192.0.2.${index + 100}`, headers: { origin: baseURL }, payload: { email, name: `Person ${index}`, password: 'correct-horse-battery-staple' } });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='));
  if (!cookie) throw new Error('Missing session cookie');
  return { id, cookie: cookie.split(';')[0] };
}

describe('purchase proposals', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    // Submitted proposals have append-only activity. The disposable DB owns fixture cleanup.
    await app.close();
    await pool.end();
  });
  it('requires an authenticated same-origin import and preserves booking provenance with the confirmed proposal terms', async () => {
    const owner = await signup(41);
    const headers = { cookie: owner.cookie, origin: baseURL };
    const productUrl = 'https://booking.example/stays/cabin';
    const importRequest = { method: 'POST' as const, url: '/api/discovery/import', payload: { url: productUrl } };
    expect((await app.inject(importRequest)).statusCode).toBe(401);
    expect((await app.inject({ ...importRequest, headers: { ...headers, origin: 'https://other.example' } })).statusCode).toBe(403);
    const imported = await app.inject({ ...importRequest, headers });
    expect(imported.statusCode).toBe(200);
    expect(imported.headers['cache-control']).toBe('no-store');
    const { observation, proof } = imported.json();
    expect(observation).toMatchObject({ sourceUrl: productUrl, kind: 'booking', warnings: ['unknown_fees', 'booking_total'] });
    expect(observation).not.toHaveProperty('priceCents');

    const group = await app.inject({ method: 'POST', url: '/api/groups', headers, payload: { name: 'Group stay' } });
    const proposalUrl = `/api/groups/${group.json().id}/proposals`;
    const offer = {
      source: 'manual', importProof: proof,
      offer: { title: 'Our cabin', merchant: 'Fixture inn', url: productUrl, priceCents: 14001, currency: 'USD', shipping: { status: 'unknown' }, tax: { status: 'unknown' } },
    };
    const draft = { item: 'Our cabin', budgetCents: 15000, requirements: 'Two nights, 3 guests', productUrl, totalCents: 14001, participantIds: [owner.id], offer };
    expect((await app.inject({ method: 'POST', url: proposalUrl, headers, payload: draft })).statusCode).toBe(400);
    const saved = await app.inject({ method: 'POST', url: proposalUrl, headers, payload: { ...draft, offer: { ...offer, bookingTotalConfirmed: true } } });
    expect(saved.statusCode).toBe(201);
    const details = await app.inject({ method: 'GET', url: `/api/proposals/${saved.json().id}`, headers });
    const version = details.json().versions[0];
    expect(version).toMatchObject({
      totalCents: 14001, allocation: { shares: [{ userId: owner.id, amountCents: 14001 }] },
      offer: { priceCents: 14001, provenance: { sourceUrl: productUrl, verified: false } },
    });
    expect(new Date(version.offer.observedAt).toISOString()).toBe(observation.observedAt);
    const editUrl = `/api/proposals/${saved.json().id}/draft`;
    const changed = { ...draft, expectedVersion: 1, requirements: 'Three nights, 4 guests', totalCents: 14501 };
    const previousOffer = { source: 'existing', id: version.offer.id };
    const unconfirmed = { ...changed, offer: previousOffer };
    expect((await app.inject({ method: 'PUT', url: editUrl, headers, payload: unconfirmed })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: editUrl, headers, payload: { ...changed, offer: null } })).statusCode).toBe(400);
    const confirmed = {
      ...changed,
      offer: { source: 'manual', bookingTotalConfirmed: true, offer: { ...offer.offer, priceCents: 14501 } },
    };
    const edited = await app.inject({ method: 'PUT', url: editUrl, headers, payload: confirmed });
    expect(edited.statusCode).toBe(200);
    const submitted = await app.inject({ method: 'POST', url: `/api/proposals/${saved.json().id}/submit`, headers, payload: { expectedVersion: 2 } });
    expect(submitted.json().status).toBe('NEGOTIATING');
    const latest = (await app.inject({ method: 'GET', url: `/api/proposals/${saved.json().id}`, headers })).json().versions;
    expect(latest[0].offer.priceCents).toBe(14001);
    expect(latest[2]).toMatchObject({ requirements: changed.requirements, totalCents: 14501, offer: { priceCents: 14501, provenance: { sourceUrl: productUrl } } });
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
    expect((await app.inject({ method: 'GET', url, headers })).json().versions[0].buyerId).toBe(owner.id);
    expect((await app.inject({ method: 'POST', url: `${url}/submit`, headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url, headers })).json().versions[1].buyerId).toBe(owner.id);
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: memberHeaders, payload: { expectedVersion: 2, type: 'counteroffer', amountCents: 25 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: { cookie: outsider.cookie }, payload: { expectedVersion: 2, type: 'decline' } })).statusCode).toBe(404);
    const revision = { ...draft, expectedVersion: 2, buyerId: owner.id, allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 75 }, { userId: member.id, amountCents: 25 }] } };
    expect((await app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: { ...revision, buyerId: outsider.id } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `${url}/revision`, headers, payload: { ...revision, allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: -1 }, { userId: member.id, amountCents: 101 }] } } })).statusCode).toBe(400);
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
  it('adds a requester through a new immutable version and requires all participants to approve again', async () => {
    const [buyer, first, second, newcomer, outsider] = await Promise.all([11, 12, 13, 14, 15].map(signup));
    const headers = (cookie: string) => ({ cookie, origin: baseURL });
    const group = await app.inject({
      method: 'POST', url: '/api/groups', headers: headers(buyer.cookie), payload: { name: 'Join request group' },
    });
    expect(group.statusCode).toBe(201);
    const groupId = group.json().id as string;
    await pool.query(
      'INSERT INTO "membership" ("groupId", "userId") SELECT $1, unnest($2::text[])',
      [groupId, [first.id, second.id, newcomer.id]],
    );
    const draft = {
      item: 'Shared appliance', budgetCents: 12000, requirements: 'Compact',
      productUrl: 'https://merchant.example/item', totalCents: 12000,
      participantIds: [buyer.id, first.id, second.id], allocation: { mode: 'equal' },
    };
    const created = await app.inject({
      method: 'POST', url: '/api/groups/' + groupId + '/proposals', headers: headers(buyer.cookie), payload: draft,
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const url = '/api/proposals/' + id;
    const post = (path: string, cookie: string, payload: object) =>
      app.inject({ method: 'POST', url: url + '/' + path, headers: headers(cookie), payload });
    const read = async () => (await app.inject({ url, headers: headers(buyer.cookie) })).json();
    expect((await post('submit', buyer.cookie, { expectedVersion: 1 })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'PUT', url: url + '/revision', headers: headers(buyer.cookie),
      payload: { ...draft, expectedVersion: 2, buyerId: buyer.id },
    })).statusCode).toBe(200);
    for (const participant of [buyer, first, second]) {
      expect((await post('approve', participant.cookie, { expectedVersion: 3 })).statusCode).toBe(200);
    }
    expect((await post('join-requests', outsider.cookie, { expectedVersion: 3 })).statusCode).toBe(404);
    expect((await post('join-requests', buyer.cookie, { expectedVersion: 3 })).statusCode).toBe(409);
    const request = () => post('join-requests', newcomer.cookie, { expectedVersion: 3 });
    const original = await request();
    expect(original.statusCode).toBe(201);
    const originalId = original.json().id;
    const noticeUrl = '/api/groups/' + groupId + '/proposal-join-notifications';
    expect((await app.inject({ url: noticeUrl, headers: headers(buyer.cookie) })).json().notifications)
      .toMatchObject([{ proposalId: id, body: expect.stringContaining('Person 14') }]);
    expect((await app.inject({ url: noticeUrl, headers: headers(newcomer.cookie) })).json().notifications).toEqual([]);
    expect((await post('join-requests/' + originalId + '/withdraw', first.cookie, {})).statusCode).toBe(404);
    expect((await post('join-requests/' + originalId + '/withdraw', newcomer.cookie, {})).statusCode).toBe(200);
    const rejected = await request();
    expect(rejected.statusCode).toBe(201);
    expect((await post('join-requests/' + rejected.json().id + '/decision', buyer.cookie,
      { action: 'reject', expectedVersion: 3 })).statusCode).toBe(200);
    const unchanged = await read();
    expect(unchanged.proposal).toMatchObject({ id, currentVersion: 3, status: 'APPROVED' });
    expect(unchanged.versions[2].approvals).toHaveLength(3);
    const duplicates = await Promise.all([request(), request()]);
    expect(duplicates.map(result => result.statusCode).sort()).toEqual([200, 201]);
    const requestId = duplicates[0].json().id;
    expect(duplicates[1].json().id).toBe(requestId);
    expect((await read()).proposal).toMatchObject({ id, currentVersion: 3, status: 'APPROVED' });
    expect((await read()).joinRequests).toMatchObject([{ id: requestId, requesterUserId: newcomer.id, status: 'pending' }]);
    const decision = 'join-requests/' + requestId + '/decision';
    expect((await post(decision, newcomer.cookie, { action: 'accept', expectedVersion: 3 })).statusCode).toBe(403);
    const accept = (cookie: string) => post(decision, cookie, { action: 'accept', expectedVersion: 3 });
    const [buyerDecision, firstDecision, approval] = await Promise.all([
      accept(buyer.cookie), accept(first.cookie), post('approve', second.cookie, { expectedVersion: 3 }),
    ]);
    expect([buyerDecision.statusCode, firstDecision.statusCode].sort()).toEqual([200, 409]);
    expect([200, 409]).toContain(approval.statusCode);
    const detail = await read();
    expect(detail.proposal).toMatchObject({ id, currentVersion: 4, status: 'NEGOTIATING' });
    expect(detail.versions).toHaveLength(4);
    expect(detail.versions[2]).toMatchObject({
      approvals: expect.arrayContaining(draft.participantIds.map(userId => ({ userId }))),
      allocation: { mode: 'equal', shares: expect.arrayContaining(draft.participantIds.map(userId => ({ userId, amountCents: 4000 }))) },
    });
    expect(detail.versions[3]).toMatchObject({
      item: draft.item, requirements: draft.requirements, buyerId: buyer.id, totalCents: 12000, approvals: [],
      allocation: { mode: 'equal', shares: expect.arrayContaining(
        [...draft.participantIds, newcomer.id].map(userId => ({ userId, amountCents: 3000 })),
      ) },
    });
    for (const participant of [buyer, first, second]) {
      expect((await post('approve', participant.cookie, { expectedVersion: 4 })).json().status).toBe('NEGOTIATING');
    }
    expect((await post('approve', newcomer.cookie, { expectedVersion: 4 })).json().status).toBe('APPROVED');
  });

  it('requires exact custom shares, rejects stale consent and serializes join acceptance against funding', async () => {
    const [buyer, member, newcomer, later] = await Promise.all([16, 17, 18, 19].map(signup));
    const headers = (cookie: string) => ({ cookie, origin: baseURL });
    const group = await app.inject({
      method: 'POST', url: '/api/groups', headers: headers(buyer.cookie), payload: { name: 'Custom join requests' },
    });
    expect(group.statusCode).toBe(201);
    const groupId = group.json().id as string;
    await pool.query(
      'INSERT INTO "membership" ("groupId", "userId") SELECT $1, unnest($2::text[])',
      [groupId, [member.id, newcomer.id, later.id]],
    );
    const draft = {
      item: 'Shared kettle', budgetCents: 12001, requirements: '',
      productUrl: 'https://merchant.example/kettle', totalCents: 12001,
      participantIds: [buyer.id, member.id],
      allocation: { mode: 'custom', shares: [{ userId: buyer.id, amountCents: 6001 }, { userId: member.id, amountCents: 6000 }] },
    };
    const created = await app.inject({
      method: 'POST', url: '/api/groups/' + groupId + '/proposals', headers: headers(buyer.cookie), payload: draft,
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const url = '/api/proposals/' + id;
    const post = (path: string, cookie: string, payload: object) =>
      app.inject({ method: 'POST', url: url + '/' + path, headers: headers(cookie), payload });
    const revise = (expectedVersion: number) => app.inject({
      method: 'PUT', url: url + '/revision', headers: headers(buyer.cookie),
      payload: { ...draft, expectedVersion, buyerId: buyer.id },
    });
    expect((await post('join-requests', newcomer.cookie, { expectedVersion: 1 })).statusCode).toBe(409);
    expect((await post('submit', buyer.cookie, { expectedVersion: 1 })).statusCode).toBe(200);
    expect((await revise(2)).statusCode).toBe(200);
    const stale = await post('join-requests', newcomer.cookie, { expectedVersion: 3 });
    expect(stale.statusCode).toBe(201);
    expect((await revise(3)).statusCode).toBe(200);
    expect((await post('join-requests/' + stale.json().id + '/decision', buyer.cookie,
      { action: 'accept', expectedVersion: 4 })).statusCode).toBe(409);
    const requested = await post('join-requests', newcomer.cookie, { expectedVersion: 4 });
    expect(requested.statusCode).toBe(201);
    const path = 'join-requests/' + requested.json().id + '/decision';
    const valid = draft.participantIds.concat(newcomer.id).map((participantKey, index) => ({
      participantKey, amountCents: index === 0 ? 4001 : 4000,
    }));
    for (const badShares of [undefined, valid.slice(0, 2), [valid[0], valid[1], valid[1]]]) {
      expect((await post(path, buyer.cookie, { action: 'accept', expectedVersion: 4, customShares: badShares })).statusCode).toBe(400);
    }
    expect((await post(path, buyer.cookie, { action: 'accept', expectedVersion: 4, customShares: valid })).statusCode).toBe(200);
    const detail = (await app.inject({ url, headers: headers(buyer.cookie) })).json();
    expect(detail.versions[4].allocation).toMatchObject({ mode: 'custom', shares: expect.arrayContaining(
      valid.map(share => ({ userId: share.participantKey, amountCents: share.amountCents })),
    ) });
    for (const participant of [buyer, member, newcomer]) {
      expect((await post('approve', participant.cookie, { expectedVersion: 5 })).statusCode).toBe(200);
    }
    const laterRequest = await post('join-requests', later.cookie, { expectedVersion: 5 });
    expect(laterRequest.statusCode).toBe(201);
    const laterPath = 'join-requests/' + laterRequest.json().id + '/decision';
    const laterShares = [buyer.id, member.id, newcomer.id, later.id].map((participantKey, index) => ({
      participantKey, amountCents: index === 0 ? 3001 : 3000,
    }));
    const [accept, start] = await Promise.all([
      post(laterPath, buyer.cookie, { action: 'accept', expectedVersion: 5, customShares: laterShares }),
      post('funding/start', buyer.cookie, { expectedVersion: 5, idempotencyKey: randomUUID() }),
    ]);
    if (accept.statusCode === 200) {
      expect(start.statusCode).toBe(409);
    } else {
      expect(accept.statusCode).toBe(409);
      expect([200, 201]).toContain(start.statusCode);
      expect((await post(laterPath, buyer.cookie, { action: 'accept', expectedVersion: 5, customShares: laterShares })).statusCode).toBe(409);
    }
    await pool.query('UPDATE "proposal" SET status = $2 WHERE id = $1', [id, 'CANCELLED']);
    const versionAfterRace = accept.statusCode === 200 ? 6 : 5;
    const closed = await post('join-requests', later.cookie, { expectedVersion: versionAfterRace });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().error).toContain('not open');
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
    for (const badShares of [shares.slice(0, 1), [{ userId: owner.id, amountCents: -1 }, { userId: member.id, amountCents: 101 }], [{ userId: owner.id, amountCents: 50 }, { userId: owner.id, amountCents: 50 }]]) {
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
    const invalidEdit = { ...draft, totalCents: 101, participantIds: [owner.id], expectedVersion: 2 };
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

    // Counteroffer exceeding remaining total is rejected at submission (400) (owner is at $70, member tries $40 -> $110 > $100)
    const rejectedCounter = await app.inject({ method: 'POST', url: `${url}/respond`, headers: memberHeaders, payload: { expectedVersion: 6, type: 'counteroffer', amountCents: 4000 } });
    expect(rejectedCounter.statusCode).toBe(400);
    expect(rejectedCounter.json()).toEqual({ error: 'Counteroffer cannot exceed $30.00 with the other current shares.' });
    // Defense-in-depth: accept-counteroffer still returns 409 if a stored decision exceeds remaining total.
    const v6 = await pool.query<{ id: string }>('SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = 6', [created.json().id]);
    const memberPid = await pool.query<{ participantId: string }>('SELECT "participantId" FROM "proposal_participant" WHERE "versionId" = $1 AND "userId" = $2', [v6.rows[0].id, member.id]);
    await pool.query(
      'INSERT INTO "proposal_decision" ("versionId", "participantId", "userId", type, "amountCents") VALUES ($1, $2, $3, \'counteroffer\', 4000) ON CONFLICT ("versionId", "userId") DO UPDATE SET type = \'counteroffer\', "amountCents" = 4000',
      [v6.rows[0].id, memberPid.rows[0].participantId, member.id],
    );
    expect((await app.inject({ method: 'POST', url: `${url}/accept-counteroffer`, headers: ownerHeaders, payload: { expectedVersion: 6, userId: member.id } })).statusCode).toBe(409);

    // Once unallocated is $0, unanimous approval succeeds
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: ownerHeaders, payload: { expectedVersion: 6 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: memberHeaders, payload: { expectedVersion: 6 } })).statusCode).toBe(200);
    const approved = (await app.inject({ method: 'GET', url, headers: ownerHeaders })).json();
    expect(approved.proposal.status).toBe('APPROVED');
  });

  it('allows under- and over-allocated custom proposals during negotiation while blocking approval, checkout, and balance leakage (#159)', async () => {
    const [owner, member] = await Promise.all([20, 21].map(signup));
    const ownerHeaders = { cookie: owner.cookie, origin: baseURL };
    const memberHeaders = { cookie: member.cookie, origin: baseURL };
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers: ownerHeaders, payload: { name: 'Incomplete splits' } });
    const groupId = group.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);

    const base = {
      item: 'Camp stove',
      budgetCents: 25000,
      requirements: '2-burner',
      productUrl: 'https://merchant.example/stove',
      totalCents: 20000,
      participantIds: [owner.id, member.id],
    };

    // Create $200 custom draft with $180 allocated ($20 remaining)
    const created = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: ownerHeaders,
      payload: {
        ...base,
        allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 10000 }, { userId: member.id, amountCents: 8000 }] },
      },
    });
    expect(created.statusCode).toBe(201);
    const proposalId = created.json().id as string;
    const url = `/api/proposals/${proposalId}`;

    // Edit draft -> still incomplete, then submit -> NEGOTIATING (no 500)
    const edited = await app.inject({
      method: 'PUT',
      url: `${url}/draft`,
      headers: ownerHeaders,
      payload: {
        ...base,
        expectedVersion: 1,
        allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 10000 }, { userId: member.id, amountCents: 8000 }] },
      },
    });
    expect(edited.statusCode).toBe(200);
    const submitted = await app.inject({ method: 'POST', url: `${url}/submit`, headers: ownerHeaders, payload: { expectedVersion: 2 } });
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json()).toMatchObject({ version: 3, status: 'NEGOTIATING' });

    // Revise to $180 allocated with buyer set -> still blocked from approval and net balances
    const revUnder = await app.inject({
      method: 'PUT',
      url: `${url}/revision`,
      headers: ownerHeaders,
      payload: {
        ...base,
        expectedVersion: 3,
        buyerId: owner.id,
        allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 10000 }, { userId: member.id, amountCents: 8000 }] },
      },
    });
    expect(revUnder.statusCode).toBe(200);
    const detailUnder = (await app.inject({ method: 'GET', url, headers: ownerHeaders })).json();
    expect(detailUnder.versions[3].unallocatedCents).toBe(2000);
    const approveUnder = await app.inject({ method: 'POST', url: `${url}/approve`, headers: ownerHeaders, payload: { expectedVersion: 4 } });
    expect(approveUnder.statusCode).toBe(409);
    expect(approveUnder.json().error).toMatch(/remaining unallocated/i);
    const checkoutUnder = await app.inject({
      method: 'POST',
      url: `${url}/checkout/open`,
      headers: ownerHeaders,
      payload: { mode: 'pilot', expectedVersion: 4, idempotencyKey: `co-under-${randomUUID()}` },
    });
    expect(checkoutUnder.statusCode).toBe(409);

    // Revise to $210 allocated ($10 overallocated) -> allowed in negotiation, blocked from approval & balances
    const revOver = await app.inject({
      method: 'PUT',
      url: `${url}/revision`,
      headers: ownerHeaders,
      payload: {
        ...base,
        expectedVersion: 4,
        buyerId: owner.id,
        allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 11000 }, { userId: member.id, amountCents: 10000 }] },
      },
    });
    expect(revOver.statusCode).toBe(200);
    const detailOver = (await app.inject({ method: 'GET', url, headers: ownerHeaders })).json();
    expect(detailOver.versions[4].unallocatedCents).toBe(-1000);
    const approveOver = await app.inject({ method: 'POST', url: `${url}/approve`, headers: ownerHeaders, payload: { expectedVersion: 5 } });
    expect(approveOver.statusCode).toBe(409);
    expect(approveOver.json().error).toMatch(/overallocated/i);

    // Counteroffer still works while overallocated, and proposal does not leak into net balances
    expect((await app.inject({ method: 'POST', url: `${url}/respond`, headers: memberHeaders, payload: { expectedVersion: 5, type: 'counteroffer', amountCents: 9000 } })).statusCode).toBe(200);
    const balances = await app.inject({ method: 'GET', url: `/api/groups/${groupId}/net-balances`, headers: ownerHeaders });
    expect(balances.statusCode).toBe(200);
    expect(balances.json().obligations).toEqual([]);

    // Revise to exact $200 -> unanimous approval locks to APPROVED, then checkout opens cleanly
    const revExact = await app.inject({
      method: 'PUT',
      url: `${url}/revision`,
      headers: ownerHeaders,
      payload: {
        ...base,
        expectedVersion: 5,
        buyerId: owner.id,
        allocation: { mode: 'custom', shares: [{ userId: owner.id, amountCents: 11000 }, { userId: member.id, amountCents: 9000 }] },
      },
    });
    expect(revExact.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: ownerHeaders, payload: { expectedVersion: 6 } })).json().status).toBe('NEGOTIATING');
    expect((await app.inject({ method: 'POST', url: `${url}/approve`, headers: memberHeaders, payload: { expectedVersion: 6 } })).json().status).toBe('APPROVED');
    expect((await app.inject({
      method: 'POST',
      url: `${url}/checkout/open`,
      headers: ownerHeaders,
      payload: { mode: 'pilot', expectedVersion: 6, idempotencyKey: `co-exact-${randomUUID()}` },
    })).statusCode).toBe(200);

    // Verify large custom suggestions summing past INT4_MAX do not overflow GET /api/proposals/:id
    const hugeDraft = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: ownerHeaders,
      payload: {
        ...base,
        totalCents: 20000,
        allocation: {
          mode: 'custom',
          shares: [{ userId: owner.id, amountCents: 2147483647 }, { userId: member.id, amountCents: 2147483647 }],
        },
      },
    });
    expect(hugeDraft.statusCode).toBe(201);
    const hugeDetail = await app.inject({ method: 'GET', url: `/api/proposals/${hugeDraft.json().id}`, headers: ownerHeaders });
    expect(hugeDetail.statusCode).toBe(200);
    expect(hugeDetail.json().versions[0].unallocatedCents).toBe(20000 - 2147483647 * 2);
  });

  it('rejects counteroffers that push combined shares past the proposal total (e.g. $26 on a 4-way $100 split)', async () => {
    const users = [await signup(50), await signup(51), await signup(52), await signup(53)];
    const headers = (u: { cookie: string }) => ({ cookie: u.cookie, origin: baseURL });
    const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: headers(users[0]), payload: { name: 'Even Split Group' } });
    const groupId = groupRes.json().id as string;
    for (const u of users.slice(1)) {
      await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, u.id]);
    }
    const created = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers: headers(users[0]),
      payload: {
        item: 'Shared Dinner',
        budgetCents: 12000,
        requirements: '',
        productUrl: null,
        totalCents: 10000,
        participantIds: users.map(u => u.id),
      },
    });
    expect(created.statusCode).toBe(201);
    const url = `/api/proposals/${created.json().id}`;
    expect((await app.inject({ method: 'POST', url: `${url}/submit`, headers: headers(users[0]), payload: { expectedVersion: 1 } })).statusCode).toBe(200);

    // On a $100 split evenly ($25 each), the other 3 shares sum to $75, so max counteroffer is $25.00.
    const overByDollar = await app.inject({
      method: 'POST',
      url: `${url}/respond`,
      headers: headers(users[1]),
      payload: { expectedVersion: 2, type: 'counteroffer', amountCents: 2600 },
    });
    expect(overByDollar.statusCode).toBe(400);
    expect(overByDollar.json()).toEqual({ error: 'Counteroffer cannot exceed $25.00 with the other current shares.' });

    const overByCent = await app.inject({
      method: 'POST',
      url: `${url}/respond`,
      headers: headers(users[1]),
      payload: { expectedVersion: 2, type: 'counteroffer', amountCents: 2501 },
    });
    expect(overByCent.statusCode).toBe(400);

    const exact = await app.inject({
      method: 'POST',
      url: `${url}/respond`,
      headers: headers(users[1]),
      payload: { expectedVersion: 2, type: 'counteroffer', amountCents: 2500 },
    });
    expect(exact.statusCode).toBe(200);

    // With $10 unallocated ($20 / $25 / $25 / $20), user 1 may counter up to $35.00 ($100 - $65), not $35.01.
    const partialRev = await app.inject({
      method: 'PUT',
      url: `${url}/revision`,
      headers: headers(users[0]),
      payload: {
        expectedVersion: 2,
        item: 'Shared Dinner',
        budgetCents: 12000,
        requirements: '',
        productUrl: null,
        totalCents: 10000,
        participantIds: users.map(u => u.id),
        buyerId: users[0].id,
        allocation: {
          mode: 'custom',
          shares: [
            { userId: users[0].id, amountCents: 2000 },
            { userId: users[1].id, amountCents: 2500 },
            { userId: users[2].id, amountCents: 2500 },
            { userId: users[3].id, amountCents: 2000 },
          ],
        },
      },
    });
    expect(partialRev.statusCode).toBe(200);
    const partialOver = await app.inject({
      method: 'POST',
      url: `${url}/respond`,
      headers: headers(users[1]),
      payload: { expectedVersion: 3, type: 'counteroffer', amountCents: 3501 },
    });
    expect(partialOver.statusCode).toBe(400);
    expect(partialOver.json()).toEqual({ error: 'Counteroffer cannot exceed $35.00 with the other current shares.' });
    const partialExact = await app.inject({
      method: 'POST',
      url: `${url}/respond`,
      headers: headers(users[1]),
      payload: { expectedVersion: 3, type: 'counteroffer', amountCents: 3500 },
    });
    expect(partialExact.statusCode).toBe(200);
  });

  it('defaults buyerId to the creator when included as a participant and clears it if removed', async () => {
    const [owner, member] = await Promise.all([95, 96].map(signup));
    const headers = { cookie: owner.cookie, origin: baseURL };
    const memberHeaders = { cookie: member.cookie, origin: baseURL };
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers, payload: { name: 'Default buyer group' } });
    const groupId = group.json().id as string;
    await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);

    const withCreator = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers,
      payload: {
        item: 'Coffee Beans', budgetCents: 3000, requirements: '', productUrl: null,
        totalCents: 2000, participantIds: [owner.id, member.id], allocation: { mode: 'equal' },
      },
    });
    expect(withCreator.statusCode).toBe(201);
    const withCreatorUrl = `/api/proposals/${withCreator.json().id}`;
    expect((await app.inject({ method: 'GET', url: withCreatorUrl, headers })).json().versions[0].buyerId).toBe(owner.id);

    // Editing draft while keeping creator preserves default buyer; removing creator clears it.
    expect((await app.inject({
      method: 'PUT',
      url: `${withCreatorUrl}/draft`,
      headers,
      payload: {
        expectedVersion: 1, item: 'Coffee Beans', budgetCents: 3000, requirements: 'Whole bean',
        productUrl: null, totalCents: 2000, participantIds: [owner.id, member.id], allocation: { mode: 'equal' },
      },
    })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: withCreatorUrl, headers })).json().versions[1].buyerId).toBe(owner.id);

    expect((await app.inject({
      method: 'PUT',
      url: `${withCreatorUrl}/draft`,
      headers,
      payload: {
        expectedVersion: 2, item: 'Coffee Beans', budgetCents: 3000, requirements: 'For member only',
        productUrl: null, totalCents: 2000, participantIds: [member.id], allocation: { mode: 'equal' },
      },
    })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: withCreatorUrl, headers })).json().versions[2].buyerId).toBeNull();
    expect((await app.inject({ method: 'POST', url: `${withCreatorUrl}/submit`, headers, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${withCreatorUrl}/approve`, headers: memberHeaders, payload: { expectedVersion: 4 } })).statusCode).toBe(409);

    // Creating a proposal without the creator in participants also leaves buyerId null.
    const withoutCreator = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/proposals`,
      headers,
      payload: {
        item: 'Solo item', budgetCents: 1000, requirements: '', productUrl: null,
        totalCents: 1000, participantIds: [member.id], allocation: { mode: 'equal' },
      },
    });
    expect(withoutCreator.statusCode).toBe(201);
    expect((await app.inject({ method: 'GET', url: `/api/proposals/${withoutCreator.json().id}`, headers })).json().versions[0].buyerId).toBeNull();
  });
});
