import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { idParamsSchema } from '../shared/contracts.js';
import { isProposalLockedStatus } from '../shared/checkout.js';
import {
  guestDisplayNameSchema,
  guestParticipantParamsSchema,
  isProposalOpenForGuestInvites,
} from '../shared/guest.js';
import type { Auth } from './auth.js';
import {
  revokeActiveGuestSessions,
  revokeUnredeemedGuestInvitations,
} from './guests.js';
import { recordAuditEvent } from './ledger.js';
import { lockGroup } from './deletionGuards.js';

export const updateGuestDisplayNameSchema = z.object({
  displayName: guestDisplayNameSchema,
}).strict();

export const removeGuestQuerySchema = z.object({
  expectedVersion: z.coerce.number().int().min(1).max(2147483646).optional(),
}).strict();

export const removeGuestBodySchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646).optional(),
}).strict();

export type GuestApprovalState =
  | 'not_included'
  | 'pending'
  | 'approved'
  | 'counteroffered'
  | 'declined';

export type GuestRemovalEligibility = {
  canRemove: boolean;
  reason: string | null;
  createsRevision: boolean;
};

type RemovalCheckInput = {
  proposalStatus: string;
  participantStatus: string;
  hasAnyDecision: boolean;
  hasSettlement: boolean;
  hasPurchaseRecord: boolean;
  hasCurrentVersionFundingOrLedger: boolean;
  includedInCurrentVersion: boolean;
  currentVersionParticipantCount: number;
};

export function evaluateGuestRemovalEligibility(input: RemovalCheckInput): GuestRemovalEligibility {
  if (isProposalLockedStatus(input.proposalStatus)) {
    return {
      canRemove: false,
      reason: 'Guests cannot be removed while the proposal is locked, funding, settled, cancelled, or expired.',
      createsRevision: false,
    };
  }
  if (input.participantStatus === 'removed') {
    return {
      canRemove: false,
      reason: 'Guest has already been removed.',
      createsRevision: false,
    };
  }
  if (input.participantStatus === 'converted') {
    return {
      canRemove: false,
      reason: 'Converted guest accounts cannot be removed through guest management.',
      createsRevision: false,
    };
  }
  if (input.hasAnyDecision) {
    return {
      canRemove: false,
      reason: 'Guest cannot be removed because they have recorded approvals, counteroffers, or declines.',
      createsRevision: false,
    };
  }
  if (input.hasSettlement) {
    return {
      canRemove: false,
      reason: 'Guest cannot be removed because a settlement record exists for this proposal.',
      createsRevision: false,
    };
  }
  if (input.hasPurchaseRecord) {
    return {
      canRemove: false,
      reason: 'Guest cannot be removed because a purchase record exists for this proposal.',
      createsRevision: false,
    };
  }
  if (input.hasCurrentVersionFundingOrLedger) {
    return {
      canRemove: false,
      reason: 'Guest cannot be removed because funding or ledger activity exists for the current version.',
      createsRevision: false,
    };
  }
  if (input.includedInCurrentVersion && input.currentVersionParticipantCount <= 1) {
    return {
      canRemove: false,
      reason: 'Cannot remove the last remaining participant from the proposal.',
      createsRevision: false,
    };
  }
  return {
    canRemove: true,
    reason: null,
    createsRevision: input.includedInCurrentVersion,
  };
}

function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a, ch => ch.codePointAt(0)!);
  const right = Array.from(b, ch => ch.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}

/**
 * Deterministic equal integer-cent split across participant IDs (works for mixed
 * registered + guest participants where guests have `userId === null`).
 */
export function allocateEqualByParticipantId(
  totalCents: number,
  participantIds: readonly string[],
): Map<string, number> {
  if (!Number.isInteger(totalCents) || totalCents < 0 || totalCents > 2147483647) {
    throw new Error('Invalid totalCents for equal allocation');
  }
  const unique = [...new Set(participantIds)].sort(compareCodePoints);
  if (unique.length === 0) {
    throw new Error('At least one participant is required');
  }
  const base = Math.floor(totalCents / unique.length);
  const remainder = totalCents % unique.length;
  const result = new Map<string, number>();
  unique.forEach((participantId, index) => {
    result.set(participantId, base + (index < remainder ? 1 : 0));
  });
  return result;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function auditEnvironment(mode: string | null): { environment: 'sandbox' | 'pilot'; isSimulated: boolean } {
  if (mode === 'sandbox') {
    return { environment: 'sandbox', isSimulated: true };
  }
  return { environment: 'pilot', isSimulated: false };
}

function deriveApprovalState(
  includedInCurrentVersion: boolean,
  currentDecisionType: string | null,
): GuestApprovalState {
  if (!includedInCurrentVersion) return 'not_included';
  if (currentDecisionType === 'approve') return 'approved';
  if (currentDecisionType === 'counteroffer') return 'counteroffered';
  if (currentDecisionType === 'decline') return 'declined';
  return 'pending';
}

export function registerGuestManagement(
  app: FastifyInstance,
  auth: Auth,
  pool: Pool,
  baseURL: string,
) {
  async function actor(request: FastifyRequest): Promise<string | null> {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  function invalidOrigin(request: FastifyRequest): boolean {
    return !['GET', 'HEAD'].includes(request.method)
      && !!request.headers.origin
      && request.headers.origin !== new URL(baseURL).origin;
  }

  /**
   * Canonical lock order: group -> proposal -> membership -> transaction_participant -> guest_invitation -> guest_session.
   */
  async function loadProposalOrganizer(
    client: PoolClient,
    proposalId: string,
    userId: string,
  ): Promise<{
    allowed: boolean;
    groupId: string;
    status: string;
    currentVersion: number;
    mode: string | null;
    groupArchived: boolean;
  } | null> {
    // Unlocked lookup so canonical lock order is always group -> proposal.
    const candidate = await client.query<{ groupId: string }>(
      'SELECT "groupId" FROM "proposal" WHERE id = $1',
      [proposalId],
    );
    const group = candidate.rows[0] && await lockGroup(client, candidate.rows[0].groupId, 'FOR SHARE');
    if (!group) return null;
    const res = await client.query<{
      id: string;
      groupId: string;
      groupOwnerId: string;
      createdBy: string;
      status: string;
      currentVersion: number;
      mode: string | null;
    }>(
      `SELECT p.id, p."groupId", g."ownerId" AS "groupOwnerId", p."createdBy",
              p.status, p."currentVersion", p.mode
       FROM "proposal" p
       JOIN "group" g ON g.id = p."groupId"
       WHERE p.id = $1
       FOR UPDATE OF p`,
      [proposalId],
    );
    if (res.rowCount !== 1) return null;
    const row = res.rows[0];
    const member = await client.query(
      'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
      [row.groupId, userId],
    );
    if (member.rowCount !== 1) return null;
    const allowed = row.groupOwnerId === userId || row.createdBy === userId;
    return {
      allowed,
      groupId: row.groupId,
      status: row.status,
      currentVersion: row.currentVersion,
      mode: row.mode,
      groupArchived: group.archivedAt !== null,
    };
  }

  app.addHook('onRequest', async (request, reply) => {
    if (/^\/api\/proposals\/[^/]+\/guests(\/|$|\?)/.test(request.url)) {
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      if (invalidOrigin(request)) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
  });

  // Full organizer read-only management view of guest slots (zero raw tokens or hashes).
  app.get('/api/proposals/:id/guests/manage', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const authz = await loadProposalOrganizer(client, params.data.id, userId);
      if (!authz) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (!authz.allowed) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the proposal organizer can manage guests' });
      }

      const currentVerRes = await client.query<{ id: string; participantCount: number }>(
        `SELECT v.id,
                (SELECT count(*)::int FROM "proposal_participant" pp WHERE pp."versionId" = v.id) AS "participantCount"
         FROM "proposal_version" v
         WHERE v."proposalId" = $1 AND v.version = $2`,
        [params.data.id, authz.currentVersion],
      );
      if (currentVerRes.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const currentVersionId = currentVerRes.rows[0].id;
      const currentVersionParticipantCount = currentVerRes.rows[0].participantCount;

      const obligationsRes = await client.query<{
        hasSettlement: boolean;
        hasPurchaseRecord: boolean;
        hasCurrentVersionFundingOrLedger: boolean;
      }>(
        `SELECT
           EXISTS (SELECT 1 FROM "settlement" WHERE "proposalId" = $1) AS "hasSettlement",
           EXISTS (SELECT 1 FROM "purchase_record" WHERE "proposalId" = $1) AS "hasPurchaseRecord",
           (
             EXISTS (SELECT 1 FROM "funding_event" WHERE "proposalId" = $1 AND "versionId" = $2)
             OR EXISTS (SELECT 1 FROM "ledger_entry" WHERE "proposalId" = $1 AND "versionId" = $2)
           ) AS "hasCurrentVersionFundingOrLedger"`,
        [params.data.id, currentVersionId],
      );
      const obligations = obligationsRes.rows[0];

      const guestsRes = await client.query<{
        participantId: string;
        userId: string | null;
        groupGuestMemberId: string | null;
        displayName: string;
        status: string;
        createdAt: Date | string;
        updatedAt: Date | string;
        invitationId: string | null;
        purpose: string | null;
        invCreatedAt: Date | string | null;
        expiresAt: Date | string | null;
        redeemedAt: Date | string | null;
        revokedAt: Date | string | null;
        expired: boolean | null;
        invTotal: number;
        invRedeemed: number;
        invRevoked: number;
        invActive: number;
        activeSessionId: string | null;
        activeSessionCreatedAt: Date | string | null;
        activeSessionLastSeenAt: Date | string | null;
        activeSessionExpiresAt: Date | string | null;
        sessTotal: number;
        sessActive: number;
        sessRevoked: number;
        includedInCurrentVersion: boolean;
        currentAmountCents: number | null;
        includedInAnyVersion: boolean;
        currentDecisionType: string | null;
      }>(
        `SELECT tp.id AS "participantId",
                tp."userId", tp."groupGuestMemberId",
                tp."displayName",
                tp.status,
                tp."createdAt",
                tp."updatedAt",
                latest.id AS "invitationId",
                latest.purpose,
                latest."createdAt" AS "invCreatedAt",
                latest."expiresAt",
                latest."redeemedAt",
                latest."revokedAt",
                (latest."expiresAt" <= clock_timestamp()) AS expired,
                COALESCE(inv_stats.total, 0)::int AS "invTotal",
                COALESCE(inv_stats.redeemed, 0)::int AS "invRedeemed",
                COALESCE(inv_stats.revoked, 0)::int AS "invRevoked",
                COALESCE(inv_stats.active, 0)::int AS "invActive",
                active_sess.id AS "activeSessionId",
                active_sess."createdAt" AS "activeSessionCreatedAt",
                active_sess."lastSeenAt" AS "activeSessionLastSeenAt",
                active_sess."expiresAt" AS "activeSessionExpiresAt",
                COALESCE(sess_stats.total, 0)::int AS "sessTotal",
                COALESCE(sess_stats.active, 0)::int AS "sessActive",
                COALESCE(sess_stats.revoked, 0)::int AS "sessRevoked",
                (cur_pp."participantId" IS NOT NULL) AS "includedInCurrentVersion",
                cur_pp."amountCents" AS "currentAmountCents",
                EXISTS (
                  SELECT 1 FROM "proposal_participant" pp
                  JOIN "proposal_version" pv ON pv.id = pp."versionId"
                  WHERE pv."proposalId" = $1 AND pp."participantId" = tp.id
                ) AS "includedInAnyVersion",
                cur_dec.type AS "currentDecisionType"
         FROM "transaction_participant" tp
         LEFT JOIN LATERAL (
           SELECT id, purpose, "createdAt", "expiresAt", "redeemedAt", "revokedAt"
           FROM "guest_invitation" gi
           WHERE gi."participantId" = tp.id
           ORDER BY gi."createdAt" DESC, gi.id DESC
           LIMIT 1
         ) latest ON true
         LEFT JOIN LATERAL (
           SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE "redeemedAt" IS NOT NULL)::int AS redeemed,
                  count(*) FILTER (WHERE "revokedAt" IS NOT NULL)::int AS revoked,
                  count(*) FILTER (WHERE "redeemedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp())::int AS active
           FROM "guest_invitation" gi
           WHERE gi."participantId" = tp.id
         ) inv_stats ON true
         LEFT JOIN LATERAL (
           SELECT id, "createdAt", "lastSeenAt", "expiresAt"
           FROM "guest_session" s
           WHERE s."participantId" = tp.id AND s."revokedAt" IS NULL AND s."expiresAt" > clock_timestamp()
           ORDER BY s."createdAt" DESC, s.id DESC
           LIMIT 1
         ) active_sess ON true
         LEFT JOIN LATERAL (
           SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE "revokedAt" IS NULL AND "expiresAt" > clock_timestamp())::int AS active,
                  count(*) FILTER (WHERE "revokedAt" IS NOT NULL)::int AS revoked
           FROM "guest_session" s
           WHERE s."participantId" = tp.id
         ) sess_stats ON true
         LEFT JOIN "proposal_participant" cur_pp
           ON cur_pp."versionId" = $2 AND cur_pp."participantId" = tp.id
         LEFT JOIN "proposal_decision" cur_dec
           ON cur_dec."versionId" = $2 AND cur_dec."participantId" = tp.id
         WHERE tp."subjectType" = 'proposal' AND tp."subjectId" = $1 AND tp.kind = 'guest'
         ORDER BY tp."createdAt" ASC, tp.id ASC`,
        [params.data.id, currentVersionId],
      );

      const decisionsRes = await client.query<{
        participantId: string;
        version: number;
        type: string;
        amountCents: number | null;
        createdAt: Date | string;
      }>(
        `SELECT pd."participantId", pv.version, pd.type, pd."amountCents", pd."createdAt"
         FROM "proposal_decision" pd
         JOIN "proposal_version" pv ON pv.id = pd."versionId"
         JOIN "transaction_participant" tp ON tp.id = pd."participantId"
         WHERE pv."proposalId" = $1 AND tp.kind = 'guest'
         ORDER BY pv.version ASC, pd."createdAt" ASC`,
        [params.data.id],
      );

      const decisionsByParticipant = new Map<string, Array<{
        version: number;
        type: string;
        amountCents: number | null;
        createdAt: string;
      }>>();
      for (const d of decisionsRes.rows) {
        const list = decisionsByParticipant.get(d.participantId) ?? [];
        list.push({
          version: d.version,
          type: d.type,
          amountCents: d.amountCents === null ? null : Number(d.amountCents),
          createdAt: toIso(d.createdAt)!,
        });
        decisionsByParticipant.set(d.participantId, list);
      }

      const convertedUserIds = guestsRes.rows
        .map(r => r.userId)
        .filter((uid): uid is string => uid !== null);

      const guestParticipantIds = guestsRes.rows.map(r => r.participantId);
      const settlementsByParticipant = new Map<string, Array<{
        id: string;
        mode: string;
        status: string;
        amountCents: number;
        isSimulated: boolean;
        verified: boolean;
        createdAt: string;
      }>>();
      if (guestParticipantIds.length > 0) {
        const participantIdByUserId = new Map<string, string>(
          guestsRes.rows
            .filter((r): r is typeof r & { userId: string } => r.userId !== null)
            .map(r => [r.userId, r.participantId]),
        );
        const settlementsRes = await client.query<{
          id: string;
          payerId: string | null;
          payerParticipantId: string | null;
          recipientId: string;
          mode: string;
          status: string;
          amountCents: number;
          isSimulated: boolean;
          verified: boolean;
          createdAt: Date | string;
        }>(
          `SELECT id, "payerId", "payerParticipantId", "recipientId", mode, status, "amountCents",
                  "isSimulated", verified, "createdAt"
           FROM "settlement"
           WHERE "proposalId" = $1
             AND (
               "payerParticipantId" = ANY($2::text[])
               OR ($3::text[] <> '{}' AND "payerId" = ANY($3::text[]))
             )
           ORDER BY "createdAt" ASC, id ASC`,
          [params.data.id, guestParticipantIds, convertedUserIds],
        );
        for (const s of settlementsRes.rows) {
          const entry = {
            id: s.id,
            mode: s.mode,
            status: s.status,
            amountCents: Number(s.amountCents),
            isSimulated: s.isSimulated,
            verified: s.verified,
            createdAt: toIso(s.createdAt)!,
          };
          const matchedPids = new Set<string>();
          if (s.payerParticipantId && guestParticipantIds.includes(s.payerParticipantId)) {
            matchedPids.add(s.payerParticipantId);
          }
          if (s.payerId) {
            const pid = participantIdByUserId.get(s.payerId);
            if (pid) matchedPids.add(pid);
          }
          for (const pid of matchedPids) {
            const list = settlementsByParticipant.get(pid) ?? [];
            list.push(entry);
            settlementsByParticipant.set(pid, list);
          }
        }
      }

      const previewRes = await client.query<{ id: string; expiresAt: Date | string }>(
        `SELECT id, "expiresAt" FROM "transaction_preview_link"
         WHERE "subjectType" = 'proposal' AND "subjectId" = $1
           AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp()
         LIMIT 1`,
        [params.data.id],
      );

      const auditRes = await client.query<{
        id: string;
        action: string;
        actorId: string | null;
        actorParticipantId: string | null;
        versionId: string | null;
        details: string | null;
        createdAt: Date | string;
      }>(
        `SELECT id, action, "actorId", "actorParticipantId", "versionId", details, "createdAt"
         FROM "audit_event"
         WHERE "proposalId" = $1
           AND action IN ('guest_display_name_updated', 'guest_removed')
         ORDER BY "createdAt" DESC, id DESC
         LIMIT 50`,
        [params.data.id],
      );

      const groupGuests = await client.query<{ id: string; displayName: string }>(
        `SELECT gm.id, gm."displayName" FROM group_guest_member gm
         JOIN proposal p ON p.id = $1 AND p."groupId" = gm."groupId"
         WHERE gm.status = 'active' AND gm.username IS NOT NULL
           AND p."createdAt" >= COALESCE(gm."approvedAt", gm."createdAt")
           AND NOT EXISTS (SELECT 1 FROM transaction_participant tp WHERE tp."subjectType" = 'proposal'
             AND tp."subjectId" = p.id AND tp."groupGuestMemberId" = gm.id)
         ORDER BY gm."displayName", gm.id`, [params.data.id],
      );
      await client.query('COMMIT');

      const isLocked = isProposalLockedStatus(authz.status);
      return {
        proposal: {
          id: params.data.id,
          status: authz.status,
          currentVersion: authz.currentVersion,
          isLocked,
        },
        canInvite: !authz.groupArchived && isProposalOpenForGuestInvites(authz.status),
        groupGuests: groupGuests.rows,
        groupArchived: authz.groupArchived,
        canManage: !isLocked,
        organizerActionNotice:
          'Organizers may edit guest display names and remove uncommitted guests. Organizers cannot approve, counteroffer, decline, report payments, or act on behalf of a guest.',
        guests: guestsRes.rows.map(r => {
          const decisions = decisionsByParticipant.get(r.participantId) ?? [];
          const hasAnyDecision = decisions.length > 0;
          const paymentReports = settlementsByParticipant.get(r.participantId) ?? [];
          const removal = evaluateGuestRemovalEligibility({
            proposalStatus: authz.status,
            participantStatus: r.status,
            hasAnyDecision,
            hasSettlement: obligations.hasSettlement,
            hasPurchaseRecord: obligations.hasPurchaseRecord,
            hasCurrentVersionFundingOrLedger: obligations.hasCurrentVersionFundingOrLedger,
            includedInCurrentVersion: r.includedInCurrentVersion,
            currentVersionParticipantCount,
          });
          return {
            participantId: r.participantId,
            displayName: r.displayName,
            status: r.status,
            usesGroupAccount: r.groupGuestMemberId !== null,
            createdAt: toIso(r.createdAt),
            updatedAt: toIso(r.updatedAt),
            isConverted: r.status === 'converted',
            hasActiveSession: r.activeSessionId !== null,
            activeSession: r.activeSessionId
              ? {
                  id: r.activeSessionId,
                  createdAt: toIso(r.activeSessionCreatedAt),
                  lastSeenAt: toIso(r.activeSessionLastSeenAt),
                  expiresAt: toIso(r.activeSessionExpiresAt),
                }
              : null,
            invitation: r.invitationId
              ? {
                  id: r.invitationId,
                  purpose: r.purpose,
                  createdAt: toIso(r.invCreatedAt),
                  expiresAt: toIso(r.expiresAt),
                  redeemedAt: toIso(r.redeemedAt),
                  revokedAt: toIso(r.revokedAt),
                  expired: r.expired === true,
                }
              : null,
            invitationStats: {
              total: r.invTotal,
              redeemedCount: r.invRedeemed,
              revokedCount: r.invRevoked,
              activeCount: r.invActive,
            },
            sessionStats: {
              total: r.sessTotal,
              activeCount: r.sessActive,
              revokedCount: r.sessRevoked,
            },
            currentVersionAllocation: {
              included: r.includedInCurrentVersion,
              amountCents: r.currentAmountCents === null ? null : Number(r.currentAmountCents),
            },
            includedInAnyVersion: r.includedInAnyVersion,
            approvalState: deriveApprovalState(r.includedInCurrentVersion, r.currentDecisionType),
            decisions,
            hasAnyDecision,
            paymentReports,
            hasSettlement: obligations.hasSettlement,
            hasPurchaseRecord: obligations.hasPurchaseRecord,
            canEditDisplayName: !isLocked && r.status !== 'removed' && r.status !== 'converted',
            removal,
          };
        }),
        previewLink: previewRes.rowCount === 1
          ? {
              id: previewRes.rows[0].id,
              expiresAt: toIso(previewRes.rows[0].expiresAt),
            }
          : null,
        auditEvents: auditRes.rows.map(a => {
          let parsedDetails: Record<string, unknown> | null = null;
          if (a.details) {
            try {
              parsedDetails = JSON.parse(a.details) as Record<string, unknown>;
            } catch {
              parsedDetails = null;
            }
          }
          return {
            id: a.id,
            action: a.action,
            actorId: a.actorId,
            actorParticipantId: a.actorParticipantId,
            versionId: a.versionId,
            details: parsedDetails,
            createdAt: toIso(a.createdAt),
          };
        }),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Organizer updates permitted guest display name only; attributed to organizer in audit_event.
  app.patch('/api/proposals/:id/guests/:participantId', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = guestParticipantParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = updateGuestDisplayNameSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid guest update request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const authz = await loadProposalOrganizer(client, params.data.id, userId);
      if (!authz) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (!authz.allowed) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the proposal organizer can update guest details' });
      }
      if (isProposalLockedStatus(authz.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Guest details cannot be edited while the proposal is locked or closed.' });
      }

      const partRes = await client.query<{
        id: string;
        kind: string;
        status: string;
        displayName: string;
        updatedAt: Date | string;
      }>(
        `SELECT id, kind, status, "displayName", "updatedAt"
         FROM "transaction_participant"
         WHERE id = $1 AND "subjectType" = 'proposal' AND "subjectId" = $2
         FOR UPDATE`,
        [params.data.participantId, params.data.id],
      );
      if (partRes.rowCount !== 1 || partRes.rows[0].kind !== 'guest') {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const participant = partRes.rows[0];
      if (participant.status === 'removed') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Removed guest slots cannot be edited.' });
      }
      if (participant.status === 'converted') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Converted guest display names are controlled by their account.' });
      }

      if (participant.displayName === input.data.displayName) {
        await client.query('COMMIT');
        return {
          participantId: participant.id,
          displayName: participant.displayName,
          status: participant.status,
          updatedAt: toIso(participant.updatedAt),
          unchanged: true,
        };
      }

      const curVerRes = await client.query<{ id: string }>(
        `SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2`,
        [params.data.id, authz.currentVersion],
      );
      const currentVersionId = curVerRes.rows[0]?.id ?? null;

      const updated = await client.query<{ updatedAt: Date | string }>(
        `UPDATE "transaction_participant"
         SET "displayName" = $2, "updatedAt" = clock_timestamp()
         WHERE id = $1
         RETURNING "updatedAt"`,
        [participant.id, input.data.displayName],
      );

      const { environment, isSimulated } = auditEnvironment(authz.mode);
      await recordAuditEvent(client, {
        proposalId: params.data.id,
        versionId: currentVersionId,
        actorId: userId,
        action: 'guest_display_name_updated',
        environment,
        isSimulated,
        details: JSON.stringify({
          attributedTo: 'organizer',
          organizerId: userId,
          participantId: participant.id,
          previousDisplayName: participant.displayName,
          displayName: input.data.displayName,
        }),
      });

      await client.query('COMMIT');
      return {
        participantId: participant.id,
        displayName: input.data.displayName,
        status: participant.status,
        updatedAt: toIso(updated.rows[0].updatedAt),
        unchanged: false,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Organizer removes an uncommitted guest, revoking invites & sessions and creating a new revision if in current version.
  app.delete('/api/proposals/:id/guests/:participantId', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = guestParticipantParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const query = removeGuestQuerySchema.safeParse(request.query ?? {});
    if (!query.success) return reply.code(400).send({ error: 'Invalid guest removal query' });
    const body = request.body === undefined
      ? { success: true as const, data: {} as { expectedVersion?: number } }
      : removeGuestBodySchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Invalid guest removal request' });
    if (
      query.data.expectedVersion !== undefined
      && body.data.expectedVersion !== undefined
      && query.data.expectedVersion !== body.data.expectedVersion
    ) {
      return reply.code(400).send({ error: 'Conflicting expectedVersion parameters' });
    }
    const expectedVersion = body.data.expectedVersion ?? query.data.expectedVersion;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // 1-2. Lock proposal -> membership
      const authz = await loadProposalOrganizer(client, params.data.id, userId);
      if (!authz) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (!authz.allowed) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the proposal organizer can remove guests' });
      }

      // 3. Lock transaction_participant
      const partRes = await client.query<{
        id: string;
        kind: string;
        status: string;
        userId: string | null;
        displayName: string;
      }>(
        `SELECT id, kind, status, "userId", "displayName"
         FROM "transaction_participant"
         WHERE id = $1 AND "subjectType" = 'proposal' AND "subjectId" = $2
         FOR UPDATE`,
        [params.data.participantId, params.data.id],
      );
      if (partRes.rowCount !== 1 || partRes.rows[0].kind !== 'guest') {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const participant = partRes.rows[0];

      if (expectedVersion !== undefined && expectedVersion !== authz.currentVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed; refresh before removing this guest.' });
      }

      const curVerRes = await client.query<{
        id: string;
        version: number;
        item: string;
        budgetCents: number;
        requirements: string;
        productUrl: string | null;
        totalCents: number | null;
        currency: string;
        allocationMode: string | null;
        buyerId: string | null;
        offerId: string | null;
      }>(
        `SELECT id, version, item, "budgetCents", requirements, "productUrl",
                "totalCents", currency, "allocationMode", "buyerId", "offerId"
         FROM "proposal_version"
         WHERE "proposalId" = $1 AND version = $2`,
        [params.data.id, authz.currentVersion],
      );
      if (curVerRes.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const currentVersion = curVerRes.rows[0];

      const checkRes = await client.query<{
        hasAnyDecision: boolean;
        hasSettlement: boolean;
        hasPurchaseRecord: boolean;
        hasCurrentVersionFundingOrLedger: boolean;
      }>(
        `SELECT
           EXISTS (
             SELECT 1 FROM "proposal_decision" pd
             JOIN "proposal_version" pv ON pv.id = pd."versionId"
             WHERE pv."proposalId" = $1 AND pd."participantId" = $2
           ) AS "hasAnyDecision",
           EXISTS (SELECT 1 FROM "settlement" WHERE "proposalId" = $1) AS "hasSettlement",
           EXISTS (SELECT 1 FROM "purchase_record" WHERE "proposalId" = $1) AS "hasPurchaseRecord",
           (
             EXISTS (SELECT 1 FROM "funding_event" WHERE "proposalId" = $1 AND "versionId" = $3)
             OR EXISTS (SELECT 1 FROM "ledger_entry" WHERE "proposalId" = $1 AND "versionId" = $3)
           ) AS "hasCurrentVersionFundingOrLedger"`,
        [params.data.id, participant.id, currentVersion.id],
      );
      const checks = checkRes.rows[0];

      const curParticipantsRes = await client.query<{
        participantId: string;
        userId: string | null;
        amountCents: number | null;
      }>(
        `SELECT "participantId", "userId", "amountCents"
         FROM "proposal_participant"
         WHERE "versionId" = $1
         ORDER BY "participantId" COLLATE "C"`,
        [currentVersion.id],
      );
      const includedInCurrentVersion = curParticipantsRes.rows.some(
        r => r.participantId === participant.id,
      );

      const eligibility = evaluateGuestRemovalEligibility({
        proposalStatus: authz.status,
        participantStatus: participant.status,
        hasAnyDecision: checks.hasAnyDecision,
        hasSettlement: checks.hasSettlement,
        hasPurchaseRecord: checks.hasPurchaseRecord,
        hasCurrentVersionFundingOrLedger: checks.hasCurrentVersionFundingOrLedger,
        includedInCurrentVersion,
        currentVersionParticipantCount: curParticipantsRes.rows.length,
      });
      if (!eligibility.canRemove) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: eligibility.reason });
      }

      let createdRevision = false;
      let nextVersion = authz.currentVersion;
      let nextVersionId = currentVersion.id;
      let nextProposalStatus = authz.status;

      if (includedInCurrentVersion) {
        const remaining = curParticipantsRes.rows.filter(
          r => r.participantId !== participant.id,
        );
        const totalCents = currentVersion.totalCents === null
          ? null
          : Number(currentVersion.totalCents);
        const nextAllocationMode = totalCents !== null ? 'equal' : null;
        const equalShares = totalCents !== null
          ? allocateEqualByParticipantId(
              totalCents,
              remaining.map(r => r.participantId),
            )
          : null;
        const nextBuyerId = currentVersion.buyerId !== null
          && remaining.some(r => r.userId === currentVersion.buyerId)
          ? currentVersion.buyerId
          : null;

        nextVersion = authz.currentVersion + 1;
        nextVersionId = randomUUID();
        nextProposalStatus = authz.status === 'DRAFT' ? 'DRAFT' : 'NEGOTIATING';
        createdRevision = true;

        await client.query(
          `INSERT INTO "proposal_version" (
             id, "proposalId", version, item, "budgetCents", requirements,
             "productUrl", "totalCents", currency, "allocationMode", "buyerId", "offerId", "createdBy"
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            nextVersionId,
            params.data.id,
            nextVersion,
            currentVersion.item,
            currentVersion.budgetCents,
            currentVersion.requirements,
            currentVersion.productUrl,
            totalCents,
            currentVersion.currency,
            nextAllocationMode,
            nextBuyerId,
            currentVersion.offerId,
            userId,
          ],
        );

        await client.query(
          `INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents")
           SELECT $1, r.pid, r.uid, r.amt
           FROM unnest($2::text[], $3::text[], $4::integer[]) AS r(pid, uid, amt)`,
          [
            nextVersionId,
            remaining.map(r => r.participantId),
            remaining.map(r => r.userId),
            remaining.map(r => equalShares ? equalShares.get(r.participantId)! : null),
          ],
        );

        await client.query(
          `UPDATE "proposal" SET "currentVersion" = $2, status = $3 WHERE id = $1`,
          [params.data.id, nextVersion, nextProposalStatus],
        );
      }

      await client.query(
        `UPDATE "transaction_participant"
         SET status = 'removed', "updatedAt" = clock_timestamp()
         WHERE id = $1`,
        [participant.id],
      );

      // 4-5. Canonical lock order: revoke unredeemed guest_invitation rows, then active guest_session rows.
      const revokedInvitations = await revokeUnredeemedGuestInvitations(client, participant.id, userId);
      const revokedSessions = await revokeActiveGuestSessions(
        client,
        participant.id,
        'guest_removed_by_organizer',
      );

      const { environment, isSimulated } = auditEnvironment(authz.mode);
      await recordAuditEvent(client, {
        proposalId: params.data.id,
        versionId: nextVersionId,
        actorId: userId,
        action: 'guest_removed',
        environment,
        isSimulated,
        details: JSON.stringify({
          attributedTo: 'organizer',
          organizerId: userId,
          participantId: participant.id,
          displayName: participant.displayName,
          previousStatus: participant.status,
          includedInCurrentVersion,
          createdRevision,
          previousVersion: authz.currentVersion,
          newVersion: nextVersion,
          previousProposalStatus: authz.status,
          nextProposalStatus,
          revokedInvitations,
          revokedSessions,
        }),
      });

      await client.query('COMMIT');
      return {
        participantId: participant.id,
        status: 'removed',
        createdRevision,
        version: nextVersion,
        proposalStatus: nextProposalStatus,
        revokedInvitations,
        revokedSessions,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}
