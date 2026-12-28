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
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
let mockExtraction: (image: Buffer) => Promise<unknown> = async () => null;
const app = buildApp(auth, baseURL, pool, undefined, undefined, undefined, image => mockExtraction(image));
const users: string[] = [];
const reimbursementFixture = new Set<string>();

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
    const removableUsers = users.filter(id => !reimbursementFixture.has(id));
    await pool.query('DELETE FROM "group" WHERE "ownerId" = ANY($1::text[])', [removableUsers]);
    await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [removableUsers]);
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
  const cancel = await app.inject({
    method: 'POST', url: url + '/cancel', headers: payer.headers, payload: { expectedVersion: 2 },
  });
  expect(cancel.json()).toMatchObject({ cancelled: true, version: 2 });
  expect((await app.inject({
    method: 'POST', url: url + '/confirm', headers: payer.headers,
    payload: { expectedVersion: 2, splitKey: response.json().splitKey, acceptPayerRole: true },
  })).statusCode).toBe(409);

});


it('requires everyone to confirm the current split and records only unverified reimbursement activity', async () => {
  const [payer, member, stranger] = await Promise.all([8, 9, 10].map(signup));
  const group = await app.inject({ method: 'POST', url: '/api/groups', headers: payer.headers, payload: { name: 'Confirmed dinner' } });
  expect(group.statusCode).toBe(201);
  const groupId = group.json().id;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  const receipt = {
    merchant: 'Dinner', purchasedOn: '2026-12-24', currency: 'USD', payerId: payer.id,
    participantIds: [member.id, payer.id],
    items: [{ description: 'Taco', quantity: 2, unitCents: 500, lineCents: 1000, discountCents: 0 }],
    discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0, totalCents: 1000,
  };
  const created = await app.inject({
    method: 'POST', url: '/api/groups/' + groupId + '/receipt-expenses', headers: payer.headers, payload: receipt,
  });
  expect(created.statusCode).toBe(201);
  const url = '/api/receipt-expenses/' + created.json().id;
  const send = (person: typeof payer, path: string, payload: object, method: 'POST' | 'PUT' = 'POST') =>
    app.inject({ method, url: url + '/' + path, headers: person.headers, payload });
  const claim = (person: typeof payer, expectedVersion: number) => send(person, 'claims', {
    action: 'claim', expectedVersion, claimId: randomUUID(), lineIndex: 0, quantity: 1, shareWith: [],
  });
  expect((await claim(payer, 1)).statusCode).toBe(200);
  expect((await claim(member, 2)).statusCode).toBe(200);
  const preview = (person: typeof payer, expectedVersion: number) => send(person, 'split-preview', { expectedVersion });
  const first = (await preview(payer, 3)).json();
  const confirm = (person: typeof payer, expectedVersion: number, splitKey: string, acceptPayerRole: boolean) =>
    send(person, 'confirm', { expectedVersion, splitKey, acceptPayerRole });
  expect((await confirm(stranger, 3, first.splitKey, false)).statusCode).toBe(404);
  expect((await confirm(payer, 3, first.splitKey, false)).statusCode).toBe(400);
  expect((await confirm(payer, 3, first.splitKey, true)).json().finalized).toBe(false);
  const initialReport = { action: 'report', expectedVersion: 3, amountCents: 200, method: 'cash', idempotencyKey: randomUUID() };
  expect((await send(member, 'reimbursements', initialReport)).statusCode).toBe(409);
  expect((await send(payer, 'revision', { expectedVersion: 3, receipt }, 'PUT')).statusCode).toBe(200);
  expect((await confirm(member, 3, first.splitKey, false)).statusCode).toBe(409);
  expect((await claim(payer, 4)).statusCode).toBe(200);
  expect((await claim(member, 5)).statusCode).toBe(200);
  const current = (await preview(payer, 6)).json();
  expect(current.confirmations).toEqual([]);
  expect((await confirm(member, 6, current.splitKey, false)).json().finalized).toBe(false);
  expect((await confirm(payer, 6, current.splitKey, true)).json().finalized).toBe(true);
  const receiptId = created.json().id;
  await expect(pool.query(
    'UPDATE receipt_split SET allocations = $2 WHERE "expenseId" = $1 AND version = 6',
    [receiptId, '[]'],
  )).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query(
    'DELETE FROM receipt_split_confirmation WHERE "expenseId" = $1 AND version = 6',
    [receiptId],
  )).rejects.toMatchObject({ code: '23514' });

  expect((await preview(payer, 6)).json().reimbursements).toMatchObject([
    { userId: member.id, recipientUserId: payer.id, owedCents: 500, outstandingCents: 500, bankVerified: false },
  ]);
  const report = { ...initialReport, expectedVersion: 6 };
  expect((await send(payer, 'reimbursements', report)).statusCode).toBe(400);
  for (const person of [payer, member]) reimbursementFixture.add(person.id);
  expect((await send(member, 'reimbursements', { ...report, reference: 'Invalid\u0000reference' })).statusCode).toBe(400);
  const recorded = await send(member, 'reimbursements', report);
  expect(recorded.statusCode).toBe(201);
  const replay = await send(member, 'reimbursements', report);
  expect(replay.json().id).toBe(recorded.json().id);
  expect((await send(member, 'reimbursements', { ...report, amountCents: 201 })).statusCode).toBe(409);

  expect((await send(payer, 'reimbursements', {
    action: 'correct', expectedVersion: 6, payerId: member.id, direction: 'credit', amountCents: 400,
    note: 'Would exceed the balance after pending reports', idempotencyKey: randomUUID(),
  })).statusCode).toBe(409);

  const dispute = { action: 'dispute', expectedVersion: 6, payerId: member.id, note: 'Please check the amount', idempotencyKey: randomUUID() };
  expect((await send(member, 'reimbursements', dispute)).statusCode).toBe(403);
  const newerReport = await send(member, 'reimbursements', { ...report, idempotencyKey: randomUUID(), amountCents: 1 });
  expect(newerReport.statusCode).toBe(201);
  const staleDispute = await send(payer, 'reimbursements', { ...dispute, expectedLastEventId: recorded.json().id });
  expect(staleDispute.statusCode).toBe(409);
  expect(staleDispute.json().error).toContain('history changed');
  const reviewed = { ...dispute, expectedLastEventId: newerReport.json().id };
  const disputed = await send(payer, 'reimbursements', reviewed);
  expect(disputed.statusCode).toBe(201);
  expect((await send(payer, 'reimbursements', reviewed)).json()).toEqual(disputed.json());
  expect((await preview(member, 6)).json().reimbursements[0]).toMatchObject({ status: 'DISPUTED', netConfirmedCents: 0 });
  expect((await send(member, 'reimbursements', { ...report, idempotencyKey: randomUUID() })).statusCode).toBe(201);
  const received = { action: 'confirm', expectedVersion: 6, payerId: member.id, confirmedAmountCents: 200, idempotencyKey: randomUUID() };
  expect((await send(payer, 'reimbursements', received)).statusCode).toBe(201);
  expect((await preview(member, 6)).json().reimbursements[0]).toMatchObject({
    netConfirmedCents: 200, outstandingCents: 300, bankVerified: false,
  });
  const correction = { action: 'correct', expectedVersion: 6, payerId: member.id, direction: 'debit', amountCents: 50,
    note: 'Corrected observed amount', idempotencyKey: randomUUID() };
  expect((await send(payer, 'reimbursements', { ...correction, amountCents: 201 })).statusCode).toBe(409);
  expect((await send(payer, 'reimbursements', correction)).statusCode).toBe(201);
  expect((await preview(member, 6)).json().reimbursements[0]).toMatchObject({
    netConfirmedCents: 150, outstandingCents: 350,
  });
  expect((await send(payer, 'cancel', { expectedVersion: 6 })).statusCode).toBe(409);
  expect((await send(payer, 'revision', { expectedVersion: 6, receipt }, 'PUT')).statusCode).toBe(409);
});

it('scopes receipt extraction to the group, validates suggestions and keeps manual creation separate', async () => {
  const [creator, outsider] = await Promise.all([11, 12].map(signup));
  const group = await app.inject({ method: 'POST', url: '/api/groups', headers: creator.headers, payload: { name: 'Receipt OCR' } });
  expect(group.statusCode).toBe(201);
  const collection = `/api/groups/${group.json().id}/receipt-expenses`;
  const url = `${collection}/extract`;
  const image = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    pngChunk('tEXt', Buffer.from('Comment\0private marker')),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const payload = { redacted: true, pngBase64: image.toString('base64') };
  const extract = (headers = creator.headers, body = payload) => app.inject({ method: 'POST', url, headers, payload: body });
  let calls = 0;
  const suggestions = {
    merchant: 'Corner Cafe', purchasedOn: null, subtotalCents: null,
    items: [{ description: 'Coffee', quantity: null, unitCents: null, lineCents: 350, discountCents: null, uncertain: true }],
    discountCents: null, taxCents: null, feeCents: null, tipCents: null, totalCents: 400, uncertainFields: [],
  };
  mockExtraction = async sanitized => {
    calls += 1;
    expect(sanitized.includes(Buffer.from('private marker'))).toBe(false);
    return suggestions;
  };
  expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
  expect((await extract(outsider.headers)).statusCode).toBe(404);
  expect((await extract({ ...creator.headers, origin: 'https://other.example' })).statusCode).toBe(403);
  expect((await extract(creator.headers, { ...payload, redacted: false })).statusCode).toBe(400);
  expect((await extract(creator.headers, { ...payload, pngBase64: 'bm90IGEgcG5n' })).statusCode).toBe(400);
  expect(calls).toBe(0);

  const preview = await extract();
  expect(preview.statusCode).toBe(200);
  expect(preview.headers['cache-control']).toBe('private, no-store');
  expect(preview.json()).toMatchObject({ status: 'review_required', suggestions, warnings: { uncertainRows: [0], missingRows: [0] } });
  expect(calls).toBe(1);
  expect((await app.inject({ url: collection, headers: creator.headers })).json()).toEqual({ expenses: [] });

  mockExtraction = async () => ({ ...suggestions, totalCents: '400' });
  expect((await extract()).json()).toEqual({ status: 'manual_entry', reason: 'provider_failed' });
  mockExtraction = async () => { throw new Error('private provider failure'); };
  const failure = await extract();
  expect(failure.statusCode).toBe(503);
  expect(failure.json()).toEqual({ status: 'manual_entry', reason: 'provider_failed' });
  const disabledApp = buildApp(auth, baseURL, pool);
  try {
    const disabled = await disabledApp.inject({ method: 'POST', url, headers: creator.headers, payload });
    expect(disabled.statusCode).toBe(503);
    expect(disabled.json()).toEqual({ status: 'manual_entry', reason: 'provider_unavailable' });
  } finally {
    await disabledApp.close();
  }
  const draft = {
    merchant: 'Corner Cafe', purchasedOn: '2026-12-24', currency: 'USD', payerId: creator.id, participantIds: [creator.id],
    items: [{ description: 'Coffee', quantity: 1, unitCents: 350, lineCents: 350, discountCents: 0 }],
    discountCents: 0, taxCents: 50, feeCents: 0, tipCents: 0, totalCents: 400,
  };
  const saved = await app.inject({ method: 'POST', url: collection, headers: creator.headers, payload: draft });
  expect(saved.statusCode).toBe(201);
  expect(saved.json().revision.reconciliation.errors).toEqual([]);
});
