import { joinDecisionSchema, loadProposalJoinRequests, respondToProposalJoinRequest } from './proposalJoinRequests.js';
import { randomUUID } from 'node:crypto';
import { loadPurchaseSummary } from './purchaseSummary.js';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { allocate, allocatePartial, centsSchema, maxCounterofferCents, unallocatedCents } from '../shared/allocation.js';
import { isProposalLockedStatus } from '../shared/checkout.js';
import { idParamsSchema } from '../shared/contracts.js';
import { isProposalOpenForGuestInvites, guestParticipantParamsSchema } from '../shared/guest.js';
import { isFundingLockedStatus } from '../shared/sandbox.js';
import {
  deriveOverallReimbursementStatus,
  externalSettlementSchema,
  nonBuyerReimbursementCents,
  overallConfirmationLabel,
  reportReimbursementSchema,
  requestRefundSchema,
  settlementWarning,
  type ReimbursementMethod,
} from '../shared/settlement.js';
import { recordAnalyticsEvent } from './analytics.js';
import type { Auth } from './auth.js';
import { getAuthenticatedGuest, type GuestSessionContext } from './guests.js';
import { getAuthenticatedGroupGuest, type GroupGuestSessionContext } from './groupInvites.js';
import { GROUP_ARCHIVED_ERROR, lockGroup } from './deletionGuards.js';
import { hashIdempotencyPayload, recordAuditEvent } from './ledger.js';
import { readRecipientSnapshot } from './payouts.js';
import {
  buildGuestObligationView,
  buildObligationsAndTotals,
  findSettlementEventByKey,
  insertSettlementEvent,
  loadVersionParticipants,
  readReimbursementEvents,
} from './reimbursement.js';

const versionBodySchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
}).strict();

const guestRespondSchema = z.discriminatedUnion('type', [
  z.object({
    expectedVersion: z.number().int().min(1).max(2147483646),
    type: z.literal('counteroffer'),
    amountCents: centsSchema,
  }).strict(),
  z.object({
    expectedVersion: z.number().int().min(1).max(2147483646),
    type: z.literal('decline'),
  }).strict(),
]);

const guestClaimSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  amountCents: centsSchema.min(1).optional(),
}).strict();

const assignGuestSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  amountCents: centsSchema.optional(),
}).strict();

type ProposalGuest = GuestSessionContext & { groupGuest?: GroupGuestSessionContext };

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function registerGuestActions(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  async function actor(request: FastifyRequest): Promise<string | null> {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  function invalidOrigin(request: FastifyRequest): boolean {
    return !['GET', 'HEAD'].includes(request.method)
      && !!request.headers.origin
      && request.headers.origin !== new URL(baseURL).origin;
  }

  app.addHook('onRequest', async (request, reply) => {
    if (
      request.url.startsWith('/api/guest/proposal')
      || request.url.startsWith('/api/guest/approve')
      || request.url.startsWith('/api/guest/respond')
      || request.url.startsWith('/api/guest/claim')
      || request.url.startsWith('/api/guest/settlement')
      || /^\/api\/proposals\/[^/]+\/guests\/[^/]+\/assign(\/|$|\?)/.test(request.url)
    ) {
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      if (invalidOrigin(request)) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
  });

  async function requireProposalGuest(request: FastifyRequest): Promise<ProposalGuest | null | false> {
    if (!request.url.startsWith('/api/group-guest/')) {
      const guest = await getAuthenticatedGuest(pool, request, { touch: true });
      return guest?.subjectType === 'proposal' ? guest : null;
    }
    const params = idParamsSchema.safeParse(request.params);
    const groupGuest = await getAuthenticatedGroupGuest(pool, request);
    if (groupGuest?.status !== 'active' || !groupGuest.username) return null;
    if (!params.success) return false;
    const participant = await pool.query<{ id: string; displayName: string }>(
      `SELECT tp.id, tp."displayName" FROM "transaction_participant" tp
       JOIN "proposal" p ON p.id = tp."subjectId" AND p."groupId" = $2
       WHERE tp."subjectType" = 'proposal' AND tp."subjectId" = $1
         AND tp."groupGuestMemberId" = $3 AND tp.status = 'active'`,
      [params.data.id, groupGuest.groupId, groupGuest.id],
    );
    const row = participant.rows[0];
    return row ? {
      sessionId: groupGuest.id,
      participantId: row.id,
      subjectType: 'proposal',
      subjectId: params.data.id,
      displayName: row.displayName,
      expiresAt: groupGuest.sessionExpiresAt,
      groupGuest,
    } : false;
  }

  function denyProposalGuest(reply: FastifyReply, guest: null | false) {
    return guest === false
      ? reply.code(404).send({ error: 'Not found' })
      : reply.code(401).send({ error: 'Guest session required' });
  }

  async function verifyProposalGuestSession(client: PoolClient, guest: ProposalGuest): Promise<boolean> {
    if (guest.groupGuest) {
      const live = await client.query(
        `SELECT gm.id FROM "group_guest_member" gm
         JOIN "proposal" p ON p.id = $1 AND p."groupId" = gm."groupId"
         JOIN "transaction_participant" tp ON tp.id = $2 AND tp."subjectId" = p.id
           AND tp."subjectType" = 'proposal' AND tp."groupGuestMemberId" = gm.id AND tp.status = 'active'
         WHERE gm.id = $3 AND gm."sessionTokenHash" = $4 AND gm."sessionRevokedAt" IS NULL
           AND gm."sessionExpiresAt" > clock_timestamp() AND gm.status = 'active'
         FOR SHARE OF gm, tp`,
        [guest.subjectId, guest.participantId, guest.groupGuest.id, guest.groupGuest.sessionTokenHash],
      );
      return live.rowCount === 1;
    }
    const live = await client.query(
      'SELECT id FROM "guest_session" WHERE id = $1 AND "participantId" = $2 AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp() FOR SHARE',
      [guest.sessionId, guest.participantId],
    );
    return live.rowCount === 1;
  }

  async function loadGuestProposalView(client: PoolClient, guest: ProposalGuest) {
    const propRes = await client.query<{
      id: string;
      status: string;
      mode: 'sandbox' | 'pilot' | null;
      currentVersion: number;
      versionId: string;
      item: string;
      requirements: string;
      productUrl: string | null;
      totalCents: number | null;
      currency: string;
      buyerId: string | null;
      allocationMode: 'equal' | 'custom' | null;
    }>(
      `SELECT p.id, p.status, p.mode, p."currentVersion",
              v.id AS "versionId", v.item, v.requirements, v."productUrl", v."totalCents", v.currency, v."buyerId", v."allocationMode"
       FROM "proposal" p
       JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       WHERE p.id = $1`,
      [guest.subjectId],
    );
    if (propRes.rowCount !== 1) return null;
    const p = propRes.rows[0];

    const partsRes = await client.query<{
      participantId: string;
      displayName: string;
      kind: string;
      userId: string | null;
      amountCents: number | null;
    }>(
      `SELECT tp.id AS "participantId", tp."displayName", tp.kind, tp."userId", pp."amountCents"
       FROM "proposal_participant" pp
       JOIN "transaction_participant" tp ON tp.id = pp."participantId"
       WHERE pp."versionId" = $1
       ORDER BY tp.id COLLATE "C"`,
      [p.versionId],
    );

    const ownPart = partsRes.rows.find(r => r.participantId === guest.participantId) ?? null;
    const totalCents = p.totalCents === null ? null : Number(p.totalCents);
    const allocatedShares = partsRes.rows.map(r => ({ userId: r.participantId, amountCents: Number(r.amountCents ?? 0) }));
    const remainingUnallocatedCents = totalCents === null ? null : unallocatedCents(totalCents, allocatedShares);

    const decRes = await client.query<{
      participantId: string;
      type: string;
      amountCents: number | null;
      createdAt: Date | string;
    }>(
      `SELECT "participantId", type, "amountCents", "createdAt"
       FROM "proposal_decision"
       WHERE "versionId" = $1`,
      [p.versionId],
    );
    const ownDec = decRes.rows.find(d => d.participantId === guest.participantId) ?? null;
    const approvedIds = new Set(decRes.rows.filter(d => d.type === 'approve').map(d => d.participantId));
    const approvedCount = partsRes.rows.filter(r => approvedIds.has(r.participantId)).length;

    const buyerRow = p.buyerId ? partsRes.rows.find(r => r.userId === p.buyerId) ?? null : null;
    const buyerShare = buyerRow ? Number(buyerRow.amountCents ?? 0) : 0;
    const nonBuyerRequiredCents = totalCents !== null && p.buyerId ? nonBuyerReimbursementCents(totalCents, buyerShare) : 0;

    // Read pilot settlements internally for obligation math; NEVER leak other participants' rows to the guest.
    const allPilotSettlementsRes = await client.query<{
      id: string;
      proposalId: string;
      versionId: string;
      purchaseRecordId: string;
      mode: 'pilot';
      recipientId: string;
      payerId: string | null;
      payerParticipantId: string | null;
      amountCents: number;
      currency: 'USD';
      status: 'self_reported_unverified';
      isSimulated: boolean;
      verified: boolean;
      reference: string | null;
      createdBy: string | null;
      createdByParticipantId: string | null;
      createdAt: Date | string;
    }>(
      `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId",
              "payerId", "payerParticipantId", "amountCents", currency, status,
              "isSimulated", verified, reference, "createdBy", "createdByParticipantId", "createdAt"
       FROM "settlement"
       WHERE "proposalId" = $1 AND "versionId" = $2 AND mode = 'pilot'
       ORDER BY seq ASC`,
      [p.id, p.versionId],
    );
    const allPilotSettlements = allPilotSettlementsRes.rows.map(r => ({
      ...r,
      amountCents: Number(r.amountCents),
      createdAt: toIso(r.createdAt)!,
    }));
    const ownSettlements = allPilotSettlements.filter(r => r.payerParticipantId === guest.participantId);
    const versionParticipants = await loadVersionParticipants(client, p.versionId);
    const reimbursementEvents = p.mode === 'pilot'
      ? await readReimbursementEvents(client, p.id, p.versionId, allPilotSettlements, versionParticipants)
      : [];
    const { obligations } = p.mode === 'pilot'
      ? buildObligationsAndTotals(p.buyerId, versionParticipants, reimbursementEvents)
      : { obligations: [] };
    const overallStatus = deriveOverallReimbursementStatus(p.mode, p.status, obligations);
    const yourObligation = p.mode === 'pilot'
      ? buildGuestObligationView(guest.participantId, obligations, reimbursementEvents)
      : null;
    const rawSnapshot = !guest.groupGuest || ownPart
      ? await readRecipientSnapshot(client, 'proposal', p.id, p.versionId)
      : null;
    const recipientSnapshot = rawSnapshot
      ? {
          id: rawSnapshot.id,
          recipientDisplayName: rawSnapshot.recipientDisplayName,
          methods: rawSnapshot.methods,
          createdAt: rawSnapshot.createdAt,
        }
      : null;

    const ownReportedCents = yourObligation
      ? yourObligation.reportedCents
      : ownSettlements.reduce((sum, r) => sum + r.amountCents, 0);
    const ownShareCents = ownPart?.amountCents === null || ownPart?.amountCents === undefined ? null : Number(ownPart.amountCents);
    const canReportExternal =
      ownPart !== null
      && p.mode === 'pilot'
      && ['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED'].includes(p.status)
      && p.buyerId !== null;
    const canDecide =
      ownPart !== null
      && ['NEGOTIATING', 'APPROVED'].includes(p.status)
      && !isProposalLockedStatus(p.status);

    const record = ownPart && await client.query<{ id: string }>(
      'SELECT id FROM purchase_record WHERE "proposalId" = $1 AND "versionId" = $2', [p.id, p.versionId],
    );
    const purchaseSummary = record && record.rows[0]
      ? await loadPurchaseSummary(client, record.rows[0].id, null, guest.participantId)
      : undefined;
    const joinRequests = canDecide && !guest.groupGuest
      ? await loadProposalJoinRequests(client, p.id, p.versionId, { participantId: guest.participantId })
      : [];
    return {
      subjectType: 'proposal' as const,
      subjectId: p.id,
      purchaseSummary,
      joinRequests: joinRequests.map(({ id, requesterName, requesterUserId }) => {
        if (p.allocationMode !== 'equal' || totalCents === null || partsRes.rows.length >= 100) {
          return { id, requesterName, revisedShares: [] };
        }
        const people = [
          ...partsRes.rows.map(row => ({ key: row.userId ?? row.participantId, name: row.displayName })),
          { key: requesterUserId, name: requesterName },
        ];
        const revised = new Map(allocate(totalCents, people.map(person => person.key))
          .map(share => [share.userId, share.amountCents]));
        return { id, requesterName, revisedShares: people.map(({ key, name }) => ({ name, amountCents: revised.get(key)! })) };
      }),
      joinAllocationMode: p.allocationMode,
      ...(p.allocationMode === 'custom' && joinRequests.length > 0 ? {
        customJoinShares: partsRes.rows.map(({ participantId, displayName, amountCents }) => ({
          participantId, displayName, amountCents,
        })),
      } : {}),
      status: p.status,
      mode: p.mode,
      currentVersion: p.currentVersion,
      item: p.item,
      requirements: p.requirements,
      productUrl: p.productUrl,
      totalCents,
      currency: p.currency,
      hasBuyer: p.buyerId !== null,
      unallocatedCents: remainingUnallocatedCents,
      approvedCount,
      participantCount: partsRes.rows.length,
      yourParticipant: {
        participantId: guest.participantId,
        displayName: guest.displayName,
        includedInCurrentVersion: ownPart !== null,
        amountCents: ownShareCents,
        decision: ownDec
          ? {
              type: ownDec.type,
              amountCents: ownDec.amountCents,
              createdAt: toIso(ownDec.createdAt),
            }
          : null,
      },
      participants: partsRes.rows.map(r => ({
        participantId: r.participantId,
        displayName: r.displayName,
        kind: r.kind,
        approved: approvedIds.has(r.participantId),
      })),
      permissions: {
        canApprove: canDecide && p.buyerId !== null && totalCents !== null && remainingUnallocatedCents === 0,
        canRespond: canDecide,
        canClaimRemaining: canDecide && totalCents !== null && (remainingUnallocatedCents ?? 0) > 0,
        canReportExternal,
      },
      settlement: {
        mode: p.mode,
        statusLabel: p.mode === 'sandbox'
          ? 'Simulated sandbox (no real funds)'
          : 'Self-reported (unverified — not bank-verified)',
        overallStatus,
        overallConfirmationLabel: overallConfirmationLabel(overallStatus),
        warning: settlementWarning(p.mode),
        bankVerified: false as const,
        nonBuyerRequiredCents,
        yourReportedCents: ownReportedCents,
        yourRemainingCents: yourObligation
          ? yourObligation.outstandingCents
          : (ownShareCents === null ? 0 : Math.max(0, ownShareCents - ownReportedCents)),
        yourReports: ownSettlements.map(r => ({
          id: r.id,
          amountCents: r.amountCents,
          status: r.status,
          isSimulated: r.isSimulated,
          verified: r.verified,
          reference: r.reference,
          createdAt: r.createdAt,
        })),
        yourObligation,
        recipientSnapshot,
      },
    };
  }

  // Organizer includes an existing guest slot into the current proposal version,
  // creating a new immutable version with exact integer-cent shares (invalidating prior approvals).
  app.post('/api/proposals/:id/guests/:participantId/assign', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = guestParticipantParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = assignGuestSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid guest assignment request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Unlocked lookup so canonical lock order is always group -> proposal.
      const candidate = await client.query<{ groupId: string }>(
        'SELECT "groupId" FROM "proposal" WHERE id = $1',
        [params.data.id],
      );
      const lockedGroup = candidate.rowCount === 1
        ? await lockGroup(client, candidate.rows[0].groupId, 'FOR SHARE')
        : null;
      if (!lockedGroup) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const propRes = await client.query<{
        id: string;
        groupId: string;
        groupOwnerId: string;
        createdBy: string;
        status: string;
        currentVersion: number;
      }>(
        `SELECT p.id, p."groupId", g."ownerId" AS "groupOwnerId", p."createdBy", p.status, p."currentVersion"
         FROM "proposal" p
         JOIN "group" g ON g.id = p."groupId"
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [params.data.id],
      );
      if (propRes.rowCount !== 1) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const prop = propRes.rows[0];
      const member = await client.query(
        'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
        [prop.groupId, userId],
      );
      if (member.rowCount !== 1) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (prop.groupOwnerId !== userId && prop.createdBy !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the proposal organizer can assign guest participants' });
      }
      if (lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      if (isProposalLockedStatus(prop.status) || !isProposalOpenForGuestInvites(prop.status)) {
        const msg = isFundingLockedStatus(prop.status)
          ? 'Cancel or refund simulated funding before changing participants.'
          : 'Proposal cannot be modified in its current status.';
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: msg });
      }
      if (prop.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }

      const tpRes = await client.query<{ id: string; kind: string; status: string; displayName: string; groupGuestMemberId: string | null }>(
        `SELECT id, kind, status, "displayName", "groupGuestMemberId"
         FROM "transaction_participant"
         WHERE id = $1 AND "subjectType" = 'proposal' AND "subjectId" = $2
         FOR UPDATE`,
        [params.data.participantId, prop.id],
      );
      if (tpRes.rowCount !== 1 || tpRes.rows[0].kind !== 'guest') {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (!['invited', 'active'].includes(tpRes.rows[0].status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Guest participant is not active or invited' });
      }
      const linkedGuest = tpRes.rows[0].groupGuestMemberId;
      if (linkedGuest) {
        const active = await client.query(
          'SELECT id FROM group_guest_member WHERE id = $1 AND "groupId" = $2 AND status = \'active\' FOR SHARE',
          [linkedGuest, prop.groupId],
        );
        if (!active.rowCount) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'The group guest account is no longer active' });
        }
      }

      const curVerRes = await client.query<{
        id: string;
        item: string;
        budgetCents: number;
        requirements: string;
        productUrl: string | null;
        totalCents: number | null;
        buyerId: string | null;
        offerId: string | null;
      }>(
        `SELECT id, item, "budgetCents", requirements, "productUrl", "totalCents", "buyerId", "offerId"
         FROM "proposal_version"
         WHERE "proposalId" = $1 AND version = $2`,
        [prop.id, prop.currentVersion],
      );
      const curVer = curVerRes.rows[0];
      const existingParts = await client.query<{
        participantId: string;
        userId: string | null;
        amountCents: number | null;
      }>(
        'SELECT "participantId", "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "participantId" COLLATE "C"',
        [curVer.id],
      );

      if (existingParts.rows.some(r => r.participantId === params.data.participantId)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Guest is already included in the current version' });
      }

      const allParticipantIds = [...existingParts.rows.map(r => r.participantId), params.data.participantId];
      const userIdByPid = new Map<string, string | null>(existingParts.rows.map(r => [r.participantId, r.userId]));
      userIdByPid.set(params.data.participantId, null);

      const totalCents = curVer.totalCents === null ? null : Number(curVer.totalCents);
      let allocationMode: 'equal' | 'custom' | null = null;
      let nextShares: { participantId: string; amountCents: number | null }[] = allParticipantIds.map(pid => ({ participantId: pid, amountCents: null }));

      if (totalCents !== null) {
        if (input.data.amountCents !== undefined) {
          if (input.data.amountCents > totalCents) {
            await client.query('ROLLBACK');
            return reply.code(409).send({ error: 'Guest share cannot exceed total cents' });
          }
          const remaining = totalCents - input.data.amountCents;
          const existingIds = existingParts.rows.map(r => r.participantId);
          const others = allocate(remaining, existingIds, { mode: 'equal' });
          const computed = allocate(totalCents, allParticipantIds, {
            mode: 'custom',
            shares: [
              ...others.map(s => ({ userId: s.userId, amountCents: s.amountCents })),
              { userId: params.data.participantId, amountCents: input.data.amountCents },
            ],
          });
          allocationMode = 'custom';
          nextShares = computed.map(s => ({ participantId: s.userId, amountCents: s.amountCents }));
        } else {
          const computed = allocate(totalCents, allParticipantIds, { mode: 'equal' });
          allocationMode = 'equal';
          nextShares = computed.map(s => ({ participantId: s.userId, amountCents: s.amountCents }));
        }
      }

      const nextVersion = prop.currentVersion + 1;
      const nextVersionId = randomUUID();
      await client.query(
        `INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "allocationMode", "buyerId", "offerId", "createdBy")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [nextVersionId, prop.id, nextVersion, curVer.item, curVer.budgetCents, curVer.requirements, curVer.productUrl, totalCents, allocationMode, curVer.buyerId, curVer.offerId, userId],
      );
      await client.query(
        `INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents")
         SELECT $1, s.pid, s.uid, s.amount
         FROM unnest($2::text[], $3::text[], $4::integer[]) AS s(pid, uid, amount)`,
        [
          nextVersionId,
          nextShares.map(s => s.participantId),
          nextShares.map(s => userIdByPid.get(s.participantId) ?? null),
          nextShares.map(s => s.amountCents),
        ],
      );
      const nextStatus = prop.status === 'DRAFT' ? 'DRAFT' : 'NEGOTIATING';
      await client.query(
        'UPDATE "proposal" SET "currentVersion" = $2, status = $3 WHERE id = $1',
        [prop.id, nextVersion, nextStatus],
      );
      await recordAuditEvent(client, {
        proposalId: prop.id,
        versionId: nextVersionId,
        actorId: userId,
        action: 'guest.assigned_to_proposal',
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({ participantId: params.data.participantId, allocationMode, version: nextVersion }),
      });
      await client.query('COMMIT');
      return reply.code(200).send({
        id: prop.id,
        version: nextVersion,
        status: nextStatus,
        participantId: params.data.participantId,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Scoped guest proposal details (including own share, decision, approvals count, and own external reports).
  app.post('/api/guest/proposal/join-requests/:requestId/decision', async (request, reply) => {
    const guest = await requireProposalGuest(request);
    if (!guest) return denyProposalGuest(reply, guest);
    const params = z.object({ requestId: z.uuid() }).safeParse(request.params);
    const input = joinDecisionSchema.safeParse(request.body);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    if (!input.success) return reply.code(400).send({ error: 'Invalid join request decision' });
    const result = await respondToProposalJoinRequest(pool, {
      proposalId: guest.subjectId,
      requestId: params.data.requestId,
      expectedVersion: input.data.expectedVersion,
      decision: input.data,
      actorParticipantId: guest.participantId,
      guestSessionId: guest.sessionId,
    });
    if (result.status !== 200) return reply.code(result.status).send({ error: result.error });
    return result.body;
  });

  for (const path of ['/api/guest/proposal', '/api/group-guest/proposals/:id']) app.get(path, async (request, reply) => {
    const guest = await requireProposalGuest(request);
    if (!guest) return denyProposalGuest(reply, guest);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (guest.groupGuest && !await verifyProposalGuestSession(client, guest)) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Guest session required' });
      }
      const view = await loadGuestProposalView(client, guest);
      await client.query('COMMIT');
      if (!view) return reply.code(404).send({ error: 'Not found' });
      return view;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Guest approves or responds (counteroffer/decline) to the exact current version.
  for (const action of ['approve', 'respond'] as const) {
    for (const path of [`/api/guest/${action}`, `/api/group-guest/proposals/:id/${action}`]) app.post(path, async (request, reply) => {
      const guest = await requireProposalGuest(request);
      if (!guest) return denyProposalGuest(reply, guest);
      const input = action === 'approve'
        ? versionBodySchema.safeParse(request.body)
        : guestRespondSchema.safeParse(request.body);
      if (!input.success) return reply.code(400).send({ error: 'Invalid decision' });

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (guest.groupGuest) await lockGroup(client, guest.groupGuest.groupId, 'FOR SHARE');
        const propRes = await client.query<{ id: string; groupId: string; status: string; currentVersion: number }>(
          'SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE',
          [guest.subjectId],
        );
        if (propRes.rowCount !== 1) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
        const prop = propRes.rows[0];

        // Re-validate active guest participant and session inside the locked transaction.
        const tpRes = await client.query<{ status: string }>(
          'SELECT status FROM "transaction_participant" WHERE id = $1 AND kind = \'guest\' FOR UPDATE',
          [guest.participantId],
        );
        if (tpRes.rowCount !== 1 || !['invited', 'active'].includes(tpRes.rows[0].status) || !await verifyProposalGuestSession(client, guest)) {
          await client.query('ROLLBACK');
          return reply.code(401).send({ error: 'Guest session required' });
        }

        const curVerRes = await client.query<{ id: string; buyerId: string | null; totalCents: number | null }>(
          'SELECT id, "buyerId", "totalCents" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
          [prop.id, prop.currentVersion],
        );
        const curVer = curVerRes.rows[0];
        const partsRes = await client.query<{ participantId: string; amountCents: number | null }>(
          'SELECT "participantId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "participantId" COLLATE "C"',
          [curVer.id],
        );
        if (!partsRes.rows.some(r => r.participantId === guest.participantId)) {
          await client.query('ROLLBACK');
          return reply.code(403).send({ error: 'Participant required' });
        }
        if (isProposalLockedStatus(prop.status)) {
          const msg = isFundingLockedStatus(prop.status)
            ? 'Cancel or refund simulated funding before changing this proposal.'
            : 'Reopen or finish checkout before changing this proposal.';
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: msg });
        }
        if (!['NEGOTIATING', 'APPROVED'].includes(prop.status) || prop.currentVersion !== input.data.expectedVersion) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Proposal changed or cannot be decided' });
        }
        const totalCents = curVer.totalCents === null ? null : Number(curVer.totalCents);
        const shares = partsRes.rows.map(r => ({ userId: r.participantId, amountCents: Number(r.amountCents ?? 0) }));
        const remaining = totalCents === null ? 0 : unallocatedCents(totalCents, shares);

        if (action === 'approve' && !curVer.buyerId) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Buyer required' });
        }
        if (action === 'approve' && totalCents === null) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Total required before approving' });
        }
        if (action === 'approve' && remaining !== 0) {
          await client.query('ROLLBACK');
          return reply.code(409).send({
            error: remaining > 0
              ? 'Assign the remaining unallocated balance before approving'
              : 'Reduce overallocated shares to match the total before approving',
          });
        }

        const decision = 'type' in input.data ? input.data.type : 'approve';
        const amount = 'amountCents' in input.data ? input.data.amountCents : null;
        if (decision === 'counteroffer' && totalCents !== null && typeof amount === 'number') {
          const maxAllowed = maxCounterofferCents(
            totalCents,
            partsRes.rows.map(r => ({ participantId: r.participantId, amountCents: Number(r.amountCents ?? 0) })),
            guest.participantId,
          );
          if (amount > maxAllowed) {
            await client.query('ROLLBACK');
            return reply.code(400).send({
              error: `Counteroffer cannot exceed $${(maxAllowed / 100).toFixed(2)} with the other current shares.`,
            });
          }
        }
        await client.query(
          `INSERT INTO "proposal_decision" ("versionId", "participantId", "userId", type, "amountCents")
           VALUES ($1, $2, NULL, $3, $4)
           ON CONFLICT ("versionId", "participantId")
           DO UPDATE SET type = EXCLUDED.type, "amountCents" = EXCLUDED."amountCents", "createdAt" = clock_timestamp()`,
          [curVer.id, guest.participantId, decision, amount],
        );

        const pending = await client.query(
          `SELECT 1 FROM "proposal_participant" pp
           LEFT JOIN "proposal_decision" d ON d."versionId" = pp."versionId" AND d."participantId" = pp."participantId" AND d.type = 'approve'
           WHERE pp."versionId" = $1 AND d."participantId" IS NULL LIMIT 1`,
          [curVer.id],
        );
        const status = (pending.rowCount || totalCents === null || remaining !== 0) ? 'NEGOTIATING' : 'APPROVED';
        await client.query('UPDATE "proposal" SET status = $2 WHERE id = $1', [prop.id, status]);

        await recordAuditEvent(client, {
          proposalId: prop.id,
          versionId: curVer.id,
          actorId: null,
          actorParticipantId: guest.participantId,
          action: `guest.decision_${decision}`,
          environment: 'pilot',
          isSimulated: false,
          details: JSON.stringify({ version: prop.currentVersion, decision, amountCents: amount }),
        });
        if (status === 'APPROVED') {
          await recordAnalyticsEvent(client, {
            eventName: 'proposal_approved', mode: 'none', groupId: prop.groupId,
            proposalId: prop.id, versionId: curVer.id,
          });
        }
        await client.query('COMMIT');
        return { id: prop.id, version: prop.currentVersion, status };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    });
  }

  // Guest claims part or all of the remaining unallocated balance using shared deterministic cent arithmetic.
  for (const path of ['/api/guest/claim', '/api/group-guest/proposals/:id/claim']) app.post(path, async (request, reply) => {
    const guest = await requireProposalGuest(request);
    if (!guest) return denyProposalGuest(reply, guest);
    const input = guestClaimSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid claim amount' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (guest.groupGuest) await lockGroup(client, guest.groupGuest.groupId, 'FOR SHARE');
      const propRes = await client.query<{ id: string; status: string; currentVersion: number }>(
        'SELECT id, status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE',
        [guest.subjectId],
      );
      if (propRes.rowCount !== 1) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const prop = propRes.rows[0];

      const tpRes = await client.query<{ status: string }>(
        'SELECT status FROM "transaction_participant" WHERE id = $1 AND kind = \'guest\' FOR UPDATE',
        [guest.participantId],
      );
      if (tpRes.rowCount !== 1 || !['invited', 'active'].includes(tpRes.rows[0].status) || !await verifyProposalGuestSession(client, guest)) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Guest session required' });
      }
      if (isProposalLockedStatus(prop.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal is locked and cannot be changed' });
      }
      if (!['NEGOTIATING', 'APPROVED'].includes(prop.status) || prop.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal changed or cannot be updated' });
      }
      const curVerRes = await client.query<{
        id: string;
        item: string;
        budgetCents: number;
        requirements: string;
        productUrl: string | null;
        totalCents: number | null;
        buyerId: string | null;
        offerId: string | null;
      }>(
        `SELECT id, item, "budgetCents", requirements, "productUrl", "totalCents", "buyerId", "offerId"
         FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2`,
        [prop.id, prop.currentVersion],
      );
      const curVer = curVerRes.rows[0];
      const partsRes = await client.query<{ participantId: string; userId: string | null; amountCents: number | null }>(
        'SELECT "participantId", "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "participantId" COLLATE "C"',
        [curVer.id],
      );
      if (!partsRes.rows.some(r => r.participantId === guest.participantId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (curVer.totalCents === null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Total required before claiming remaining balance' });
      }
      const totalCents = Number(curVer.totalCents);
      const currentShares = partsRes.rows.map(r => ({ userId: r.participantId, amountCents: Number(r.amountCents ?? 0) }));
      const remaining = unallocatedCents(totalCents, currentShares);
      if (remaining <= 0) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'No unallocated balance remaining' });
      }
      const claimCents = input.data.amountCents ?? remaining;
      if (claimCents > remaining) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Claim exceeds the remaining unallocated balance' });
      }
      const nextShares = currentShares.map(s => s.userId === guest.participantId ? { ...s, amountCents: s.amountCents + claimCents } : s);
      const validated = allocatePartial(totalCents, partsRes.rows.map(r => r.participantId), { mode: 'custom', shares: nextShares });
      const userIdByPid = new Map(partsRes.rows.map(r => [r.participantId, r.userId]));

      const nextVersion = prop.currentVersion + 1;
      const nextVersionId = randomUUID();
      await client.query(
        `INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "allocationMode", "buyerId", "offerId", "createdBy", "revisionGuestActorId")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'custom', $9, $10, (SELECT "createdBy" FROM "proposal" WHERE id = $2), $11)`,
        [nextVersionId, prop.id, nextVersion, curVer.item, curVer.budgetCents, curVer.requirements, curVer.productUrl, totalCents, curVer.buyerId, curVer.offerId, guest.participantId],
      );
      await client.query(
        `INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents")
         SELECT $1, s.pid, s.uid, s.amount
         FROM unnest($2::text[], $3::text[], $4::integer[]) AS s(pid, uid, amount)`,
        [
          nextVersionId,
          validated.shares.map(s => s.userId),
          validated.shares.map(s => userIdByPid.get(s.userId) ?? null),
          validated.shares.map(s => s.amountCents),
        ],
      );
      await client.query('UPDATE "proposal" SET "currentVersion" = $2, status = \'NEGOTIATING\' WHERE id = $1', [prop.id, nextVersion]);
      await recordAuditEvent(client, {
        proposalId: prop.id,
        versionId: nextVersionId,
        actorId: null,
        actorParticipantId: guest.participantId,
        action: 'guest.claimed_remaining',
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({ claimCents, version: nextVersion }),
      });
      await client.query('COMMIT');
      return { id: prop.id, version: nextVersion, status: 'NEGOTIATING', unallocatedCents: validated.unallocatedCents };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  async function handleGuestExternalReport(
    request: FastifyRequest,
    reply: import('fastify').FastifyReply,
    input: {
      expectedVersion: number;
      payerParticipantId?: string;
      amountCents: number;
      method?: ReimbursementMethod;
      reference?: string;
      occurredAt?: string;
      note?: string;
      idempotencyKey: string;
    },
    actionName: 'guest_external_settlement' | 'guest_reimbursement_report',
  ) {
    const guest = await requireProposalGuest(request);
    if (!guest) return denyProposalGuest(reply, guest);

    if (input.payerParticipantId && input.payerParticipantId !== guest.participantId) {
      return reply.code(403).send({ error: 'Guests can only report their own reimbursement obligation' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (guest.groupGuest) await lockGroup(client, guest.groupGuest.groupId, 'FOR SHARE');
      const propRes = await client.query<{ id: string; status: string; mode: string | null; currentVersion: number }>(
        'SELECT id, status, mode, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE',
        [guest.subjectId],
      );
      if (propRes.rowCount !== 1) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const prop = propRes.rows[0];

      const tpRes = await client.query<{ status: string }>(
        'SELECT status FROM "transaction_participant" WHERE id = $1 AND kind = \'guest\' FOR UPDATE',
        [guest.participantId],
      );
      if (tpRes.rowCount !== 1 || !['invited', 'active'].includes(tpRes.rows[0].status) || !await verifyProposalGuestSession(client, guest)) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Guest session required' });
      }

      const curVerRes = await client.query<{ id: string; buyerId: string | null }>(
        'SELECT id, "buyerId" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
        [prop.id, prop.currentVersion],
      );
      const curVer = curVerRes.rows[0];
      const partCheck = await client.query(
        'SELECT 1 FROM "proposal_participant" WHERE "versionId" = $1 AND "participantId" = $2',
        [curVer.id, guest.participantId],
      );
      if (partCheck.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (prop.currentVersion !== input.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      const purchaseRes = await client.query<{ id: string; mode: string }>(
        'SELECT id, mode FROM "purchase_record" WHERE "proposalId" = $1 AND "versionId" = $2',
        [prop.id, curVer.id],
      );
      if (!curVer.buyerId || purchaseRes.rowCount !== 1 || purchaseRes.rows[0].mode !== 'pilot') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'External reimbursement reports require a pilot purchased proposal' });
      }
      if (!['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED'].includes(prop.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'External reimbursement cannot be reported in current status' });
      }

      const requestHash = hashIdempotencyPayload({
        action: actionName,
        proposalId: prop.id,
        versionId: curVer.id,
        participantId: guest.participantId,
        amountCents: input.amountCents,
        method: input.method ?? null,
        reference: input.reference ?? null,
        occurredAt: input.occurredAt ?? null,
        note: input.note ?? null,
      });

      const existingKey = await client.query<{
        proposalId: string;
        versionId: string;
        createdByParticipantId: string | null;
        requestHash: string;
      }>(
        'SELECT "proposalId", "versionId", "createdByParticipantId", "requestHash" FROM "settlement" WHERE "idempotencyKey" = $1',
        [input.idempotencyKey],
      );
      if (existingKey.rowCount === 1) {
        const rec = existingKey.rows[0];
        if (
          rec.proposalId !== prop.id
          || rec.versionId !== curVer.id
          || rec.createdByParticipantId !== guest.participantId
          || rec.requestHash !== requestHash
        ) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const view = await loadGuestProposalView(client, guest);
        await client.query('COMMIT');
        return reply.code(200).send(view);
      }

      const existingEvent = await findSettlementEventByKey(client, input.idempotencyKey);
      if (existingEvent) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
      }

      const snapshot = await readRecipientSnapshot(client, 'proposal', prop.id, curVer.id);
      const settlementId = randomUUID();
      await client.query(
        `INSERT INTO "settlement" (
          id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId",
          "payerId", "payerParticipantId", "idempotencyKey", "requestHash",
          "amountCents", currency, status, "isSimulated", verified, reference,
          "createdBy", "createdByParticipantId"
        )
        VALUES ($1, $2, $3, $4, 'pilot', $5, NULL, $6, $7, $8, $9, 'USD', 'self_reported_unverified', false, false, $10, NULL, $11)`,
        [
          settlementId,
          prop.id,
          curVer.id,
          purchaseRes.rows[0].id,
          curVer.buyerId,
          guest.participantId,
          input.idempotencyKey,
          requestHash,
          input.amountCents,
          input.reference ?? null,
          guest.participantId,
        ],
      );
      await insertSettlementEvent(client, {
        proposalId: prop.id,
        versionId: curVer.id,
        settlementId,
        recipientSnapshotId: snapshot?.id ?? null,
        payerParticipantId: guest.participantId,
        recipientUserId: curVer.buyerId,
        eventType: 'reported',
        attribution: 'participant_reported',
        direction: 'memo',
        amountCents: input.amountCents,
        method: input.method ?? null,
        reference: input.reference ?? null,
        note: input.note ?? null,
        occurredAt: input.occurredAt ?? null,
        actorUserId: null,
        actorParticipantId: guest.participantId,
        idempotencyKey: input.idempotencyKey,
        requestHash,
      });
      await client.query(
        `UPDATE "proposal"
         SET status = 'EXTERNAL_SETTLEMENT_REPORTED', "settledAt" = COALESCE("settledAt", clock_timestamp())
         WHERE id = $1`,
        [prop.id],
      );
      await recordAuditEvent(client, {
        proposalId: prop.id,
        versionId: curVer.id,
        actorId: null,
        actorParticipantId: guest.participantId,
        action: 'guest.settlement_external_reported',
        statusTransition: { previous: prop.status, next: 'EXTERNAL_SETTLEMENT_REPORTED', payerParticipantId: guest.participantId },
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({
          idempotencyKey: input.idempotencyKey,
          recipientSnapshotId: snapshot?.id ?? null,
          method: input.method ?? null,
          amountCents: input.amountCents,
          verified: false,
          bankVerified: false,
          isSimulated: false,
        }),
      });
      const view = await loadGuestProposalView(client, guest);
      await client.query('COMMIT');
      return reply.code(201).send(view);
    } catch (error) {
      await client.query('ROLLBACK');
      if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === '23505') {
        return reply.code(409).send({ error: 'Settlement conflict or duplicate idempotency key' });
      }
      throw error;
    } finally {
      client.release();
    }
  }

  // Guest reports their OWN external reimbursement into the shared #14 `settlement` table.
  // Self-reported and unverified — never implies bank verification or moves money.
  app.post('/api/guest/settlement/external', async (request, reply) => {
    const input = externalSettlementSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid external payment report' });
    return handleGuestExternalReport(request, reply, input.data, 'guest_external_settlement');
  });

  // Structured M7 guest reimbursement report/resubmission (own obligation only).
  for (const path of ['/api/guest/settlement/report', '/api/group-guest/proposals/:id/settlement/report']) app.post(path, async (request, reply) => {
    const input = reportReimbursementSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid reimbursement report' });
    return handleGuestExternalReport(request, reply, input.data, 'guest_reimbursement_report');
  });

  // Guest requests a manual refund for their own confirmed obligation.
  for (const path of ['/api/guest/settlement/refund-request', '/api/group-guest/proposals/:id/settlement/refund-request']) app.post(path, async (request, reply) => {
    const guest = await requireProposalGuest(request);
    if (!guest) return denyProposalGuest(reply, guest);
    const input = requestRefundSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid refund request' });
    if (input.data.payerParticipantId && input.data.payerParticipantId !== guest.participantId) {
      return reply.code(403).send({ error: 'Guests can only request a refund for their own obligation' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (guest.groupGuest) await lockGroup(client, guest.groupGuest.groupId, 'FOR SHARE');
      const propRes = await client.query<{ id: string; status: string; mode: string | null; currentVersion: number }>(
        'SELECT id, status, mode, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE',
        [guest.subjectId],
      );
      if (propRes.rowCount !== 1) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const prop = propRes.rows[0];

      const tpRes = await client.query<{ status: string }>(
        'SELECT status FROM "transaction_participant" WHERE id = $1 AND kind = \'guest\' FOR UPDATE',
        [guest.participantId],
      );
      if (tpRes.rowCount !== 1 || !['invited', 'active'].includes(tpRes.rows[0].status) || !await verifyProposalGuestSession(client, guest)) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Guest session required' });
      }
      if (prop.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      const curVerRes = await client.query<{ id: string; buyerId: string | null }>(
        'SELECT id, "buyerId" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
        [prop.id, prop.currentVersion],
      );
      const curVer = curVerRes.rows[0];
      const versionParticipants = await loadVersionParticipants(client, curVer.id);
      if (!versionParticipants.some(p => p.participantId === guest.participantId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      const purchaseRes = await client.query<{ id: string; mode: string }>(
        'SELECT id, mode FROM "purchase_record" WHERE "proposalId" = $1 AND "versionId" = $2',
        [prop.id, curVer.id],
      );
      if (!curVer.buyerId || purchaseRes.rowCount !== 1 || purchaseRes.rows[0].mode !== 'pilot') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Refund requests require a pilot purchased proposal' });
      }
      if (!['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED'].includes(prop.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Refund requests are not available in current proposal status' });
      }

      const requestHash = hashIdempotencyPayload({
        action: 'guest_refund_request',
        proposalId: prop.id,
        versionId: curVer.id,
        participantId: guest.participantId,
        amountCents: input.data.amountCents,
        note: input.data.note,
      });

      const existingEvent = await findSettlementEventByKey(client, input.data.idempotencyKey);
      if (existingEvent) {
        if (
          existingEvent.proposalId !== prop.id
          || existingEvent.versionId !== curVer.id
          || existingEvent.actorParticipantId !== guest.participantId
          || existingEvent.requestHash !== requestHash
        ) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const view = await loadGuestProposalView(client, guest);
        await client.query('COMMIT');
        return reply.code(200).send(view);
      }

      const legacyRes = await client.query<{
        id: string;
        proposalId: string;
        versionId: string;
        purchaseRecordId: string;
        mode: 'pilot';
        recipientId: string;
        payerId: string | null;
        payerParticipantId: string | null;
        amountCents: number;
        currency: 'USD';
        status: 'self_reported_unverified';
        isSimulated: boolean;
        verified: boolean;
        reference: string | null;
        createdBy: string | null;
        createdByParticipantId: string | null;
        createdAt: Date | string;
      }>(
        `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId",
                "payerId", "payerParticipantId", "amountCents", currency, status,
                "isSimulated", verified, reference, "createdBy", "createdByParticipantId", "createdAt"
         FROM "settlement"
         WHERE "proposalId" = $1 AND "versionId" = $2 AND mode = 'pilot'
         ORDER BY seq ASC`,
        [prop.id, curVer.id],
      );
      const events = await readReimbursementEvents(
        client,
        prop.id,
        curVer.id,
        legacyRes.rows.map(r => ({ ...r, amountCents: Number(r.amountCents), createdAt: toIso(r.createdAt)! })),
        versionParticipants,
      );
      const { obligations } = buildObligationsAndTotals(curVer.buyerId, versionParticipants, events);
      const own = obligations.find(o => o.participantId === guest.participantId);
      if (input.data.amountCents > (own?.netConfirmedCents ?? 0)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Refund request cannot exceed net confirmed amount' });
      }

      const snapshot = await readRecipientSnapshot(client, 'proposal', prop.id, curVer.id);
      await insertSettlementEvent(client, {
        proposalId: prop.id,
        versionId: curVer.id,
        recipientSnapshotId: snapshot?.id ?? null,
        payerParticipantId: guest.participantId,
        recipientUserId: curVer.buyerId,
        eventType: 'refund_requested',
        attribution: 'participant_refund_requested',
        direction: 'memo',
        amountCents: input.data.amountCents,
        note: input.data.note,
        actorUserId: null,
        actorParticipantId: guest.participantId,
        idempotencyKey: input.data.idempotencyKey,
        requestHash,
      });
      await recordAuditEvent(client, {
        proposalId: prop.id,
        versionId: curVer.id,
        actorId: null,
        actorParticipantId: guest.participantId,
        action: 'guest.settlement_refund_requested',
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({
          idempotencyKey: input.data.idempotencyKey,
          recipientSnapshotId: snapshot?.id ?? null,
          amountCents: input.data.amountCents,
          verified: false,
          bankVerified: false,
          isSimulated: false,
        }),
      });
      const view = await loadGuestProposalView(client, guest);
      await client.query('COMMIT');
      return reply.code(201).send(view);
    } catch (error) {
      await client.query('ROLLBACK');
      if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === '23505') {
        return reply.code(409).send({ error: 'Settlement conflict or duplicate idempotency key' });
      }
      throw error;
    } finally {
      client.release();
    }
  });
}
