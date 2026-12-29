import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import type { PersonalHistoryPage } from '../shared/personalHistory.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for personal history integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const origin = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL: origin, secret: 'personal-history-fixture-not-a-production-secret' }), origin, pool);
const list = '/api/account/personal-history';

afterAll(async () => {
  await app.close();
  await pool.end();
});

async function signup(index: number) {
  const response = await app.inject({
    method: 'POST', url: '/api/auth/sign-up/email', headers: { origin }, remoteAddress: `198.51.100.${index}`,
    payload: { name: `History person ${index}`, email: randomUUID() + '@example.test', password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode).toBe(200);
  const cookies = response.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find(value => value?.includes('session_token='));
  if (!cookie) throw new Error('No session cookie');
  return { id: response.json().user.id as string, headers: { origin, cookie: cookie.split(';')[0] } };
}

it('scopes history across expense types, filters exact dates, and preserves personal facts after membership ends', async () => {
  const [buyer, participant, observer] = await Promise.all([70, 71, 72].map(signup));
  const createGroup = await app.inject({ method: 'POST', url: '/api/groups', headers: buyer.headers,
    payload: { name: 'Shared history group' } });
  expect(createGroup.statusCode).toBe(201);
  const groupId = createGroup.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2), ($1, $3)',
    [groupId, participant.id, observer.id]);
  const group = `/api/groups/${groupId}`;
  const draft = {
    item: 'Shared vacuum', requirements: 'private description', budgetCents: 12000, totalCents: 10000,
    productUrl: 'https://merchant.example/private-query?ref=private-value', participantIds: [buyer.id, participant.id],
  };
  const created = await app.inject({ method: 'POST', url: group + '/proposals', headers: buyer.headers, payload: draft });
  expect(created.statusCode).toBe(201);
  const id = created.json().id as string;
  const proposal = '/api/proposals/' + id;
  async function act(path: string, payload: object, status: number, headers = buyer.headers, method: 'POST' | 'PUT' = 'POST') {
    const response = await app.inject({ method, url: proposal + path, headers, payload });
    expect(response.statusCode, response.body).toBe(status);
    return response;
  }
  await act('/submit', { expectedVersion: 1 }, 200);
  await act('/revision', { ...draft, expectedVersion: 2, buyerId: buyer.id, allocation: { mode: 'equal' } }, 200, buyer.headers, 'PUT');
  await act('/approve', { expectedVersion: 3 }, 200);
  await act('/approve', { expectedVersion: 3 }, 200, participant.headers);
  await act('/checkout/open', { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID() }, 200);
  await act('/checkout/confirm', { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID(),
    finalTotalCents: 10000, receiptReference: 'private order reference' }, 201);
  await act('/settlement/external', { expectedVersion: 3, amountCents: 5000, reference: 'private payment reference',
    idempotencyKey: randomUUID() }, 201, participant.headers);
  const receipt = await app.inject({ method: 'POST', url: group + '/receipt-expenses', headers: buyer.headers, payload: {
    merchant: 'Restaurant', purchasedOn: '2026-11-20', currency: 'USD', payerId: buyer.id,
    participantIds: [buyer.id, participant.id],
    items: [{ description: 'private line item', quantity: 1, unitCents: 8000, lineCents: 8000, discountCents: 0 }],
    discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0, totalCents: 8000,
  } });
  expect(receipt.statusCode).toBe(201);
  expect((await app.inject({ url: list })).statusCode).toBe(401);
  expect((await app.inject({ url: list, headers: observer.headers })).json<PersonalHistoryPage>().entries).toEqual([]);
  const result = await app.inject({ url: list, headers: participant.headers });
  expect(result.statusCode, result.body).toBe(200);
  expect(result.headers['cache-control']).toBe('private, no-store');
  expect(result.body).not.toMatch(/private description|private-value|private order reference|private payment reference|private line item/);
  expect(result.json<PersonalHistoryPage>().entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, kind: 'purchase', status: 'completed', role: 'participant', mode: 'reported',
      agreed: true, ownShareCents: 5000, groupTotalCents: 10000, paymentActivity: 'reported', groupId, version: 3 }),
    expect.objectContaining({ id: receipt.json().id, kind: 'receipt', status: 'pending', mode: 'reported',
      groupTotalCents: 8000, ownShareCents: null, date: '2026-11-20' }),
  ]));
  const filtered = await app.inject({ url: list + `?group=${groupId}&kind=receipt&status=pending&from=2026-11-20&to=2026-11-20&search=REST`, headers: participant.headers });
  expect(filtered.json<PersonalHistoryPage>().entries).toEqual([expect.objectContaining({ id: receipt.json().id })]);
  expect((await app.inject({ url: list + '?from=2026-11-21&to=2026-11-20', headers: participant.headers })).statusCode).toBe(400);
  expect((await app.inject({ url: list + '?before=invalid', headers: participant.headers })).statusCode).toBe(400);
  await pool.query('DELETE FROM membership WHERE "groupId" = $1 AND "userId" = $2', [groupId, participant.id]);
  const former = await app.inject({ url: list, headers: participant.headers });
  expect(former.json<PersonalHistoryPage>().entries).toHaveLength(2);
  expect(former.json<PersonalHistoryPage>().entries.every(entry => entry.groupId === null && entry.groupName === null)).toBe(true);
  expect((await app.inject({ url: proposal, headers: participant.headers })).statusCode).toBe(404);
});

it('paginates same-day purchases using a stable tie-breaker and labels demo offers', async () => {
  const user = await signup(73);
  const group = await app.inject({ method: 'POST', url: '/api/groups', headers: user.headers, payload: { name: 'Page history' } });
  const groupId = group.json().id as string;
  const ids: string[] = [];
  for (let index = 0; index < 21; index++) {
    const response = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/proposals`, headers: user.headers,
      payload: { item: 'Demo history', requirements: '', budgetCents: 1000, totalCents: 1000,
        productUrl: 'https://northstar.example/item', participantIds: [user.id] } });
    expect(response.statusCode).toBe(201);
    ids.push(response.json().id);
  }
  const first = (await app.inject({ url: list + '?kind=purchase', headers: user.headers })).json<PersonalHistoryPage>();
  expect(first.entries).toHaveLength(20);
  expect(first.before).toBeTruthy();
  const last = (await app.inject({ url: list + '?kind=purchase&before=' + first.before, headers: user.headers })).json<PersonalHistoryPage>();
  expect(last.entries).toHaveLength(1);
  expect(last.before).toBeNull();
  const entries = [...first.entries, ...last.entries];
  expect(entries.map(entry => entry.id).sort()).toEqual(ids.sort());
  expect(entries.every(entry => entry.mode === 'demo')).toBe(true);
});
