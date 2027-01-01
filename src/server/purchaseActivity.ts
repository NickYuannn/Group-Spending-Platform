import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { PurchaseActivityEntry } from '../shared/checkout.js';
import { idParamsSchema } from '../shared/contracts.js';
import type { Auth } from './auth.js';
import { getAuthenticatedGuest } from './guests.js';
import { getAuthenticatedGroupGuest, type GroupGuestSessionContext } from './groupInvites.js';

const query = z.strictObject({
  before: z.string().regex(/^[1-9]\d{0,18}$/).refine(value => BigInt(value) <= 9_223_372_036_854_775_807n).optional(),
});
const pageSize = 50;

export function registerPurchaseActivity(app: FastifyInstance, auth: Auth, pool: Pool) {
  async function read(
    request: FastifyRequest, reply: FastifyReply, proposalId: string, userId: string | null,
    guestParticipantId: string | null, guestSessionId: string | null,
    groupGuest?: GroupGuestSessionContext,
  ) {
    const input = query.safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: 'Invalid activity page' });
    const result = await pool.query<Omit<PurchaseActivityEntry, 'createdAt'> & { createdAt: Date | null }>(
      `WITH allowed AS (
         SELECT p.id FROM proposal p JOIN proposal_version current ON current."proposalId" = p.id
           AND current.version = p."currentVersion"
         JOIN proposal_participant viewer ON viewer."versionId" = current.id
         WHERE p.id = $1 AND (
           ($2::text IS NOT NULL AND viewer."userId" = $2 AND EXISTS (
             SELECT 1 FROM membership m WHERE m."groupId" = p."groupId" AND m."userId" = $2
           )) OR
           ($3::text IS NOT NULL AND viewer."participantId" = $3 AND (EXISTS (
             SELECT 1 FROM guest_session gs JOIN transaction_participant tp ON tp.id = gs."participantId"
             WHERE gs.id = $4 AND tp.id = $3 AND tp.kind = 'guest' AND tp.status = 'active'
               AND gs."revokedAt" IS NULL AND gs."expiresAt" > clock_timestamp()
           ) OR EXISTS (
             SELECT 1 FROM group_guest_member gm JOIN transaction_participant tp
               ON tp."groupGuestMemberId" = gm.id AND tp.id = $3 AND tp.status = 'active'
                 AND tp."subjectType" = 'proposal' AND tp."subjectId" = p.id
             WHERE gm.id = $7 AND gm."groupId" = p."groupId" AND gm."sessionTokenHash" = $8
               AND gm.status = 'active' AND gm."sessionRevokedAt" IS NULL AND gm."sessionExpiresAt" > clock_timestamp()
           )))
         )
       )
       SELECT entry.* FROM allowed
       LEFT JOIN LATERAL (
         SELECT a.seq::text AS id, v.version, a."actorRole",
                a."actorId" = COALESCE($2, $3) AS "byViewer", a.action, a.mode,
                a."previousStatus", a."nextStatus", a."createdAt"
         FROM purchase_activity a JOIN proposal_version v ON v.id = a."versionId"
         WHERE a."proposalId" = allowed.id AND ($5::bigint IS NULL OR a.seq < $5)
           AND EXISTS (SELECT 1 FROM proposal_participant pp WHERE pp."versionId" = v.id
                       AND (pp."userId" = $2 OR pp."participantId" = $3))
           AND ($3 IS NULL OR a."payerParticipantId" IS NULL OR a."payerParticipantId" = $3)
         ORDER BY a.seq DESC LIMIT $6
       ) entry ON true
       ORDER BY entry.id::bigint DESC`,
      [proposalId, userId, guestParticipantId, guestSessionId, input.data.before ?? null, pageSize + 1,
        groupGuest?.id ?? null, groupGuest?.sessionTokenHash ?? null],
    );
    if (!result.rowCount) return reply.code(404).send({ error: 'Activity not found' });
    const entries = result.rows.slice(0, pageSize).flatMap(row =>
      row.createdAt ? [{ ...row, createdAt: row.createdAt.toISOString() }] : []);
    return { entries, before: result.rows.length > pageSize ? entries.at(-1)?.id ?? null : null };
  }

  app.get('/api/proposals/:id/purchase-activity', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const userId = (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id;
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Activity not found' });
    return read(request, reply, params.data.id, userId, null, null);
  });

  app.get('/api/guest/proposal/purchase-activity', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const guest = await getAuthenticatedGuest(pool, request);
    if (!guest) return reply.code(401).send({ error: 'Unauthorized' });
    if (guest.subjectType !== 'proposal') return reply.code(404).send({ error: 'Activity not found' });
    return read(request, reply, guest.subjectId, null, guest.participantId, guest.sessionId);
  });

  app.get('/api/group-guest/proposals/:id/purchase-activity', async (request, reply) => {
    const guest = await getAuthenticatedGroupGuest(pool, request);
    if (guest?.status !== 'active' || !guest.username) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Activity not found' });
    const participant = await pool.query<{ id: string }>(
      `SELECT id FROM transaction_participant WHERE "subjectType" = 'proposal' AND "subjectId" = $1
       AND "groupGuestMemberId" = $2 AND status = 'active'`, [params.data.id, guest.id],
    );
    if (!participant.rowCount) return reply.code(404).send({ error: 'Activity not found' });
    return read(request, reply, params.data.id, null, participant.rows[0].id, null, guest);
  });
}
