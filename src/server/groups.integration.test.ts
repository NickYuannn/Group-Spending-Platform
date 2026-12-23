import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for group integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);
const userIds: string[] = [];

async function signup(index: number) {
  const email = `group-${randomUUID()}@example.test`;
  const result = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', remoteAddress: `192.0.2.${index + 1}`, headers: { origin: baseURL }, payload: { email, name: `Member ${index}`, password: 'correct-horse-battery-staple' } });
  expect(result.statusCode).toBe(200);
  userIds.push(result.json().user.id);
  const values = result.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='));
  if (!cookie) throw new Error('Missing session cookie');
  return cookie.split(';')[0];
}
function tokenFrom(link: string) { return new URLSearchParams(new URL(link).hash.slice(1)).get('invite')!; }

describe('groups and invitations', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    if (userIds.length) {
      await pool.query('DELETE FROM "group" WHERE "ownerId" = ANY($1::text[])', [userIds]);
      await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [userIds]);
    }
    await app.close(); await pool.end();
  });
  it('enforces membership, owner permissions, single use, expiry, revocation and concurrent acceptance', async () => {
    const [owner, member, stranger, other] = await Promise.all([0, 1, 2, 3].map(signup));
    expect((await app.inject({ method: 'GET', url: '/api/groups' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: owner, origin: 'https://attacker.invalid' }, payload: { name: 'Unsafe' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: owner }, payload: { name: '  ' } })).statusCode).toBe(400);
    const created = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: owner, origin: baseURL }, payload: { name: ' Roommates ' } });
    expect(created.statusCode).toBe(201);
    const groupId = created.json().id;
    expect(created.json().name).toBe('Roommates');
    expect((await app.inject({ method: 'GET', url: '/api/groups', headers: { cookie: owner } })).json().groups).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: '/api/groups', headers: { cookie: stranger } })).json().groups).toHaveLength(0);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${groupId}`, headers: { cookie: stranger } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${groupId}/invitations`, headers: { cookie: stranger } })).statusCode).toBe(404);
    const otherGroup = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: stranger, origin: baseURL }, payload: { name: 'Separate group' } });
    expect(otherGroup.statusCode).toBe(201);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${otherGroup.json().id}`, headers: { cookie: owner } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${groupId}/invitations`, headers: { cookie: stranger } })).statusCode).toBe(404);
    const issue = async () => app.inject({ method: 'POST', url: `/api/groups/${groupId}/invitations`, headers: { cookie: owner, origin: baseURL } });
    const first = await issue();
    expect(first.statusCode).toBe(201);
    expect(first.headers['cache-control']).toBe('no-store');
    const token = tokenFrom(first.json().link);
    expect(first.json().link).toContain('/#invite=');
    const stored = await pool.query('SELECT "tokenHash" FROM "invitation" WHERE id = $1', [first.json().id]);
    expect(stored.rows[0].tokenHash).not.toContain(token);
    const accept = (cookie: string, value: string) => app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie, origin: baseURL }, payload: { token: value } });
    expect((await accept(member, token)).statusCode).toBe(200);
    expect((await accept(stranger, token)).statusCode).toBe(409);
    const detail = await app.inject({ method: 'GET', url: `/api/groups/${groupId}`, headers: { cookie: member } });
    expect(detail.json().members).toHaveLength(2);
    expect((await app.inject({ method: 'GET', url: '/api/groups', headers: { cookie: member } })).json().groups).toHaveLength(1);
    expect((await app.inject({ method: 'POST', url: `/api/groups/${groupId}/invitations`, headers: { cookie: member } })).statusCode).toBe(404);
    const revoked = await issue();
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${groupId}/invitations/${revoked.json().id}`, headers: { cookie: member, origin: baseURL } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${groupId}/invitations/${revoked.json().id}`, headers: { cookie: owner, origin: baseURL } })).statusCode).toBe(204);
    expect((await accept(stranger, tokenFrom(revoked.json().link))).statusCode).toBe(409);
    const expired = await issue();
    await pool.query('UPDATE "invitation" SET "expiresAt" = NOW() - INTERVAL \'1 second\' WHERE id = $1', [expired.json().id]);
    expect((await accept(stranger, tokenFrom(expired.json().link))).statusCode).toBe(409);
    const concurrent = await issue();
    const results = await Promise.all([accept(stranger, tokenFrom(concurrent.json().link)), accept(other, tokenFrom(concurrent.json().link))]);
    expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
    expect((await pool.query('SELECT count(*)::int AS count FROM "membership" WHERE "groupId" = $1', [groupId])).rows[0].count).toBe(3);
  });
  it('rejects an invitation that expires while acceptance waits for a database lock', async () => {
    const owner = await signup(8);
    const invitee = await signup(9);
    const group = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: owner, origin: baseURL }, payload: { name: 'Expiry race' } });
    const issued = await app.inject({ method: 'POST', url: `/api/groups/${group.json().id}/invitations`, headers: { cookie: owner, origin: baseURL } });
    await pool.query('UPDATE "invitation" SET "expiresAt" = NOW() + INTERVAL \'1 second\' WHERE id = $1', [issued.json().id]);
    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM "invitation" WHERE id = $1 FOR UPDATE', [issued.json().id]);
      const pending = app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: invitee, origin: baseURL }, payload: { token: tokenFrom(issued.json().link) } });
      await new Promise(resolve => setTimeout(resolve, 1500));
      await locker.query('COMMIT');
      expect((await pending).statusCode).toBe(409);
    } finally { await locker.query('ROLLBACK'); locker.release(); }
  }, 10000);
  it('previews invitation group context safely, returns groupName on accept, and distinguishes already-member errors', async () => {
    const owner = await signup(10);
    const invitee = await signup(11);
    const created = await app.inject({ method: 'POST', url: '/api/groups', headers: { cookie: owner, origin: baseURL }, payload: { name: 'room67' } });
    const groupId = created.json().id as string;
    const issued = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/invitations`, headers: { cookie: owner, origin: baseURL } });
    const token = tokenFrom(issued.json().link);
    expect((await app.inject({ method: 'POST', url: '/api/invitations/preview', headers: { origin: baseURL }, payload: { token } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/invitations/preview', headers: { cookie: invitee, origin: 'https://attacker.invalid' }, payload: { token } })).statusCode).toBe(403);
    const preview = await app.inject({ method: 'POST', url: '/api/invitations/preview', headers: { cookie: invitee, origin: baseURL }, payload: { token } });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['cache-control']).toBe('no-store');
    expect(preview.json()).toEqual({ groupName: 'room67', ownerName: 'Member 10', alreadyMember: false });
    const ownerPreview = await app.inject({ method: 'POST', url: '/api/invitations/preview', headers: { cookie: owner, origin: baseURL }, payload: { token } });
    expect(ownerPreview.statusCode).toBe(200);
    expect(ownerPreview.json()).toEqual({ groupName: 'room67', ownerName: 'Member 10', alreadyMember: true });
    const selfAccept = await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: owner, origin: baseURL }, payload: { token } });
    expect(selfAccept.statusCode).toBe(409);
    expect(selfAccept.json().code).toBe('already_member');
    const accepted = await app.inject({ method: 'POST', url: '/api/invitations/accept', headers: { cookie: invitee, origin: baseURL }, payload: { token } });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({ groupId, groupName: 'room67' });
    const usedPreview = await app.inject({ method: 'POST', url: '/api/invitations/preview', headers: { cookie: invitee, origin: baseURL }, payload: { token } });
    expect(usedPreview.statusCode).toBe(409);
  });
});
