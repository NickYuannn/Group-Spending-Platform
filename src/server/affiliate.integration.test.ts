import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readAffiliateSummary, recordConfirmedAffiliateCommission } from './affiliate.js';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for affiliate integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const programs = [{
  programId: 'prog-demo',
  merchant: 'Example Store',
  allowedHosts: ['example-store.test'],
  eligible: true,
  disclosureText: 'We may earn a commission from this referral.',
  queryParamName: 'ref',
  queryParamValue: 'demo-mvp',
}];
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool, undefined, undefined, { programs });

async function signup(index: number) {
  const email = `affiliate-${randomUUID()}@example.test`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `192.0.2.${(index % 200) + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `Aff ${index}`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode).toBe(200);
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='))?.split(';')[0];
  if (!cookie) throw new Error('Missing session cookie');
  return { id: response.json().user.id as string, headers: { cookie, origin: baseURL } };
}

describe('disclosed affiliate link API (#17)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('discloses eligible links in checkout and records commissions only through the operator', async () => {
    const buyer = await signup(1);
    const outsider = await signup(2);
    async function post(url: string, status: number, payload: object) {
      const response = await app.inject({ method: 'POST', url, headers: buyer.headers, payload });
      expect(response.statusCode, url).toBe(status);
      return response.json();
    }

    const { id: group } = await post('/api/groups', 201, { name: 'Affiliate test group' });
    async function open(productUrl: string) {
      const draft = {
        item: 'Microwave', budgetCents: 10000, requirements: '', productUrl,
        totalCents: 10000, participantIds: [buyer.id],
      };
      const { id } = await post('/api/groups/' + group + '/proposals', 201, draft);
      const base = '/api/proposals/' + id;
      await post(base + '/submit', 200, { expectedVersion: 1 });
      const revise = await app.inject({
        method: 'PUT', url: base + '/revision', headers: buyer.headers,
        payload: { ...draft, allocation: { mode: 'equal' }, expectedVersion: 2, buyerId: buyer.id },
      });
      expect(revise.statusCode).toBe(200);
      await post(base + '/approve', 200, { expectedVersion: 3 });
      const summary = await post(base + '/checkout/open', 200, {
        mode: 'pilot', expectedVersion: 3, idempotencyKey: randomUUID(),
      });
      return { id, base, summary };
    }

    const eligible = await open('https://example-store.test/microwave?sku=1');
    expect(eligible.summary.affiliateLink).toEqual({
      url: 'https://example-store.test/microwave?sku=1&ref=demo-mvp',
      disclosure: programs[0].disclosureText,
    });
    const regular = await open('https://other.test/microwave');
    expect(regular.summary).toMatchObject({ merchantUrl: 'https://other.test/microwave', affiliateLink: null });

    const payload = { expectedVersion: 3, idempotencyKey: randomUUID() };
    const url = eligible.base + '/affiliate/click';
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url, payload, headers: outsider.headers })).statusCode).toBe(404);
    await post(url, 201, payload);
    await post(url, 200, payload);
    const clicks = await pool.query(
      'SELECT "destinationUrl", "commissionCents" FROM "affiliate_link_event" WHERE "proposalId" = $1',
      [eligible.id],
    );
    expect(clicks.rows).toEqual([{ destinationUrl: 'https://example-store.test/microwave', commissionCents: null }]);

    const entry = {
      proposalId: eligible.id, merchant: programs[0].merchant, programId: programs[0].programId,
      destinationUrl: eligible.summary.merchantUrl, commissionCents: 300, idempotencyKey: randomUUID(),
    };
    await post('/api/affiliate/commission', 404, entry);
    await expect(recordConfirmedAffiliateCommission(pool, programs, { ...entry, programId: 'unknown' })).rejects.toThrow(/not eligible/);
    const before = await readAffiliateSummary(pool);
    expect(await recordConfirmedAffiliateCommission(pool, programs, entry)).toEqual({ recorded: true, deduplicated: false });
    expect(await recordConfirmedAffiliateCommission(pool, programs, entry)).toEqual({ recorded: true, deduplicated: true });
    const after = await readAffiliateSummary(pool);
    expect(after).toMatchObject({
      affiliateClicks: before.affiliateClicks,
      confirmedCommissionCount: before.confirmedCommissionCount + 1,
      confirmedCommissionCents: before.confirmedCommissionCents + 300,
    });
  }, 25_000);

  it('namespaces idempotency keys across checkout versions and operator commissions', async () => {
    const buyer = await signup(3);
    async function post(url: string, status: number, payload: object) {
      const response = await app.inject({ method: 'POST', url, headers: buyer.headers, payload });
      expect(response.statusCode, url).toBe(status);
      return response.json();
    }

    const { id: group } = await post('/api/groups', 201, { name: 'Affiliate key-scope group' });
    const draft = {
      item: 'Microwave', budgetCents: 12000, requirements: '',
      productUrl: 'https://example-store.test/microwave?sku=1',
      totalCents: 10000, participantIds: [buyer.id],
    };
    const { id } = await post('/api/groups/' + group + '/proposals', 201, draft);
    const base = '/api/proposals/' + id;
    await post(base + '/submit', 200, { expectedVersion: 1 });
    const revise = await app.inject({
      method: 'PUT', url: base + '/revision', headers: buyer.headers,
      payload: { ...draft, allocation: { mode: 'equal' }, expectedVersion: 2, buyerId: buyer.id },
    });
    expect(revise.statusCode).toBe(200);
    await post(base + '/approve', 200, { expectedVersion: 3 });
    const openedV3 = await post(base + '/checkout/open', 200, {
      mode: 'pilot', expectedVersion: 3, idempotencyKey: randomUUID(),
    });

    const before = await readAffiliateSummary(pool);
    const sharedKey = randomUUID();
    const clickUrl = base + '/affiliate/click';
    await post(clickUrl, 201, { expectedVersion: 3, idempotencyKey: sharedKey });
    await post(clickUrl, 200, { expectedVersion: 3, idempotencyKey: sharedKey });

    // Reopen for a price change reusing the same offer/URL, approve v4, and open pilot checkout.
    await post(base + '/checkout/reopen-price-change', 200, {
      expectedVersion: 3, newTotalCents: 11000, idempotencyKey: randomUUID(),
    });
    await post(base + '/approve', 200, { expectedVersion: 4 });
    const openedV4 = await post(base + '/checkout/open', 200, {
      mode: 'pilot', expectedVersion: 4, idempotencyKey: randomUUID(),
    });
    expect(openedV4.affiliateLink).toEqual(openedV3.affiliateLink);

    // The same raw key must record a distinct click on v4 and replay within v4.
    await post(clickUrl, 201, { expectedVersion: 4, idempotencyKey: sharedKey });
    await post(clickUrl, 200, { expectedVersion: 4, idempotencyKey: sharedKey });

    // The same raw key must independently record a trusted commission for the approved program.
    const commission = {
      proposalId: id, merchant: programs[0].merchant, programId: programs[0].programId,
      destinationUrl: openedV4.merchantUrl, commissionCents: 300, idempotencyKey: sharedKey,
    };
    expect(await recordConfirmedAffiliateCommission(pool, programs, commission)).toEqual({ recorded: true, deduplicated: false });
    expect(await recordConfirmedAffiliateCommission(pool, programs, commission)).toEqual({ recorded: true, deduplicated: true });

    const events = await pool.query<{ eventKind: string; idempotencyKey: string }>(
      'SELECT "eventKind", "idempotencyKey" FROM "affiliate_link_event" WHERE "proposalId" = $1 ORDER BY seq ASC',
      [id],
    );
    expect(events.rows.map(row => row.eventKind)).toEqual(['click', 'click', 'confirmed_commission']);
    expect(events.rows[0].idempotencyKey).toMatch(/^click:[0-9a-f]{64}$/);
    expect(events.rows[1].idempotencyKey).toMatch(/^click:[0-9a-f]{64}$/);
    expect(events.rows[1].idempotencyKey).not.toBe(events.rows[0].idempotencyKey);
    expect(events.rows[2].idempotencyKey).toMatch(/^commission:[0-9a-f]{64}$/);

    const after = await readAffiliateSummary(pool);
    expect(after).toMatchObject({
      affiliateClicks: before.affiliateClicks + 2,
      confirmedCommissionCount: before.confirmedCommissionCount + 1,
      confirmedCommissionCents: before.confirmedCommissionCents + 300,
    });
  }, 25_000);
});
