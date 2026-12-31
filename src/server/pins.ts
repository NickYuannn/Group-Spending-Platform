import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { idParamsSchema, pinSchema, type PinView } from '../shared/contracts.js';
import type { Auth } from './auth.js';

/**
 * Personal and group pins for dashboard items (#131).
 *
 * A pin references a stable logical item (proposal or receipt) by subjectId, never a revision, so
 * it survives version updates. Personal pins are private to the actor; group pins are set only by
 * the group owner and visible to all members. Pins carry no money, approval, allocation, or
 * lifecycle state, and reads suppress pins for items that are cancelled, deleted, archived, or in
 * an archived group, so a pin never resurrects or hides an obligation.
 */
export function registerPins(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const origin = new URL(baseURL).origin;

  async function actor(request: FastifyRequest): Promise<string | null> {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    return session?.user.id ?? null;
  }

  // Group membership and owner lookup; non-members and missing groups both yield null (404).
  async function groupScope(groupId: string, userId: string) {
    const res = await pool.query<{ ownerId: string; archivedAt: Date | string | null }>(
      `SELECT g."ownerId", g."archivedAt"
       FROM "group" g JOIN "membership" m ON m."groupId" = g.id AND m."userId" = $2
       WHERE g.id = $1`,
      [groupId, userId],
    );
    return res.rowCount === 1 ? res.rows[0] : null;
  }

  // Confirm the item exists in this group so cross-group or fabricated subjectIds are rejected.
  async function itemInGroup(groupId: string, subjectType: string, subjectId: string): Promise<boolean> {
    const table = subjectType === 'proposal' ? 'proposal' : 'receipt_expense';
    const res = await pool.query(`SELECT 1 FROM "${table}" WHERE id = $1 AND "groupId" = $2`, [subjectId, groupId]);
    return res.rowCount === 1;
  }

  // Effective pins for the viewer: their personal pins plus the group's shared pins, excluding
  // items that are cancelled, archived, deleted, or whose group is archived. Deleted items simply
  // no longer join. This read is the single source of which items render as pinned.
  app.get('/api/groups/:id/pins', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid group ID' });
    const scope = await groupScope(params.data.id, userId);
    if (!scope) return reply.code(404).send({ error: 'Group not found' });
    if (scope.archivedAt !== null) return { pins: [] as PinView[] };

    const res = await pool.query<{ subjectType: 'proposal' | 'receipt'; subjectId: string; scope: 'personal' | 'group'; createdAt: Date | string }>(
      `SELECT p."subjectType", p."subjectId", p.scope, p."createdAt"
       FROM "item_pin" p
       WHERE p."groupId" = $1
         AND (p.scope = 'group' OR (p.scope = 'personal' AND p."userId" = $2))
         AND (
           (p."subjectType" = 'proposal' AND EXISTS (
             SELECT 1 FROM "proposal" pr WHERE pr.id = p."subjectId" AND pr."groupId" = $1
               AND pr."archivedAt" IS NULL AND pr.status NOT IN ('CANCELLED', 'EXPIRED', 'REFUNDED')))
           OR (p."subjectType" = 'receipt' AND EXISTS (
             SELECT 1 FROM "receipt_expense" re WHERE re.id = p."subjectId" AND re."groupId" = $1
               AND re."cancelledAt" IS NULL))
         )
       ORDER BY p."createdAt", p."subjectId"`,
      [params.data.id, userId],
    );
    const pins: PinView[] = res.rows.map(row => ({
      subjectType: row.subjectType,
      subjectId: row.subjectId,
      scope: row.scope,
      pinnedAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date(row.createdAt).toISOString(),
    }));
    return { pins };
  });

  app.post('/api/groups/:id/pins', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (request.headers.origin && request.headers.origin !== origin) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid group ID' });
    const input = pinSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid pin' });
    const scope = await groupScope(params.data.id, userId);
    if (!scope) return reply.code(404).send({ error: 'Group not found' });
    if (scope.archivedAt !== null) return reply.code(409).send({ error: 'This group is archived.' });
    // Only the group owner can pin for everyone; any member can pin for themselves.
    if (input.data.scope === 'group' && scope.ownerId !== userId) {
      return reply.code(403).send({ error: 'Only the group owner can pin an item for everyone.' });
    }
    if (!await itemInGroup(params.data.id, input.data.subjectType, input.data.subjectId)) {
      return reply.code(404).send({ error: 'Item not found in this group' });
    }
    // Idempotent toggle: the partial unique indexes collapse duplicate pins; ON CONFLICT DO NOTHING
    // makes a repeat request a no-op success.
    await pool.query(
      `INSERT INTO "item_pin" (id, "groupId", "subjectType", "subjectId", scope, "userId", "createdBy")
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT DO NOTHING`,
      [
        randomUUID(), params.data.id, input.data.subjectType, input.data.subjectId, input.data.scope,
        input.data.scope === 'personal' ? userId : null, userId,
      ],
    );
    return reply.code(201).send({ pinned: true });
  });

  app.delete('/api/groups/:id/pins', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (request.headers.origin && request.headers.origin !== origin) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid group ID' });
    const input = pinSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid pin' });
    const scope = await groupScope(params.data.id, userId);
    if (!scope) return reply.code(404).send({ error: 'Group not found' });
    // Only the group owner can remove a group pin; a personal unpin only ever removes the actor's
    // own personal pin, so it can never remove a group pin.
    if (input.data.scope === 'group' && scope.ownerId !== userId) {
      return reply.code(403).send({ error: 'Only the group owner can unpin an item for everyone.' });
    }
    // DELETE intentionally omits the item-in-group existence check that POST uses: a pin row is
    // already scoped to this group, and a member must be able to unpin an item even after it is
    // cancelled, archived, or deleted (reads suppress it, but the stale pin should be removable).
    await pool.query(
      `DELETE FROM "item_pin"
       WHERE "groupId" = $1 AND "subjectType" = $2 AND "subjectId" = $3 AND scope = $4
         AND ("userId" = $5 OR (scope = 'group' AND "userId" IS NULL))`,
      [params.data.id, input.data.subjectType, input.data.subjectId, input.data.scope, input.data.scope === 'personal' ? userId : null],
    );
    return { pinned: false };
  });
}
