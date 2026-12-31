import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import type { RecurringTerms } from '../shared/recurring.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for recurring-template integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const origin = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL: origin, secret: 'test-only-recurring-template-local-fixture' }), origin, pool);

afterAll(async () => {
  await app.close();
  await pool.end();
});

async function signup(index: number) {
  const response = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', remoteAddress: `198.51.100.${index}`,
    headers: { origin }, payload: { name: `Recurring fixture ${index}`, email: randomUUID() + '@example.test', password: 'correct-horse-battery-staple' } });
  expect(response.statusCode).toBe(200);
  const values = response.headers['set-cookie'];
  const cookie = (Array.isArray(values) ? values : [values]).find(value => value?.includes('session_token='));
  if (!cookie) throw new Error('No session cookie');
  return { id: response.json().user.id as string, headers: { origin, cookie: cookie.split(';')[0] } };
}

it('requires unanimous exact-version consent, protects history, and invalidates consent on membership replacement', async () => {
  const [owner, member, outsider] = await Promise.all([201, 202, 203].map(signup));
  const createdGroup = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers, payload: { name: 'Recurring fixtures' } });
  expect(createdGroup.statusCode).toBe(201);
  const groupId = createdGroup.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  const path = `/api/groups/${groupId}/recurring-templates`;
  const terms: RecurringTerms = { title: 'Internet', dayOfMonth: 15, startsOn: '2027-01-01', endsOn: null,
    timeZone: 'America/New_York', payerKey: 'u:' + owner.id, participantKeys: ['u:' + owner.id, 'u:' + member.id],
    amount: { kind: 'fixed', cents: 5001 }, allocation: { mode: 'equal' }, payoutMethodId: null };
  expect((await app.inject({ url: path })).statusCode).toBe(401);
  expect((await app.inject({ url: path, headers: outsider.headers })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: path, headers: { ...owner.headers, origin: 'https://untrusted.invalid' }, payload: terms })).statusCode).toBe(403);
  const created = await app.inject({ method: 'POST', url: path, headers: owner.headers, payload: terms });
  expect(created.statusCode).toBe(201);
  const id = created.json().id as string;
  const accept = (headers: typeof owner.headers, expectedVersion: number, decision = 'accept') =>
    app.inject({ method: 'POST', url: `${path}/${id}/decision`, headers, payload: { expectedVersion, decision } });
  const read = async () => {
    const result = await app.inject({ url: path, headers: owner.headers });
    expect(result.statusCode).toBe(200);
    return result.json().templates[0];
  };
  expect((await accept(owner.headers, 1)).json().state).toBe('pending');
  expect((await accept(outsider.headers, 1)).statusCode).toBe(404);
  expect((await accept(member.headers, 1)).json().state).toBe('active');
  await expect(pool.query('DELETE FROM recurring_template WHERE id = $1', [id])).rejects.toMatchObject({ code: '23514' });
  const revised = await app.inject({ method: 'PUT', url: `${path}/${id}/revision`, headers: owner.headers,
    payload: { expectedVersion: 1, terms: { ...terms, amount: { kind: 'fixed', cents: 6001 } } } });
  expect(revised.statusCode).toBe(200);
  expect(revised.json()).toMatchObject({ version: 2, state: 'pending' });
  expect((await accept(member.headers, 1)).statusCode).toBe(409);
  const accepted = await Promise.all([accept(owner.headers, 2), accept(member.headers, 2)]);
  expect(accepted.map(response => response.statusCode)).toEqual([200, 200]);
  expect(await read()).toMatchObject({ version: 2, state: 'active' });
  await pool.query('DELETE FROM membership WHERE "groupId" = $1 AND "userId" = $2', [groupId, member.id]);
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  expect(await read()).toMatchObject({ version: 2, state: 'paused', needsRevision: true });
  expect((await accept(member.headers, 2)).statusCode).toBe(409);
  const obligations = await pool.query('SELECT id FROM receipt_expense WHERE "groupId" = $1', [groupId]);
  expect(obligations.rowCount).toBe(0);
});

it('takes scoped persistent guest consent and suspends the revision when the payout destination changes', async () => {
  const owner = await signup(204);
  const unrelated = await signup(205);
  const createdGroup = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers,
    payload: { name: 'Guest recurring fixtures' } });
  expect(createdGroup.statusCode).toBe(201);
  const groupId = createdGroup.json().id as string;
  const invite = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/private-invites`,
    headers: owner.headers, payload: { mode: 'link_only' } });
  expect(invite.statusCode).toBe(201);
  const token = new URLSearchParams(new URL(invite.json().link).hash.slice(1)).get('group-guest');
  const joined = await app.inject({ method: 'POST', url: '/api/group-guest/join', headers: { origin },
    payload: { token, displayName: 'Guest participant' } });
  expect(joined.statusCode).toBe(200);
  const cookies = joined.headers['set-cookie'];
  const guestCookie = (Array.isArray(cookies) ? cookies : [cookies]).find(value => value?.startsWith('octo_group_guest_session='));
  if (!guestCookie) throw new Error('No scoped guest cookie');
  const guestHeaders = { origin, cookie: guestCookie.split(';')[0] };
  const guests = await app.inject({ url: `/api/groups/${groupId}/guest-members`, headers: owner.headers });
  const guestId = guests.json().guestMembers[0].id as string;

  const payout = await app.inject({ method: 'POST', url: '/api/account/payout-methods', headers: owner.headers,
    payload: { method: 'venmo', handle: '@initial_payer' } });
  expect(payout.statusCode).toBe(201);
  const methodId = payout.json().id as string;
  const path = `/api/groups/${groupId}/recurring-templates`;
  const guestPath = '/api/group-guest/recurring-templates';
  const created = await app.inject({ method: 'POST', url: path, headers: owner.headers, payload: {
    title: 'Water', dayOfMonth: 14, startsOn: '2027-01-01', endsOn: null, timeZone: 'UTC',
    payerKey: 'u:' + owner.id, participantKeys: ['u:' + owner.id, 'g:' + guestId],
    amount: { kind: 'variable', capCents: 3001 }, allocation: { mode: 'equal' }, payoutMethodId: methodId,
  } });
  expect(created.statusCode).toBe(201);
  const id = created.json().id as string;
  const accept = (root: string, headers: typeof owner.headers) => app.inject({ method: 'POST',
    url: `${root}/${id}/decision`, headers, payload: { expectedVersion: 1, decision: 'accept' } });
  expect((await accept(guestPath, unrelated.headers)).statusCode).toBe(401);
  expect((await accept(path, guestHeaders)).statusCode).toBe(401);
  expect((await accept(guestPath, guestHeaders)).json().state).toBe('pending');
  expect((await accept(path, owner.headers)).json().state).toBe('active');
  expect((await app.inject({ method: 'PATCH', url: `/api/account/payout-methods/${methodId}`, headers: owner.headers,
    payload: { handle: '@updated_payer' } })).statusCode).toBe(200);
  const guestRead = await app.inject({ url: guestPath, headers: guestHeaders });
  expect(guestRead.json().templates[0]).toMatchObject({ state: 'paused', needsRevision: true, canDecide: false,
    payoutMethod: { handle: 'initial_payer' } });
  expect((await accept(guestPath, guestHeaders)).statusCode).toBe(409);
});

it('resumes a paused agreement only when consent is still complete and valid', async () => {
  const [owner, member] = await Promise.all([208, 209].map(signup));
  const createdGroup = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers,
    payload: { name: 'Resume fixtures' } });
  expect(createdGroup.statusCode).toBe(201);
  const groupId = createdGroup.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  const path = `/api/groups/${groupId}/recurring-templates`;
  const terms: RecurringTerms = { title: 'Streaming', dayOfMonth: 5, startsOn: '2027-01-01', endsOn: null,
    timeZone: 'America/New_York', payerKey: 'u:' + owner.id, participantKeys: ['u:' + owner.id, 'u:' + member.id],
    amount: { kind: 'fixed', cents: 4000 }, allocation: { mode: 'equal' }, payoutMethodId: null };
  const created = await app.inject({ method: 'POST', url: path, headers: owner.headers, payload: terms });
  expect(created.statusCode).toBe(201);
  const id = created.json().id as string;
  const status = (headers: typeof owner.headers, action: string, expectedVersion = 1) =>
    app.inject({ method: 'POST', url: `${path}/${id}/status`, headers, payload: { expectedVersion, action } });
  const decide = (headers: typeof owner.headers, decision: string, expectedVersion = 1) =>
    app.inject({ method: 'POST', url: `${path}/${id}/decision`, headers, payload: { expectedVersion, decision } });
  const read = async () => (await app.inject({ url: path, headers: owner.headers })).json().templates[0];

  // Bring the agreement to active with unanimous consent, then a manual pause.
  expect((await decide(owner.headers, 'accept')).json().state).toBe('pending');
  expect((await decide(member.headers, 'accept')).json().state).toBe('active');
  expect((await status(owner.headers, 'pause')).json().state).toBe('paused');

  // A non-manager cannot resume (existence-safe 404), and an unknown action is rejected.
  expect((await status(member.headers, 'resume')).statusCode).toBe(404);
  expect((await status(owner.headers, 'spin')).statusCode).toBe(400);

  // Consent is intact after a manual pause, so the manager may resume to active.
  expect((await status(owner.headers, 'resume')).json().state).toBe('active');
  expect(await read()).toMatchObject({ state: 'active' });

  // A withdrawal pauses and invalidates consent; resume must then be refused until re-collected.
  expect((await decide(member.headers, 'withdraw')).json().state).toBe('paused');
  const refused = await status(owner.headers, 'resume');
  expect(refused.statusCode).toBe(409);
  expect(await read()).toMatchObject({ state: 'paused', needsRevision: true });

  // A second fully consented template, paused then archived, still refuses resume while archived.
  const second = await app.inject({ method: 'POST', url: path, headers: owner.headers, payload: { ...terms, title: 'Music' } });
  expect(second.statusCode).toBe(201);
  const secondId = second.json().id as string;
  const secondStatus = (action: string) => app.inject({ method: 'POST', url: `${path}/${secondId}/status`,
    headers: owner.headers, payload: { expectedVersion: 1, action } });
  const secondDecide = (headers: typeof owner.headers) => app.inject({ method: 'POST', url: `${path}/${secondId}/decision`,
    headers, payload: { expectedVersion: 1, decision: 'accept' } });
  await secondDecide(owner.headers);
  expect((await secondDecide(member.headers)).json().state).toBe('active');
  expect((await secondStatus('pause')).json().state).toBe('paused');
  expect((await app.inject({ method: 'POST', url: `/api/groups/${groupId}/archive`, headers: owner.headers })).statusCode).toBe(200);
  expect((await secondStatus('resume')).statusCode).toBe(409);

  // No bills were generated by any of these transitions.
  const obligations = await pool.query('SELECT id FROM receipt_expense WHERE "groupId" = $1', [groupId]);
  expect(obligations.rowCount).toBe(0);
});

it('integrates with group archiving, restore, and deletion guards', async () => {
  const [owner, member] = await Promise.all([206, 207].map(signup));
  const createdGroup = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers,
    payload: { name: 'Archive and deletion fixtures' } });
  expect(createdGroup.statusCode).toBe(201);
  const groupId = createdGroup.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);
  const path = `/api/groups/${groupId}/recurring-templates`;
  const terms: RecurringTerms = { title: 'Trash', dayOfMonth: 10, startsOn: '2027-01-01', endsOn: null,
    timeZone: 'America/New_York', payerKey: 'u:' + owner.id, participantKeys: ['u:' + owner.id, 'u:' + member.id],
    amount: { kind: 'fixed', cents: 2000 }, allocation: { mode: 'equal' }, payoutMethodId: null };

  // Purely pending unapproved template does not block group deletion and cleans up cleanly
  const pending = await app.inject({ method: 'POST', url: path, headers: owner.headers, payload: terms });
  expect(pending.statusCode).toBe(201);
  const pendingStatus = await app.inject({ url: `/api/groups/${groupId}/deletion-status`, headers: owner.headers });
  expect(pendingStatus.statusCode).toBe(200);
  expect(pendingStatus.json()).toMatchObject({
    canDelete: true,
    counts: { pendingRecurringTemplates: 1, protectedRecurringTemplates: 0 },
  });

  // Deleting an eligible group with only a pending template succeeds
  const disposableGroup = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers,
    payload: { name: 'Disposable pending recurring' } });
  expect(disposableGroup.statusCode).toBe(201);
  const disposableId = disposableGroup.json().id as string;
  expect((await app.inject({ method: 'POST', url: `/api/groups/${disposableId}/recurring-templates`,
    headers: owner.headers, payload: { ...terms, participantKeys: ['u:' + owner.id] } })).statusCode).toBe(201);
  expect((await app.inject({ method: 'DELETE', url: `/api/groups/${disposableId}`, headers: owner.headers,
    payload: { confirmName: 'Disposable pending recurring' } })).statusCode).toBe(200);

  // Approved recurring agreement blocks group deletion even after pause/withdraw
  const templateId = pending.json().id as string;
  expect((await app.inject({ method: 'POST', url: `${path}/${templateId}/decision`, headers: owner.headers,
    payload: { expectedVersion: 1, decision: 'accept' } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: `${path}/${templateId}/decision`, headers: member.headers,
    payload: { expectedVersion: 1, decision: 'accept' } })).json().state).toBe('active');

  const blockedStatus = await app.inject({ url: `/api/groups/${groupId}/deletion-status`, headers: owner.headers });
  expect(blockedStatus.statusCode).toBe(200);
  expect(blockedStatus.json()).toMatchObject({
    canDelete: false,
    counts: { pendingRecurringTemplates: 0, protectedRecurringTemplates: 1 },
  });
  expect((await app.inject({ method: 'DELETE', url: `/api/groups/${groupId}`, headers: owner.headers,
    payload: { confirmName: 'Archive and deletion fixtures' } })).statusCode).toBe(409);

  // Archiving blocks create, revise, and accept, while allowing read, withdraw, pause, and end
  expect((await app.inject({ method: 'POST', url: `/api/groups/${groupId}/archive`, headers: owner.headers })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: path, headers: owner.headers, payload: terms })).statusCode).toBe(409);
  expect((await app.inject({ method: 'PUT', url: `${path}/${templateId}/revision`, headers: owner.headers,
    payload: { expectedVersion: 1, terms: { ...terms, amount: { kind: 'fixed', cents: 2500 } } } })).statusCode).toBe(409);

  const second = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/restore`, headers: owner.headers });
  expect(second.statusCode).toBe(200);
  const t2 = await app.inject({ method: 'POST', url: path, headers: owner.headers, payload: { ...terms, title: 'Gas' } });
  expect(t2.statusCode).toBe(201);
  const t2Id = t2.json().id as string;
  expect((await app.inject({ method: 'POST', url: `/api/groups/${groupId}/archive`, headers: owner.headers })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: `${path}/${t2Id}/decision`, headers: owner.headers,
    payload: { expectedVersion: 1, decision: 'accept' } })).statusCode).toBe(409);

  // Read, withdraw, and pause succeed while archived
  expect((await app.inject({ url: path, headers: owner.headers })).statusCode).toBe(200);
  const withdrawn = await app.inject({ method: 'POST', url: `${path}/${templateId}/decision`, headers: member.headers,
    payload: { expectedVersion: 1, decision: 'withdraw' } });
  expect(withdrawn.statusCode).toBe(200);
  expect(withdrawn.json().state).toBe('paused');
  expect((await app.inject({ method: 'POST', url: `${path}/${t2Id}/status`, headers: owner.headers,
    payload: { expectedVersion: 1, action: 'pause' } })).statusCode).toBe(200);

  // Restore re-enables mutations without silently reactivating paused/withdrawn templates
  expect((await app.inject({ method: 'POST', url: `/api/groups/${groupId}/restore`, headers: owner.headers })).statusCode).toBe(200);
  const afterRestore = await app.inject({ url: path, headers: owner.headers });
  expect(afterRestore.statusCode).toBe(200);
  const restoredTemplate = afterRestore.json().templates.find((t: { id: string }) => t.id === templateId);
  expect(restoredTemplate.state).toBe('paused');
  expect((await app.inject({ method: 'PUT', url: `${path}/${templateId}/revision`, headers: owner.headers,
    payload: { expectedVersion: 1, terms: { ...terms, amount: { kind: 'fixed', cents: 2500 } } } })).statusCode).toBe(200);
});
