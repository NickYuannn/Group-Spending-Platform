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
  const [buyer, participant, peer, observer] = await Promise.all([70, 71, 74, 72].map(signup));
  const createGroup = await app.inject({ method: 'POST', url: '/api/groups', headers: buyer.headers,
    payload: { name: 'Shared history group' } });
  expect(createGroup.statusCode).toBe(201);
  const groupId = createGroup.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2), ($1, $3), ($1, $4)',
    [groupId, participant.id, peer.id, observer.id]);
  const group = `/api/groups/${groupId}`;
  const draft = {
    item: 'Shared vacuum', requirements: 'private description', budgetCents: 12000, totalCents: 10000,
    productUrl: 'https://merchant.example/private-query?ref=private-value', participantIds: [buyer.id, participant.id, peer.id],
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
  const shareRow = await pool.query<{ amountCents: number }>(
    `SELECT pp."amountCents" FROM proposal_participant pp
     JOIN proposal_version v ON v.id = pp."versionId"
     WHERE v."proposalId" = $1 AND v.version = 3 AND pp."userId" = $2`,
    [id, participant.id],
  );
  const participantShareCents = shareRow.rows[0].amountCents;
  expect([3333, 3334]).toContain(participantShareCents);
  await act('/approve', { expectedVersion: 3 }, 200);
  await act('/approve', { expectedVersion: 3 }, 200, participant.headers);
  await act('/approve', { expectedVersion: 3 }, 200, peer.headers);
  await act('/checkout/open', { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID() }, 200);
  await act('/checkout/confirm', { expectedVersion: 3, mode: 'pilot', idempotencyKey: randomUUID(),
    finalTotalCents: 10000, receiptReference: 'private order reference',
    merchant: 'Actual Appliances', purchasedOn: '2026-10-15' }, 201);
  await act('/settlement/external', { expectedVersion: 3, amountCents: participantShareCents, reference: 'private payment reference',
    idempotencyKey: randomUUID() }, 201, participant.headers);
  const receipt = await app.inject({ method: 'POST', url: group + '/receipt-expenses', headers: buyer.headers, payload: {
    merchant: 'Restaurant', purchasedOn: '2026-11-20', currency: 'USD', payerId: buyer.id,
    participantIds: [buyer.id, participant.id],
    items: [{ description: 'private line item', quantity: 1, unitCents: 8000, lineCents: 8000, discountCents: 0 }],
    discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0, totalCents: 8000,
  } });
  expect(receipt.statusCode).toBe(201);
  const receiptId = receipt.json().id as string;
  // Revise the receipt and confirm the split so both pending->completed and revision paths are covered.
  const receiptUrl = '/api/receipt-expenses/' + receiptId;
  const revisedReceipt = await app.inject({ method: 'PUT', url: `${receiptUrl}/revision`, headers: buyer.headers, payload: {
    expectedVersion: 1, receipt: {
      merchant: 'Restaurant Bistro', purchasedOn: '2026-11-20', currency: 'USD', payerId: buyer.id,
      participantIds: [buyer.id, participant.id],
      items: [{ description: 'private dinner', quantity: 1, unitCents: 8000, lineCents: 8000, discountCents: 0 }],
      discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0, totalCents: 8000,
    },
  } });
  expect(revisedReceipt.statusCode, revisedReceipt.body).toBe(200);
  const claimId = randomUUID();
  const claim = await app.inject({ method: 'POST', url: `${receiptUrl}/claims`, headers: buyer.headers, payload: {
    action: 'claim', expectedVersion: 2, claimId, lineIndex: 0, quantity: 1, shareWith: [participant.id],
  } });
  expect(claim.statusCode, claim.body).toBe(200);
  const acceptClaim = await app.inject({ method: 'POST', url: `${receiptUrl}/claims`, headers: participant.headers, payload: {
    action: 'accept', expectedVersion: 3, claimId,
  } });
  expect(acceptClaim.statusCode, acceptClaim.body).toBe(200);
  const preview = await app.inject({ method: 'POST', url: `${receiptUrl}/split-preview`, headers: buyer.headers,
    payload: { expectedVersion: 4 } });
  expect(preview.statusCode, preview.body).toBe(200);
  const splitKey = preview.json().splitKey as string;
  expect((await app.inject({ method: 'POST', url: `${receiptUrl}/confirm`, headers: buyer.headers,
    payload: { expectedVersion: 4, splitKey, acceptPayerRole: true } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: `${receiptUrl}/confirm`, headers: participant.headers,
    payload: { expectedVersion: 4, splitKey, acceptPayerRole: false } })).statusCode).toBe(200);

  // Proposal where participant is removed in a newer revision (status: 'revised', newer details hidden).
  const revisedPropRes = await app.inject({ method: 'POST', url: group + '/proposals', headers: buyer.headers, payload: {
    item: 'Old shared lamp', requirements: '', budgetCents: 5000, totalCents: 4000,
    productUrl: 'https://merchant.example/lamp', participantIds: [buyer.id, participant.id],
  } });
  const revisedPropId = revisedPropRes.json().id as string;
  await app.inject({ method: 'POST', url: `/api/proposals/${revisedPropId}/submit`, headers: buyer.headers, payload: { expectedVersion: 1 } });
  const removePart = await app.inject({ method: 'PUT', url: `/api/proposals/${revisedPropId}/revision`, headers: buyer.headers, payload: {
    expectedVersion: 2, item: 'Secret renamed lamp', requirements: '', budgetCents: 5000, totalCents: 9000,
    productUrl: 'https://merchant.example/lamp2', participantIds: [buyer.id], buyerId: buyer.id, allocation: { mode: 'equal' },
  } });
  expect(removePart.statusCode, removePart.body).toBe(200);

  // Cancelled, sandbox, failed/expired, refunded purchases + cancelled receipt for status & mode checks.
  const cancelledProp = (await app.inject({ method: 'POST', url: group + '/proposals', headers: buyer.headers, payload: {
    item: 'Cancelled toaster', requirements: '', budgetCents: 4000, totalCents: 3000,
    productUrl: 'https://merchant.example/toaster', participantIds: [buyer.id, participant.id],
  } })).json().id as string;
  await pool.query(`UPDATE proposal SET status = 'CANCELLED' WHERE id = $1`, [cancelledProp]);
  const expiredProp = (await app.inject({ method: 'POST', url: group + '/proposals', headers: buyer.headers, payload: {
    item: 'Expired kettle', requirements: '', budgetCents: 4000, totalCents: 3000,
    productUrl: 'https://merchant.example/kettle', participantIds: [buyer.id, participant.id],
  } })).json().id as string;
  await pool.query(`UPDATE proposal SET status = 'EXPIRED', mode = 'sandbox' WHERE id = $1`, [expiredProp]);
  const refundedProp = (await app.inject({ method: 'POST', url: group + '/proposals', headers: buyer.headers, payload: {
    item: 'Refunded blender', requirements: '', budgetCents: 4000, totalCents: 3000,
    productUrl: 'https://merchant.example/blender', participantIds: [buyer.id, participant.id],
  } })).json().id as string;
  await pool.query(`UPDATE proposal SET status = 'REFUNDED', mode = 'sandbox' WHERE id = $1`, [refundedProp]);
  const cancelledReceiptId = (await app.inject({ method: 'POST', url: group + '/receipt-expenses', headers: buyer.headers, payload: {
    merchant: 'Cancelled cafe', purchasedOn: '2026-11-21', currency: 'USD', payerId: buyer.id,
    participantIds: [buyer.id, participant.id],
    items: [{ description: 'tea', quantity: 1, unitCents: 500, lineCents: 500, discountCents: 0 }],
    discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0, totalCents: 500,
  } })).json().id as string;
  expect((await app.inject({ method: 'POST', url: `/api/receipt-expenses/${cancelledReceiptId}/cancel`,
    headers: buyer.headers, payload: { expectedVersion: 1 } })).statusCode).toBe(200);

  expect((await app.inject({ url: list })).statusCode).toBe(401);
  expect((await app.inject({ url: list, headers: observer.headers })).json<PersonalHistoryPage>().entries).toEqual([]);
  const result = await app.inject({ url: list, headers: participant.headers });
  expect(result.statusCode, result.body).toBe(200);
  expect(result.headers['cache-control']).toBe('private, no-store');
  expect(result.body).not.toMatch(/private description|private-value|private order reference|private payment reference|private line item|private dinner|Secret renamed lamp/);
  expect(result.json<PersonalHistoryPage>().entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, kind: 'purchase', status: 'completed', role: 'participant', mode: 'reported',
      merchant: 'Actual Appliances', date: '2026-10-15', agreed: true, ownShareCents: participantShareCents, groupTotalCents: 10000,
      paymentActivity: 'reported', groupId, version: 3 }),
    expect.objectContaining({ id: receiptId, kind: 'receipt', status: 'completed', mode: 'reported',
      item: 'Restaurant Bistro', groupTotalCents: 8000, ownShareCents: 4000, agreed: true, date: '2026-11-20', version: 4 }),
    expect.objectContaining({ id: revisedPropId, kind: 'purchase', status: 'revised', mode: 'planned', item: 'Old shared lamp', version: 2 }),
    expect.objectContaining({ id: cancelledProp, kind: 'purchase', status: 'cancelled', mode: 'planned' }),
    expect.objectContaining({ id: expiredProp, kind: 'purchase', status: 'failed', mode: 'sandbox' }),
    expect.objectContaining({ id: refundedProp, kind: 'purchase', status: 'refunded', mode: 'sandbox' }),
    expect.objectContaining({ id: cancelledReceiptId, kind: 'receipt', status: 'cancelled' }),
  ]));
  // Multi-participant paymentActivity isolation: peer must not see participant's reported payment.
  const peerHistory = (await app.inject({ url: list, headers: peer.headers })).json<PersonalHistoryPage>().entries;
  expect(peerHistory.find(entry => entry.id === id)?.paymentActivity).toBeNull();
  // Search matches recorded merchant (#102).
  const merchantMatch = await app.inject({ url: list + '?search=Actual%20Appliances&from=2026-10-15&to=2026-10-15', headers: participant.headers });
  expect(merchantMatch.json<PersonalHistoryPage>().entries).toEqual([expect.objectContaining({ id })]);
  const filtered = await app.inject({ url: list + `?group=${groupId}&kind=receipt&status=completed&from=2026-11-20&to=2026-11-20&search=BISTRO`, headers: participant.headers });
  expect(filtered.json<PersonalHistoryPage>().entries).toEqual([expect.objectContaining({ id: receiptId })]);
  expect((await app.inject({ url: list + '?from=2026-11-21&to=2026-11-20', headers: participant.headers })).statusCode).toBe(400);
  expect((await app.inject({ url: list + '?before=invalid', headers: participant.headers })).statusCode).toBe(400);

  // Former member privacy: groupId/groupName hidden, group filter returns empty, renamed group name not searchable.
  await pool.query('UPDATE "group" SET name = $1 WHERE id = $2', ['RenamedSecretGroup', groupId]);
  await pool.query('DELETE FROM membership WHERE "groupId" = $1 AND "userId" = $2', [groupId, participant.id]);
  const former = await app.inject({ url: list, headers: participant.headers });
  expect(former.json<PersonalHistoryPage>().entries).toHaveLength(7);
  expect(former.json<PersonalHistoryPage>().entries.every(entry => entry.groupId === null && entry.groupName === null)).toBe(true);
  expect((await app.inject({ url: list + `?group=${groupId}`, headers: participant.headers })).json<PersonalHistoryPage>().entries).toEqual([]);
  expect((await app.inject({ url: list + '?search=RenamedSecretGroup', headers: participant.headers })).json<PersonalHistoryPage>().entries).toEqual([]);
  expect((await app.inject({ url: proposal, headers: participant.headers })).statusCode).toBe(404);
}, 15_000);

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
