import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import {
  GROUP_GUEST_SESSION_COOKIE_NAME,
  GROUP_GUEST_SESSION_COOKIE_PATH,
  GROUP_INVITE_MAX_FAILED_PER_CLIENT,
  GROUP_INVITE_MAX_FAILED_PER_INVITE,
} from '../shared/groupInvites.js';
import {
  generateGroupCodeSalt,
  generateGroupInviteToken,
  generateGroupJoinCode,
  hashGroupInviteClientIp,
  hashGroupInviteToken,
  hashGroupJoinCode,
  hexHashesEqual,
} from './groupInvites.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for private group invites integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL, pool);
const userIds: string[] = [];
const groupIds: string[] = [];
let nextIp = 1;

async function signup(label: string) {
  const ip = `198.51.100.${nextIp++}`;
  const email = `grp-inv-${randomUUID()}@example.test`;
  const result = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: ip,
    headers: { origin: baseURL },
    payload: { email, name: label, password: 'correct-horse-battery-staple' },
  });
  expect(result.statusCode).toBe(200);
  const id = result.json().user.id as string;
  userIds.push(id);
  const rawCookies = result.headers['set-cookie'];
  const cookies = Array.isArray(rawCookies) ? rawCookies : [String(rawCookies ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='));
  if (!cookie) throw new Error('Missing auth session cookie');
  return { id, email, cookie: cookie.split(';')[0] };
}

async function createGroup(ownerCookie: string, name = `Private Group ${randomUUID().slice(0, 6)}`) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/groups',
    headers: { cookie: ownerCookie, origin: baseURL },
    payload: { name },
  });
  expect(res.statusCode).toBe(201);
  const id = res.json().id as string;
  groupIds.push(id);
  return { id, name };
}

function tokenFromLink(link: string): string {
  return new URLSearchParams(new URL(link).hash.slice(1)).get('group-guest')!;
}

function extractGroupGuestCookie(headers: Record<string, unknown>): { header: string; pair: string; value: string } {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  const header = list.find(item => item.startsWith(`${GROUP_GUEST_SESSION_COOKIE_NAME}=`));
  if (!header) throw new Error('Missing group guest session cookie');
  const pair = header.split(';')[0];
  const value = decodeURIComponent(pair.slice(GROUP_GUEST_SESSION_COOKIE_NAME.length + 1));
  return { header, pair, value };
}

async function createPrivateInvite(
  ownerCookie: string,
  groupId: string,
  payload: { mode: string; maxUses?: number | null; ttlHours?: number },
) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/private-invites`,
    headers: { cookie: ownerCookie, origin: baseURL },
    payload,
  });
  expect(res.statusCode).toBe(201);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
  return res.json() as {
    id: string;
    mode: string;
    requiresCode: boolean;
    requiresApproval: boolean;
    maxUses: number | null;
    useCount: number;
    createdAt: string;
    expiresAt: string;
    link: string;
    joinCode?: string;
  };
}

describe('private group invite links with optional codes and approval', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    if (groupIds.length) {
      const propIdsRes = await pool.query<{ id: string }>('SELECT id FROM "proposal" WHERE "groupId" = ANY($1::text[])', [groupIds]);
      const propIds = propIdsRes.rows.map(r => r.id);
      await pool.query('DELETE FROM "proposal" WHERE "groupId" = ANY($1::text[])', [groupIds]);
      if (propIds.length) {
        await pool.query('DELETE FROM "transaction_participant" WHERE "subjectType" = \'proposal\' AND "subjectId" = ANY($1::text[])', [propIds]);
      }
      await pool.query('DELETE FROM "group" WHERE id = ANY($1::text[])', [groupIds]);
    }
    if (userIds.length) {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [userIds]);
    }
    await app.close();
    await pool.end();
  });

  it('reuses a private invite for persistent guests and preserves their scope through recovery and removal', async () => {
    const owner = await signup('Persistent group owner');
    const group = await createGroup(owner.cookie);
    const otherGroup = await createGroup(owner.cookie);
    const invite = await createPrivateInvite(owner.cookie, group.id, { mode: 'code_and_approval', maxUses: 2 });
    const otherInvite = await createPrivateInvite(owner.cookie, otherGroup.id, { mode: 'link_only' });
    const password = 'guest-password-example-01';
    const replacement = 'guest-password-example-02';
    const origin = { origin: baseURL };
    const join = (username: string, link = invite.link, code = invite.joinCode) => app.inject({
      method: 'POST', url: '/api/group-guest/join', remoteAddress: '198.51.100.210',
      headers: origin, payload: { token: tokenFromLink(link), code, username, password, displayName: username },
    });
    const signIn = (groupLocator: string, candidate: string, username = 'first-guest') => app.inject({
      method: 'POST', url: '/api/group-guest/sign-in', remoteAddress: '198.51.100.211',
      headers: origin, payload: { groupLocator, username, password: candidate },
    });
    const recover = (recoveryKey: string) => app.inject({
      method: 'POST', url: '/api/group-guest/recover', remoteAddress: '198.51.100.212',
      headers: origin, payload: { groupLocator: group.id, username: 'first-guest', password: replacement, recoveryKey },
    });
    const session = (cookie: string) => app.inject({ method: 'GET', url: '/api/group-guest/session', headers: { cookie } });
    const ownerHeaders = { ...origin, cookie: owner.cookie };

    const wrongCode = invite.joinCode === '000000' ? '111111' : '000000';
    expect((await join('First-Guest', invite.link, wrongCode)).statusCode).toBe(403);
    const first = await join('First-Guest');
    expect(first.statusCode).toBe(200);
    const { groupLocator, recoveryKey } = first.json();
    expect(groupLocator).toBe(group.id);
    expect(first.json()).toMatchObject({ username: 'first-guest', status: 'pending_approval' });
    const initialCookie = extractGroupGuestCookie(first.headers).pair;
    expect((await join('first-guest')).statusCode).toBe(409);
    expect((await join('second-guest')).statusCode).toBe(200);
    expect((await join('third-guest')).statusCode).toBe(409);
    expect((await join('first-guest', otherInvite.link)).statusCode).toBe(200);

    const guestPrefix = `/api/groups/${group.id}/guest-members`;
    const members = await app.inject({ method: 'GET', url: guestPrefix, headers: ownerHeaders });
    const guestId = (members.json().guestMembers as Array<{ id: string; displayName: string }>)
      .find(member => member.displayName === 'First-Guest')!.id;
    expect((await session(initialCookie)).json().status).toBe('pending_approval');
    expect((await app.inject({ method: 'POST', url: `${guestPrefix}/${guestId}/approve`, headers: ownerHeaders })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${group.id}/private-invites/${invite.id}`, headers: ownerHeaders })).statusCode).toBe(204);

    const invalid = await signIn(group.id, 'wrong password');
    expect(invalid.statusCode).toBe(401);
    expect((await signIn(randomUUID(), password)).json()).toEqual(invalid.json());
    expect((await signIn(group.id, password, 'unknown-guest')).json()).toEqual(invalid.json());
    const signedIn = await signIn(group.id, password, 'FIRST-GUEST');
    expect(signedIn.statusCode).toBe(204);
    const rotatedCookie = extractGroupGuestCookie(signedIn.headers).pair;
    expect((await session(initialCookie)).statusCode).toBe(401);
    expect((await session(rotatedCookie)).json()).toMatchObject({ groupLocator, status: 'active' });
    for (const url of ['/api/me', `/api/groups/${otherGroup.id}`, `/api/groups/${otherGroup.id}/proposals`]) {
      expect((await app.inject({ method: 'GET', url, headers: { cookie: rotatedCookie } })).statusCode, url).toBe(401);
    }
    expect((await app.inject({
      method: 'POST', url: '/api/account/export', headers: { ...origin, cookie: rotatedCookie },
    })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST', url: '/api/group-guest/sign-in', headers: { origin: 'https://wrong.example' },
      payload: { groupLocator, username: 'first-guest', password },
    })).statusCode).toBe(403);

    const resets = await Promise.all([recover(recoveryKey), recover(recoveryKey)]);
    expect(resets.map(result => result.statusCode).sort()).toEqual([200, 401]);
    expect(resets.find(result => result.statusCode === 200)!.json().recoveryKey).not.toBe(recoveryKey);
    expect((await session(rotatedCookie)).statusCode).toBe(401);
    expect((await signIn(group.id, password)).statusCode).toBe(401);
    const recovered = await signIn(group.id, replacement);
    expect(recovered.statusCode).toBe(204);
    const recoveredCookie = extractGroupGuestCookie(recovered.headers).pair;
    expect((await app.inject({ method: 'POST', url: '/api/group-guest/logout', headers: { ...origin, cookie: recoveredCookie } })).statusCode).toBe(204);
    expect((await session(recoveredCookie)).statusCode).toBe(401);
    const returning = await signIn(group.id, replacement);
    expect(returning.statusCode).toBe(204);
    const returningCookie = extractGroupGuestCookie(returning.headers).pair;
    expect((await app.inject({ method: 'DELETE', url: `${guestPrefix}/${guestId}`, headers: ownerHeaders })).statusCode).toBe(204);
    expect((await session(returningCookie)).statusCode).toBe(401);
    expect((await signIn(group.id, replacement)).statusCode).toBe(401);
    expect((await signIn(group.id, replacement)).statusCode).toBe(429);
  });

  it('uses the same admission limit, code and approval for a regular account', async () => {
    const owner = await signup('Account admission owner');
    const account = await signup('Existing account');
    const otherAccount = await signup('Another account');
    const group = await createGroup(owner.cookie);
    const invite = await createPrivateInvite(owner.cookie, group.id, { mode: 'code_and_approval', maxUses: 2 });
    const token = tokenFromLink(invite.link);
    const join = (cookie: string, payload: object) => app.inject({
      method: 'POST', url: '/api/group-guest/join', remoteAddress: '198.51.100.218',
      headers: { origin: baseURL, cookie }, payload: { token, ...payload },
    });
    const wrongCode = invite.joinCode === '000000' ? '111111' : '000000';
    const accountInput = { useAccount: true, destinationAccountId: account.id, code: invite.joinCode };
    expect((await join('', accountInput)).statusCode).toBe(401);
    expect((await join(otherAccount.cookie, accountInput)).statusCode).toBe(409);
    expect((await join(account.cookie, { ...accountInput, code: wrongCode })).statusCode).toBe(403);
    expect((await join(account.cookie, accountInput)).json()).toEqual({
      status: 'pending_approval', groupLocator: group.id,
    });
    expect((await join(account.cookie, accountInput)).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/groups/${group.id}`, headers: { cookie: account.cookie } })).statusCode).toBe(404);
    expect((await join('', { displayName: 'Scoped guest', username: 'scoped-guest', password: 'guest-test-only-password', code: invite.joinCode })).statusCode).toBe(200);
    expect((await join(otherAccount.cookie, { ...accountInput, destinationAccountId: otherAccount.id })).statusCode).toBe(409);
    const path = `/api/groups/${group.id}/guest-members`;
    const ownerHeaders = { origin: baseURL, cookie: owner.cookie };
    const list = await app.inject({ url: path, headers: ownerHeaders });
    const accountRequest = list.json().accountRequests[0];
    expect(accountRequest.displayName).toBe('Existing account');
    const approval = `${path}/account-requests/${accountRequest.id}/approve`;
    expect((await app.inject({ method: 'POST', url: approval, headers: { cookie: otherAccount.cookie, origin: baseURL } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/groups/${group.id}/private-invites/${invite.id}`, headers: ownerHeaders })).statusCode).toBe(204);
    const decisions = await Promise.all([
      app.inject({ method: 'POST', url: approval, headers: ownerHeaders }),
      app.inject({ method: 'POST', url: approval, headers: ownerHeaders }),
    ]);
    expect(decisions.map(result => result.statusCode).sort()).toEqual([204, 404]);
    expect((await app.inject({ url: `/api/group-guest/account-admission/${group.id}`, headers: { cookie: account.cookie } })).json()).toEqual({ status: 'active' });
    expect((await app.inject({ url: `/api/groups/${group.id}`, headers: { cookie: account.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/group-guest/account-admission/${group.id}`, headers: { cookie: otherAccount.cookie } })).statusCode).toBe(404);
  });

  it('limits passwordless admissions on a reusable code-free link per client', async () => {
    const owner = await signup('Admission throttle owner');
    const group = await createGroup(owner.cookie);
    const invite = await createPrivateInvite(owner.cookie, group.id, { mode: 'link_only' });
    const token = tokenFromLink(invite.link);
    const attempt = (index: number, remoteAddress = '198.51.100.216') => app.inject({
      method: 'POST', url: '/api/group-guest/join', remoteAddress,
      payload: { token, displayName: `Legacy guest ${index}` },
    });
    const results = await Promise.all(Array.from({ length: 25 }, (_, index) => attempt(index)));
    expect(results.filter(result => result.statusCode === 200)).toHaveLength(24);
    expect(results.filter(result => result.statusCode === 429)).toHaveLength(1);
    expect((await attempt(25, '198.51.100.217')).statusCode).toBe(200);
  });

  it('uses CSPRNG tokens, 6-digit codes, per-invite salted HMAC, and constant-time comparison', () => {
    const token = generateGroupInviteToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    for (let i = 0; i < 20; i++) {
      expect(generateGroupJoinCode()).toMatch(/^\d{6}$/);
    }

    const saltA = generateGroupCodeSalt();
    const saltB = generateGroupCodeSalt();
    expect(saltA).not.toBe(saltB);
    const hashA = hashGroupJoinCode(saltA, '042819');
    const hashB = hashGroupJoinCode(saltB, '042819');
    expect(hashA).not.toBe(hashB);
    expect(hexHashesEqual(hashA, hashGroupJoinCode(saltA, '042819'))).toBe(true);
    expect(hexHashesEqual(hashA, hashGroupJoinCode(saltA, '042818'))).toBe(false);
    expect(hexHashesEqual(hashA, 'short')).toBe(false);
  });

  it('supports all four invite modes and stores zero raw tokens, codes, or IPs in the database', async () => {
    const owner = await signup('Owner Modes');
    const group = await createGroup(owner.cookie, 'Modes Group');

    // 1. link_only
    const linkOnly = await createPrivateInvite(owner.cookie, group.id, { mode: 'link_only' });
    expect(linkOnly.requiresCode).toBe(false);
    expect(linkOnly.requiresApproval).toBe(false);
    expect(linkOnly.joinCode).toBeUndefined();
    const linkOnlyToken = tokenFromLink(linkOnly.link);
    expect(new URL(linkOnly.link).hash).toBe(`#group-guest=${linkOnlyToken}`);

    const preview1 = await app.inject({
      method: 'POST',
      url: '/api/group-guest/preview',
      payload: { token: linkOnlyToken },
    });
    expect(preview1.statusCode).toBe(200);
    expect(preview1.headers['cache-control']).toBe('no-store');
    expect(preview1.headers['referrer-policy']).toBe('no-referrer');
    expect(Object.keys(preview1.json()).sort()).toEqual(['expiresAt', 'groupName', 'mode', 'requiresApproval', 'requiresCode']);
    expect(preview1.json()).toMatchObject({ groupName: group.name, mode: 'link_only', requiresCode: false, requiresApproval: false });

    const join1 = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.10',
      payload: { token: linkOnlyToken, displayName: 'Guest Link' },
    });
    expect(join1.statusCode).toBe(200);
    expect(join1.json()).toMatchObject({ groupName: group.name, displayName: 'Guest Link', status: 'active', resumed: false });
    const cookie1 = extractGroupGuestCookie(join1.headers);
    expect(cookie1.header).toContain(`Path=${GROUP_GUEST_SESSION_COOKIE_PATH}`);
    expect(cookie1.header).toContain('HttpOnly');
    expect(cookie1.header).toContain('SameSite=Lax');

    // 2. code_required
    const codeOnly = await createPrivateInvite(owner.cookie, group.id, { mode: 'code_required', maxUses: 3 });
    expect(codeOnly.requiresCode).toBe(true);
    expect(codeOnly.requiresApproval).toBe(false);
    expect(codeOnly.joinCode).toMatch(/^\d{6}$/);
    const codeOnlyToken = tokenFromLink(codeOnly.link);

    const join2 = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.11',
      payload: { token: codeOnlyToken, displayName: 'Guest Code', code: codeOnly.joinCode },
    });
    expect(join2.statusCode).toBe(200);
    expect(join2.json()).toMatchObject({ groupName: group.name, displayName: 'Guest Code', status: 'active', resumed: false });
    const cookie2 = extractGroupGuestCookie(join2.headers);

    // 3. approval_required
    const approvalOnly = await createPrivateInvite(owner.cookie, group.id, { mode: 'approval_required' });
    expect(approvalOnly.requiresCode).toBe(false);
    expect(approvalOnly.requiresApproval).toBe(true);
    expect(approvalOnly.joinCode).toBeUndefined();
    const join3 = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.12',
      payload: { token: tokenFromLink(approvalOnly.link), displayName: 'Guest Approval' },
    });
    expect(join3.statusCode).toBe(200);
    expect(join3.json()).toMatchObject({ groupName: group.name, displayName: 'Guest Approval', status: 'pending_approval', resumed: false });

    // 4. code_and_approval
    const both = await createPrivateInvite(owner.cookie, group.id, { mode: 'code_and_approval' });
    expect(both.requiresCode).toBe(true);
    expect(both.requiresApproval).toBe(true);
    expect(both.joinCode).toMatch(/^\d{6}$/);
    const join4 = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.13',
      payload: { token: tokenFromLink(both.link), displayName: 'Guest Both', code: both.joinCode },
    });
    expect(join4.statusCode).toBe(200);
    expect(join4.json()).toMatchObject({ groupName: group.name, displayName: 'Guest Both', status: 'pending_approval', resumed: false });

    // List endpoint exposes metadata ONLY (no tokens, hashes, salts, or join codes).
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/groups/${group.id}/private-invites`,
      headers: { cookie: owner.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    const listText = listRes.body;
    expect(listText).not.toContain(linkOnlyToken);
    expect(listText).not.toContain(codeOnlyToken);
    expect(listText).not.toContain(codeOnly.joinCode!);
    expect(listText).not.toContain(both.joinCode!);
    expect(listText).not.toContain('tokenHash');
    expect(listText).not.toContain('codeHash');
    expect(listText).not.toContain('codeSalt');

    // Verify DB stores ONLY hashes and never raw tokens, codes, session tokens, or raw IPs.
    const dbInvite = await pool.query<{ tokenHash: string; codeHash: string; codeSalt: string }>(
      'SELECT "tokenHash", "codeHash", "codeSalt" FROM "private_group_invite" WHERE id = $1',
      [codeOnly.id],
    );
    expect(dbInvite.rows[0].tokenHash).toBe(hashGroupInviteToken(codeOnlyToken));
    expect(dbInvite.rows[0].tokenHash).not.toBe(codeOnlyToken);
    expect(dbInvite.rows[0].codeHash).toBe(hashGroupJoinCode(dbInvite.rows[0].codeSalt, codeOnly.joinCode!));
    expect(dbInvite.rows[0].codeHash).not.toBe(codeOnly.joinCode);

    const dbGuest = await pool.query<{ sessionTokenHash: string }>(
      'SELECT "sessionTokenHash" FROM "group_guest_member" WHERE "inviteId" = $1',
      [codeOnly.id],
    );
    expect(dbGuest.rows[0].sessionTokenHash).toBe(hashGroupInviteToken(cookie2.value));
    expect(dbGuest.rows[0].sessionTokenHash).not.toBe(cookie2.value);

    const dbAttempt = await pool.query<{ clientIpHash: string }>(
      'SELECT "clientIpHash" FROM "group_invite_attempt" WHERE "inviteId" = $1',
      [codeOnly.id],
    );
    expect(dbAttempt.rows[0].clientIpHash).toBe(hashGroupInviteClientIp(codeOnly.id, '203.0.113.11'));
    expect(dbAttempt.rows[0].clientIpHash).not.toContain('203.0.113.11');
  });

  it('rejects wrong codes generically and enforces per-client and per-invite throttling', async () => {
    const owner = await signup('Owner Throttle');
    const group = await createGroup(owner.cookie, 'Throttle Group');
    const invite = await createPrivateInvite(owner.cookie, group.id, { mode: 'code_required' });
    const token = tokenFromLink(invite.link);
    const wrongCode = invite.joinCode === '000000' ? '000001' : '000000';

    // Unknown token and wrong code return identical generic 403 error message.
    const unknownRes = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.50',
      payload: { token: generateGroupInviteToken(), displayName: 'Probe', code: wrongCode },
    });
    const wrongCodeRes = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.50',
      payload: { token, displayName: 'Probe', code: wrongCode },
    });
    const missingCodeRes = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.50',
      payload: { token, displayName: 'Probe' },
    });
    expect(unknownRes.statusCode).toBe(403);
    expect(wrongCodeRes.statusCode).toBe(403);
    expect(missingCodeRes.statusCode).toBe(403);
    expect(wrongCodeRes.json()).toEqual(unknownRes.json());
    expect(missingCodeRes.json()).toEqual(unknownRes.json());

    // Remaining attempts from same IP reach per-client limit (5).
    for (let i = 2; i < GROUP_INVITE_MAX_FAILED_PER_CLIENT; i++) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/group-guest/join',
        remoteAddress: '203.0.113.50',
        payload: { token, displayName: 'Probe', code: wrongCode },
      });
      expect(r.statusCode).toBe(403);
    }

    // 6th attempt from same IP is throttled with 429 even with the correct code.
    const throttledClient = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.50',
      payload: { token, displayName: 'Probe', code: invite.joinCode },
    });
    expect(throttledClient.statusCode).toBe(429);
    expect(throttledClient.headers['retry-after']).toBe('900');

    // Fill remaining per-invite budget from distinct IPs up to 20 total failures.
    let totalFailures = GROUP_INVITE_MAX_FAILED_PER_CLIENT;
    let octet = 51;
    while (totalFailures < GROUP_INVITE_MAX_FAILED_PER_INVITE) {
      const ip = `203.0.113.${octet++}`;
      const batch = Math.min(GROUP_INVITE_MAX_FAILED_PER_CLIENT, GROUP_INVITE_MAX_FAILED_PER_INVITE - totalFailures);
      for (let i = 0; i < batch; i++) {
        const r = await app.inject({
          method: 'POST',
          url: '/api/group-guest/join',
          remoteAddress: ip,
          payload: { token, displayName: 'Brute', code: wrongCode },
        });
        expect(r.statusCode).toBe(403);
        totalFailures++;
      }
    }

    // A brand-new IP is now throttled by the per-invite cap (20) even with the valid code.
    const throttledInvite = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.250',
      payload: { token, displayName: 'Legit', code: invite.joinCode },
    });
    expect(throttledInvite.statusCode).toBe(429);
    expect(throttledInvite.headers['retry-after']).toBe('900');
  });

  it('enforces concurrent throttling limit under parallel brute-force attempts', async () => {
    const owner = await signup('Owner Concurrent Throttle');
    const group = await createGroup(owner.cookie, 'Concurrent Throttle Group');
    const invite = await createPrivateInvite(owner.cookie, group.id, { mode: 'code_required' });
    const token = tokenFromLink(invite.link);
    const wrongCode = invite.joinCode === '111111' ? '222222' : '111111';

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/group-guest/join',
          remoteAddress: '203.0.113.99',
          payload: { token, displayName: 'Race', code: wrongCode },
        }),
      ),
    );
    const statuses = results.map(r => r.statusCode);
    expect(statuses.filter(s => s === 403)).toHaveLength(GROUP_INVITE_MAX_FAILED_PER_CLIENT);
    expect(statuses.filter(s => s === 429)).toHaveLength(3);
  });

  it('enforces expiry, maxUses concurrency race, and repeat visits without re-entering code', async () => {
    const owner = await signup('Owner Limits');
    const group = await createGroup(owner.cookie, 'Limits Group');

    // maxUses = 1 with concurrent joins
    const singleUse = await createPrivateInvite(owner.cookie, group.id, { mode: 'code_required', maxUses: 1 });
    const singleToken = tokenFromLink(singleUse.link);
    const race = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/group-guest/join',
        remoteAddress: '203.0.113.120',
        payload: { token: singleToken, displayName: 'First', code: singleUse.joinCode },
      }),
      app.inject({
        method: 'POST',
        url: '/api/group-guest/join',
        remoteAddress: '203.0.113.121',
        payload: { token: singleToken, displayName: 'Second', code: singleUse.joinCode },
      }),
    ]);
    const winner = race.find(r => r.statusCode === 200);
    const loser = race.find(r => r.statusCode === 409);
    expect(winner).toBeDefined();
    expect(loser).toBeDefined();
    const winnerCookie = extractGroupGuestCookie(winner!.headers);

    // Repeat visit via session endpoint needs no token or code.
    const sessionRes = await app.inject({
      method: 'GET',
      url: '/api/group-guest/session',
      headers: { cookie: winnerCookie.pair },
    });
    expect(sessionRes.statusCode).toBe(200);
    expect(Object.keys(sessionRes.json()).sort()).toEqual(['displayName', 'expiresAt', 'groupName', 'status']);
    expect(sessionRes.json()).toMatchObject({ groupName: group.name, status: 'active' });

    // Repeat visit to /join with the active cookie resumes without re-entering code or hitting maxUses.
    const resumeRes = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.122',
      headers: { cookie: winnerCookie.pair },
      payload: { token: singleToken, displayName: 'Ignored Name' },
    });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.json().resumed).toBe(true);

    // Preview fails once maxUses is exhausted.
    const exhaustedPreview = await app.inject({
      method: 'POST',
      url: '/api/group-guest/preview',
      payload: { token: singleToken },
    });
    expect(exhaustedPreview.statusCode).toBe(409);

    // Expired invite is rejected by preview and join (using timestamptz vs clock_timestamp()).
    const expiring = await createPrivateInvite(owner.cookie, group.id, { mode: 'link_only', ttlHours: 1 });
    await pool.query(
      `UPDATE "private_group_invite"
       SET "createdAt" = clock_timestamp() - INTERVAL '2 hours',
           "expiresAt" = clock_timestamp() - INTERVAL '1 second'
       WHERE id = $1`,
      [expiring.id],
    );
    const expToken = tokenFromLink(expiring.link);
    expect((await app.inject({ method: 'POST', url: '/api/group-guest/preview', payload: { token: expToken } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/group-guest/join', payload: { token: expToken, displayName: 'Late' } })).statusCode).toBe(409);
  });

  it('handles approval, rejection, invite revocation vs guest removal, and logout', async () => {
    const owner = await signup('Owner Approval');
    const group = await createGroup(owner.cookie, 'Approval Group');
    const invite = await createPrivateInvite(owner.cookie, group.id, { mode: 'approval_required' });
    const token = tokenFromLink(invite.link);

    const g1Join = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.140',
      payload: { token, displayName: 'To Approve' },
    });
    const g2Join = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.141',
      payload: { token, displayName: 'To Reject' },
    });
    const g1Cookie = extractGroupGuestCookie(g1Join.headers);
    const g2Cookie = extractGroupGuestCookie(g2Join.headers);

    const listed = await app.inject({
      method: 'GET',
      url: `/api/groups/${group.id}/guest-members`,
      headers: { cookie: owner.cookie },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain('sessionTokenHash');
    const members = listed.json().guestMembers as Array<{ id: string; displayName: string; status: string }>;
    const g1 = members.find(m => m.displayName === 'To Approve')!;
    const g2 = members.find(m => m.displayName === 'To Reject')!;
    expect(g1.status).toBe('pending_approval');
    expect(g2.status).toBe('pending_approval');

    // Approve g1
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${group.id}/guest-members/${g1.id}/approve`,
      headers: { cookie: owner.cookie, origin: baseURL },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json().status).toBe('active');
    expect(approveRes.json().approvedBy).toBe(owner.id);

    // Double-approve returns 409.
    const doubleApprove = await app.inject({
      method: 'POST',
      url: `/api/groups/${group.id}/guest-members/${g1.id}/approve`,
      headers: { cookie: owner.cookie, origin: baseURL },
    });
    expect(doubleApprove.statusCode).toBe(409);

    // g1's session reflects active status.
    const g1Session = await app.inject({
      method: 'GET',
      url: '/api/group-guest/session',
      headers: { cookie: g1Cookie.pair },
    });
    expect(g1Session.statusCode).toBe(200);
    expect(g1Session.json().status).toBe('active');

    // Reject g2 -> session revoked immediately.
    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${group.id}/guest-members/${g2.id}/reject`,
      headers: { cookie: owner.cookie, origin: baseURL },
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.json().status).toBe('rejected');
    expect((await app.inject({ method: 'GET', url: '/api/group-guest/session', headers: { cookie: g2Cookie.pair } })).statusCode).toBe(401);

    // Revoking future admissions does NOT delete or revoke existing active guest g1.
    const revokeInvite = await app.inject({
      method: 'DELETE',
      url: `/api/groups/${group.id}/private-invites/${invite.id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    });
    expect(revokeInvite.statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/api/group-guest/join', payload: { token, displayName: 'Newcomer' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: '/api/group-guest/session', headers: { cookie: g1Cookie.pair } })).statusCode).toBe(200);

    // Removing existing guest g1 revokes their session immediately while preserving the DB row.
    const removeGuest = await app.inject({
      method: 'DELETE',
      url: `/api/groups/${group.id}/guest-members/${g1.id}`,
      headers: { cookie: owner.cookie, origin: baseURL },
    });
    expect(removeGuest.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/group-guest/session', headers: { cookie: g1Cookie.pair } })).statusCode).toBe(401);
    const preserved = await pool.query<{ status: string; sessionRevokedAt: Date | null }>(
      'SELECT status, "sessionRevokedAt" FROM "group_guest_member" WHERE id = $1',
      [g1.id],
    );
    expect(preserved.rowCount).toBe(1);
    expect(preserved.rows[0].status).toBe('removed');
    expect(preserved.rows[0].sessionRevokedAt).not.toBeNull();

    // Logout revokes active session and clears scoped cookie.
    const invite2 = await createPrivateInvite(owner.cookie, group.id, { mode: 'link_only' });
    const g3Join = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.142',
      payload: { token: tokenFromLink(invite2.link), displayName: 'Logout Guest' },
    });
    const g3Cookie = extractGroupGuestCookie(g3Join.headers);
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/group-guest/logout',
      headers: { cookie: g3Cookie.pair, origin: baseURL },
    });
    expect(logoutRes.statusCode).toBe(204);
    const cleared = extractGroupGuestCookie(logoutRes.headers);
    expect(cleared.header).toContain('Max-Age=0');
    expect(cleared.header).toContain(`Path=${GROUP_GUEST_SESSION_COOKIE_PATH}`);
    expect((await app.inject({ method: 'GET', url: '/api/group-guest/session', headers: { cookie: g3Cookie.pair } })).statusCode).toBe(401);
  });

  it('enforces strict session isolation, origin validation, owner-only authz, and leaves account-only invites intact', async () => {
    const owner = await signup('Owner Security');
    const member = await signup('Regular Member');
    const outsider = await signup('Outsider');
    const group = await createGroup(owner.cookie, 'Isolated Group');

    // Existing account-only invite flow remains completely untouched.
    const acctInviteRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${group.id}/invitations`,
      headers: { cookie: owner.cookie, origin: baseURL },
    });
    expect(acctInviteRes.statusCode).toBe(201);
    const acctToken = new URLSearchParams(new URL(acctInviteRes.json().link).hash.slice(1)).get('invite')!;
    const acctAccept = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      headers: { cookie: member.cookie, origin: baseURL },
      payload: { token: acctToken },
    });
    expect(acctAccept.statusCode).toBe(200);

    // Cross-origin rejection on non-GET/HEAD routes.
    expect((await app.inject({
      method: 'POST',
      url: `/api/groups/${group.id}/private-invites`,
      headers: { cookie: owner.cookie, origin: 'https://evil.example' },
      payload: { mode: 'link_only' },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      headers: { origin: 'https://evil.example' },
      payload: { token: generateGroupInviteToken(), displayName: 'Evil' },
    })).statusCode).toBe(403);

    // Unauthenticated -> 401; non-owner member and outsider -> 404.
    expect((await app.inject({ method: 'GET', url: `/api/groups/${group.id}/private-invites` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${group.id}/private-invites`, headers: { cookie: member.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${group.id}/private-invites`, headers: { cookie: outsider.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/groups/${group.id}/guest-members`, headers: { cookie: member.cookie } })).statusCode).toBe(404);

    // Create a group guest session and verify strict isolation on every non-group-guest route.
    const invite = await createPrivateInvite(owner.cookie, group.id, { mode: 'link_only' });
    const joinRes = await app.inject({
      method: 'POST',
      url: '/api/group-guest/join',
      remoteAddress: '203.0.113.200',
      payload: { token: tokenFromLink(invite.link), displayName: 'Isolated Guest' },
    });
    const guestCookie = extractGroupGuestCookie(joinRes.headers);

    const propRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${group.id}/proposals`,
      headers: { cookie: owner.cookie, origin: baseURL },
      payload: {
        item: 'Private Kettle',
        budgetCents: 5000,
        requirements: 'Secret',
        productUrl: 'https://merchant.example/kettle',
        totalCents: 4000,
        participantIds: [owner.id, member.id],
      },
    });
    expect(propRes.statusCode).toBe(201);
    const proposalId = propRes.json().id as string;

    for (const url of [
      '/api/me',
      '/api/groups',
      `/api/groups/${group.id}`,
      `/api/groups/${group.id}/private-invites`,
      `/api/groups/${group.id}/guest-members`,
      `/api/proposals/${proposalId}`,
      '/api/guest/session',
      '/api/guest/transaction',
    ]) {
      const res = await app.inject({ method: 'GET', url, headers: { cookie: guestCookie.pair } });
      expect(res.statusCode).toBe(401);
    }
  });
});
