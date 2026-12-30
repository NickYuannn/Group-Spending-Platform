import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { idParamsSchema } from '../shared/contracts.js';
import { isDemoMerchantUrl } from '../shared/discovery.js';
import {
  deriveGroupNetBalances,
  netBalancesQuerySchema,
  type MinimalNetBalanceEvent,
  type NetBalanceMemberInfo,
  type NetBalanceObligationInput,
  type NetBalancePendingCommitmentInput,
  type NetBalancesResponse,
} from '../shared/netBalances.js';
import type {
  ReimbursementAttribution,
  ReimbursementDirection,
  ReimbursementEventType,
  ReimbursementEventView,
  ReimbursementMethod,
} from '../shared/settlement.js';
import type { Auth } from './auth.js';
import { mergeLegacySettlementEvents } from './reimbursement.js';

type GroupRow = {
  id: string;
  name: string;
  archivedAt: Date | string | null;
};

type MemberRow = {
  userId: string;
  displayName: string;
};

type ProposalRow = {
  proposalId: string;
  versionId: string;
  version: number;
  status: string;
  proposalMode: 'sandbox' | 'pilot' | null;
  fundingVersionId: string | null;
  item: string;
  buyerId: string | null;
  totalCents: number | null;
  productUrl: string | null;
  provenanceKind: string | null;
  purchaseRecordId: string | null;
  purchaseMode: 'sandbox' | 'pilot' | null;
  day: string | null;
};

type ProposalParticipantRow = {
  versionId: string;
  participantId: string;
  userId: string | null;
  displayName: string;
  kind: 'registered' | 'guest';
  amountCents: number | null;
};

type LegacySettlementRow = {
  id: string;
  proposalId: string;
  versionId: string;
  mode: 'sandbox' | 'pilot';
  status: 'settled' | 'self_reported_unverified';
  recipientId: string;
  payerId: string | null;
  payerParticipantId: string | null;
  amountCents: number;
  createdBy: string | null;
  createdByParticipantId: string | null;
  createdAt: Date | string;
};

type SettlementEventRow = {
  id: string;
  seq: string | number;
  subjectType: 'proposal' | 'receipt';
  subjectId: string;
  proposalId: string | null;
  versionId: string | null;
  receiptVersion: number | null;
  settlementId: string | null;
  recipientSnapshotId: string | null;
  payerParticipantId: string;
  recipientUserId: string;
  eventType: ReimbursementEventType;
  attribution: ReimbursementAttribution;
  direction: ReimbursementDirection;
  amountCents: number;
  method: ReimbursementMethod | null;
  occurredAt: Date | string | null;
  actorUserId: string | null;
  actorParticipantId: string | null;
  createdAt: Date | string;
};

type ReceiptAllocation = { userId: string; totalCents: number };

type ReceiptRow = {
  expenseId: string;
  version: number;
  merchant: string;
  currency: string;
  payerId: string;
  day: string;
  allocations: ReceiptAllocation[];
};

type ReceiptParticipantRow = {
  expenseId: string;
  participantId: string;
  userId: string | null;
  displayName: string;
};

const EXCLUDED_PROPOSAL_STATUSES = new Set(['CANCELLED', 'REFUNDED', 'EXPIRED', 'FAILED']);
const PILOT_REIMBURSEMENT_STATUSES = new Set(['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED']);

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapEvent(row: SettlementEventRow): ReimbursementEventView {
  return {
    id: row.id,
    seq: Number(row.seq),
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    proposalId: row.proposalId,
    versionId: row.versionId,
    settlementId: row.settlementId,
    recipientSnapshotId: null,
    payerParticipantId: row.payerParticipantId,
    recipientUserId: row.recipientUserId,
    eventType: row.eventType,
    attribution: row.attribution,
    direction: row.direction,
    amountCents: Number(row.amountCents),
    currency: 'USD',
    mode: 'pilot',
    isSimulated: false,
    bankVerified: false,
    method: row.method,
    reference: null,
    note: null,
    occurredAt: toIso(row.occurredAt),
    actorUserId: row.actorUserId,
    actorParticipantId: row.actorParticipantId,
    createdAt: toIso(row.createdAt)!,
    isLegacyBackfill: false,
  };
}

function toMinimalEvent(ev: ReimbursementEventView): MinimalNetBalanceEvent {
  return {
    seq: ev.seq,
    eventType: ev.eventType,
    direction: ev.direction,
    amountCents: ev.amountCents,
    note: null,
    createdAt: ev.createdAt,
  };
}

export function registerNetBalances(app: FastifyInstance, auth: Auth, pool: Pool) {
  app.get('/api/groups/:id/net-balances', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });

    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid group ID' });

    const query = netBalancesQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid net balance query' });

    const groupId = params.data.id;
    const mode = query.data.mode;

    // Anti-enumeration: non-members and missing groups both return 404.
    // Archived groups remain readable by existing authorized members.
    const groupRes = await pool.query<GroupRow>(
      `SELECT g.id, g.name, g."archivedAt"
       FROM "group" g
       JOIN "membership" m ON m."groupId" = g.id AND m."userId" = $2
       WHERE g.id = $1`,
      [groupId, session.user.id],
    );
    if (groupRes.rowCount !== 1) {
      return reply.code(404).send({ error: 'Group not found' });
    }
    const group = groupRes.rows[0];

    const memberRes = await pool.query<MemberRow>(
      `SELECT u.id AS "userId", u.name AS "displayName"
       FROM "membership" m
       JOIN "user" u ON u.id = m."userId"
       WHERE m."groupId" = $1
       ORDER BY u.name, u.id`,
      [groupId],
    );
    const memberInfoMap = new Map<string, NetBalanceMemberInfo>();
    for (const row of memberRes.rows) {
      memberInfoMap.set(row.userId, { userId: row.userId, displayName: row.displayName });
    }

    const proposalRes = await pool.query<ProposalRow>(
      `SELECT p.id AS "proposalId",
              v.id AS "versionId",
              v.version,
              p.status,
              p.mode AS "proposalMode",
              p."fundingVersionId",
              v.item,
              v."buyerId",
              v."totalCents",
              v."productUrl",
              o."provenanceKind",
              r.id AS "purchaseRecordId",
              r.mode AS "purchaseMode",
              COALESCE(r."purchasedOn", (r."createdAt" AT TIME ZONE 'UTC')::date)::text AS day
       FROM "proposal" p
       JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       LEFT JOIN "purchase_record" r ON r."proposalId" = p.id AND r."versionId" = v.id
       LEFT JOIN "product_offer" o ON o.id = v."offerId"
       WHERE p."groupId" = $1`,
      [groupId],
    );

    const eligiblePilotProposals: ProposalRow[] = [];
    const eligibleSandboxProposals: ProposalRow[] = [];
    const pendingCommitments: NetBalancePendingCommitmentInput[] = [];

    for (const row of proposalRes.rows) {
      if (EXCLUDED_PROPOSAL_STATUSES.has(row.status)) continue;
      const isDemo = isDemoMerchantUrl(row.productUrl, row.provenanceKind);
      const hasPurchase = row.purchaseRecordId !== null && row.purchaseMode !== null && row.day !== null;
      const isSandboxLifecycle =
        row.purchaseMode === 'sandbox'
        || row.proposalMode === 'sandbox'
        || row.fundingVersionId === row.versionId
        || row.status === 'AWAITING_FUNDING'
        || row.status === 'READY_FOR_CHECKOUT';

      if (hasPurchase) {
        if (mode === 'reported' && row.purchaseMode === 'pilot' && !isDemo && PILOT_REIMBURSEMENT_STATUSES.has(row.status)) {
          eligiblePilotProposals.push(row);
        } else if (mode === 'sandbox' && row.purchaseMode === 'sandbox' && row.status === 'PURCHASE_RECORDED') {
          eligibleSandboxProposals.push(row);
        }
        continue;
      }

      if (row.status === 'REFUND_PENDING') continue;
      const amountCents = Number(row.totalCents ?? 0);
      if (mode === 'sandbox') {
        if (isSandboxLifecycle && ['AWAITING_FUNDING', 'READY_FOR_CHECKOUT', 'APPROVED'].includes(row.status)) {
          pendingCommitments.push({
            kind: 'purchase',
            id: row.proposalId,
            groupId,
            currency: 'USD',
            mode: 'sandbox',
            isDemo: false,
            amountCents,
          });
        }
      } else if (!isSandboxLifecycle && !isDemo && ['APPROVED', 'CHECKOUT_OPENED'].includes(row.status)) {
        pendingCommitments.push({
          kind: 'purchase',
          id: row.proposalId,
          groupId,
          currency: 'USD',
          mode: 'reported',
          isDemo,
          amountCents,
        });
      }
    }

    const obligations: NetBalanceObligationInput[] = [];

    const versionIds = [
      ...eligiblePilotProposals.map(r => r.versionId),
      ...eligibleSandboxProposals.map(r => r.versionId),
    ];

    if (versionIds.length > 0) {
      // Strictly read pp."userId" (NOT tp."userId") to preserve guestConversion.ts privacy invariant.
      const participantsRes = await pool.query<ProposalParticipantRow>(
        `SELECT pp."versionId",
                pp."participantId",
                pp."userId",
                tp."displayName",
                tp.kind,
                pp."amountCents"
         FROM "proposal_participant" pp
         JOIN "transaction_participant" tp ON tp.id = pp."participantId"
         WHERE pp."versionId" = ANY($1::text[])
         ORDER BY pp."versionId", pp."participantId" COLLATE "C"`,
        [versionIds],
      );
      const participantsByVersion = new Map<string, ProposalParticipantRow[]>();
      for (const p of participantsRes.rows) {
        const list = participantsByVersion.get(p.versionId) ?? [];
        list.push({ ...p, amountCents: p.amountCents === null ? null : Number(p.amountCents) });
        participantsByVersion.set(p.versionId, list);
        if (p.userId && p.kind === 'registered' && !memberInfoMap.has(p.userId)) {
          memberInfoMap.set(p.userId, { userId: p.userId, displayName: p.displayName });
        }
      }

      if (eligiblePilotProposals.length > 0) {
        const pilotVersionIds = eligiblePilotProposals.map(r => r.versionId);
        const [legacyRes, eventRes] = await Promise.all([
          pool.query<LegacySettlementRow>(
            `SELECT id, "proposalId", "versionId", mode, status, "recipientId", "payerId",
                    "payerParticipantId", "amountCents", "createdBy",
                    "createdByParticipantId", "createdAt"
             FROM "settlement"
             WHERE "versionId" = ANY($1::text[]) AND mode = 'pilot'
             ORDER BY seq ASC`,
            [pilotVersionIds],
          ),
          pool.query<SettlementEventRow>(
            `SELECT id, seq, "subjectType", "subjectId", "proposalId", "versionId", "receiptVersion",
                    "settlementId", NULL::text AS "recipientSnapshotId", "payerParticipantId", "recipientUserId",
                    "eventType", attribution, direction, "amountCents", method,
                    "occurredAt", "actorUserId", "actorParticipantId", "createdAt"
             FROM "settlement_event"
             WHERE "subjectType" = 'proposal' AND "versionId" = ANY($1::text[])
             ORDER BY seq ASC`,
            [pilotVersionIds],
          ),
        ]);

        const legacyByVersion = new Map<string, LegacySettlementRow[]>();
        for (const s of legacyRes.rows) {
          const list = legacyByVersion.get(s.versionId) ?? [];
          list.push(s);
          legacyByVersion.set(s.versionId, list);
        }
        const eventsByVersion = new Map<string, ReimbursementEventView[]>();
        for (const e of eventRes.rows) {
          if (!e.versionId) continue;
          const list = eventsByVersion.get(e.versionId) ?? [];
          list.push(mapEvent(e));
          eventsByVersion.set(e.versionId, list);
        }

        for (const prop of eligiblePilotProposals) {
          if (!prop.buyerId) continue;
          const participants = participantsByVersion.get(prop.versionId) ?? [];
          const legacy = (legacyByVersion.get(prop.versionId) ?? []).map(s => ({
            ...s,
            reference: null,
            amountCents: Number(s.amountCents),
            createdAt: toIso(s.createdAt)!,
          }));
          const mergedEvents = mergeLegacySettlementEvents(
            prop.proposalId,
            prop.versionId,
            eventsByVersion.get(prop.versionId) ?? [],
            legacy,
            participants,
          );
          const eventsByPayer = new Map<string, MinimalNetBalanceEvent[]>();
          for (const ev of mergedEvents) {
            const list = eventsByPayer.get(ev.payerParticipantId) ?? [];
            list.push(toMinimalEvent(ev));
            eventsByPayer.set(ev.payerParticipantId, list);
          }

          for (const p of participants) {
            if (p.userId === prop.buyerId) continue;
            const owedCents = Math.max(0, Number(p.amountCents ?? 0));
            if (owedCents <= 0) continue;
            const isGuest = p.kind === 'guest' || p.userId === null;
            obligations.push({
              kind: 'purchase',
              id: prop.proposalId,
              groupId,
              currency: 'USD',
              mode: 'reported',
              isDemo: false,
              isGuest,
              title: prop.item,
              date: prop.day!,
              version: Number(prop.version),
              fromUserId: isGuest ? null : p.userId,
              toUserId: prop.buyerId,
              owedCents,
              events: eventsByPayer.get(p.participantId) ?? [],
            });
          }
        }
      }

      for (const prop of eligibleSandboxProposals) {
        if (!prop.buyerId) continue;
        const participants = participantsByVersion.get(prop.versionId) ?? [];
        for (const p of participants) {
          if (p.userId === prop.buyerId) continue;
          const owedCents = Math.max(0, Number(p.amountCents ?? 0));
          if (owedCents <= 0) continue;
          const isGuest = p.kind === 'guest' || p.userId === null;
          obligations.push({
            kind: 'purchase',
            id: prop.proposalId,
            groupId,
            currency: 'USD',
            mode: 'sandbox',
            isDemo: false,
            isGuest,
            title: prop.item,
            date: prop.day!,
            version: Number(prop.version),
            fromUserId: isGuest ? null : p.userId,
            toUserId: prop.buyerId,
            owedCents,
            events: [],
            sandboxSettled: false,
          });
        }
      }
    }

    // Finalized receipt expenses exist only in real-world reported mode.
    // Never query recurring_template directly; locked recurring instances are ordinary receipt_expense rows.
    if (mode === 'reported') {
      const receiptsRes = await pool.query<ReceiptRow>(
        `SELECT e.id AS "expenseId",
                r.version,
                r.merchant,
                r.currency,
                r."payerId",
                r."purchasedOn"::text AS day,
                s.allocations
         FROM "receipt_expense" e
         JOIN LATERAL (
           SELECT rr.* FROM "receipt_revision" rr
           WHERE rr."expenseId" = e.id
           ORDER BY rr.version DESC
           LIMIT 1
         ) r ON true
         JOIN "receipt_split" s ON s."expenseId" = r."expenseId" AND s.version = r.version
         WHERE e."groupId" = $1
           AND e."cancelledAt" IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM unnest(r."participantIds") person(id)
             LEFT JOIN "receipt_split_confirmation" c
               ON c."expenseId" = r."expenseId" AND c.version = r.version AND c."userId" = person.id
             WHERE c."userId" IS NULL OR (person.id = r."payerId" AND NOT c."acceptedPayerRole")
           )`,
        [groupId],
      );

      if (receiptsRes.rows.length > 0) {
        const expenseIds = receiptsRes.rows.map(r => r.expenseId);
        const [tpRes, rcptEventRes] = await Promise.all([
          pool.query<ReceiptParticipantRow>(
            `SELECT "subjectId" AS "expenseId", id AS "participantId", "userId", "displayName"
             FROM "transaction_participant"
             WHERE "subjectType" = 'receipt' AND "subjectId" = ANY($1::text[]) AND "userId" IS NOT NULL`,
            [expenseIds],
          ),
          pool.query<SettlementEventRow>(
            `SELECT id, seq, "subjectType", "subjectId", "proposalId", "versionId", "receiptVersion",
                    "settlementId", NULL::text AS "recipientSnapshotId", "payerParticipantId", "recipientUserId",
                    "eventType", attribution, direction, "amountCents", method,
                    "occurredAt", "actorUserId", "actorParticipantId", "createdAt"
             FROM "settlement_event"
             WHERE "subjectType" = 'receipt' AND "subjectId" = ANY($1::text[])
             ORDER BY seq ASC`,
            [expenseIds],
          ),
        ]);

        const tpByExpenseUser = new Map<string, string>();
        for (const tp of tpRes.rows) {
          if (tp.userId) {
            tpByExpenseUser.set(`${tp.expenseId}:${tp.userId}`, tp.participantId);
            if (!memberInfoMap.has(tp.userId)) {
              memberInfoMap.set(tp.userId, { userId: tp.userId, displayName: tp.displayName });
            }
          }
        }
        const eventsByReceiptVersionPayer = new Map<string, MinimalNetBalanceEvent[]>();
        for (const ev of rcptEventRes.rows) {
          if (ev.receiptVersion === null) continue;
          const key = `${ev.subjectId}:${ev.receiptVersion}:${ev.payerParticipantId}`;
          const list = eventsByReceiptVersionPayer.get(key) ?? [];
          list.push(toMinimalEvent(mapEvent(ev)));
          eventsByReceiptVersionPayer.set(key, list);
        }

        for (const receipt of receiptsRes.rows) {
          const allocations = Array.isArray(receipt.allocations) ? receipt.allocations : [];
          for (const alloc of allocations) {
            if (alloc.userId === receipt.payerId) continue;
            const owedCents = Math.max(0, Number(alloc.totalCents ?? 0));
            if (owedCents <= 0) continue;
            const pid = tpByExpenseUser.get(`${receipt.expenseId}:${alloc.userId}`);
            const evs = pid
              ? (eventsByReceiptVersionPayer.get(`${receipt.expenseId}:${receipt.version}:${pid}`) ?? [])
              : [];
            obligations.push({
              kind: 'receipt',
              id: receipt.expenseId,
              groupId,
              currency: receipt.currency,
              mode: 'reported',
              isDemo: false,
              isGuest: !alloc.userId,
              title: receipt.merchant,
              date: receipt.day,
              version: Number(receipt.version),
              fromUserId: alloc.userId || null,
              toUserId: receipt.payerId,
              owedCents,
              events: evs,
            });
          }
        }
      }
    }

    const derived = deriveGroupNetBalances({
      groupId,
      mode,
      members: [...memberInfoMap.values()],
      obligations,
      pendingCommitments,
    });

    const response: NetBalancesResponse = {
      ...derived,
      groupName: group.name,
      archivedAt: toIso(group.archivedAt),
    };

    return response;
  });
}
