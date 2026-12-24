import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { acceptInviteSchema, createGroupSchema, idParamsSchema, inviteParamsSchema } from '../shared/contracts.js';
import { recordGroupActivation } from './analytics.js';
import type { Auth } from './auth.js';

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
    const groups = await pool.query('SELECT g.id, g.name, g."ownerId", g."createdAt" FROM "group" g JOIN "membership" m ON m."groupId" = g.id WHERE m."userId" = $1 ORDER BY g."createdAt", g.id', [userId]);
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
      const result = await client.query('INSERT INTO "group" (id, name, "ownerId") VALUES ($1, $2, $3) RETURNING id, name, "ownerId", "createdAt"', [id, input.data.name, userId]);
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
    const result = await pool.query('SELECT id, name, "ownerId", "createdAt" FROM "group" WHERE id = $1', [input.data.id]);
    const members = await pool.query('SELECT u.id, u.name FROM "user" u JOIN "membership" m ON m."userId" = u.id WHERE m."groupId" = $1 ORDER BY m."createdAt", u.id', [input.data.id]);
    return { group: result.rows[0], members: members.rows };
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
    if (!input.success || !await isOwner(input.data.id, userId)) return reply.code(404).send({ error: 'Not found' });
    const token = randomBytes(32).toString('base64url');
    const result = await pool.query('INSERT INTO "invitation" (id, "groupId", "tokenHash", "createdBy", "expiresAt") VALUES ($1, $2, $3, $4, NOW() + INTERVAL \'7 days\') RETURNING id, "expiresAt"', [randomUUID(), input.data.id, hashToken(token), userId]);
    const link = new URL('/', baseURL); link.hash = `invite=${token}`;
    return reply.code(201).send({ ...result.rows[0], link: link.toString() });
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
      `SELECT g.name AS "groupName", u.name AS "ownerName",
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
    return result.rows[0];
  });
  app.post('/api/invitations/accept', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const input = acceptInviteSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid invitation' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query('SELECT id FROM "invitation" WHERE "tokenHash" = $1 FOR UPDATE', [hashToken(input.data.token)]);
      if (!locked.rowCount) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Invitation unavailable' }); }
      const invitation = await client.query('UPDATE "invitation" SET "acceptedAt" = clock_timestamp(), "acceptedBy" = $1 WHERE id = $2 AND "acceptedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp() RETURNING "groupId"', [userId, locked.rows[0].id]);
      if (!invitation.rowCount) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Invitation unavailable' }); }
      const groupId = invitation.rows[0].groupId as string;
      const groupRow = await client.query<{ name: string }>('SELECT name FROM "group" WHERE id = $1 FOR NO KEY UPDATE', [groupId]);
      const joined = await client.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING "groupId"', [groupId, userId]);
      if (!joined.rowCount) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'You are already a member of this group', code: 'already_member' }); }
      await recordGroupActivation(client, groupId);
      await client.query('COMMIT');
      return { groupId, groupName: groupRow.rows[0].name as string };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
}
