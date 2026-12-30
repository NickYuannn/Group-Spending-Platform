import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { acceptInviteSchema, createGroupSchema, deleteGroupSchema, idParamsSchema, inviteParamsSchema, listGroupsQuerySchema } from '../shared/contracts.js';
import { recordGroupActivation } from './analytics.js';
import type { Auth } from './auth.js';
import { deleteEligibleGroupContents, evaluateGroupDeletionStatus, GROUP_ARCHIVED_ERROR, lockGroup } from './deletionGuards.js';

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function registerGroups(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  async function actor(request: FastifyRequest) {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    return session?.user.id ?? null;
  }
  function invalidOrigin(request: FastifyRequest) {
    return !!request.headers.origin && request.headers.origin !== new URL(baseURL).origin;
  }
  async function isMember(groupId: string, userId: string) {
    const result = await pool.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2', [groupId, userId]);
    return result.rowCount === 1;
  }
  async function isOwner(groupId: string, userId: string) {
    const result = await pool.query('SELECT 1 FROM "group" g JOIN "membership" m ON m."groupId" = g.id AND m."userId" = $2 WHERE g.id = $1 AND g."ownerId" = $2', [groupId, userId]);
    return result.rowCount === 1;
  }
  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/groups') || request.url.startsWith('/api/invitations')) {
      reply.header('cache-control', 'no-store');
      if (!['GET', 'HEAD'].includes(request.method) && invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    }
  });

  app.get('/api/groups', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const query = listGroupsQuerySchema.safeParse(request.query ?? {});
    const includeArchived = query.success && query.data.includeArchived === 'true';
    const groups = await pool.query(
      includeArchived
        ? 'SELECT g.id, g.name, g."ownerId", g."createdAt", g."archivedAt" FROM "group" g JOIN "membership" m ON m."groupId" = g.id WHERE m."userId" = $1 ORDER BY g."createdAt", g.id'
        : 'SELECT g.id, g.name, g."ownerId", g."createdAt", g."archivedAt" FROM "group" g JOIN "membership" m ON m."groupId" = g.id WHERE m."userId" = $1 AND g."archivedAt" IS NULL ORDER BY g."createdAt", g.id',
      [userId],
    );
    return { groups: groups.rows };
  });
  app.post('/api/groups', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = createGroupSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid group name' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const id = randomUUID();
      const result = await client.query('INSERT INTO "group" (id, name, "ownerId") VALUES ($1, $2, $3) RETURNING id, name, "ownerId", "createdAt", "archivedAt"', [id, input.data.name, userId]);
      await client.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2)', [id, userId]);
      await client.query('COMMIT');
      return reply.code(201).send(result.rows[0]);
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.get('/api/groups/:id', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = idParamsSchema.safeParse(request.params);
    if (!input.success || !await isMember(input.data.id, userId)) return reply.code(404).send({ error: 'Not found' });
    const result = await pool.query('SELECT id, name, "ownerId", "createdAt", "archivedAt" FROM "group" WHERE id = $1', [input.data.id]);
    const members = await pool.query('SELECT u.id, u.name FROM "user" u JOIN "membership" m ON m."userId" = u.id WHERE m."groupId" = $1 ORDER BY m."createdAt", u.id', [input.data.id]);
    return { group: result.rows[0], members: members.rows };
  });
  app.get('/api/groups/:id/deletion-status', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = idParamsSchema.safeParse(request.params);
    if (!input.success || !await isOwner(input.data.id, userId)) return reply.code(404).send({ error: 'Not found' });
    const status = await evaluateGroupDeletionStatus(pool, input.data.id);
    if (!status) return reply.code(404).send({ error: 'Not found' });
    return status;
  });
  app.post('/api/groups/:id/archive', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = idParamsSchema.safeParse(request.params);
    if (!input.success) return reply.code(404).send({ error: 'Not found' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await lockGroup(client, input.data.id, 'FOR UPDATE');
      if (!locked || locked.ownerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const member = await client.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE', [locked.id, userId]);
      if (member.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const updated = await client.query(
        'UPDATE "group" SET "archivedAt" = COALESCE("archivedAt", clock_timestamp()) WHERE id = $1 RETURNING id, name, "ownerId", "createdAt", "archivedAt"',
        [locked.id],
      );
      await client.query('COMMIT');
      return updated.rows[0];
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.post('/api/groups/:id/restore', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = idParamsSchema.safeParse(request.params);
    if (!input.success) return reply.code(404).send({ error: 'Not found' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await lockGroup(client, input.data.id, 'FOR UPDATE');
      if (!locked || locked.ownerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const member = await client.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE', [locked.id, userId]);
      if (member.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const updated = await client.query(
        'UPDATE "group" SET "archivedAt" = NULL WHERE id = $1 RETURNING id, name, "ownerId", "createdAt", "archivedAt"',
        [locked.id],
      );
      await client.query('COMMIT');
      return updated.rows[0];
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.delete('/api/groups/:id', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await lockGroup(client, params.data.id, 'FOR UPDATE');
      if (!locked || locked.ownerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const member = await client.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE', [locked.id, userId]);
      if (member.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const body = deleteGroupSchema.safeParse(request.body);
      if (!body.success || body.data.confirmName !== locked.name) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Type the exact group name to confirm permanent deletion.' });
      }
      const status = await evaluateGroupDeletionStatus(client, locked.id);
      if (!status) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (!status.canDelete) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: status.reasons[0] ?? 'This group cannot be deleted because it has protected records.',
          status,
        });
      }
      await deleteEligibleGroupContents(client, locked.id);
      await client.query('COMMIT');
      return reply.code(200).send({ deleted: true, id: locked.id, counts: status.counts });
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.get('/api/groups/:id/invitations', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = idParamsSchema.safeParse(request.params);
    if (!input.success || !await isOwner(input.data.id, userId)) return reply.code(404).send({ error: 'Not found' });
    const result = await pool.query('SELECT id, "createdAt", "expiresAt", "revokedAt", "acceptedAt" FROM "invitation" WHERE "groupId" = $1 ORDER BY "createdAt" DESC', [input.data.id]);
    return { invitations: result.rows };
  });
  app.post('/api/groups/:id/invitations', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = idParamsSchema.safeParse(request.params);
    if (!input.success) return reply.code(404).send({ error: 'Not found' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lockedGroup = await lockGroup(client, input.data.id, 'FOR SHARE');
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
      const token = randomBytes(32).toString('base64url');
      const result = await client.query('INSERT INTO "invitation" (id, "groupId", "tokenHash", "createdBy", "expiresAt") VALUES ($1, $2, $3, $4, NOW() + INTERVAL \'7 days\') RETURNING id, "expiresAt"', [randomUUID(), input.data.id, hashToken(token), userId]);
      await client.query('COMMIT');
      const link = new URL('/', baseURL); link.hash = `invite=${token}`;
      return reply.code(201).send({ ...result.rows[0], link: link.toString() });
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.delete('/api/groups/:id/invitations/:inviteId', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = inviteParamsSchema.safeParse(request.params);
    if (!input.success || !await isOwner(input.data.id, userId)) return reply.code(404).send({ error: 'Not found' });
    const result = await pool.query('UPDATE "invitation" SET "revokedAt" = NOW() WHERE id = $1 AND "groupId" = $2 AND "revokedAt" IS NULL AND "acceptedAt" IS NULL RETURNING id', [input.data.inviteId, input.data.id]);
    if (!result.rowCount) return reply.code(404).send({ error: 'Not found' });
    return reply.code(204).send();
  });
  app.post('/api/invitations/preview', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = acceptInviteSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid invitation' });
    const result = await pool.query(
      `SELECT g.name AS "groupName", u.name AS "ownerName", g."archivedAt",
        EXISTS (SELECT 1 FROM "membership" m WHERE m."groupId" = g.id AND m."userId" = $2) AS "alreadyMember"
       FROM "invitation" i
       JOIN "group" g ON g.id = i."groupId"
       JOIN "user" u ON u.id = g."ownerId"
       WHERE i."tokenHash" = $1
         AND i."acceptedAt" IS NULL
         AND i."revokedAt" IS NULL
         AND i."expiresAt" > clock_timestamp()`,
      [hashToken(input.data.token), userId],
    );
    if (!result.rowCount) return reply.code(409).send({ error: 'Invitation unavailable' });
    if (result.rows[0].archivedAt !== null) return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
    const { groupName, ownerName, alreadyMember } = result.rows[0];
    return { groupName, ownerName, alreadyMember };
  });
  app.post('/api/invitations/accept', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = acceptInviteSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid invitation' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Unlocked lookup so canonical lock order is always group -> invitation.
      const candidate = await client.query<{ id: string; groupId: string }>('SELECT id, "groupId" FROM "invitation" WHERE "tokenHash" = $1', [hashToken(input.data.token)]);
      if (!candidate.rowCount) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Invitation unavailable' }); }
      const lockedGroup = await lockGroup(client, candidate.rows[0].groupId, 'FOR NO KEY UPDATE');
      if (!lockedGroup) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Invitation unavailable' }); }
      const locked = await client.query<{
        id: string;
        groupId: string;
        acceptedAt: Date | string | null;
        revokedAt: Date | string | null;
        expired: boolean;
      }>(
        `SELECT id, "groupId", "acceptedAt", "revokedAt", ("expiresAt" <= clock_timestamp()) AS expired
         FROM "invitation" WHERE id = $1 AND "groupId" = $2 FOR UPDATE`,
        [candidate.rows[0].id, lockedGroup.id],
      );
      if (!locked.rowCount || locked.rows[0].acceptedAt !== null || locked.rows[0].revokedAt !== null || locked.rows[0].expired) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Invitation unavailable' });
      }
      if (lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      const invitation = await client.query('UPDATE "invitation" SET "acceptedAt" = clock_timestamp(), "acceptedBy" = $1 WHERE id = $2 AND "acceptedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp() RETURNING "groupId"', [userId, locked.rows[0].id]);
      if (!invitation.rowCount) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Invitation unavailable' }); }
      const groupId = invitation.rows[0].groupId as string;
      const joined = await client.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING "groupId"', [groupId, userId]);
      if (!joined.rowCount) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'You are already a member of this group', code: 'already_member' }); }
      await recordGroupActivation(client, groupId);
      await client.query('COMMIT');
      return { groupId, groupName: lockedGroup.name };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
}
