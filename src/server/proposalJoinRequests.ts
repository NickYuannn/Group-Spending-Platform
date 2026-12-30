import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { allocate, centsSchema } from '../shared/allocation.js';
import { expectedVersionSchema } from '../shared/sandbox.js';
import { isProposalLockedStatus } from '../shared/checkout.js';
import { ensureRegisteredParticipant } from './guests.js';
import type { Auth } from './auth.js';
import { GROUP_ARCHIVED_ERROR, lockGroup } from './deletionGuards.js';

const proposalIdParams = z.object({ id: z.uuid() }).strict();
const joinRequestParams = z.object({ id: z.uuid(), requestId: z.uuid() }).strict();
const createJoinRequestSchema = z.object({ expectedVersion: expectedVersionSchema }).strict();
const customShareSchema = z.object({ participantKey: z.string().min(1).max(128), amountCents: centsSchema }).strict();
export const joinDecisionSchema = z.discriminatedUnion('action', [
  z.object({ expectedVersion: expectedVersionSchema, action: z.literal('reject') }).strict(),
  z.object({ expectedVersion: expectedVersionSchema, action: z.literal('accept'), customShares: z.array(customShareSchema).min(1).max(100).optional() }).strict(),
]);

type JoinNotificationType = 'proposal_join_requested' | 'proposal_join_accepted' | 'proposal_join_rejected' | 'proposal_join_stale';
type JoinDecision = z.infer<typeof joinDecisionSchema>;
type JoinDecisionResult = { status: 200; body: Record<string, unknown> } | { status: 400 | 401 | 403 | 404 | 409; error: string };

async function insertJoinNotification(
  client: PoolClient,
  input: { userId: string; proposalId: string; versionId: string; requestId: string; type: JoinNotificationType; item: string; body: string },
) {
  await client.query(
    `INSERT INTO "in_app_notification" (id, "userId", "proposalId", "versionId", type, "dedupeKey", title, body)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT ("dedupeKey") DO NOTHING`,
    [
      randomUUID(), input.userId, input.proposalId, input.versionId, input.type,
      `proposal-join:${input.requestId}:${input.type}:${input.userId}`,
      `${input.type === 'proposal_join_requested' ? 'Join request' : 'Proposal update'}: ${input.item}`.slice(0, 200),
      input.body.slice(0, 1000),
    ],
  );
}

export async function respondToProposalJoinRequest(
  pool: Pool,
  input: {
    proposalId: string;
    requestId: string;
    expectedVersion: number;
    decision: JoinDecision;
    actorUserId?: string;
    actorParticipantId?: string;
    guestSessionId?: string;
  },
): Promise<JoinDecisionResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const candidate = await client.query<{ groupId: string }>('SELECT "groupId" FROM "proposal" WHERE id = $1', [input.proposalId]);
    const group = candidate.rows[0] && await lockGroup(client, candidate.rows[0].groupId, 'FOR SHARE');
    if (!group) {
      await client.query('ROLLBACK');
      return { status: 404, error: 'Proposal not found' };
    }
    await client.query('SELECT id FROM "proposal" WHERE id = $1 FOR NO KEY UPDATE', [input.proposalId]);
    const proposalRes = await client.query<{
      id: string; groupId: string; createdBy: string; status: string; currentVersion: number;
      versionId: string; versionNumber: number; item: string; budgetCents: number; requirements: string;
      productUrl: string | null; totalCents: number | null; currency: string; allocationMode: string | null;
      buyerId: string | null; offerId: string | null;
    }>(
      `SELECT p.id, p."groupId", p."createdBy", p.status, p."currentVersion",
              v.id AS "versionId", v.version AS "versionNumber", v.item, v."budgetCents", v.requirements,
              v."productUrl", v."totalCents", v.currency, v."allocationMode", v."buyerId", v."offerId"
       FROM "proposal" p JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       WHERE p.id = $1`,
      [input.proposalId],
    );
    if (!proposalRes.rowCount) {
      await client.query('ROLLBACK');
      return { status: 404, error: 'Proposal not found' };
    }
    const proposal = proposalRes.rows[0];
    if (input.actorUserId) {
      const membership = await client.query(
        'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
        [proposal.groupId, input.actorUserId],
      );
      if (!membership.rowCount) {
        await client.query('ROLLBACK');
        return { status: 404, error: 'Not found' };
      }
    } else if (input.actorParticipantId && input.guestSessionId) {
      const participant = await client.query<{ status: string }>(
        `SELECT status FROM "transaction_participant"
         WHERE id = $1 AND "subjectType" = 'proposal' AND "subjectId" = $2 AND kind = 'guest'
         FOR SHARE`,
        [input.actorParticipantId, proposal.id],
      );
      await client.query('SELECT id FROM "guest_session" WHERE id = $1 FOR SHARE', [input.guestSessionId]);
      const guest = await client.query(
        `SELECT 1 FROM "guest_session"
         WHERE id = $1 AND "participantId" = $2 AND "subjectType" = 'proposal' AND "subjectId" = $3
           AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp()`,
        [input.guestSessionId, input.actorParticipantId, proposal.id],
      );
      if (!participant.rows[0] || !['invited', 'active'].includes(participant.rows[0].status) || !guest.rowCount) {
        await client.query('ROLLBACK');
        return { status: 401, error: 'Guest session required' };
      }
    } else {
      await client.query('ROLLBACK');
      return { status: 401, error: 'Participant session required' };
    }

    if (isProposalLockedStatus(proposal.status)) {
      await client.query('ROLLBACK');
      return { status: 409, error: 'This proposal is locked and cannot accept join requests' };
    }
    if (!['NEGOTIATING', 'APPROVED'].includes(proposal.status)) {
      await client.query('ROLLBACK');
      return { status: 409, error: 'Join requests are only available on submitted proposals' };
    }
    if (proposal.currentVersion !== input.expectedVersion) {
      await client.query('ROLLBACK');
      return { status: 409, error: 'Proposal changed. Review the latest version before responding.' };
    }
    const participantsRes = await client.query<{
      participantId: string; userId: string | null; linkedUserId: string | null; participantStatus: string; createdBy: string;
    }>(
      `SELECT pp."participantId", pp."userId", tp."userId" AS "linkedUserId", tp.status AS "participantStatus", tp."createdBy"
       FROM "proposal_participant" pp JOIN "transaction_participant" tp ON tp.id = pp."participantId"
       WHERE pp."versionId" = $1 ORDER BY pp."participantId" COLLATE "C" FOR SHARE OF tp`,
      [proposal.versionId],
    );
    const actorParticipant = input.actorUserId
      ? participantsRes.rows.find(row => row.userId === input.actorUserId)
      : participantsRes.rows.find(row => row.participantId === input.actorParticipantId && row.userId === null);
    if (!actorParticipant) {
      await client.query('ROLLBACK');
      return { status: 403, error: 'Only an existing participant can respond to a join request' };
    }
    const requestRes = await client.query<{
      requesterUserId: string; versionId: string; status: string;
    }>(
      'SELECT "requesterUserId", "versionId", status FROM "proposal_join_request" WHERE id = $1 AND "proposalId" = $2 FOR UPDATE',
      [input.requestId, proposal.id],
    );
    if (!requestRes.rowCount) {
      await client.query('ROLLBACK');
      return { status: 404, error: 'Join request not found' };
    }
    const joinRequest = requestRes.rows[0];
    if (input.decision.action === 'accept' && group.archivedAt !== null) {
      await client.query('ROLLBACK');
      return { status: 409, error: GROUP_ARCHIVED_ERROR };
    }
    if (joinRequest.status !== 'pending') {
      await client.query('ROLLBACK');
      return { status: 409, error: 'This join request is no longer pending' };
    }
    if (joinRequest.versionId !== proposal.versionId) {
      await client.query(
        `UPDATE "proposal_join_request" SET status = 'stale', "updatedAt" = clock_timestamp()
         WHERE id = $1 AND status = 'pending'`,
        [input.requestId],
      );
      await client.query('COMMIT');
      return { status: 409, error: 'The proposal changed after this request. Ask the member to request again.' };
    }

    if (input.decision.action === 'reject') {
      await client.query(
        `UPDATE "proposal_join_request"
         SET status = 'rejected', "resolvedByUserId" = $2, "resolvedByParticipantId" = $3, "updatedAt" = clock_timestamp()
         WHERE id = $1 AND status = 'pending'`,
        [input.requestId, input.actorUserId ?? null, actorParticipant.participantId],
      );
      await insertJoinNotification(client, {
        userId: joinRequest.requesterUserId, proposalId: proposal.id, versionId: proposal.versionId,
        requestId: input.requestId, type: 'proposal_join_rejected', item: proposal.item,
        body: `Your request to join “${proposal.item}” was declined. No proposal terms or shares changed.`,
      });
      await client.query('COMMIT');
      return { status: 200, body: { id: input.requestId, status: 'rejected', version: proposal.currentVersion } };
    }

    const requesterMember = await client.query(
      'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
      [proposal.groupId, joinRequest.requesterUserId],
    );
    if (!requesterMember.rowCount) {
      await client.query(
        `UPDATE "proposal_join_request" SET status = 'stale', "updatedAt" = clock_timestamp()
         WHERE id = $1 AND status = 'pending'`,
        [input.requestId],
      );
      await client.query('COMMIT');
      return { status: 409, error: 'The requester is no longer a group member' };
    }
    if (participantsRes.rows.some(row => row.linkedUserId === joinRequest.requesterUserId || row.userId === joinRequest.requesterUserId)) {
      await client.query('ROLLBACK');
      return { status: 409, error: 'The requester is already in this proposal version' };
    }
    if (participantsRes.rows.some(row => row.userId === null && !['active', 'invited'].includes(row.participantStatus))) {
      await client.query('ROLLBACK');
      return { status: 409, error: 'An existing guest cannot approve a new version. Resolve guest participation before accepting this request.' };
    }
    if (participantsRes.rows.length >= 100) {
      await client.query('ROLLBACK');
      return { status: 409, error: 'This proposal already has the maximum number of participants' };
    }
    if (proposal.totalCents === null || proposal.allocationMode === null || !['equal', 'custom'].includes(proposal.allocationMode)) {
      await client.query('ROLLBACK');
      return { status: 409, error: 'A complete allocation is required before accepting a join request' };
    }

    const createdBy = input.actorUserId ?? actorParticipant.createdBy;
    const newParticipantId = await ensureRegisteredParticipant(client, 'proposal', proposal.id, joinRequest.requesterUserId, createdBy);
    if (participantsRes.rows.some(row => row.participantId === newParticipantId)) {
      await client.query('ROLLBACK');
      return { status: 409, error: 'The requester is already in this proposal version' };
    }
    const participantRows = [...participantsRes.rows, {
      participantId: newParticipantId,
      userId: joinRequest.requesterUserId,
      linkedUserId: joinRequest.requesterUserId,
      participantStatus: 'active',
      createdBy,
    }];
    const participantKeys = participantRows.map(row => row.userId ?? row.participantId);
    if (new Set(participantKeys).size !== participantKeys.length) {
      await client.query('ROLLBACK');
      return { status: 409, error: 'Participant identity conflicts with the current proposal' };
    }
    let shares: { userId: string; amountCents: number }[];
    try {
      if (proposal.allocationMode === 'custom') {
        if (!input.decision.customShares) throw new Error('Custom shares required');
        const guestKeys = new Map(participantsRes.rows.map(row => [row.participantId, row.userId ?? row.participantId]));
        guestKeys.set(input.requestId, joinRequest.requesterUserId);
        const customShares = input.decision.customShares.map(share => {
          const userId = input.actorUserId ? share.participantKey : guestKeys.get(share.participantKey);
          if (!userId) throw new Error('Unknown participant');
          return { userId, amountCents: share.amountCents };
        });
        shares = allocate(proposal.totalCents, participantKeys, { mode: 'custom', shares: customShares });
      } else {
        if (input.decision.customShares) throw new Error('Custom shares are not used by an equal allocation');
        shares = allocate(proposal.totalCents, participantKeys, { mode: 'equal' });
      }
    } catch {
      await client.query('ROLLBACK');
      return { status: 400, error: proposal.allocationMode === 'custom'
        ? 'Enter a custom share for every participant, including the requester, that sums exactly to the current total.'
        : 'Equal allocations do not accept custom shares.' };
    }
    const amountByKey = new Map(shares.map(share => [share.userId, share.amountCents]));
    const nextVersion = proposal.currentVersion + 1;
    const nextVersionId = randomUUID();
    await client.query(
      `INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", currency, "allocationMode", "buyerId", "offerId", "createdBy", "revisionGuestActorId")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        nextVersionId, proposal.id, nextVersion, proposal.item, proposal.budgetCents, proposal.requirements,
        proposal.productUrl, proposal.totalCents, proposal.currency, proposal.allocationMode, proposal.buyerId,
        proposal.offerId, createdBy, input.actorUserId ? null : actorParticipant.participantId,
      ],
    );
    await client.query(
      `INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents")
       SELECT $1, p.pid, p.uid, p.amount FROM unnest($2::text[], $3::text[], $4::integer[]) AS p(pid, uid, amount)`,
      [nextVersionId, participantRows.map(row => row.participantId), participantRows.map(row => row.userId), participantRows.map(row => amountByKey.get(row.userId ?? row.participantId)!)],
    );
    await client.query('UPDATE "proposal" SET "currentVersion" = $2, status = \'NEGOTIATING\' WHERE id = $1', [proposal.id, nextVersion]);
    const staleRequests = await client.query<{ id: string; requesterUserId: string }>(
      `UPDATE "proposal_join_request" SET status = 'stale', "updatedAt" = clock_timestamp()
       WHERE "proposalId" = $1 AND status = 'pending' AND id <> $2
       RETURNING id, "requesterUserId"`,
      [proposal.id, input.requestId],
    );
    await client.query(
      `UPDATE "proposal_join_request"
       SET status = 'accepted', "resolvedByUserId" = $2, "resolvedByParticipantId" = $3,
           "resolvedVersion" = $4, "updatedAt" = clock_timestamp()
       WHERE id = $1 AND status = 'pending'`,
      [input.requestId, input.actorUserId ?? null, actorParticipant.participantId, nextVersion],
    );
    const recipientIds = new Set(participantRows.flatMap(row => row.userId ? [row.userId] : []));
    for (const recipientId of recipientIds) {
      const isRequester = recipientId === joinRequest.requesterUserId;
      await insertJoinNotification(client, {
        userId: recipientId, proposalId: proposal.id, versionId: nextVersionId, requestId: input.requestId,
        type: 'proposal_join_accepted', item: proposal.item,
        body: isRequester
          ? `Your request to join “${proposal.item}” was accepted. Review the new share and approve only if you agree.`
          : `A member joined “${proposal.item}”. Review the new version and approve only if you agree.`,
      });
    }
    for (const stale of staleRequests.rows) {
      await insertJoinNotification(client, {
        userId: stale.requesterUserId, proposalId: proposal.id, versionId: nextVersionId, requestId: stale.id,
        type: 'proposal_join_stale', item: proposal.item,
        body: `The terms for “${proposal.item}” changed. Review the latest version and request to join again if you still want to participate.`,
      });
    }
    await client.query('COMMIT');
    return { status: 200, body: { id: input.requestId, status: 'accepted', proposalId: proposal.id, version: nextVersion, totalCents: proposal.totalCents } };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function loadProposalJoinRequests(
  db: Pool | PoolClient,
  proposalId: string,
  versionId: string,
  viewer: { userId: string } | { participantId: string },
) {
  const userId = 'userId' in viewer ? viewer.userId : null;
  const participantId = 'participantId' in viewer ? viewer.participantId : null;
  const requests = await db.query<{
    id: string;
    requesterUserId: string;
    requesterName: string;
    status: 'pending' | 'withdrawn' | 'rejected' | 'accepted' | 'stale';
    current: boolean;
  }>(
    `SELECT r.id, r."requesterUserId", u.name AS "requesterName",
           CASE WHEN r.status = 'pending' AND r."versionId" <> $2 THEN 'stale' ELSE r.status END AS status,
           r."versionId" = $2 AS current
     FROM "proposal_join_request" r JOIN "user" u ON u.id = r."requesterUserId"
     WHERE r."proposalId" = $1 AND (
       r."requesterUserId" = $3 OR (
         r.status = 'pending' AND r."versionId" = $2
         AND EXISTS (
           SELECT 1 FROM "proposal_participant" p WHERE p."versionId" = $2
           AND (p."userId" = $3 OR p."participantId" = $4)
         )
       )
     )
     ORDER BY r."createdAt" DESC, r.id
     LIMIT 100`,
    [proposalId, versionId, userId, participantId],
  );
  return requests.rows;
}

export function registerProposalJoinRequests(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  async function actor(request: FastifyRequest) {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/proposals/')) return;
    reply.header('cache-control', 'no-store');
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin && request.headers.origin !== new URL(baseURL).origin) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }
  });

  app.get('/api/groups/:id/proposal-join-notifications', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = proposalIdParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const result = await pool.query(
      `SELECT n.id, n."proposalId", n.title, n.body
       FROM "in_app_notification" n
       JOIN "proposal" p ON p.id = n."proposalId"
       JOIN "membership" m ON m."groupId" = p."groupId" AND m."userId" = $2
       WHERE p."groupId" = $1 AND n."userId" = $2 AND n."readAt" IS NULL
         AND n.type IN ('proposal_join_requested', 'proposal_join_accepted', 'proposal_join_rejected', 'proposal_join_stale')
         AND (n.type <> 'proposal_join_requested' OR EXISTS (
           SELECT 1 FROM "proposal_join_request" r
           JOIN "proposal_version" v ON v.id = r."versionId"
           WHERE r."proposalId" = p.id AND r.status = 'pending' AND v.version = p."currentVersion"
             AND n."dedupeKey" = 'proposal-join:' || r.id || ':proposal_join_requested:' || $2
         ))
       ORDER BY n."createdAt" DESC, n.id LIMIT 20`,
      [params.data.id, userId],
    );
    return { notifications: result.rows };
  });

  app.post('/api/proposals/:id/join-requests', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = proposalIdParams.safeParse(request.params);
    const input = createJoinRequestSchema.safeParse(request.body);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    if (!input.success) return reply.code(400).send({ error: 'Invalid join request' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Unlocked lookup so canonical lock order is always group -> proposal.
      const candidate = await client.query<{ groupId: string }>('SELECT "groupId" FROM "proposal" WHERE id = $1', [params.data.id]);
      const lockedGroup = candidate.rowCount === 1
        ? await lockGroup(client, candidate.rows[0].groupId, 'FOR SHARE')
        : null;
      if (!lockedGroup) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      await client.query('SELECT id FROM "proposal" WHERE id = $1 FOR NO KEY UPDATE', [params.data.id]);
      const proposalRes = await client.query<{ id: string; groupId: string; status: string; currentVersion: number; versionId: string; item: string; }>(
        `SELECT p.id, p."groupId", p.status, p."currentVersion", v.id AS "versionId", v.item
         FROM "proposal" p JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
         WHERE p.id = $1`,
        [params.data.id],
      );
      if (!proposalRes.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const proposal = proposalRes.rows[0];
      const member = await client.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE', [proposal.groupId, userId]);
      if (!member.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      if (isProposalLockedStatus(proposal.status) || !['NEGOTIATING', 'APPROVED'].includes(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'This proposal is not open for join requests' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal changed. Review the latest version before requesting to join.' });
      }
      const participant = await client.query(
        `SELECT 1 FROM "proposal_participant" pp
         JOIN "transaction_participant" tp ON tp.id = pp."participantId"
         WHERE pp."versionId" = $1 AND (tp."userId" = $2 OR pp."userId" = $2)`,
        [proposal.versionId, userId],
      );
      if (participant.rowCount) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'You already participate in this proposal' }); }
      await client.query(
        `UPDATE "proposal_join_request" SET status = 'stale', "updatedAt" = clock_timestamp()
         WHERE "proposalId" = $1 AND "requesterUserId" = $2 AND status = 'pending' AND "versionId" <> $3`,
        [proposal.id, userId, proposal.versionId],
      );
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM "proposal_join_request" WHERE "proposalId" = $1 AND "requesterUserId" = $2 AND status = 'pending' AND "versionId" = $3`,
        [proposal.id, userId, proposal.versionId],
      );
      if (existing.rowCount) {
        await client.query('COMMIT');
        return { id: existing.rows[0].id, proposalId: proposal.id, status: 'pending', version: proposal.currentVersion };
      }
      const created = await client.query<{ id: string }>(
        `INSERT INTO "proposal_join_request" (id, "proposalId", "requesterUserId", "versionId")
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [randomUUID(), proposal.id, userId, proposal.versionId],
      );
      const requester = await client.query<{ name: string }>('SELECT name FROM "user" WHERE id = $1', [userId]);
      const participants = await client.query<{ userId: string }>(
        'SELECT DISTINCT "userId" FROM "proposal_participant" WHERE "versionId" = $1 AND "userId" IS NOT NULL',
        [proposal.versionId],
      );
      for (const participantUserId of participants.rows.map(row => row.userId)) {
        await insertJoinNotification(client, {
          userId: participantUserId, proposalId: proposal.id, versionId: proposal.versionId,
          requestId: created.rows[0].id, type: 'proposal_join_requested', item: proposal.item,
          body: `${requester.rows[0]?.name ?? 'A group member'} wants to join “${proposal.item}”. Review the request in Purchases.`,
        });
      }
      await client.query('COMMIT');
      return reply.code(201).send({
        id: created.rows[0].id, proposalId: proposal.id, status: 'pending', version: proposal.currentVersion,
      });
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.post('/api/proposals/:id/join-requests/:requestId/withdraw', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = joinRequestParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Unlocked lookup so canonical lock order is always group -> proposal.
      const candidate = await client.query<{ groupId: string }>('SELECT "groupId" FROM "proposal" WHERE id = $1', [params.data.id]);
      if (candidate.rowCount !== 1 || !await lockGroup(client, candidate.rows[0].groupId, 'FOR SHARE')) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const proposal = await client.query<{ groupId: string }>('SELECT "groupId" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!proposal.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const member = await client.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE', [proposal.rows[0].groupId, userId]);
      if (!member.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const joinRequest = await client.query<{ status: string }>(
        'SELECT status FROM "proposal_join_request" WHERE id = $1 AND "proposalId" = $2 AND "requesterUserId" = $3 FOR UPDATE',
        [params.data.requestId, params.data.id, userId],
      );
      if (!joinRequest.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Join request not found' }); }
      if (joinRequest.rows[0].status !== 'pending') { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'This join request is no longer pending' }); }
      await client.query('UPDATE "proposal_join_request" SET status = \'withdrawn\', "updatedAt" = clock_timestamp() WHERE id = $1', [params.data.requestId]);
      await client.query('COMMIT');
      return { id: params.data.requestId, status: 'withdrawn' };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.post('/api/proposals/:id/join-requests/:requestId/decision', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = joinRequestParams.safeParse(request.params);
    const input = joinDecisionSchema.safeParse(request.body);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    if (!input.success) return reply.code(400).send({ error: 'Invalid join request decision' });
    const result = await respondToProposalJoinRequest(pool, {
      proposalId: params.data.id, requestId: params.data.requestId,
      expectedVersion: input.data.expectedVersion, decision: input.data, actorUserId: userId,
    });
    if (result.status !== 200) return reply.code(result.status).send({ error: result.error });
    return result.body;
  });
}
