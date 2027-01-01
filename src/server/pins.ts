import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { idParamsSchema, pinOrderSchema, pinSchema, type PinView } from '../shared/contracts.js';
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

    const res = await pool.query<{ subjectType: 'proposal' | 'receipt'; subjectId: string; scope: 'personal' | 'group'; createdAt: Date | string; position: number }>(
      `SELECT p."subjectType", p."subjectId", p.scope, p."createdAt", p.position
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
       ORDER BY p.position, p."createdAt", p."subjectId"`,
      [params.data.id, userId],
    );
    const pins: PinView[] = res.rows.map(row => ({
      subjectType: row.subjectType,
      subjectId: row.subjectId,
      scope: row.scope,
      pinnedAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date(row.createdAt).toISOString(),
      position: row.position,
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
    // makes a repeat request a no-op success. New pins append after the current maximum position in
    // their own (group, scope, user) list so freshly pinned items land at the end deterministically.
    const pinUserId = input.data.scope === 'personal' ? userId : null;
    await pool.query(
      `INSERT INTO "item_pin" (id, "groupId", "subjectType", "subjectId", scope, "userId", "createdBy", position)
       VALUES ($1, $2, $3, $4, $5, $6, $7,
         COALESCE((SELECT MAX(position) + 1 FROM "item_pin"
           WHERE "groupId" = $2 AND scope = $5 AND "userId" IS NOT DISTINCT FROM $6), 0))
       ON CONFLICT DO NOTHING`,
      [
        randomUUID(), params.data.id, input.data.subjectType, input.data.subjectId, input.data.scope,
        pinUserId, userId,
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

  // Reorder one pin list (a single scope) to the client's subjectId sequence. Personal reorder
  // affects only the actor's own pins; group reorder is owner-only, matching who may set group pins.
  // Positions are assigned by index over the rows that actually exist in that list; unknown ids are
  // ignored and any existing pin the client omitted keeps a stable relative order after the listed
  // ones. The whole reassignment runs in one transaction with the rows locked FOR UPDATE.
  app.put('/api/groups/:id/pins/order', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (request.headers.origin && request.headers.origin !== origin) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid group ID' });
    const input = pinOrderSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid pin order' });
    const scope = await groupScope(params.data.id, userId);
    if (!scope) return reply.code(404).send({ error: 'Group not found' });
    if (scope.archivedAt !== null) return reply.code(409).send({ error: 'This group is archived.' });
    if (input.data.scope === 'group' && scope.ownerId !== userId) {
      return reply.code(403).send({ error: 'Only the group owner can reorder group pins.' });
    }
    // Reject duplicate subjects in the requested order so a client bug cannot collapse two pins.
    const keys = input.data.order.map(entry => `${entry.subjectType}:${entry.subjectId}`);
    if (new Set(keys).size !== keys.length) return reply.code(400).send({ error: 'Duplicate pin in order' });

    const pinUserId = input.data.scope === 'personal' ? userId : null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Lock this list's rows so concurrent reorders or a toggle cannot interleave with the
      // renumbering. Read current membership after acquiring the locks.
      const existing = await client.query<{ subjectType: string; subjectId: string; position: number; createdAt: Date | string }>(
        `SELECT "subjectType", "subjectId", position, "createdAt"
         FROM "item_pin"
         WHERE "groupId" = $1 AND scope = $2 AND "userId" IS NOT DISTINCT FROM $3
         ORDER BY position, "createdAt", "subjectId"
         FOR UPDATE`,
        [params.data.id, input.data.scope, pinUserId],
      );
      const present = new Set(existing.rows.map(row => `${row.subjectType}:${row.subjectId}`));
      // Requested ids that are real pins, in the requested sequence, then any omitted pins in their
      // prior order, so a partial list still produces a total, stable ordering.
      const listed = input.data.order.filter(entry => present.has(`${entry.subjectType}:${entry.subjectId}`));
      const listedKeys = new Set(listed.map(entry => `${entry.subjectType}:${entry.subjectId}`));
      const remaining = existing.rows.filter(row => !listedKeys.has(`${row.subjectType}:${row.subjectId}`));
      const sequence = [
        ...listed.map(entry => ({ subjectType: entry.subjectType, subjectId: entry.subjectId })),
        ...remaining.map(row => ({ subjectType: row.subjectType, subjectId: row.subjectId })),
      ];
      for (let i = 0; i < sequence.length; i++) {
        await client.query(
          `UPDATE "item_pin" SET position = $1
           WHERE "groupId" = $2 AND scope = $3 AND "userId" IS NOT DISTINCT FROM $4
             AND "subjectType" = $5 AND "subjectId" = $6`,
          [i, params.data.id, input.data.scope, pinUserId, sequence[i].subjectType, sequence[i].subjectId],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    return { reordered: true };
  });
}
