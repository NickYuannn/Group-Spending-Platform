import { MAX_RECEIPT_CLAIMS } from '../shared/receiptClaims.js';
import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for receipt integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }), baseURL, pool);
const users: string[] = [];

async function signup(index: number) {
  const response = await app.inject({
    method: 'POST', url: '/api/auth/sign-up/email', remoteAddress: `192.0.2.${index + 151}`,
    headers: { origin: baseURL },
    payload: { email: `receipt-${randomUUID()}@example.test`, name: `Person ${index}`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  users.push(id);
  const cookies = response.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find(value => value?.includes('session_token='));
  if (!cookie) throw new Error('Missing session cookie');
  return { id, headers: { origin: baseURL, cookie: cookie.split(';')[0] } };
}

afterAll(async () => {
  try {
    await pool.query('DELETE FROM "group" WHERE "ownerId" = ANY($1::text[])', [users]);
    await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [users]);
  } finally {
    await app.close();
    await pool.end();
  }
});

function pngChunk(type: string, payload: Buffer) {
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length);
  chunk.write(type, 4);
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

it('keeps already-paid receipts group-scoped, reconciled by revision, and separate from proposals', async () => {
  const [creator, payer, outsider] = await Promise.all([0, 1, 2].map(signup));
  const group = await app.inject({ method: 'POST', url: '/api/groups', headers: creator.headers, payload: { name: 'Dinner' } });
  expect(group.statusCode).toBe(201);
  const groupId = group.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, payer.id]);
  const collection = `/api/groups/${groupId}/receipt-expenses`;
  const draft = {
    merchant: 'Dinner', purchasedOn: '2026-12-24', currency: 'USD', payerId: payer.id,
    participantIds: [creator.id, payer.id],
    items: [{ description: 'Tacos', quantity: 2, unitCents: 500, lineCents: 900, discountCents: 100 }],
    discountCents: 100, taxCents: 70, feeCents: 30, tipCents: 100, totalCents: 999,
  };
  expect((await app.inject({ url: collection })).statusCode).toBe(401);
  expect((await app.inject({ url: collection, headers: outsider.headers })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: collection, headers: outsider.headers, payload: draft })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: collection, headers: { ...creator.headers, origin: 'https://other.example' }, payload: draft })).statusCode).toBe(403);
  for (const invalid of [
    { ...draft, participantIds: [payer.id, outsider.id] }, { ...draft, participantIds: [payer.id, payer.id] },
    { ...draft, tipCents: 0.5 }, { ...draft, totalCents: 2_147_483_648 }, { ...draft, currency: 'EUR' },
    { ...draft, purchasedOn: '2026-02-30' }, { ...draft, merchant: '1234 5678 9012 3456' },
    { ...draft, merchant: 'Dinner\0' }, { ...draft, items: [{ ...draft.items[0], description: '\ud800' }] },
    { ...draft, participantIds: [payer.id, 'invalid\0member'] },
  ]) {
    expect((await app.inject({ method: 'POST', url: collection, headers: creator.headers, payload: invalid })).statusCode).toBe(400);
  }
  const created = await app.inject({ method: 'POST', url: collection, headers: creator.headers, payload: draft });
  expect(created.statusCode).toBe(201);
  const id = created.json().id as string;
  const url = `/api/receipt-expenses/${id}`;
  expect(created.json().revision).toMatchObject({
    ...draft, version: 1,
    reconciliation: { calculatedTotalCents: 1000, errors: ['Calculated total does not match the receipt total'] },
  });
  expect((await app.inject({ url: collection, headers: payer.headers })).json().expenses).toEqual([
    expect.objectContaining({ id, version: 1, purchasedOn: draft.purchasedOn, totalCents: 999 }),
  ]);
  expect((await app.inject({ url: `/api/groups/${groupId}/proposals`, headers: creator.headers })).json()).toEqual({ proposals: [] });
  expect((await app.inject({ url, headers: outsider.headers })).statusCode).toBe(404);
  expect((await app.inject({ url: `${url}/revisions/1`, headers: outsider.headers })).statusCode).toBe(404);

  const edit = (headers = creator.headers) => app.inject({
    method: 'PUT', url: `${url}/revision`, headers,
    payload: { expectedVersion: 1, receipt: { ...draft, totalCents: 1000 } },
  });
  expect((await edit(payer.headers)).statusCode).toBe(403);
  expect((await edit(outsider.headers)).statusCode).toBe(404);
  expect((await Promise.all([edit(), edit()])).map(response => response.statusCode).sort()).toEqual([200, 409]);
  expect((await app.inject({ url, headers: payer.headers })).json().revision).toMatchObject({
    version: 2, totalCents: 1000, reconciliation: { errors: [] },
  });
  expect((await app.inject({ url: `${url}/revisions/1`, headers: payer.headers })).json().revision).toMatchObject({
    version: 1, totalCents: 999,
  });
  await expect(pool.query('UPDATE receipt_revision SET "totalCents" = 0 WHERE "expenseId" = $1', [id])).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query('DELETE FROM receipt_revision WHERE "expenseId" = $1', [id])).rejects.toMatchObject({ code: '23514' });

  const attachment = `${url}/attachment`;
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const header = pngChunk('IHDR', Buffer.from('00000001000000010802000000', 'hex'));
  const data = pngChunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0])));
  const end = pngChunk('IEND', Buffer.alloc(0));
  const metadata = pngChunk('tEXt', Buffer.from('Comment\0private metadata'));
  const png = Buffer.concat([signature, header, metadata, data, end]);
  const upload = (pngBase64: string, headers = creator.headers, redacted = true) =>
    app.inject({ method: 'PUT', url: attachment, headers, payload: { pngBase64, redacted } });
  expect((await upload('aGVsbG8=')).statusCode).toBe(400);
  const encodedPng = (imageHeader: Buffer, imageData: Buffer) =>
    Buffer.concat([signature, pngChunk('IHDR', imageHeader), pngChunk('IDAT', imageData), end]).toString('base64');
  const headerBytes = header.subarray(8, -4);
  const invalidHeader = Buffer.from(headerBytes);
  invalidHeader[9] = 1;
  for (const malformed of [
    encodedPng(invalidHeader, data.subarray(8, -4)),
    encodedPng(headerBytes, Buffer.from('corrupt compression')),
    encodedPng(headerBytes, deflateSync(Buffer.from([5, 0, 0, 0]))),
    encodedPng(headerBytes, deflateSync(Buffer.alloc(20))),
  ]) {
    expect((await upload(malformed)).statusCode).toBe(400);
  }
  expect((await upload(png.toString('base64'), creator.headers, false)).statusCode).toBe(400);
  expect((await upload(png.toString('base64'), payer.headers)).statusCode).toBe(403);
  expect((await upload(png.toString('base64'), outsider.headers)).statusCode).toBe(404);
  expect((await upload(png.toString('base64'))).statusCode).toBe(200);
  expect((await app.inject({ url: attachment, headers: outsider.headers })).statusCode).toBe(404);
  const downloaded = await app.inject({ url: attachment, headers: payer.headers });
  expect(downloaded.statusCode).toBe(200);
  expect(downloaded.headers).toMatchObject({
    'cache-control': 'private, no-store', 'content-disposition': 'attachment; filename="receipt.png"',
    'x-content-type-options': 'nosniff',
  });
  expect(downloaded.rawPayload.equals(Buffer.concat([signature, header, data, end]))).toBe(true);
  await pool.query('UPDATE receipt_attachment SET "expiresAt" = now() - interval \'1 second\' WHERE "expenseId" = $1', [id]);
  expect((await app.inject({ url: attachment, headers: payer.headers })).statusCode).toBe(404);
  expect((await app.inject({ url, headers: payer.headers })).json().hasAttachment).toBe(false);
  expect((await upload(png.toString('base64'))).statusCode).toBe(200);
  expect((await app.inject({ method: 'DELETE', url: attachment, headers: creator.headers })).statusCode).toBe(200);
  expect((await app.inject({ url: attachment, headers: payer.headers })).statusCode).toBe(404);
});


it('serializes quantity claims, requires shared consent, and leaves unclaimed units open', async () => {
  const [payer, guest, observer, outsider] = await Promise.all([3, 4, 5, 6].map(signup));
  const group = await app.inject({
    method: 'POST', url: '/api/groups', headers: payer.headers, payload: { name: 'Receipt claims' },
  });
  expect(group.statusCode).toBe(201);
  const groupId = group.json().id;
  await pool.query('INSERT INTO membership ("groupId", "userId") SELECT $1, unnest($2::text[])',
    [groupId, [guest.id, observer.id]]);
  const draft = {
    merchant: 'Dinner', purchasedOn: '2026-12-24', currency: 'USD', payerId: payer.id,
    participantIds: [payer.id, guest.id],
    items: [
      { description: 'Taco', quantity: 2, unitCents: 501, lineCents: 1001, discountCents: 1 },
      { description: 'Taco', quantity: 1, unitCents: 300, lineCents: 300, discountCents: 0 },
    ],
    discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0, totalCents: 1301,
  };
  const created = await app.inject({
    method: 'POST', url: '/api/groups/' + groupId + '/receipt-expenses', headers: payer.headers, payload: draft,
  });
  expect(created.statusCode).toBe(201);
  const url = '/api/receipt-expenses/' + created.json().id;
  type Actor = typeof payer;
  const post = (actor: Actor, payload: object) =>
    app.inject({ method: 'POST', url: url + '/claims', headers: actor.headers, payload });
  const request = { action: 'claim', expectedVersion: 1, claimId: randomUUID(), lineIndex: 0, quantity: 1, shareWith: [guest.id] };
  expect((await post(outsider, request)).statusCode).toBe(404);
  expect((await post(observer, request)).statusCode).toBe(403);
  expect((await post(payer, { ...request, shareWith: [observer.id] })).statusCode).toBe(400);
  expect((await post(payer, request)).json().revision).toMatchObject({
    version: 2,
    claimSummary: [
      { claimedQuantity: 0, reservedQuantity: 1, remainingCents: 1001,
        assignments: [{ amountCents: 501, pendingIds: [guest.id], shares: [] }] },
      { availableQuantity: 1, assignments: [] },
    ],
  });
  expect((await post(payer, request)).json().revision.version).toBe(2);
  const decision = { action: 'accept', claimId: request.claimId, expectedVersion: 2 };
  expect((await post(payer, decision)).statusCode).toBe(403);
  expect((await post(guest, decision)).json().revision.claimSummary[0]).toMatchObject({
    claimedQuantity: 1, remainingCents: 500, assignments: [{ pendingIds: [], shares: [
      { userId: expect.any(String), amountCents: 251 }, { userId: expect.any(String), amountCents: 250 },
    ] }],
  });
  const last = { action: 'claim', expectedVersion: 3, lineIndex: 0, quantity: 1, shareWith: [] };
  const race = await Promise.all([payer, guest].map(person => post(person, { ...last, claimId: randomUUID() })));
  expect(race.map(result => result.statusCode).sort()).toEqual([200, 409]);
  const previewUrl = url + '/split-preview';
  const preview = (person: Actor, expectedVersion: number) => app.inject({
    method: 'POST', url: previewUrl, headers: person.headers, payload: { expectedVersion },
  });
  expect((await preview(outsider, 4)).statusCode).toBe(404);
  expect((await preview(observer, 4)).statusCode).toBe(403);
  expect((await preview(payer, 3)).statusCode).toBe(409);
  expect((await preview(payer, 4)).json().split).toMatchObject({
    ready: false, errors: ['Finish claiming all units on line 2'],
  });
  const current = race.find(result => result.statusCode === 200)?.json().revision;
  expect(current).toMatchObject({ version: 4, claimSummary: [
    { claimedQuantity: 2, remainingCents: 0 }, { claimedQuantity: 0, remainingCents: 300 },
  ] });
  expect((await post(payer, { ...last, expectedVersion: 4, claimId: randomUUID() })).statusCode).toBe(409);
  expect((await post(guest, { action: 'decline', expectedVersion: 4, claimId: request.claimId })).json().revision)
    .toMatchObject({ version: 5, claimSummary: [{ claimedQuantity: 1, remainingCents: 501 }, { remainingCents: 300 }] });
  const historical = await app.inject({ url: url + '/revisions/4', headers: payer.headers });
  expect(historical.json().revision.claimSummary[0]).toMatchObject({ claimedQuantity: 2, remainingCents: 0 });
  const corrected = await app.inject({
    method: 'PUT', url: url + '/revision', headers: payer.headers, payload: { expectedVersion: 5, receipt: draft },
  });
  expect(corrected.json().revision).toMatchObject({ version: 6, claims: [] });

  const claims = Array.from({ length: MAX_RECEIPT_CLAIMS }, () => ({
    id: randomUUID(), lineIndex: 0, quantity: 1, ownerId: payer.id, extraCentUnits: 0,
    invitedIds: [], acceptedIds: [],
  }));
  await pool.query(
    `INSERT INTO receipt_revision ("expenseId", version, merchant, "purchasedOn", currency, "payerId",
        "participantIds", items, claims, "discountCents", "taxCents", "feeCents", "tipCents", "totalCents", "createdBy")
     SELECT "expenseId", 7, merchant, "purchasedOn", currency, "payerId", "participantIds",
        $2, $3, 0, 0, 0, 0, 0, "createdBy"
     FROM receipt_revision WHERE "expenseId" = $1 AND version = 6`,
    [created.json().id, JSON.stringify([{ ...draft.items[0], quantity: MAX_RECEIPT_CLAIMS + 1, unitCents: 0, lineCents: 0, discountCents: 0 }]), JSON.stringify(claims)],
  );
  const oneMore = { action: 'claim', expectedVersion: 7, claimId: randomUUID(), lineIndex: 0, quantity: 1, shareWith: [] };
  expect((await post(payer, oneMore)).statusCode).toBe(409);
  expect((await post(payer, { ...oneMore, claimId: claims[0].id })).statusCode).toBe(200);
  expect((await post(payer, { action: 'unclaim', expectedVersion: 7, claimId: claims[0].id })).json().revision.version).toBe(8);
  expect((await post(payer, { ...oneMore, expectedVersion: 8 })).json().revision.version).toBe(9);
});


it('previews exact current receipt splits without persisting an obligation', async () => {
  const payer = await signup(7);
  const group = await app.inject({
    method: 'POST', url: '/api/groups', headers: payer.headers, payload: { name: 'Receipt split preview' },
  });
  expect(group.statusCode).toBe(201);
  const draft = {
    merchant: 'Dinner', purchasedOn: '2026-12-24', currency: 'USD', payerId: payer.id, participantIds: [payer.id],
    items: [{ description: 'Taco', quantity: 1, unitCents: 501, lineCents: 500, discountCents: 1 }],
    discountCents: 1, taxCents: 20, feeCents: 10, tipCents: 51, totalCents: 580,
  };
  const created = await app.inject({
    method: 'POST', url: '/api/groups/' + group.json().id + '/receipt-expenses', headers: payer.headers, payload: draft,
  });
  expect(created.statusCode).toBe(201);
  const url = '/api/receipt-expenses/' + created.json().id;
  const claimed = await app.inject({
    method: 'POST', url: url + '/claims', headers: payer.headers,
    payload: { action: 'claim', expectedVersion: 1, claimId: randomUUID(), lineIndex: 0, quantity: 1, shareWith: [] },
  });
  expect(claimed.statusCode).toBe(200);
  const response = await app.inject({
    method: 'POST', url: url + '/split-preview', headers: payer.headers, payload: { expectedVersion: 2 },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ version: 2, split: {
    ready: true, totalCents: 580, participants: [{ userId: payer.id, itemCents: 500, totalCents: 580 }],
  } });
  expect((await app.inject({ url, headers: payer.headers })).json().revision.version).toBe(2);
});
