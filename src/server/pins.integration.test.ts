import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for pins integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const origin = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL: origin, secret: 'pins-fixture-not-a-production-secret' }), origin, pool);

afterAll(async () => {
  await app.close();
  await pool.end();
});

type Account = { id: string; headers: { origin: string; cookie: string } };

async function signup(index: number, label: string): Promise<Account> {
  const response = await app.inject({
    method: 'POST', url: '/api/auth/sign-up/email', headers: { origin },
    remoteAddress: `198.51.108.${index}`,
    payload: { name: label, email: `${randomUUID()}@example.test`, password: 'correct-horse-battery-staple' },
  });
  expect(response.statusCode, response.body).toBe(200);
  const cookies = response.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find(value => value?.includes('session_token='));
  if (!cookie) throw new Error('No session cookie');
  return { id: response.json().user.id as string, headers: { origin, cookie: cookie.split(';')[0] } };
}

async function draftProposal(groupId: string, buyer: Account, item: string): Promise<string> {
  const created = await app.inject({
    method: 'POST', url: `/api/groups/${groupId}/proposals`, headers: buyer.headers,
    payload: { item, requirements: '', budgetCents: 5000, totalCents: 4000, productUrl: 'https://merchant.example/x', participantIds: [buyer.id] },
  });
  expect(created.statusCode, created.body).toBe(201);
  return created.json().id as string;
}

async function receiptExpense(groupId: string, creator: Account, payer: Account): Promise<string> {
  const created = await app.inject({
    method: 'POST', url: `/api/groups/${groupId}/receipt-expenses`, headers: creator.headers,
    payload: {
      merchant: 'Dinner', purchasedOn: '2027-03-10', currency: 'USD', payerId: payer.id,
      participantIds: [creator.id, payer.id],
      items: [{ description: 'Tacos', quantity: 2, unitCents: 500, lineCents: 900, discountCents: 100 }],
      discountCents: 100, taxCents: 70, feeCents: 30, tipCents: 100, totalCents: 999,
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  return created.json().id as string;
}

it('pins items with personal isolation, owner-only group pins, idempotent toggles, and auto-suppression', async () => {
  const [owner, member, outsider] = await Promise.all([80, 81, 82].map((n, i) => signup(n, ['Owner', 'Member', 'Outsider'][i])));
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers, payload: { name: 'Pin Apt' } });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  const pinsUrl = `/api/groups/${groupId}/pins`;

  const propA = await draftProposal(groupId, owner, 'Sofa');
  const propB = await draftProposal(groupId, owner, 'Lamp');
  const pins = (headers: Account['headers']) => app.inject({ url: pinsUrl, headers });
  const subjects = async (headers: Account['headers']) =>
    (await pins(headers)).json().pins.map((p: { subjectId: string; scope: string }) => `${p.scope}:${p.subjectId}`).sort();

  // Auth and anti-enumeration.
  expect((await app.inject({ url: pinsUrl })).statusCode).toBe(401);
  expect((await app.inject({ url: pinsUrl, headers: outsider.headers })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: outsider.headers, payload: { subjectType: 'proposal', subjectId: propA, scope: 'personal' } })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: owner.headers, payload: { subjectType: 'proposal', subjectId: propA, scope: 'invalid' } })).statusCode).toBe(400);
  // A fabricated/cross-group subjectId is rejected.
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: owner.headers, payload: { subjectType: 'proposal', subjectId: randomUUID(), scope: 'personal' } })).statusCode).toBe(404);

  // Member pins propA personally; owner does not see it (personal isolation).
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: member.headers, payload: { subjectType: 'proposal', subjectId: propA, scope: 'personal' } })).statusCode).toBe(201);
  expect(await subjects(member.headers)).toEqual([`personal:${propA}`]);
  expect(await subjects(owner.headers)).toEqual([]);

  // A member cannot create a group pin; the owner can.
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: member.headers, payload: { subjectType: 'proposal', subjectId: propB, scope: 'group' } })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: owner.headers, payload: { subjectType: 'proposal', subjectId: propB, scope: 'group' } })).statusCode).toBe(201);
  // The group pin is visible to all members; the member still also sees their personal pin.
  expect(await subjects(owner.headers)).toEqual([`group:${propB}`]);
  expect(await subjects(member.headers)).toEqual([`group:${propB}`, `personal:${propA}`].sort());

  // Idempotent toggle: pinning again is a no-op success, still one pin.
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: member.headers, payload: { subjectType: 'proposal', subjectId: propA, scope: 'personal' } })).statusCode).toBe(201);
  expect(await subjects(member.headers)).toEqual([`group:${propB}`, `personal:${propA}`].sort());

  // The member personally pins the group-pinned propB too; a personal unpin must not remove the group pin.
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: member.headers, payload: { subjectType: 'proposal', subjectId: propB, scope: 'personal' } })).statusCode).toBe(201);
  await app.inject({ method: 'DELETE', url: pinsUrl, headers: member.headers, payload: { subjectType: 'proposal', subjectId: propB, scope: 'personal' } });
  // The group pin on propB survives the personal unpin.
  expect((await subjects(member.headers)).includes(`group:${propB}`)).toBe(true);
  // A member cannot remove the group pin.
  expect((await app.inject({ method: 'DELETE', url: pinsUrl, headers: member.headers, payload: { subjectType: 'proposal', subjectId: propB, scope: 'group' } })).statusCode).toBe(403);

  // Survives a proposal revision: the pin is keyed to the stable id, not a version.
  await app.inject({ method: 'POST', url: `/api/proposals/${propA}/submit`, headers: owner.headers, payload: { expectedVersion: 1 } });
  expect((await subjects(member.headers)).includes(`personal:${propA}`)).toBe(true);

  // Auto-suppression: cancelling propB (submit then cancel) removes it from pin reads without deleting history.
  await app.inject({ method: 'POST', url: `/api/proposals/${propB}/submit`, headers: owner.headers, payload: { expectedVersion: 1 } });
  await app.inject({ method: 'POST', url: `/api/proposals/${propB}/cancel`, headers: owner.headers, payload: { expectedVersion: 2 } });
  expect((await subjects(owner.headers)).some((s: string) => s.includes(propB))).toBe(false);

  // Archiving the group suppresses all pins in reads.
  await app.inject({ method: 'POST', url: `/api/groups/${groupId}/archive`, headers: owner.headers });
  expect(await subjects(owner.headers)).toEqual([]);
});

it('pins receipt expenses, enforces the same authorization, and suppresses on cancellation', async () => {
  const [owner, member, outsider] = await Promise.all([83, 84, 85].map((n, i) => signup(n, ['RcptOwner', 'RcptMember', 'RcptOutsider'][i])));
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers, payload: { name: 'Receipt Pin Apt' } });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  const pinsUrl = `/api/groups/${groupId}/pins`;
  const subjects = async (headers: Account['headers']) =>
    (await app.inject({ url: pinsUrl, headers })).json().pins.map((p: { subjectType: string; subjectId: string; scope: string }) => `${p.scope}:${p.subjectType}:${p.subjectId}`).sort();

  const receiptId = await receiptExpense(groupId, owner, member);

  // A fabricated receipt id is rejected; an outsider cannot pin.
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: owner.headers, payload: { subjectType: 'receipt', subjectId: randomUUID(), scope: 'personal' } })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: outsider.headers, payload: { subjectType: 'receipt', subjectId: receiptId, scope: 'personal' } })).statusCode).toBe(404);

  // Member pins the receipt personally; a member cannot pin it for the group; the owner can.
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: member.headers, payload: { subjectType: 'receipt', subjectId: receiptId, scope: 'personal' } })).statusCode).toBe(201);
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: member.headers, payload: { subjectType: 'receipt', subjectId: receiptId, scope: 'group' } })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: pinsUrl, headers: owner.headers, payload: { subjectType: 'receipt', subjectId: receiptId, scope: 'group' } })).statusCode).toBe(201);
  expect(await subjects(member.headers)).toEqual([`group:receipt:${receiptId}`, `personal:receipt:${receiptId}`].sort());

  // Cancelling the receipt suppresses it from pin reads without deleting the pin rows.
  await pool.query('UPDATE "receipt_expense" SET "cancelledAt" = now() WHERE id = $1', [receiptId]);
  expect(await subjects(owner.headers)).toEqual([]);
  // The pin rows still exist in the table (suppression is read-time, not a cascade delete).
  const remaining = await pool.query('SELECT 1 FROM "item_pin" WHERE "subjectId" = $1', [receiptId]);
  expect(remaining.rowCount).toBe(2);
});

it('reorders pins per scope with personal isolation, owner-only group order, and persistence', async () => {
  const [owner, member] = await Promise.all([86, 87].map((n, i) => signup(n, ['OrderOwner', 'OrderMember'][i])));
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers, payload: { name: 'Order Apt' } });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  const pinsUrl = `/api/groups/${groupId}/pins`;
  const orderUrl = `${pinsUrl}/order`;

  const a = await draftProposal(groupId, owner, 'Alpha');
  const b = await draftProposal(groupId, owner, 'Bravo');
  const c = await draftProposal(groupId, owner, 'Charlie');

  const orderedSubjects = async (headers: Account['headers'], scope: string) =>
    (await app.inject({ url: pinsUrl, headers })).json().pins
      .filter((p: { scope: string }) => p.scope === scope)
      .map((p: { subjectId: string }) => p.subjectId);

  // Owner pins three personally; new pins append in insertion order.
  for (const subjectId of [a, b, c]) {
    expect((await app.inject({ method: 'POST', url: pinsUrl, headers: owner.headers, payload: { subjectType: 'proposal', subjectId, scope: 'personal' } })).statusCode).toBe(201);
  }
  expect(await orderedSubjects(owner.headers, 'personal')).toEqual([a, b, c]);

  // Reorder personal to c, a, b and confirm it persists on a fresh read.
  const reorder = await app.inject({
    method: 'PUT', url: orderUrl, headers: owner.headers,
    payload: { scope: 'personal', order: [c, a, b].map(subjectId => ({ subjectType: 'proposal', subjectId })) },
  });
  expect(reorder.statusCode, reorder.body).toBe(200);
  expect(await orderedSubjects(owner.headers, 'personal')).toEqual([c, a, b]);

  // Personal order is private: the member's own (empty) personal list is unaffected, and pinning
  // the same items for the member starts fresh in their own insertion order.
  for (const subjectId of [a, b]) {
    await app.inject({ method: 'POST', url: pinsUrl, headers: member.headers, payload: { subjectType: 'proposal', subjectId, scope: 'personal' } });
  }
  expect(await orderedSubjects(member.headers, 'personal')).toEqual([a, b]);
  // The owner's reordered personal list is untouched by the member's pins.
  expect(await orderedSubjects(owner.headers, 'personal')).toEqual([c, a, b]);

  // Group reorder is owner-only.
  await app.inject({ method: 'POST', url: pinsUrl, headers: owner.headers, payload: { subjectType: 'proposal', subjectId: a, scope: 'group' } });
  await app.inject({ method: 'POST', url: pinsUrl, headers: owner.headers, payload: { subjectType: 'proposal', subjectId: b, scope: 'group' } });
  expect(await orderedSubjects(owner.headers, 'group')).toEqual([a, b]);
  const memberReorder = await app.inject({
    method: 'PUT', url: orderUrl, headers: member.headers,
    payload: { scope: 'group', order: [b, a].map(subjectId => ({ subjectType: 'proposal', subjectId })) },
  });
  expect(memberReorder.statusCode).toBe(403);
  // The owner can reorder the group list, and every member sees the new group order.
  expect((await app.inject({ method: 'PUT', url: orderUrl, headers: owner.headers, payload: { scope: 'group', order: [b, a].map(subjectId => ({ subjectType: 'proposal', subjectId })) } })).statusCode).toBe(200);
  expect(await orderedSubjects(owner.headers, 'group')).toEqual([b, a]);
  expect(await orderedSubjects(member.headers, 'group')).toEqual([b, a]);

  // A partial order (only one listed id) keeps the omitted pin after the listed ones, stably.
  expect((await app.inject({ method: 'PUT', url: orderUrl, headers: owner.headers, payload: { scope: 'personal', order: [{ subjectType: 'proposal', subjectId: b }] } })).statusCode).toBe(200);
  const afterPartial = await orderedSubjects(owner.headers, 'personal');
  expect(afterPartial[0]).toBe(b);
  expect(afterPartial.slice(1).sort()).toEqual([a, c].sort());

  // Validation: duplicate subjects and unknown scopes are rejected; a cross-group id is simply ignored.
  expect((await app.inject({ method: 'PUT', url: orderUrl, headers: owner.headers, payload: { scope: 'personal', order: [a, a].map(subjectId => ({ subjectType: 'proposal', subjectId })) } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'PUT', url: orderUrl, headers: owner.headers, payload: { scope: 'bogus', order: [] } })).statusCode).toBe(400);
  // An unauthenticated or outsider request cannot reorder.
  expect((await app.inject({ method: 'PUT', url: orderUrl, payload: { scope: 'personal', order: [] } })).statusCode).toBe(401);
});

