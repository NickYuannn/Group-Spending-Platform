import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for affiliate integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(
  createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }),
  baseURL,
  pool,
  undefined,
  undefined,
  {
    programs: [
      {
        programId: 'prog-demo',
        merchant: 'Example Store',
        allowedHosts: ['example-store.test'],
        eligible: true,
        disclosureText: 'Commission disclosure: eligible referral link may earn a fee.',
        queryParamName: 'ref',
        queryParamValue: 'demo-mvp',
      },
    ],
  },
);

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
  return { cookie, headers: { cookie, origin: baseURL } };
}

describe('disclosed affiliate link API (#17)', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('tracks clicks separately from confirmed commissions, discloses eligible links, and falls back to ordinary URLs', async () => {
    const user = await signup(1);
    expect((await app.inject({ method: 'POST', url: '/api/affiliate/click', payload: { merchant: 'Example Store', destinationUrl: 'https://example-store.test/p', idempotencyKey: `c-${randomUUID()}` } })).statusCode).toBe(401);

    const eligibleClick = await app.inject({
      method: 'POST',
      url: '/api/affiliate/click',
      headers: user.headers,
      payload: { merchant: 'Example Store', destinationUrl: 'https://example-store.test/microwave', idempotencyKey: `c1-${randomUUID()}` },
    });
    expect(eligibleClick.statusCode).toBe(201);
    expect(eligibleClick.json()).toMatchObject({ isAffiliate: true, programId: 'prog-demo' });
    expect(eligibleClick.json().url).toContain('ref=demo-mvp');

    const fallbackClick = await app.inject({
      method: 'POST',
      url: '/api/affiliate/click',
      headers: user.headers,
      payload: { merchant: 'Other Store', destinationUrl: 'https://other.test/item', idempotencyKey: `c2-${randomUUID()}` },
    });
    expect(fallbackClick.statusCode).toBe(201);
    expect(fallbackClick.json()).toMatchObject({ isAffiliate: false, url: 'https://other.test/item', fallbackReason: 'no_program' });

    expect((await app.inject({
      method: 'POST',
      url: '/api/affiliate/commission',
      headers: user.headers,
      payload: { merchant: 'Other Store', programId: 'unknown', destinationUrl: 'https://other.test/item', commissionCents: 200, idempotencyKey: `cmbad-${randomUUID()}` },
    })).statusCode).toBe(409);

    const comm = await app.inject({
      method: 'POST',
      url: '/api/affiliate/commission',
      headers: user.headers,
      payload: { merchant: 'Example Store', programId: 'prog-demo', destinationUrl: 'https://example-store.test/microwave', commissionCents: 300, idempotencyKey: `cm1-${randomUUID()}` },
    });
    expect(comm.statusCode).toBe(201);

    const summary = await app.inject({ method: 'GET', url: '/api/affiliate/summary', headers: user.headers });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toMatchObject({
      totalClicks: 2,
      affiliateClicks: 1,
      ordinaryClicks: 1,
      confirmedCommissionCount: 1,
      confirmedCommissionCents: 300,
    });
  }, 15_000);
});
