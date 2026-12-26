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
