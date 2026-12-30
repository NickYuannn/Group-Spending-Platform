import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { canonicalPair, directInviteSchema, friendRequestSchema, idParamsSchema, inviteParamsSchema, respondInviteSchema } from '../shared/contracts.js';
import { recordGroupActivation } from './analytics.js';
import type { Auth } from './auth.js';
import { GROUP_ARCHIVED_ERROR, lockGroup } from './deletionGuards.js';

const NEUTRAL_REQUEST_MESSAGE = 'If an account matches that email, a friend request has been sent.';
const FRIEND_RATE_WINDOW_MS = 10 * 60 * 1000;
const FRIEND_RATE_MAX = 10;

export function registerSocial(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const requestBuckets = new Map<string, number[]>();

  async function actor(request: FastifyRequest) {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    return session?.user.id ?? null;
  }
  function invalidOrigin(request: FastifyRequest) {
    return !!request.headers.origin && request.headers.origin !== new URL(baseURL).origin;
  }
  function checkRateLimit(userId: string) {
    const now = Date.now();
    for (const [key, times] of requestBuckets) {
      const alive = times.filter(time => now - time < FRIEND_RATE_WINDOW_MS);
      if (alive.length === 0) requestBuckets.delete(key);
      else requestBuckets.set(key, alive);
    }
    const recent = requestBuckets.get(userId) ?? [];
    if (recent.length >= FRIEND_RATE_MAX) return false;
    recent.push(now);
    requestBuckets.set(userId, recent);
    return true;
  }
  async function isOwner(groupId: string, userId: string) {
    const result = await pool.query('SELECT 1 FROM "group" g JOIN "membership" m ON m."groupId" = g.id AND m."userId" = $2 WHERE g.id = $1 AND g."ownerId" = $2', [groupId, userId]);
    return result.rowCount === 1;
  }

  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/friends') || request.url.startsWith('/api/group-invites') || request.url.includes('/direct-invites')) {
      reply.header('cache-control', 'no-store');
      if (!['GET', 'HEAD'].includes(request.method) && invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    }
  });

  app.get('/api/friends', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    // Never return pending outgoing requests: exposing them reveals whether a requested email has an account.
    const rows = await pool.query(
      `SELECT f.id, f.status, f."addresseeId", f."createdAt",
         u.id AS "otherId", u.name AS "otherName"
       FROM "friendship" f
       JOIN "user" u ON u.id = CASE WHEN f."requesterId" = $1 THEN f."addresseeId" ELSE f."requesterId" END
       WHERE (f."requesterId" = $1 AND f.status = 'ACCEPTED')
          OR (f."addresseeId" = $1 AND f.status IN ('PENDING', 'ACCEPTED'))
       ORDER BY u.name, f.id`,
      [userId],
    );
    const friends: { id: string; userId: string; name: string }[] = [];
    const incoming: { id: string; userId: string; name: string; createdAt: string }[] = [];
    for (const row of rows.rows) {
      if (row.status === 'ACCEPTED') friends.push({ id: row.id as string, userId: row.otherId as string, name: row.otherName as string });
      else if (row.addresseeId === userId) incoming.push({ id: row.id as string, userId: row.otherId as string, name: row.otherName as string, createdAt: row.createdAt as string });
    }
    return { friends, incoming };
  });

  app.post('/api/friends/requests', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = friendRequestSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Enter a valid email address' });
    if (!checkRateLimit(userId)) return reply.code(429).send({ error: 'Too many friend requests. Try again later.' });
    const target = await pool.query('SELECT id FROM "user" WHERE lower(email) = $1 AND "deletedAt" IS NULL LIMIT 1', [input.data.email]);
    if (target.rowCount) {
      const targetId = target.rows[0].id as string;
      if (targetId !== userId) {
        const [pairLow, pairHigh] = canonicalPair(userId, targetId);
        await pool.query(
          `INSERT INTO "friendship" (id, "requesterId", "addresseeId", "pairLow", "pairHigh", status)
           VALUES ($1, $2, $3, $4, $5, 'PENDING')
           ON CONFLICT ("pairLow", "pairHigh") DO NOTHING`,
          [randomUUID(), userId, targetId, pairLow, pairHigh],
        );
      }
    }
    return reply.code(202).send({ status: 'ok', message: NEUTRAL_REQUEST_MESSAGE });
  });

  app.post('/api/friends/requests/:id/accept', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query('SELECT id, "addresseeId", status FROM "friendship" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!locked.rowCount || locked.rows[0].addresseeId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (locked.rows[0].status !== 'PENDING') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Request already handled' });
      }
      await client.query('UPDATE "friendship" SET status = \'ACCEPTED\', "updatedAt" = clock_timestamp() WHERE id = $1', [params.data.id]);
      await client.query('COMMIT');
      return { id: params.data.id, status: 'ACCEPTED' };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.delete('/api/friends/:id', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const deleted = await client.query(
        'DELETE FROM "friendship" WHERE id = $1 AND ("requesterId" = $2 OR "addresseeId" = $2) RETURNING "requesterId", "addresseeId"',
        [params.data.id, userId],
      );
      if (!deleted.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const otherId = deleted.rows[0].requesterId === userId ? deleted.rows[0].addresseeId as string : deleted.rows[0].requesterId as string;
      // Cancel pending direct group invites between the pair; existing group memberships remain intact.
      await client.query(
        `UPDATE "direct_group_invite" SET status = 'CANCELLED', "respondedAt" = clock_timestamp()
         WHERE status = 'PENDING' AND (("inviterId" = $1 AND "inviteeId" = $2) OR ("inviterId" = $2 AND "inviteeId" = $1))`,
        [userId, otherId],
      );
      await client.query('COMMIT');
      return reply.code(204).send();
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.get('/api/group-invites', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const invites = await pool.query(
      `SELECT di.id, di."groupId", g.name AS "groupName", u.name AS "inviterName", di."expiresAt"
       FROM "direct_group_invite" di
       JOIN "group" g ON g.id = di."groupId"
       JOIN "user" u ON u.id = di."inviterId"
       WHERE di."inviteeId" = $1 AND di.status = 'PENDING' AND di."expiresAt" > clock_timestamp()
       ORDER BY di."createdAt" DESC`,
      [userId],
    );
    return { invites: invites.rows };
  });

  app.get('/api/groups/:id/direct-invites', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success || !await isOwner(params.data.id, userId)) return reply.code(404).send({ error: 'Not found' });
    const invites = await pool.query(
      `SELECT di.id, di."inviteeId", u.name AS "inviteeName", di."expiresAt"
       FROM "direct_group_invite" di
       JOIN "user" u ON u.id = di."inviteeId"
       WHERE di."groupId" = $1 AND di.status = 'PENDING' AND di."expiresAt" > clock_timestamp()
       ORDER BY di."createdAt" DESC`,
      [params.data.id],
    );
    return { invites: invites.rows };
  });

  app.post('/api/groups/:id/direct-invites', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success || !await isOwner(params.data.id, userId)) return reply.code(404).send({ error: 'Not found' });
    const input = directInviteSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid friend' });
    if (input.data.inviteeId === userId) return reply.code(400).send({ error: 'You are already in this group' });
    const [pairLow, pairHigh] = canonicalPair(userId, input.data.inviteeId);
    const friend = await pool.query(
      'SELECT 1 FROM "friendship" WHERE "pairLow" = $1 AND "pairHigh" = $2 AND status = \'ACCEPTED\'',
      [pairLow, pairHigh],
    );
    if (!friend.rowCount) return reply.code(400).send({ error: 'You can only send direct invites to accepted friends' });
    const id = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lockedGroup = await lockGroup(client, params.data.id, 'FOR SHARE');
      if (!lockedGroup || lockedGroup.ownerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const ownerMember = await client.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE', [lockedGroup.id, userId]);
      if (ownerMember.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      const existingMember = await client.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2', [params.data.id, input.data.inviteeId]);
      if (existingMember.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Friend is already in this group' });
      }
      // Expire any stale pending row first so the partial unique index permits a fresh invite.
      await client.query(
        'UPDATE "direct_group_invite" SET status = \'CANCELLED\', "respondedAt" = clock_timestamp() WHERE "groupId" = $1 AND "inviteeId" = $2 AND status = \'PENDING\' AND "expiresAt" <= clock_timestamp()',
        [params.data.id, input.data.inviteeId],
      );
      const created = await client.query(
        `INSERT INTO "direct_group_invite" (id, "groupId", "inviterId", "inviteeId", status, "expiresAt")
         VALUES ($1, $2, $3, $4, 'PENDING', clock_timestamp() + INTERVAL '7 days')
         ON CONFLICT ("groupId", "inviteeId") WHERE status = 'PENDING' DO NOTHING
         RETURNING id, "inviteeId", "expiresAt"`,
        [id, params.data.id, userId, input.data.inviteeId],
      );
      if (!created.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'An invitation is already pending for this friend' });
      }
      await client.query('COMMIT');
      return reply.code(201).send(created.rows[0]);
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.post('/api/group-invites/:id/respond', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = respondInviteSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid action' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Unlocked lookup so canonical lock order is always group -> direct_group_invite.
      const candidate = await client.query<{ groupId: string; inviteeId: string }>(
        'SELECT "groupId", "inviteeId" FROM "direct_group_invite" WHERE id = $1',
        [params.data.id],
      );
      if (!candidate.rowCount || candidate.rows[0].inviteeId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      let groupName = '';
      let groupArchived = false;
      if (input.data.action === 'accept') {
        const lockedGroup = await lockGroup(client, candidate.rows[0].groupId, 'FOR NO KEY UPDATE');
        if (!lockedGroup) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'Not found' });
        }
        groupName = lockedGroup.name;
        groupArchived = lockedGroup.archivedAt !== null;
      }
      const locked = await client.query<{ id: string; groupId: string; inviteeId: string; status: string; expired: boolean }>(
        'SELECT id, "groupId", "inviteeId", status, ("expiresAt" <= clock_timestamp()) AS expired FROM "direct_group_invite" WHERE id = $1 FOR UPDATE',
        [params.data.id],
      );
      if (!locked.rowCount || locked.rows[0].inviteeId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (locked.rows[0].status !== 'PENDING' || locked.rows[0].expired) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Invitation is no longer available' });
      }
      if (input.data.action === 'accept' && groupArchived) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      const nextStatus = input.data.action === 'accept' ? 'ACCEPTED' : 'DECLINED';
      const updated = await client.query(
        'UPDATE "direct_group_invite" SET status = $2, "respondedAt" = clock_timestamp() WHERE id = $1 AND status = \'PENDING\' AND "expiresAt" > clock_timestamp() RETURNING "groupId"',
        [params.data.id, nextStatus],
      );
      if (!updated.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Invitation is no longer available' });
      }
      const groupId = updated.rows[0].groupId as string;
      if (input.data.action === 'accept') {
        await client.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2) ON CONFLICT DO NOTHING', [groupId, userId]);
        await recordGroupActivation(client, groupId);
      } else {
        const groupRow = await client.query('SELECT name FROM "group" WHERE id = $1', [groupId]);
        groupName = (groupRow.rows[0]?.name as string) ?? '';
      }
      await client.query('COMMIT');
      return { id: params.data.id, groupId, groupName, status: nextStatus };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.delete('/api/groups/:id/direct-invites/:inviteId', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = inviteParamsSchema.safeParse(request.params);
    if (!params.success || !await isOwner(params.data.id, userId)) return reply.code(404).send({ error: 'Not found' });
    const result = await pool.query(
      'UPDATE "direct_group_invite" SET status = \'CANCELLED\', "respondedAt" = clock_timestamp() WHERE id = $1 AND "groupId" = $2 AND status = \'PENDING\' RETURNING id',
      [params.data.inviteId, params.data.id],
    );
    if (!result.rowCount) return reply.code(404).send({ error: 'Not found' });
    return reply.code(204).send();
  });
}
