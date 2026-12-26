import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { idParamsSchema } from '../shared/contracts.js';
import { isProposalLockedStatus } from '../shared/checkout.js';
import {
  MAX_SNAPSHOT_METHODS,
  PAYOUT_NOT_VERIFIED_NOTICE,
  canonicalizeSnapshotMethods,
  createPayoutMethodSchema,
  createRecipientSnapshotSchema,
  normalizePayoutHandle,
  payoutSnapshotMethodSchema,
  updatePayoutMethodSchema,
  type PaymentRecipientSnapshotView,
  type PayoutMethod,
  type SnapshotPayoutMethod,
  type UserPayoutMethodView,
} from '../shared/payout.js';
import type { Auth } from './auth.js';
import { getAuthenticatedGuest } from './guests.js';
import { recordAuditEvent, type QueryableClient } from './ledger.js';

const CLOSED_SNAPSHOT_STATUSES = new Set(['CANCELLED', 'EXPIRED']);

const snapshotMethodsArraySchema = z.array(payoutSnapshotMethodSchema);

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

type UserPayoutMethodRow = {
  id: string;
  method: PayoutMethod;
  handle: string;
  label: string | null;
  isDefault: boolean;
  createdAt: Date | string;
  updatedAt: Date | string;
};

function mapPayoutMethodRow(row: UserPayoutMethodRow): UserPayoutMethodView {
  return {
    id: row.id,
    method: row.method,
    handle: row.handle,
    label: row.label,
    isDefault: row.isDefault,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

type SnapshotRow = {
  id: string;
  subjectType: 'proposal' | 'receipt';
  subjectId: string;
  versionId: string | null;
  recipientUserId: string;
  recipientDisplayName: string;
  methodsJson: string;
  createdBy: string;
  createdAt: Date | string;
};

function parseSnapshotMethods(methodsJson: string): SnapshotPayoutMethod[] {
  const raw: unknown = JSON.parse(methodsJson);
  return snapshotMethodsArraySchema.parse(raw);
}

function mapSnapshotRow(row: SnapshotRow): PaymentRecipientSnapshotView {
  return {
    id: row.id,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    versionId: row.versionId,
    recipientUserId: row.recipientUserId,
    recipientDisplayName: row.recipientDisplayName,
    methods: parseSnapshotMethods(row.methodsJson),
    createdBy: row.createdBy,
    createdAt: toIso(row.createdAt),
  };
}

/**
 * Shared read helper for #100 and #103: returns the immutable recipient
 * snapshot bound to `(subjectType, subjectId, versionId)`, or `null` if none
 * has been captured for that version.
 */
export async function readRecipientSnapshot(
  poolOrClient: Pool | PoolClient | QueryableClient,
  subjectType: 'proposal' | 'receipt',
  subjectId: string,
  versionId: string | null,
): Promise<PaymentRecipientSnapshotView | null> {
  const res = versionId === null
    ? await poolOrClient.query<SnapshotRow>(
        `SELECT id, "subjectType", "subjectId", "versionId", "recipientUserId",
                "recipientDisplayName", "methodsJson", "createdBy", "createdAt"
         FROM "payment_recipient_snapshot"
         WHERE "subjectType" = $1 AND "subjectId" = $2 AND "versionId" IS NULL
         LIMIT 1`,
        [subjectType, subjectId],
      )
    : await poolOrClient.query<SnapshotRow>(
        `SELECT id, "subjectType", "subjectId", "versionId", "recipientUserId",
                "recipientDisplayName", "methodsJson", "createdBy", "createdAt"
         FROM "payment_recipient_snapshot"
         WHERE "subjectType" = $1 AND "subjectId" = $2 AND "versionId" = $3
         LIMIT 1`,
        [subjectType, subjectId, versionId],
      );
  if (res.rowCount !== 1) return null;
  return mapSnapshotRow(res.rows[0]);
}

function snapshotsMatch(
  existing: PaymentRecipientSnapshotView,
  recipientUserId: string,
  candidateMethods: readonly SnapshotPayoutMethod[],
): boolean {
  if (existing.recipientUserId !== recipientUserId) return false;
  const existingCanonical = canonicalizeSnapshotMethods(existing.methods);
  const candidateCanonical = canonicalizeSnapshotMethods(candidateMethods);
  return JSON.stringify(existingCanonical) === JSON.stringify(candidateCanonical);
}

export function registerPayouts(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const expectedOrigin = new URL(baseURL).origin;

  async function actor(request: FastifyRequest): Promise<string | null> {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  function invalidOrigin(request: FastifyRequest): boolean {
    return !['GET', 'HEAD'].includes(request.method)
      && !!request.headers.origin
      && request.headers.origin !== expectedOrigin;
  }

  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0];
    if (
      pathname === '/api/account/payout-methods'
      || pathname.startsWith('/api/account/payout-methods/')
      || /^\/api\/proposals\/[^/]+\/recipient-snapshot\/?$/.test(pathname)
      || pathname === '/api/guest/recipient-snapshot'
    ) {
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      if (invalidOrigin(request)) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
  });

  // List the authenticated caller's own active payout methods.
  app.get('/api/account/payout-methods', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });

    const res = await pool.query<UserPayoutMethodRow>(
      `SELECT id, method, handle, label, "isDefault", "createdAt", "updatedAt"
       FROM "user_payout_method"
       WHERE "userId" = $1 AND "deletedAt" IS NULL
       ORDER BY "isDefault" DESC, "createdAt" ASC, id ASC`,
      [userId],
    );
    return {
      methods: res.rows.map(mapPayoutMethodRow),
      notice: PAYOUT_NOT_VERIFIED_NOTICE,
    };
  });

  // Add a normalized payout method to the caller's profile.
  app.post('/api/account/payout-methods', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });

    const parsed = createPayoutMethodSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid payout method' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize default toggling per user to avoid unique-index races.
      await client.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [userId]);

      if (parsed.data.isDefault) {
        await client.query(
          `UPDATE "user_payout_method"
           SET "isDefault" = false, "updatedAt" = clock_timestamp()
           WHERE "userId" = $1 AND "deletedAt" IS NULL AND "isDefault" = true`,
          [userId],
        );
      }

      const id = randomUUID();
      const inserted = await client.query<UserPayoutMethodRow>(
        `INSERT INTO "user_payout_method" (id, "userId", method, handle, label, "isDefault", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp(), clock_timestamp())
         RETURNING id, method, handle, label, "isDefault", "createdAt", "updatedAt"`,
        [id, userId, parsed.data.method, parsed.data.handle, parsed.data.label, parsed.data.isDefault],
      );
      await client.query('COMMIT');
      return reply.code(201).send(mapPayoutMethodRow(inserted.rows[0]));
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Edit handle/label/default on the caller's own active payout method.
  // Profile edits NEVER mutate existing payment_recipient_snapshot rows.
  app.patch('/api/account/payout-methods/:id', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });

    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const parsed = updatePayoutMethodSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid payout method update' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [userId]);

      const existingRes = await client.query<UserPayoutMethodRow>(
        `SELECT id, method, handle, label, "isDefault", "createdAt", "updatedAt"
         FROM "user_payout_method"
         WHERE id = $1 AND "userId" = $2 AND "deletedAt" IS NULL
         FOR UPDATE`,
        [params.data.id, userId],
      );
      if (existingRes.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const existing = existingRes.rows[0];

      const nextMethod = parsed.data.method ?? existing.method;
      let nextHandle = existing.handle;
      if (parsed.data.handle !== undefined || parsed.data.method !== undefined) {
        const normalized = normalizePayoutHandle(nextMethod, parsed.data.handle ?? existing.handle);
        if (!normalized.ok) {
          await client.query('ROLLBACK');
          return reply.code(400).send({ error: normalized.error });
        }
        nextHandle = normalized.handle;
      }

      const nextLabel = parsed.data.label !== undefined ? parsed.data.label : existing.label;

      const nextDefault = parsed.data.isDefault ?? existing.isDefault;
      if (nextDefault && !existing.isDefault) {
        await client.query(
          `UPDATE "user_payout_method"
           SET "isDefault" = false, "updatedAt" = clock_timestamp()
           WHERE "userId" = $1 AND "deletedAt" IS NULL AND "isDefault" = true AND id <> $2`,
          [userId, existing.id],
        );
      }

      const updated = await client.query<UserPayoutMethodRow>(
        `UPDATE "user_payout_method"
         SET method = $2, handle = $3, label = $4, "isDefault" = $5, "updatedAt" = clock_timestamp()
         WHERE id = $1
         RETURNING id, method, handle, label, "isDefault", "createdAt", "updatedAt"`,
        [existing.id, nextMethod, nextHandle, nextLabel, nextDefault],
      );
      await client.query('COMMIT');
      return reply.code(200).send(mapPayoutMethodRow(updated.rows[0]));
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Soft-delete an active payout method so historical snapshots remain intact.
  app.delete('/api/account/payout-methods/:id', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });

    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const updated = await pool.query(
      `UPDATE "user_payout_method"
       SET "deletedAt" = clock_timestamp(), "isDefault" = false, "updatedAt" = clock_timestamp()
       WHERE id = $1 AND "userId" = $2 AND "deletedAt" IS NULL
       RETURNING id`,
      [params.data.id, userId],
    );
    if (updated.rowCount !== 1) return reply.code(404).send({ error: 'Not found' });
    return reply.code(204).send();
  });

  // Create an immutable recipient snapshot on the exact current proposal version.
  // Identical replay returns 200; conflicting snapshot for the same version returns 409.
  app.post('/api/proposals/:id/recipient-snapshot', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });

    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const parsed = createRecipientSnapshotSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid recipient snapshot request' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const propRes = await client.query<{
        id: string;
        groupId: string;
        status: string;
        currentVersion: number;
      }>(
        `SELECT id, "groupId", status, "currentVersion"
         FROM "proposal"
         WHERE id = $1
         FOR UPDATE`,
        [params.data.id],
      );
      if (propRes.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const prop = propRes.rows[0];

      const member = await client.query(
        'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
        [prop.groupId, userId],
      );
      if (member.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }

      const verRes = await client.query<{ id: string; version: number; buyerId: string | null }>(
        `SELECT id, version, "buyerId"
         FROM "proposal_version"
         WHERE "proposalId" = $1 AND version = $2`,
        [prop.id, prop.currentVersion],
      );
      if (verRes.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const ver = verRes.rows[0];

      if (!ver.buyerId || ver.buyerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the designated buyer for the current proposal version can set recipient payout details' });
      }

      if (CLOSED_SNAPSHOT_STATUSES.has(prop.status) || isProposalLockedStatus(prop.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Recipient payout snapshot cannot be created for a closed, locked, or settled proposal' });
      }

      if (prop.currentVersion !== parsed.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }

      const collected: SnapshotPayoutMethod[] = [];
      const uniqueMethodIds = [...new Set(parsed.data.methodIds ?? [])];
      if (uniqueMethodIds.length > 0) {
        const methodsRes = await client.query<{
          id: string;
          method: PayoutMethod;
          handle: string;
          label: string | null;
        }>(
          `SELECT id, method, handle, label
           FROM "user_payout_method"
           WHERE "userId" = $1 AND "deletedAt" IS NULL AND id = ANY($2::text[])`,
          [userId, uniqueMethodIds],
        );
        if (methodsRes.rowCount !== uniqueMethodIds.length) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'One or more selected payout methods were not found' });
        }
        for (const row of methodsRes.rows) {
          const normalized = normalizePayoutHandle(row.method, row.handle);
          if (!normalized.ok) {
            await client.query('ROLLBACK');
            return reply.code(400).send({ error: normalized.error });
          }
          collected.push({ method: row.method, handle: normalized.handle, label: row.label });
        }
      }

      if (parsed.data.overrideMethods) {
        for (const override of parsed.data.overrideMethods) {
          collected.push(override);
        }
      }

      const canonicalMethods = canonicalizeSnapshotMethods(collected);
      if (canonicalMethods.length === 0 || canonicalMethods.length > MAX_SNAPSHOT_METHODS) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: `Provide between 1 and ${MAX_SNAPSHOT_METHODS} payout methods` });
      }

      const buyerRes = await client.query<{ name: string }>(
        'SELECT name FROM "user" WHERE id = $1',
        [userId],
      );
      const rawName = buyerRes.rows[0]?.name?.trim() ?? '';
      const recipientDisplayName = rawName.length > 0 ? rawName.slice(0, 80) : 'Buyer';
      const methodsJson = JSON.stringify(canonicalMethods);
      const snapshotId = randomUUID();

      const inserted = await client.query<SnapshotRow>(
        `INSERT INTO "payment_recipient_snapshot" (
          id, "subjectType", "subjectId", "versionId", "recipientUserId",
          "recipientDisplayName", "methodsJson", "createdBy", "createdAt"
        )
        VALUES ($1, 'proposal', $2, $3, $4, $5, $6, $7, clock_timestamp())
        ON CONFLICT ("subjectType", "subjectId", "versionId") WHERE "versionId" IS NOT NULL
        DO NOTHING
        RETURNING id, "subjectType", "subjectId", "versionId", "recipientUserId",
                  "recipientDisplayName", "methodsJson", "createdBy", "createdAt"`,
        [snapshotId, prop.id, ver.id, userId, recipientDisplayName, methodsJson, userId],
      );

      if (inserted.rowCount === 1) {
        // Never include raw payout handles or labels in audit events or logs.
        await recordAuditEvent(client, {
          proposalId: prop.id,
          versionId: ver.id,
          actorId: userId,
          action: 'payout.recipient_snapshot_created',
          environment: 'pilot',
          isSimulated: false,
          details: JSON.stringify({
            snapshotId,
            version: ver.version,
            methodCount: canonicalMethods.length,
            methodTypes: [...new Set(canonicalMethods.map(m => m.method))],
          }),
        });
        await client.query('COMMIT');
        return reply.code(201).send({
          snapshot: mapSnapshotRow(inserted.rows[0]),
          notice: PAYOUT_NOT_VERIFIED_NOTICE,
          replayed: false,
        });
      }

      const existing = await readRecipientSnapshot(client, 'proposal', prop.id, ver.id);
      if (!existing) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Recipient snapshot conflict occurred' });
      }
      if (!snapshotsMatch(existing, userId, canonicalMethods)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: 'An immutable recipient snapshot already exists for this proposal version. Create a new proposal revision and reapprove before changing payout details.',
        });
      }
      await client.query('COMMIT');
      return reply.code(200).send({
        snapshot: existing,
        notice: PAYOUT_NOT_VERIFIED_NOTICE,
        replayed: true,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Group member reads the current proposal version's immutable recipient snapshot.
  // No unauthenticated or preview-link exposure.
  app.get('/api/proposals/:id/recipient-snapshot', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });

    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const propRes = await pool.query<{
      id: string;
      versionId: string;
      version: number;
    }>(
      `SELECT p.id, v.id AS "versionId", v.version
       FROM "proposal" p
       JOIN "membership" m ON m."groupId" = p."groupId" AND m."userId" = $2
       JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       WHERE p.id = $1`,
      [params.data.id, userId],
    );
    if (propRes.rowCount !== 1) return reply.code(404).send({ error: 'Not found' });
    const prop = propRes.rows[0];

    const snapshot = await readRecipientSnapshot(pool, 'proposal', prop.id, prop.versionId);
    return {
      proposalId: prop.id,
      versionId: prop.versionId,
      version: prop.version,
      snapshot,
      notice: PAYOUT_NOT_VERIFIED_NOTICE,
    };
  });

  // Scoped guest read for the guest's bound proposal version ONLY.
  // Omits recipientUserId, createdBy, emails, and any other transaction details.
  app.get('/api/guest/recipient-snapshot', async (request, reply) => {
    const guest = await getAuthenticatedGuest(pool, request, { touch: true });
    if (!guest || guest.subjectType !== 'proposal') {
      return reply.code(401).send({ error: 'Guest session required' });
    }

    const propRes = await pool.query<{
      id: string;
      versionId: string;
      version: number;
      included: boolean;
    }>(
      `SELECT p.id, v.id AS "versionId", v.version,
              EXISTS (
                SELECT 1 FROM "proposal_participant" pp
                WHERE pp."versionId" = v.id AND pp."participantId" = $2
              ) AS included
       FROM "proposal" p
       JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       WHERE p.id = $1`,
      [guest.subjectId, guest.participantId],
    );
    if (propRes.rowCount !== 1) return reply.code(404).send({ error: 'Not found' });
    const prop = propRes.rows[0];
    if (!prop.included) {
      return reply.code(403).send({ error: 'Participant required' });
    }

    const snapshot = await readRecipientSnapshot(pool, 'proposal', prop.id, prop.versionId);
    return {
      subjectType: 'proposal' as const,
      subjectId: prop.id,
      versionId: prop.versionId,
      version: prop.version,
      notice: PAYOUT_NOT_VERIFIED_NOTICE,
      snapshot: snapshot
        ? {
            id: snapshot.id,
            recipientDisplayName: snapshot.recipientDisplayName,
            methods: snapshot.methods,
            createdAt: snapshot.createdAt,
          }
        : null,
    };
  });
}
