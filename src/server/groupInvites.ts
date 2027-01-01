import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { idParamsSchema } from '../shared/contracts.js';
import {
  GROUP_GUEST_SESSION_COOKIE_NAME,
  GROUP_GUEST_SESSION_TTL_HOURS,
  GROUP_INVITE_MAX_FAILED_PER_CLIENT,
  GROUP_INVITE_MAX_FAILED_PER_INVITE,
  GROUP_INVITE_THROTTLE_WINDOW_MINUTES,
  GROUP_INVITE_TTL_HOURS,
  buildClearedGroupGuestSessionCookie,
  buildGroupGuestSessionCookie,
  createPrivateGroupInviteSchema,
  groupGuestJoinSchema,
  groupGuestMemberParamsSchema,
  groupGuestPreviewSchema,
  groupGuestRecoverSchema,
  groupGuestSignInSchema,
  modeRequiresApproval,
  modeRequiresCode,
  parseCookieHeader,
  privateGroupInviteParamsSchema,
  type GroupGuestStatus,
  type PrivateGroupInviteMode,
} from '../shared/groupInvites.js';
import type { Auth } from './auth.js';
import { GROUP_ARCHIVED_ERROR, lockGroup } from './deletionGuards.js';

const GENERIC_UNAVAILABLE_ERROR = 'Unable to join with this invite link.';
const GENERIC_THROTTLED_ERROR = 'Too many attempts. Please try again later.';
const GENERIC_CREDENTIAL_ERROR = 'Unable to verify guest credentials.';
const MAX_JOIN_ATTEMPTS_PER_CLIENT = 24;

export interface GroupGuestSessionContext {
  id: string;
  groupId: string;
  inviteId: string;
  groupName: string;
  displayName: string;
  username: string | null;
  status: 'pending_approval' | 'active';
  sessionExpiresAt: string;
  sessionTokenHash: string;
}

export function generateGroupInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashGroupInviteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateGroupJoinCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function generateGroupCodeSalt(): string {
  return randomBytes(32).toString('hex');
}

export function hashGroupJoinCode(saltHex: string, code: string): string {
  return createHmac('sha256', Buffer.from(saltHex, 'hex')).update(code, 'utf8').digest('hex');
}

export function hashGroupInviteClientIp(inviteId: string, ip: string): string {
  return createHash('sha256').update(`${inviteId}\0${ip}`, 'utf8').digest('hex');
}

export function hexHashesEqual(expectedHex: string, candidateHex: string): boolean {
  const a = Buffer.from(expectedHex, 'utf8');
  const b = Buffer.from(candidateHex, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function buildGroupGuestLink(baseURL: string, token: string): string {
  const url = new URL('/', baseURL);
  url.hash = `group-guest=${token}`;
  return url.toString();
}

export async function getAuthenticatedGroupGuest(
  pool: Pool | PoolClient,
  request: FastifyRequest,
): Promise<GroupGuestSessionContext | null> {
  const cookies = parseCookieHeader(request.headers.cookie);
  const rawToken = cookies.get(GROUP_GUEST_SESSION_COOKIE_NAME);
  if (!rawToken || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) return null;
  const candidateHash = hashGroupInviteToken(rawToken);
  const res = await pool.query<{
    id: string;
    groupId: string;
    inviteId: string;
    groupName: string;
    displayName: string;
    username: string | null;
    status: 'pending_approval' | 'active';
    sessionTokenHash: string;
    sessionExpiresAt: Date | string;
  }>(
    `SELECT gm.id, gm."groupId", gm."inviteId", g.name AS "groupName",
            gm."displayName", gm.username, gm.status, gm."sessionTokenHash", gm."sessionExpiresAt"
     FROM "group_guest_member" gm
     JOIN "group" g ON g.id = gm."groupId"
     WHERE gm."sessionTokenHash" = $1
       AND gm."sessionRevokedAt" IS NULL
       AND gm."sessionExpiresAt" > clock_timestamp()
       AND gm.status IN ('pending_approval', 'active')`,
    [candidateHash],
  );
  if (res.rowCount !== 1) return null;
  const row = res.rows[0];
  if (!hexHashesEqual(row.sessionTokenHash, candidateHash)) return null;
  return {
    id: row.id,
    groupId: row.groupId,
    inviteId: row.inviteId,
    groupName: row.groupName,
    displayName: row.displayName,
    username: row.username,
    status: row.status,
    sessionExpiresAt: toIso(row.sessionExpiresAt),
    sessionTokenHash: row.sessionTokenHash,
  };
}

function isGroupInviteRoute(url: string): boolean {
  return url.startsWith('/api/group-guest')
    || /^\/api\/groups\/[^/]+\/(private-invites|guest-members)(\/|$|\?)/.test(url);
}

export function registerGroupInvites(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const secureCookie = new URL(baseURL).protocol === 'https:';
  const expectedOrigin = new URL(baseURL).origin;

  async function actor(request: FastifyRequest): Promise<string | null> {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  function invalidOrigin(request: FastifyRequest): boolean {
    return !['GET', 'HEAD'].includes(request.method)
      && !!request.headers.origin
      && request.headers.origin !== expectedOrigin;
  }

  async function reserveAttempt(scope: string, actorKey: string, limit: number): Promise<boolean> {
    const key = hashGroupInviteToken(`${scope}\0${actorKey}`);
    await pool.query(
      `DELETE FROM "group_guest_throttle" WHERE key IN (
         SELECT key FROM "group_guest_throttle" WHERE "expiresAt" <= clock_timestamp()
         ORDER BY "expiresAt" LIMIT 50 FOR UPDATE SKIP LOCKED
       )`,
    );
    const result = await pool.query(
      `INSERT INTO "group_guest_throttle" (key, attempts, "expiresAt")
       VALUES ($1, 1, clock_timestamp() + ($2::integer * INTERVAL '1 minute'))
       ON CONFLICT (key) DO UPDATE SET
         attempts = CASE WHEN "group_guest_throttle"."expiresAt" <= clock_timestamp()
                         THEN 1 ELSE "group_guest_throttle".attempts + 1 END,
         "expiresAt" = CASE WHEN "group_guest_throttle"."expiresAt" <= clock_timestamp()
                            THEN excluded."expiresAt" ELSE "group_guest_throttle"."expiresAt" END
       WHERE "group_guest_throttle"."expiresAt" <= clock_timestamp() OR "group_guest_throttle".attempts < $3
       RETURNING key`,
      [key, GROUP_INVITE_THROTTLE_WINDOW_MINUTES, limit],
    );
    return result.rowCount === 1;
  }

  function throttled(reply: FastifyReply) {
    return reply.header('retry-after', String(GROUP_INVITE_THROTTLE_WINDOW_MINUTES * 60))
      .code(429).send({ error: GENERIC_THROTTLED_ERROR });
  }

  async function isOwner(groupId: string, userId: string): Promise<boolean> {
    const res = await pool.query(
      `SELECT 1
       FROM "group" g
       JOIN "membership" m ON m."groupId" = g.id AND m."userId" = $2
       WHERE g.id = $1 AND g."ownerId" = $2`,
      [groupId, userId],
    );
    return res.rowCount === 1;
  }

  app.addHook('onRequest', async (request, reply) => {
    if (isGroupInviteRoute(request.url)) {
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      if (invalidOrigin(request)) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
  });

  // Organizer creates a private group invite link with optional 6-digit joining code and/or approval.
  app.post('/api/groups/:id/private-invites', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success || !(await isOwner(params.data.id, userId))) {
      return reply.code(404).send({ error: 'Not found' });
    }
    const input = createPrivateGroupInviteSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid private invite request' });

    const { mode } = input.data;
    const maxUses = input.data.maxUses ?? null;
    const ttlHours = input.data.ttlHours ?? GROUP_INVITE_TTL_HOURS;
    const requiresCode = modeRequiresCode(mode);
    const requiresApproval = modeRequiresApproval(mode);

    const token = generateGroupInviteToken();
    const tokenHash = hashGroupInviteToken(token);
    const joinCode = requiresCode ? generateGroupJoinCode() : null;
    const codeSalt = requiresCode ? generateGroupCodeSalt() : null;
    const codeHash = joinCode !== null && codeSalt !== null ? hashGroupJoinCode(codeSalt, joinCode) : null;
    const id = randomUUID();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lockedGroup = await lockGroup(client, params.data.id, 'FOR SHARE');
      if (!lockedGroup || lockedGroup.ownerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const member = await client.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE', [lockedGroup.id, userId]);
      if (member.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      const res = await client.query<{
        id: string;
        createdAt: Date | string;
        expiresAt: Date | string;
      }>(
        `WITH now_ts AS (SELECT clock_timestamp() AS now)
         INSERT INTO "private_group_invite" (
           id, "groupId", "tokenHash", mode, "codeHash", "codeSalt", "maxUses", "useCount", "createdBy", "createdAt", "expiresAt"
         )
         SELECT $1, $2, $3, $4, $5, $6, $7, 0, $8, now_ts.now, now_ts.now + ($9::integer * INTERVAL '1 hour')
         FROM now_ts
         RETURNING id, "createdAt", "expiresAt"`,
        [id, params.data.id, tokenHash, mode, codeHash, codeSalt, maxUses, userId, ttlHours],
      );
      await client.query('COMMIT');
      const row = res.rows[0];
      return reply.code(201).send({
        id: row.id,
        mode,
        requiresCode,
        requiresApproval,
        maxUses,
        useCount: 0,
        createdAt: toIso(row.createdAt),
        expiresAt: toIso(row.expiresAt),
        link: buildGroupGuestLink(baseURL, token),
        ...(joinCode !== null ? { joinCode } : {}),
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Organizer lists private group invite metadata ONLY (never tokens, hashes, salts, or codes).
  app.get('/api/groups/:id/private-invites', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success || !(await isOwner(params.data.id, userId))) {
      return reply.code(404).send({ error: 'Not found' });
    }

    const res = await pool.query<{
      id: string;
      mode: PrivateGroupInviteMode;
      maxUses: number | null;
      useCount: number;
      createdAt: Date | string;
      expiresAt: Date | string;
      revokedAt: Date | string | null;
      expired: boolean;
    }>(
      `SELECT id, mode, "maxUses", "useCount", "createdAt", "expiresAt", "revokedAt",
              ("expiresAt" <= clock_timestamp()) AS expired
       FROM "private_group_invite"
       WHERE "groupId" = $1
       ORDER BY "createdAt" DESC, id DESC`,
      [params.data.id],
    );

    return {
      invites: res.rows.map(row => ({
        id: row.id,
        mode: row.mode,
        requiresCode: modeRequiresCode(row.mode),
        requiresApproval: modeRequiresApproval(row.mode),
        maxUses: row.maxUses,
        useCount: row.useCount,
        createdAt: toIso(row.createdAt),
        expiresAt: toIso(row.expiresAt),
        revokedAt: toIsoOrNull(row.revokedAt),
        expired: row.expired,
      })),
    };
  });

  // Organizer revokes future admissions on a private invite without deleting existing group guests.
  app.delete('/api/groups/:id/private-invites/:inviteId', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = privateGroupInviteParamsSchema.safeParse(request.params);
    if (!params.success || !(await isOwner(params.data.id, userId))) {
      return reply.code(404).send({ error: 'Not found' });
    }

    const res = await pool.query(
      `UPDATE "private_group_invite"
       SET "revokedAt" = clock_timestamp(), "revokedBy" = $3
       WHERE id = $1 AND "groupId" = $2 AND "revokedAt" IS NULL
       RETURNING id`,
      [params.data.inviteId, params.data.id, userId],
    );
    if (res.rowCount !== 1) return reply.code(404).send({ error: 'Not found' });
    return reply.code(204).send();
  });

  // Organizer lists pending, active, rejected, and removed group guest members (never session hashes).
  app.get('/api/groups/:id/guest-members', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success || !(await isOwner(params.data.id, userId))) {
      return reply.code(404).send({ error: 'Not found' });
    }

    const res = await pool.query<{
      id: string;
      inviteId: string;
      displayName: string;
      status: GroupGuestStatus;
      hasActiveSession: boolean;
      approvedBy: string | null;
      approvedAt: Date | string | null;
      createdAt: Date | string;
      updatedAt: Date | string;
    }>(
      `SELECT id, "inviteId", "displayName", status,
              ("sessionRevokedAt" IS NULL AND "sessionExpiresAt" > clock_timestamp() AND status IN ('pending_approval', 'active')) AS "hasActiveSession",
              "approvedBy", "approvedAt", "createdAt", "updatedAt"
       FROM "group_guest_member"
       WHERE "groupId" = $1
       ORDER BY "createdAt" DESC, id DESC`,
      [params.data.id],
    );

    return {
      guestMembers: res.rows.map(row => ({
        id: row.id,
        inviteId: row.inviteId,
        displayName: row.displayName,
        status: row.status,
        hasActiveSession: row.hasActiveSession,
        approvedBy: row.approvedBy,
        approvedAt: toIsoOrNull(row.approvedAt),
        createdAt: toIso(row.createdAt),
        updatedAt: toIso(row.updatedAt),
      })),
    };
  });

  // Organizer explicitly approves a pending group guest member.
  app.post('/api/groups/:id/guest-members/:guestMemberId/approve', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = groupGuestMemberParamsSchema.safeParse(request.params);
    if (!params.success || !(await isOwner(params.data.id, userId))) {
      return reply.code(404).send({ error: 'Not found' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lockedGroup = await lockGroup(client, params.data.id, 'FOR SHARE');
      if (!lockedGroup || lockedGroup.ownerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      await client.query(
        'SELECT id FROM "group_guest_member" WHERE id = $1 AND "groupId" = $2 FOR UPDATE',
        [params.data.guestMemberId, params.data.id],
      );
      const current = await client.query<{ id: string; status: GroupGuestStatus }>(
        'SELECT id, status FROM "group_guest_member" WHERE id = $1 AND "groupId" = $2',
        [params.data.guestMemberId, params.data.id],
      );
      if (current.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (current.rows[0].status !== 'pending_approval') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Guest member is not pending approval' });
      }
      const updated = await client.query<{
        id: string;
        inviteId: string;
        displayName: string;
        status: GroupGuestStatus;
        approvedBy: string | null;
        approvedAt: Date | string | null;
        updatedAt: Date | string;
      }>(
        `UPDATE "group_guest_member"
         SET status = 'active', "approvedBy" = $3, "approvedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
         WHERE id = $1 AND "groupId" = $2
         RETURNING id, "inviteId", "displayName", status, "approvedBy", "approvedAt", "updatedAt"`,
        [params.data.guestMemberId, params.data.id, userId],
      );
      await client.query('COMMIT');
      const row = updated.rows[0];
      return {
        id: row.id,
        inviteId: row.inviteId,
        displayName: row.displayName,
        status: row.status,
        approvedBy: row.approvedBy,
        approvedAt: toIsoOrNull(row.approvedAt),
        updatedAt: toIso(row.updatedAt),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Organizer explicitly rejects a pending group guest member and revokes their session immediately.
  app.post('/api/groups/:id/guest-members/:guestMemberId/reject', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = groupGuestMemberParamsSchema.safeParse(request.params);
    if (!params.success || !(await isOwner(params.data.id, userId))) {
      return reply.code(404).send({ error: 'Not found' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupRow = await lockGroup(client, params.data.id, 'FOR SHARE');
      if (!groupRow || groupRow.ownerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      await client.query(
        'SELECT id FROM "group_guest_member" WHERE id = $1 AND "groupId" = $2 FOR UPDATE',
        [params.data.guestMemberId, params.data.id],
      );
      const current = await client.query<{ id: string; status: GroupGuestStatus }>(
        'SELECT id, status FROM "group_guest_member" WHERE id = $1 AND "groupId" = $2',
        [params.data.guestMemberId, params.data.id],
      );
      if (current.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (current.rows[0].status !== 'pending_approval') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Guest member is not pending approval' });
      }
      const updated = await client.query<{
        id: string;
        inviteId: string;
        displayName: string;
        status: GroupGuestStatus;
        updatedAt: Date | string;
      }>(
        `UPDATE "group_guest_member"
         SET status = 'rejected',
             "sessionRevokedAt" = COALESCE("sessionRevokedAt", clock_timestamp()),
             "updatedAt" = clock_timestamp()
         WHERE id = $1 AND "groupId" = $2
         RETURNING id, "inviteId", "displayName", status, "updatedAt"`,
        [params.data.guestMemberId, params.data.id],
      );
      await client.query('COMMIT');
      const row = updated.rows[0];
      return {
        id: row.id,
        inviteId: row.inviteId,
        displayName: row.displayName,
        status: row.status,
        updatedAt: toIso(row.updatedAt),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Organizer removes an existing group guest and revokes their session immediately without deleting records.
  app.delete('/api/groups/:id/guest-members/:guestMemberId', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = groupGuestMemberParamsSchema.safeParse(request.params);
    if (!params.success || !(await isOwner(params.data.id, userId))) {
      return reply.code(404).send({ error: 'Not found' });
    }

    const res = await pool.query(
      `UPDATE "group_guest_member"
       SET status = 'removed',
           "sessionRevokedAt" = COALESCE("sessionRevokedAt", clock_timestamp()),
           "updatedAt" = clock_timestamp()
       WHERE id = $1 AND "groupId" = $2 AND status <> 'removed'
       RETURNING id`,
      [params.data.guestMemberId, params.data.id],
    );
    if (res.rowCount !== 1) return reply.code(404).send({ error: 'Not found' });
    return reply.code(204).send();
  });

  // Public minimal preview for a private group invite link (zero member directory or expenses).
  app.post('/api/group-guest/preview', async (request, reply) => {
    if (!(await reserveAttempt('preview', request.ip, 30))) return throttled(reply);
    const input = groupGuestPreviewSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid invite preview request' });

    const presentedHash = hashGroupInviteToken(input.data.token);
    const res = await pool.query<{
      tokenHash: string;
      groupName: string;
      archivedAt: Date | string | null;
      mode: PrivateGroupInviteMode;
      maxUses: number | null;
      useCount: number;
      expiresAt: Date | string;
      revokedAt: Date | string | null;
      expired: boolean;
    }>(
      `SELECT i."tokenHash", g.name AS "groupName", g."archivedAt", i.mode, i."maxUses", i."useCount",
              i."expiresAt", i."revokedAt", (i."expiresAt" <= clock_timestamp()) AS expired
       FROM "private_group_invite" i
       JOIN "group" g ON g.id = i."groupId"
       WHERE i."tokenHash" = $1`,
      [presentedHash],
    );
    if (res.rowCount !== 1 || !hexHashesEqual(res.rows[0].tokenHash, presentedHash)) {
      return reply.code(409).send({ error: GENERIC_UNAVAILABLE_ERROR });
    }
    const row = res.rows[0];
    if (row.revokedAt !== null || row.expired || (row.maxUses !== null && row.useCount >= row.maxUses)) {
      return reply.code(409).send({ error: GENERIC_UNAVAILABLE_ERROR });
    }
    if (row.archivedAt !== null) {
      return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
    }
    return {
      groupName: row.groupName,
      mode: row.mode,
      requiresCode: modeRequiresCode(row.mode),
      requiresApproval: modeRequiresApproval(row.mode),
      expiresAt: toIso(row.expiresAt),
    };
  });

  // Admit a group guest using token (+ optional 6-digit code) or resume an existing valid group guest session.
  app.post('/api/group-guest/join', async (request, reply) => {
    if (!(await reserveAttempt('join', request.ip, MAX_JOIN_ATTEMPTS_PER_CLIENT))) return throttled(reply);
    const input = groupGuestJoinSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid join request' });

    const { username, password } = input.data;
    if (username && request.headers.origin !== expectedOrigin) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }
    if (username && !(await reserveAttempt('signup', request.ip, 8))) return throttled(reply);
    const passwordHash = password === undefined ? null : await hashPassword(password);
    const recoveryKey = username === undefined ? null : generateGroupInviteToken();
    const presentedTokenHash = hashGroupInviteToken(input.data.token);
    const existingGuest = username === undefined ? await getAuthenticatedGroupGuest(pool, request) : null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Locate candidate invite without locking, then lock group -> invite in canonical order.
      const candidate = await client.query<{ id: string; groupId: string; tokenHash: string }>(
        'SELECT id, "groupId", "tokenHash" FROM "private_group_invite" WHERE "tokenHash" = $1',
        [presentedTokenHash],
      );
      if (candidate.rowCount !== 1 || !hexHashesEqual(candidate.rows[0].tokenHash, presentedTokenHash)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: GENERIC_UNAVAILABLE_ERROR });
      }

      const lockedGroup = await lockGroup(client, candidate.rows[0].groupId, 'FOR SHARE');
      if (!lockedGroup) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: GENERIC_UNAVAILABLE_ERROR });
      }

      const inviteId = candidate.rows[0].id;
      await client.query('SELECT id FROM "private_group_invite" WHERE id = $1 FOR UPDATE', [inviteId]);
      const inviteRes = await client.query<{
        id: string;
        groupId: string;
        groupName: string;
        mode: PrivateGroupInviteMode;
        codeHash: string | null;
        codeSalt: string | null;
        maxUses: number | null;
        useCount: number;
        revokedAt: Date | string | null;
        expired: boolean;
      }>(
        `SELECT i.id, i."groupId", g.name AS "groupName", i.mode, i."codeHash", i."codeSalt",
                i."maxUses", i."useCount", i."revokedAt", (i."expiresAt" <= clock_timestamp()) AS expired
         FROM "private_group_invite" i
         JOIN "group" g ON g.id = i."groupId"
         WHERE i.id = $1`,
        [inviteId],
      );
      const invite = inviteRes.rows[0];
      if (!invite) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: GENERIC_UNAVAILABLE_ERROR });
      }

      // Repeat visit with an existing active/pending session for this same invite resumes cleanly without re-entering code.
      if (existingGuest && existingGuest.inviteId === invite.id) {
        const resumed = await client.query<{
          displayName: string;
          status: 'pending_approval' | 'active';
          sessionExpiresAt: Date | string;
        }>(
          `UPDATE "group_guest_member"
           SET "updatedAt" = clock_timestamp()
           WHERE id = $1
             AND "inviteId" = $2
             AND "sessionTokenHash" = $3
             AND "sessionRevokedAt" IS NULL
             AND "sessionExpiresAt" > clock_timestamp()
             AND status IN ('pending_approval', 'active')
           RETURNING "displayName", status, "sessionExpiresAt"`,
          [existingGuest.id, invite.id, existingGuest.sessionTokenHash],
        );
        if (resumed.rowCount === 1) {
          await client.query('COMMIT');
          return reply.code(200).send({
            groupName: invite.groupName,
            displayName: resumed.rows[0].displayName,
            status: resumed.rows[0].status,
            expiresAt: toIso(resumed.rows[0].sessionExpiresAt),
            resumed: true,
          });
        }
      }

      if (invite.revokedAt !== null || invite.expired || (invite.maxUses !== null && invite.useCount >= invite.maxUses)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GENERIC_UNAVAILABLE_ERROR });
      }
      if (lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }

      const clientIpHash = hashGroupInviteClientIp(invite.id, request.ip || 'unknown');

      // Enforce per-client and per-invite failed attempt limits inside the row lock before verifying code.
      const throttleRes = await client.query<{ clientFailed: number; inviteFailed: number }>(
        `SELECT
           count(*) FILTER (WHERE "clientIpHash" = $2)::int AS "clientFailed",
           count(*)::int AS "inviteFailed"
         FROM "group_invite_attempt"
         WHERE "inviteId" = $1
           AND failed = true
           AND "createdAt" > clock_timestamp() - ($3::integer * INTERVAL '1 minute')`,
        [invite.id, clientIpHash, GROUP_INVITE_THROTTLE_WINDOW_MINUTES],
      );
      const { clientFailed, inviteFailed } = throttleRes.rows[0];
      if (clientFailed >= GROUP_INVITE_MAX_FAILED_PER_CLIENT || inviteFailed >= GROUP_INVITE_MAX_FAILED_PER_INVITE) {
        await client.query('ROLLBACK');
        return throttled(reply);
      }

      if (modeRequiresCode(invite.mode)) {
        const candidateCode = input.data.code;
        const valid = candidateCode !== undefined
          && invite.codeSalt !== null
          && invite.codeHash !== null
          && hexHashesEqual(invite.codeHash, hashGroupJoinCode(invite.codeSalt, candidateCode));
        if (!valid) {
          // Commit failed attempt so throttling survives the rejected request.
          await client.query(
            `INSERT INTO "group_invite_attempt" (id, "inviteId", "clientIpHash", failed, "createdAt")
             VALUES ($1, $2, $3, true, clock_timestamp())`,
            [randomUUID(), invite.id, clientIpHash],
          );
          await client.query('COMMIT');
          return reply.code(403).send({ error: GENERIC_UNAVAILABLE_ERROR });
        }
      }

      await client.query(
        'UPDATE "private_group_invite" SET "useCount" = "useCount" + 1 WHERE id = $1',
        [invite.id],
      );
      await client.query(
        `INSERT INTO "group_invite_attempt" (id, "inviteId", "clientIpHash", failed, "createdAt")
         VALUES ($1, $2, $3, false, clock_timestamp())`,
        [randomUUID(), invite.id, clientIpHash],
      );

      const initialStatus: 'pending_approval' | 'active' = modeRequiresApproval(invite.mode)
        ? 'pending_approval'
        : 'active';
      const sessionToken = generateGroupInviteToken();
      const sessionTokenHash = hashGroupInviteToken(sessionToken);
      const guestMemberId = randomUUID();

      const inserted = await client.query<{ sessionExpiresAt: Date | string }>(
        `WITH now_ts AS (SELECT clock_timestamp() AS now)
         INSERT INTO "group_guest_member" (
           id, "groupId", "inviteId", "displayName", status,
           "sessionTokenHash", "sessionExpiresAt", "createdAt", "updatedAt",
           username, "passwordHash", "recoveryKeyHash"
         )
         SELECT $1, $2, $3, $4, $5, $6, now_ts.now + ($7::integer * INTERVAL '1 hour'), now_ts.now, now_ts.now,
                $8, $9, $10
         FROM now_ts
         ON CONFLICT ("groupId", username) DO NOTHING
         RETURNING "sessionExpiresAt"`,
        [
          guestMemberId,
          invite.groupId,
          invite.id,
          input.data.displayName,
          initialStatus,
          sessionTokenHash,
          GROUP_GUEST_SESSION_TTL_HOURS,
          username ?? null,
          passwordHash,
          recoveryKey === null ? null : hashGroupInviteToken(recoveryKey),
        ],
      );

      if (inserted.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GENERIC_UNAVAILABLE_ERROR });
      }
      await client.query('COMMIT');
      reply.header('set-cookie', buildGroupGuestSessionCookie(sessionToken, { secure: secureCookie }));
      return reply.code(200).send({
        groupName: invite.groupName,
        displayName: input.data.displayName,
        status: initialStatus,
        expiresAt: toIso(inserted.rows[0].sessionExpiresAt),
        resumed: false,
        ...(recoveryKey ? { groupLocator: invite.groupId, username, recoveryKey } : {}),
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/group-guest/sign-in', async (request, reply) => {
    if (request.headers.origin !== expectedOrigin) return reply.code(403).send({ error: 'Forbidden origin' });
    if (!(await reserveAttempt('sign-in-ip', request.ip, 8))) return throttled(reply);
    const input = groupGuestSignInSchema.safeParse(request.body);
    if (!input.success) return reply.code(401).send({ error: GENERIC_CREDENTIAL_ERROR });
    const { groupLocator, username, password } = input.data;
    if (!(await reserveAttempt('sign-in-account', `${groupLocator}\0${username}`, 20))) return throttled(reply);

    const candidate = await pool.query<{ id: string; passwordHash: string }>(
      `SELECT id, "passwordHash" FROM "group_guest_member"
       WHERE "groupId" = $1 AND username = $2 AND status IN ('pending_approval', 'active')`,
      [groupLocator, username],
    );
    const guest = candidate.rows[0];
    // Perform the same password hashing work for unknown and inactive accounts.
    if (!guest) {
      await hashPassword(password);
      return reply.code(401).send({ error: GENERIC_CREDENTIAL_ERROR });
    }
    if (!(await verifyPassword({ hash: guest.passwordHash, password }))) {
      return reply.code(401).send({ error: GENERIC_CREDENTIAL_ERROR });
    }

    const token = generateGroupInviteToken();
    const rotated = await pool.query(
      `UPDATE "group_guest_member"
       SET "sessionTokenHash" = $2, "sessionRevokedAt" = NULL,
           "sessionExpiresAt" = clock_timestamp() + ($3::integer * INTERVAL '1 hour'),
           "updatedAt" = clock_timestamp()
       WHERE id = $1 AND "passwordHash" = $4 AND status IN ('pending_approval', 'active')
       RETURNING id`,
      [guest.id, hashGroupInviteToken(token), GROUP_GUEST_SESSION_TTL_HOURS, guest.passwordHash],
    );
    if (rotated.rowCount !== 1) return reply.code(401).send({ error: GENERIC_CREDENTIAL_ERROR });
    return reply.header('set-cookie', buildGroupGuestSessionCookie(token, { secure: secureCookie })).code(204).send();
  });

  app.post('/api/group-guest/recover', async (request, reply) => {
    if (request.headers.origin !== expectedOrigin) return reply.code(403).send({ error: 'Forbidden origin' });
    if (!(await reserveAttempt('recover-ip', request.ip, 5))) return throttled(reply);
    const input = groupGuestRecoverSchema.safeParse(request.body);
    if (!input.success) return reply.code(401).send({ error: GENERIC_CREDENTIAL_ERROR });
    const { groupLocator, username, recoveryKey, password } = input.data;
    if (!(await reserveAttempt('recover-account', `${groupLocator}\0${username}`, 15))) return throttled(reply);

    const nextKey = generateGroupInviteToken();
    const reset = await pool.query(
      `UPDATE "group_guest_member"
       SET "passwordHash" = $4, "recoveryKeyHash" = $5, "sessionRevokedAt" = clock_timestamp(),
           "updatedAt" = clock_timestamp()
       WHERE "groupId" = $1 AND username = $2 AND "recoveryKeyHash" = $3
         AND status IN ('pending_approval', 'active')
       RETURNING id`,
      [groupLocator, username, hashGroupInviteToken(recoveryKey), await hashPassword(password), hashGroupInviteToken(nextKey)],
    );
    if (reset.rowCount !== 1) return reply.code(401).send({ error: GENERIC_CREDENTIAL_ERROR });
    return { recoveryKey: nextKey };
  });

  // Minimal group guest session endpoint (zero member directory, zero historical expenses, zero account access).
  app.get('/api/group-guest/session', async (request, reply) => {
    const guest = await getAuthenticatedGroupGuest(pool, request);
    if (!guest) return reply.code(401).send({ error: 'Group guest session required' });
    return {
      groupName: guest.groupName,
      displayName: guest.displayName,
      status: guest.status,
      expiresAt: guest.sessionExpiresAt,
      ...(guest.username ? { username: guest.username, groupLocator: guest.groupId } : {}),
    };
  });

  // Revoke current group guest session and clear scoped cookie.
  app.post('/api/group-guest/logout', async (request, reply) => {
    const guest = await getAuthenticatedGroupGuest(pool, request);
    if (guest) {
      await pool.query(
        `UPDATE "group_guest_member"
         SET "sessionRevokedAt" = COALESCE("sessionRevokedAt", clock_timestamp()),
             "updatedAt" = clock_timestamp()
         WHERE id = $1 AND "sessionTokenHash" = $2`,
        [guest.id, guest.sessionTokenHash],
      );
    }
    reply.header('set-cookie', buildClearedGroupGuestSessionCookie({ secure: secureCookie }));
    return reply.code(204).send();
  });
}
