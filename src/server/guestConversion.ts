import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { buildClearedGuestSessionCookie, type SubjectType } from '../shared/guest.js';
import type { Auth } from './auth.js';
import { lockGroup } from './deletionGuards.js';
import {
  getAuthenticatedGuest,
  revokeActiveGuestSessions,
  revokeUnredeemedGuestInvitations,
} from './guests.js';

const convertGuestBodySchema = z.object({
  confirm: z.literal(true),
}).strict();

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '23505';
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function registerGuestConversion(
  app: FastifyInstance,
  auth: Auth,
  pool: Pool,
  baseURL: string,
) {
  const secureCookie = new URL(baseURL).protocol === 'https:';
  const expectedOrigin = new URL(baseURL).origin;

  function invalidOrigin(request: FastifyRequest): boolean {
    return !['GET', 'HEAD'].includes(request.method)
      && !!request.headers.origin
      && request.headers.origin !== expectedOrigin;
  }

  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0];
    if (pathname === '/api/guest/convert' || pathname === '/api/account/converted-activity') {
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      if (invalidOrigin(request)) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
  });

  // Explicitly links an authenticated active guest participant to the caller's
  // signed-in Better Auth account. Never creates group membership or links by
  // display name, email guess, or preview token.
  app.post('/api/guest/convert', async (request, reply) => {
    const guest = await getAuthenticatedGuest(pool, request);
    if (!guest) {
      return reply.code(401).send({ error: 'Active guest session required' });
    }

    const authSession = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    const authUserId = authSession?.user?.id ?? null;
    if (!authUserId) {
      return reply.code(401).send({ error: 'Signed-in account session required' });
    }

    const input = convertGuestBodySchema.safeParse(request.body);
    if (!input.success) {
      return reply.code(400).send({ error: 'Explicit confirmation ({ confirm: true }) is required' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Both conversion paths lock the account, group and subject before participant rows.
      const account = await client.query('SELECT id FROM "user" WHERE id = $1 AND "deletedAt" IS NULL FOR KEY SHARE', [authUserId]);
      const subjectTable = guest.subjectType === 'proposal' ? 'proposal' : 'receipt_expense';
      const candidate = await client.query<{ groupId: string }>(
        `SELECT "groupId" FROM "${subjectTable}" WHERE id = $1`, [guest.subjectId],
      );
      const group = account.rowCount && candidate.rowCount
        ? await lockGroup(client, candidate.rows[0].groupId, 'FOR SHARE') : null;
      if (!group) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Active guest session and account are required' });
      }
      const subject = await client.query(
        `SELECT id FROM "${subjectTable}" WHERE id = $1 AND "groupId" = $2 FOR UPDATE`, [guest.subjectId, group.id],
      );
      if (!subject.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Active guest session required' });
      }
      const participantRes = await client.query<{
        id: string;
        subjectType: SubjectType;
        subjectId: string;
        kind: string;
        userId: string | null;
        status: string;
      }>(
        `SELECT id, "subjectType", "subjectId", kind, "userId", status
         FROM "transaction_participant"
         WHERE id = $1
         FOR UPDATE`,
        [guest.participantId],
      );

      if (participantRes.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Active guest session required' });
      }

      const participant = participantRes.rows[0];
      if (participant.subjectType !== guest.subjectType || participant.subjectId !== guest.subjectId) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Guest session is no longer valid' });
      }
      if (participant.kind !== 'guest') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Only guest participants can be converted', code: 'invalid_participant' });
      }
      if (participant.status === 'converted') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'This guest participation has already been converted', code: 'already_converted' });
      }
      if (participant.status === 'removed') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'This guest participation is no longer active', code: 'participant_removed' });
      }

      // Canonical lock order: transaction_participant -> guest_invitation -> guest_session.
      // Any rollback below cleanly reverts invitation revocation if session validation fails.
      await revokeUnredeemedGuestInvitations(client, participant.id, authUserId);

      // Re-validate guest session inside the transaction after locking transaction_participant and guest_invitation.
      const sessionRes = await client.query<{ id: string }>(
        `SELECT id
         FROM "guest_session"
         WHERE id = $1
           AND "participantId" = $2
           AND "revokedAt" IS NULL
           AND "expiresAt" > clock_timestamp()
         FOR UPDATE`,
        [guest.sessionId, participant.id],
      );
      if (sessionRes.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Guest session is no longer valid' });
      }

      if (participant.status !== 'active') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Guest participation must be active to convert', code: 'participant_not_active' });
      }

      // Prevent participant collision: reject if the target account already participates on this subject.
      const collisionRes = await client.query<{ id: string }>(
        `SELECT id
         FROM "transaction_participant"
         WHERE "subjectType" = $1
           AND "subjectId" = $2
           AND "userId" = $3
           AND id <> $4
         LIMIT 1`,
        [participant.subjectType, participant.subjectId, authUserId, participant.id],
      );
      if ((collisionRes.rowCount ?? 0) > 0) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: 'Your account is already a participant in this transaction',
          code: 'already_participant',
        });
      }

      // Atomically link identity on transaction_participant ONLY, preserving stable participantId,
      // immutable versions, exact integer-cent amounts, and prior decision attribution.
      // Intentionally leaves proposal_participant.userId / proposal_decision.userId as NULL so
      // non-member converted guests remain recognized as guests by mixed-proposal/funding guards
      // and their Better Auth userId is never exposed to group members via GET /api/proposals/:id.
      await client.query(
        `UPDATE "transaction_participant"
         SET status = 'converted', "userId" = $2, "updatedAt" = clock_timestamp()
         WHERE id = $1`,
        [participant.id, authUserId],
      );

      await revokeActiveGuestSessions(client, participant.id, 'converted_to_account');

      if (participant.subjectType === 'proposal') {
        const auditDetails = JSON.stringify({
          participantId: participant.id,
          subjectType: participant.subjectType,
          subjectId: participant.subjectId,
        });
        await client.query(
          `INSERT INTO "audit_event" (id, "proposalId", "versionId", "actorId", action, environment, "isSimulated", details)
           VALUES ($1, $2, NULL, $3, 'guest.converted_to_account', 'pilot', false, $4)`,
          [randomUUID(), participant.subjectId, authUserId, auditDetails],
        );
      }

      await client.query('COMMIT');
      reply.header('set-cookie', buildClearedGuestSessionCookie({ secure: secureCookie }));
      return reply.code(200).send({
        participantId: participant.id,
        subjectType: participant.subjectType,
        subjectId: participant.subjectId,
        status: 'converted' as const,
        convertedToUserId: authUserId,
        groupMembershipGranted: false as const,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      if (isUniqueViolation(error)) {
        return reply.code(409).send({
          error: 'Your account is already linked to a participant record in this transaction',
          code: 'already_participant',
        });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  // Returns ONLY the authenticated user's own converted guest participation records,
  // deliberately omitting group identifiers/names and other members' identities.
  app.get('/api/account/converted-activity', async (request, reply) => {
    const authSession = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    const userId = authSession?.user?.id ?? null;
    if (!userId) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }

    const res = await pool.query<{
      participantId: string;
      subjectType: SubjectType;
      subjectId: string;
      displayName: string;
      item: string;
      status: string;
      currentVersion: number;
      totalCents: number | null;
      yourShareCents: number | null;
      convertedAt: Date | string;
    }>(
      `SELECT tp.id AS "participantId",
              tp."subjectType",
              tp."subjectId",
              tp."displayName",
              v.item,
              p.status,
              p."currentVersion",
              v."totalCents",
              pp."amountCents" AS "yourShareCents",
              tp."updatedAt" AS "convertedAt"
       FROM "transaction_participant" tp
       JOIN "proposal" p
         ON tp."subjectType" = 'proposal' AND p.id = tp."subjectId"
       JOIN "proposal_version" v
         ON v."proposalId" = p.id AND v.version = p."currentVersion"
       LEFT JOIN "proposal_participant" pp
         ON pp."versionId" = v.id AND pp."participantId" = tp.id
       WHERE tp."userId" = $1
         AND tp.kind = 'guest'
         AND tp.status = 'converted'
       ORDER BY tp."updatedAt" DESC, tp.id DESC`,
      [userId],
    );

    return {
      items: res.rows.map(row => ({
        participantId: row.participantId,
        subjectType: row.subjectType,
        subjectId: row.subjectId,
        displayName: row.displayName,
        item: row.item,
        status: row.status,
        currentVersion: row.currentVersion,
        totalCents: row.totalCents,
        yourShareCents: row.yourShareCents,
        convertedAt: toIso(row.convertedAt),
      })),
    };
  });
}
