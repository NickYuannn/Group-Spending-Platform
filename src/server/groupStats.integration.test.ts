import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for group stats integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const origin = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL: origin, secret: 'group-stats-fixture-not-a-production-secret' }), origin, pool);

afterAll(async () => {
  await app.close();
  await pool.end();
});

type Account = { id: string; headers: { origin: string; cookie: string } };

async function signup(index: number, label: string): Promise<Account> {
  const response = await app.inject({
    method: 'POST', url: '/api/auth/sign-up/email', headers: { origin },
    remoteAddress: `198.51.104.${index}`,
    payload: { name: label, email: `${randomUUID()}@example.test`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode, response.body).toBe(200);
  const cookies = response.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find(value => value?.includes('session_token='));
  if (!cookie) throw new Error('No session cookie');
  return { id: response.json().user.id as string, headers: { origin, cookie: cookie.split(';')[0] } };
}

async function purchasedProposal(groupId: string, opts: {
  item: string; totalCents: number; buyer: Account; participants: Account[]; productUrl?: string;
}) {
  const productUrl = opts.productUrl ?? 'https://merchant.example/item';
  const created = await app.inject({
    method: 'POST', url: `/api/groups/${groupId}/proposals`, headers: opts.buyer.headers,
    payload: {
      item: opts.item, requirements: '', budgetCents: opts.totalCents + 1000, totalCents: opts.totalCents,
      productUrl, participantIds: opts.participants.map(p => p.id),
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const id = created.json().id as string;
  const base = `/api/proposals/${id}`;
  expect((await app.inject({ method: 'POST', url: `${base}/submit`, headers: opts.buyer.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'PUT', url: `${base}/revision`, headers: opts.buyer.headers,
    payload: {
      expectedVersion: 2, item: opts.item, requirements: '', budgetCents: opts.totalCents + 1000,
      totalCents: opts.totalCents, productUrl, participantIds: opts.participants.map(p => p.id),
      buyerId: opts.buyer.id, allocation: { mode: 'equal' },
    },
  })).statusCode).toBe(200);
  for (const member of opts.participants) {
    expect((await app.inject({ method: 'POST', url: `${base}/approve`, headers: member.headers, payload: { expectedVersion: 3 } })).statusCode).toBe(200);
  }
  expect((await app.inject({
    method: 'POST', url: `${base}/checkout/open`, headers: opts.buyer.headers,
    payload: { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID() },
  })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST', url: `${base}/checkout/confirm`, headers: opts.buyer.headers,
    payload: {
      expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID(), finalTotalCents: opts.totalCents,
      receiptReference: 'REF', merchant: 'Merchant', purchasedOn: '2027-03-15',
    },
  })).statusCode).toBe(201);
  return { id, base };
}

it('aggregates group spending and bilateral member balances with auth, scope, and cash-flow separation', async () => {
  const [alice, bob, carol, dave, outsider] = await Promise.all(
    [40, 41, 42, 43, 44].map((n, i) => signup(n, ['Alice', 'Bob', 'Carol', 'Dave', 'Outsider'][i])),
  );
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: alice.headers, payload: { name: 'Apt 140' } });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  for (const member of [bob, carol, dave]) {
    await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  }
  const spendingUrl = `/api/groups/${groupId}/spending`;
  const balanceUrl = (memberId: string) => `/api/groups/${groupId}/members/${memberId}/balance`;

  // Auth and anti-enumeration.
  expect((await app.inject({ url: spendingUrl })).statusCode).toBe(401);
  expect((await app.inject({ url: spendingUrl, headers: outsider.headers })).statusCode).toBe(404);
  expect((await app.inject({ url: `/api/groups/${randomUUID()}/spending`, headers: alice.headers })).statusCode).toBe(404);
  expect((await app.inject({ url: `${spendingUrl}?mode=invalid`, headers: alice.headers })).statusCode).toBe(400);
  expect((await app.inject({ url: `${spendingUrl}?from=2027-03-31&to=2027-03-01`, headers: alice.headers })).statusCode).toBe(400);
  expect((await app.inject({ url: balanceUrl(bob.id), headers: outsider.headers })).statusCode).toBe(404);
  expect((await app.inject({ url: balanceUrl(outsider.id), headers: alice.headers })).statusCode).toBe(404);
  expect((await app.inject({ url: balanceUrl(alice.id), headers: alice.headers })).statusCode).toBe(400);

  // Empty group.
  const empty = await app.inject({ url: spendingUrl, headers: alice.headers });
  expect(empty.statusCode).toBe(200);
  expect(empty.headers['cache-control']).toBe('private, no-store');
  expect(empty.json()).toMatchObject({ totalSpentCents: 0, viewerShareCents: 0, byCategory: [] });

  // Four-person $120 purchase, Alice buyer: group total $120, Alice own share $30.
  await purchasedProposal(groupId, { item: 'Projector', totalCents: 12000, buyer: alice, participants: [alice, bob, carol, dave] });
  const afterOne = (await app.inject({ url: spendingUrl, headers: alice.headers })).json();
  expect(afterOne).toMatchObject({
    totalSpentCents: 12000, viewerShareCents: 3000, purchaseCount: 1, receiptCount: 0,
    byCategory: [{ category: 'Uncategorized', spendingCents: 12000, count: 1 }],
  });
  // Alice is the buyer, so each of Bob/Carol/Dave owes her $30; Alice is owed $90 gross.
  expect(afterOne.grossReceivableByViewerCents).toBe(9000);
  expect(afterOne.grossOwedByViewerCents).toBe(0);

  // Bob's perspective: owes Alice $30, so group total unchanged but his own share is $30.
  const bobSpending = (await app.inject({ url: spendingUrl, headers: bob.headers })).json();
  expect(bobSpending).toMatchObject({ totalSpentCents: 12000, viewerShareCents: 3000 });
  expect(bobSpending.grossOwedByViewerCents).toBe(3000);

  // Alice ↔ Bob bilateral: Bob owes Alice $30 net (member_owes_viewer from Alice's view).
  const aliceBob = (await app.inject({ url: balanceUrl(bob.id), headers: alice.headers })).json();
  expect(aliceBob).toMatchObject({
    memberOwesOutstandingCents: 3000, viewerOwesOutstandingCents: 0,
    netCents: 3000, netDirection: 'member_owes_viewer', settled: false, confirmedReceivedCents: 0,
  });

  // Add a reverse obligation so Alice owes Bob: Bob buys a $90 item split 3 ways (Alice/Bob/Carol -> $30 each).
  await purchasedProposal(groupId, { item: 'Rug', totalCents: 9000, buyer: bob, participants: [alice, bob, carol] });
  // Now Alice owes Bob $30 and Bob owes Alice $30 -> net $0 but NOT settled (equal nonzero gross).
  const equalNet = (await app.inject({ url: balanceUrl(bob.id), headers: alice.headers })).json();
  expect(equalNet).toMatchObject({
    viewerOwesOutstandingCents: 3000, memberOwesOutstandingCents: 3000,
    netCents: 0, netDirection: 'even', settled: false,
  });

  // Carol owes Alice $30 (Projector) and Carol owes Bob $30 (Rug); Alice↔Carol net = $30 receivable.
  const aliceCarol = (await app.inject({ url: balanceUrl(carol.id), headers: alice.headers })).json();
  expect(aliceCarol).toMatchObject({ memberOwesOutstandingCents: 3000, viewerOwesOutstandingCents: 0, netCents: 3000 });

  // Mode isolation: sandbox view shows no reported pilot spending.
  const sandbox = (await app.inject({ url: `${spendingUrl}?mode=sandbox`, headers: alice.headers })).json();
  expect(sandbox).toMatchObject({ totalSpentCents: 0, isSimulated: true });

  // Date filter excludes the purchases (dated 2027-03-15) when the window ends earlier.
  const filtered = (await app.inject({ url: `${spendingUrl}?from=2027-01-01&to=2027-02-28`, headers: alice.headers })).json();
  expect(filtered).toMatchObject({ totalSpentCents: 0, period: 'custom' });
});
