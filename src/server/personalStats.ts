import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { isDemoMerchantUrl } from '../shared/discovery.js';
import {
  aggregateGroupSpending,
  type SpendingItem,
} from '../shared/groupSpending.js';
import {
  personalStatsQuerySchema,
  resolveStatsDateRange,
  type CategorySpendingBreakdown,
  type GroupSpendingBreakdown,
  type MonthlySpendingTrend,
  type PersonalStatsResponse,
} from '../shared/personalStats.js';
import {
  derivePendingAndDisputedCents,
  type ReimbursementAttribution,
  type ReimbursementDirection,
  type ReimbursementEventType,
  type ReimbursementEventView,
  type ReimbursementMethod,
} from '../shared/settlement.js';
import type { Auth } from './auth.js';
import { mergeLegacySettlementEvents } from './reimbursement.js';

type ProposalStatsRow = {
  proposalId: string;
  versionId: string;
  status: string;
  proposalMode: 'sandbox' | 'pilot' | null;
  fundingVersionId: string | null;
  buyerId: string | null;
  ownShareCents: number | null;
  productUrl: string | null;
  provenanceKind: string | null;
  purchaseRecordId: string | null;
  purchaseMode: 'sandbox' | 'pilot' | null;
  finalTotalCents: number | null;
  day: string | null;
  groupId: string | null;
  groupName: string | null;
  isCurrentMember: boolean;
};

type ProposalParticipantRow = {
  versionId: string;
  participantId: string;
  userId: string | null;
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

type ReceiptStatsRow = {
  expenseId: string;
  version: number;
  payerId: string;
  totalCents: number;
  day: string;
  groupId: string | null;
  groupName: string | null;
  isCurrentMember: boolean;
  allocations: ReceiptAllocation[];
};

type ReceiptParticipantMapRow = {
  expenseId: string;
  userId: string;
  participantId: string;
};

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
    recipientSnapshotId: row.recipientSnapshotId,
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

function inDateRange(day: string, from: string | null, to: string | null): boolean {
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}

const EXCLUDED_SPENDING_STATUSES = new Set(['CANCELLED', 'REFUNDED', 'EXPIRED', 'FAILED']);
const PILOT_REIMBURSEMENT_STATUSES = new Set(['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED']);

export function registerPersonalStats(app: FastifyInstance, auth: Auth, pool: Pool) {
  app.get('/api/account/personal-stats', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });

    const parsed = personalStatsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid statistics filters' });
    }

    const userId = session.user.id;
    const mode = parsed.data.mode;
    const todayResult = await pool.query<{ today: string }>(
      `SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS today`,
    );
    const range = resolveStatsDateRange(parsed.data, todayResult.rows[0].today);

    const proposalRes = await pool.query<ProposalStatsRow>(
      `SELECT p.id AS "proposalId",
              v.id AS "versionId",
              p.status,
              p.mode AS "proposalMode",
              p."fundingVersionId",
              v."buyerId",
              pp."amountCents" AS "ownShareCents",
              v."productUrl",
              o."provenanceKind",
              r.id AS "purchaseRecordId",
              r.mode AS "purchaseMode",
              r."finalTotalCents",
              CASE WHEN r.id IS NOT NULL
                   THEN COALESCE(r."purchasedOn", (r."createdAt" AT TIME ZONE 'UTC')::date)::text
                   ELSE NULL END AS day,
              CASE WHEN m."groupId" IS NOT NULL THEN p."groupId" ELSE NULL END AS "groupId",
              CASE WHEN m."groupId" IS NOT NULL THEN g.name ELSE NULL END AS "groupName",
              (m."groupId" IS NOT NULL) AS "isCurrentMember"
       FROM "proposal" p
       JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       JOIN "proposal_participant" pp ON pp."versionId" = v.id AND pp."userId" = $1
       JOIN "group" g ON g.id = p."groupId"
       LEFT JOIN "membership" m ON m."groupId" = g.id AND m."userId" = $1
       LEFT JOIN "purchase_record" r ON r."proposalId" = p.id AND r."versionId" = v.id
       LEFT JOIN "product_offer" o ON o.id = v."offerId"`,
      [userId],
    );

    let personalSpendingCents = 0;
    let purchaseCount = 0;
    let receiptCount = 0;
    let buyerOrPayerCount = 0;
    let fullGroupValueCents = 0;
    let frontedTotalCents = 0;

    const monthlyMap = new Map<string, MonthlySpendingTrend>();
    const groupMap = new Map<string, GroupSpendingBreakdown>();
    // Collect each in-range spending item so the category breakdown is produced by the
    // shared aggregator (#140), keeping one source of truth for spending accumulation.
    const spendingItems: SpendingItem[] = [];

    const youOwe = {
      confirmedRemainingCents: 0,
      selfReportedPendingCents: 0,
      disputedCents: 0,
      pendingCommitmentsCents: 0,
    };
    const owedToYou = {
      confirmedRemainingCents: 0,
      selfReportedPendingCents: 0,
      disputedCents: 0,
    };

    function recordSpendingItem(input: {
      day: string;
      groupId: string | null;
      groupName: string | null;
      isCurrentMember: boolean;
      ownShareCents: number;
      fullTotalCents: number;
      isBuyerOrPayer: boolean;
      kind: 'purchase' | 'receipt';
    }) {
      if (!inDateRange(input.day, range.from, range.to)) return;
      personalSpendingCents += input.ownShareCents;
      if (input.kind === 'purchase') purchaseCount += 1;
      else receiptCount += 1;
      fullGroupValueCents += input.fullTotalCents;
      // Personal category spending is own-share based, so the shared aggregator receives the
      // viewer's own share as the item total. Category metadata is not yet modeled here, so
      // every item is Uncategorized (passed as null).
      spendingItems.push({ kind: input.kind, day: input.day, fullTotalCents: input.ownShareCents, ownShareCents: input.ownShareCents, category: null });
      if (input.isBuyerOrPayer) {
        buyerOrPayerCount += 1;
        frontedTotalCents += Math.max(0, input.fullTotalCents - input.ownShareCents);
      }

      const month = input.day.slice(0, 7);
      const existingMonth = monthlyMap.get(month);
      if (existingMonth) {
        existingMonth.spendingCents += input.ownShareCents;
        existingMonth.count += 1;
      } else {
        monthlyMap.set(month, { month, spendingCents: input.ownShareCents, count: 1 });
      }

      const groupKey = input.isCurrentMember && input.groupId ? `g:${input.groupId}` : 'former';
      const existingGroup = groupMap.get(groupKey);
      if (existingGroup) {
        existingGroup.spendingCents += input.ownShareCents;
        existingGroup.count += 1;
      } else {
        groupMap.set(groupKey, {
          groupId: input.isCurrentMember ? input.groupId : null,
          groupName: input.isCurrentMember && input.groupName ? input.groupName : 'Former group',
          spendingCents: input.ownShareCents,
          count: 1,
        });
      }
    }

    const pilotReimbursementProposals: ProposalStatsRow[] = [];
    const sandboxUnsettledProposals: ProposalStatsRow[] = [];

    for (const row of proposalRes.rows) {
      const ownShareCents = Math.max(0, Number(row.ownShareCents ?? 0));
      const hasPurchase = row.purchaseRecordId !== null && row.purchaseMode !== null && row.day !== null;
      const excluded = EXCLUDED_SPENDING_STATUSES.has(row.status);
      const isSandboxLifecycle =
        row.purchaseMode === 'sandbox'
        || row.proposalMode === 'sandbox'
        || row.fundingVersionId === row.versionId
        || row.status === 'AWAITING_FUNDING'
        || row.status === 'READY_FOR_CHECKOUT';

      if (hasPurchase && !excluded) {
        const isDemo = isDemoMerchantUrl(row.productUrl, row.provenanceKind);
        const matchesMode = mode === 'sandbox'
          ? row.purchaseMode === 'sandbox'
          : row.purchaseMode === 'pilot' && !isDemo;
        if (matchesMode) {
          recordSpendingItem({
            day: row.day!,
            groupId: row.groupId,
            groupName: row.groupName,
            isCurrentMember: row.isCurrentMember,
            ownShareCents,
            fullTotalCents: Math.max(0, Number(row.finalTotalCents ?? 0)),
            isBuyerOrPayer: row.buyerId === userId,
            kind: 'purchase',
          });
        }
        if (mode === 'reported' && row.purchaseMode === 'pilot' && !isDemo && PILOT_REIMBURSEMENT_STATUSES.has(row.status)) {
          pilotReimbursementProposals.push(row);
        } else if (mode === 'sandbox' && row.purchaseMode === 'sandbox' && row.status === 'PURCHASE_RECORDED') {
          sandboxUnsettledProposals.push(row);
        }
        continue;
      }

      if (hasPurchase || excluded || row.status === 'REFUND_PENDING') continue;

      if (mode === 'sandbox') {
        if (isSandboxLifecycle && (row.status === 'AWAITING_FUNDING' || row.status === 'READY_FOR_CHECKOUT' || row.status === 'APPROVED')) {
          youOwe.pendingCommitmentsCents += ownShareCents;
        }
      } else {
        const isDemo = isDemoMerchantUrl(row.productUrl, row.provenanceKind);
        if (!isSandboxLifecycle && !isDemo && (row.status === 'APPROVED' || row.status === 'CHECKOUT_OPENED')) {
          youOwe.pendingCommitmentsCents += ownShareCents;
        }
      }
    }

    const proposalVersionsNeedingParticipants = [
      ...pilotReimbursementProposals.map(r => r.versionId),
      ...sandboxUnsettledProposals.map(r => r.versionId),
    ];

    if (proposalVersionsNeedingParticipants.length > 0) {
      const participantsRes = await pool.query<ProposalParticipantRow>(
        `SELECT pp."versionId", pp."participantId", pp."userId", pp."amountCents"
         FROM "proposal_participant" pp
         WHERE pp."versionId" = ANY($1::text[])
         ORDER BY pp."versionId", pp."participantId" COLLATE "C"`,
        [proposalVersionsNeedingParticipants],
      );
      const participantsByVersion = new Map<string, ProposalParticipantRow[]>();
      for (const p of participantsRes.rows) {
        const list = participantsByVersion.get(p.versionId) ?? [];
        list.push(p);
        participantsByVersion.set(p.versionId, list);
      }

      if (pilotReimbursementProposals.length > 0) {
        const pilotVersionIds = pilotReimbursementProposals.map(r => r.versionId);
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
                    "settlementId", "recipientSnapshotId", "payerParticipantId", "recipientUserId",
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

        for (const prop of pilotReimbursementProposals) {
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
          const eventsByPayer = new Map<string, ReimbursementEventView[]>();
          for (const ev of mergedEvents) {
            const list = eventsByPayer.get(ev.payerParticipantId) ?? [];
            list.push(ev);
            eventsByPayer.set(ev.payerParticipantId, list);
          }

          for (const p of participants) {
            if (prop.buyerId && p.userId === prop.buyerId) continue;
            const owedCents = Math.max(0, Number(p.amountCents ?? 0));
            const breakdown = derivePendingAndDisputedCents(owedCents, eventsByPayer.get(p.participantId) ?? []);
            if (prop.buyerId === userId) {
              owedToYou.confirmedRemainingCents += breakdown.confirmedRemainingCents;
              owedToYou.selfReportedPendingCents += breakdown.selfReportedPendingCents;
              owedToYou.disputedCents += breakdown.disputedCents;
            } else if (p.userId === userId) {
              youOwe.confirmedRemainingCents += breakdown.confirmedRemainingCents;
              youOwe.selfReportedPendingCents += breakdown.selfReportedPendingCents;
              youOwe.disputedCents += breakdown.disputedCents;
            }
          }
        }
      }

      for (const prop of sandboxUnsettledProposals) {
        const participants = participantsByVersion.get(prop.versionId) ?? [];
        for (const p of participants) {
          if (prop.buyerId && p.userId === prop.buyerId) continue;
          const owedCents = Math.max(0, Number(p.amountCents ?? 0));
          if (prop.buyerId === userId) owedToYou.confirmedRemainingCents += owedCents;
          else if (p.userId === userId) youOwe.confirmedRemainingCents += owedCents;
        }
      }
    }

    // Finalized receipt expenses exist only in real-world reported mode.
    if (mode === 'reported') {
      const receiptsRes = await pool.query<ReceiptStatsRow>(
        `SELECT e.id AS "expenseId",
                r.version,
                r."payerId",
                r."totalCents",
                r."purchasedOn"::text AS day,
                CASE WHEN m."groupId" IS NOT NULL THEN e."groupId" ELSE NULL END AS "groupId",
                CASE WHEN m."groupId" IS NOT NULL THEN g.name ELSE NULL END AS "groupName",
                (m."groupId" IS NOT NULL) AS "isCurrentMember",
                s.allocations
         FROM "receipt_expense" e
         JOIN LATERAL (
           SELECT rr.* FROM "receipt_revision" rr
           WHERE rr."expenseId" = e.id
           ORDER BY rr.version DESC
           LIMIT 1
         ) r ON true
         JOIN "receipt_split" s ON s."expenseId" = r."expenseId" AND s.version = r.version
         JOIN "group" g ON g.id = e."groupId"
         LEFT JOIN "membership" m ON m."groupId" = g.id AND m."userId" = $1
         WHERE e."cancelledAt" IS NULL
           AND $1 = ANY(r."participantIds")
           AND NOT EXISTS (
             SELECT 1 FROM unnest(r."participantIds") person(id)
             LEFT JOIN "receipt_split_confirmation" c
               ON c."expenseId" = r."expenseId" AND c.version = r.version AND c."userId" = person.id
             WHERE c."userId" IS NULL OR (person.id = r."payerId" AND NOT c."acceptedPayerRole")
           )`,
        [userId],
      );

      if (receiptsRes.rows.length > 0) {
        const expenseIds = receiptsRes.rows.map(r => r.expenseId);
        const [tpRes, rcptEventRes] = await Promise.all([
          pool.query<ReceiptParticipantMapRow>(
            `SELECT "subjectId" AS "expenseId", "userId", id AS "participantId"
             FROM "transaction_participant"
             WHERE "subjectType" = 'receipt' AND "subjectId" = ANY($1::text[]) AND "userId" IS NOT NULL`,
            [expenseIds],
          ),
          pool.query<SettlementEventRow>(
            `SELECT id, seq, "subjectType", "subjectId", "proposalId", "versionId", "receiptVersion",
                    "settlementId", "recipientSnapshotId", "payerParticipantId", "recipientUserId",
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
          tpByExpenseUser.set(`${tp.expenseId}:${tp.userId}`, tp.participantId);
        }
        const eventsByReceiptVersionPayer = new Map<string, ReimbursementEventView[]>();
        for (const ev of rcptEventRes.rows) {
          if (ev.receiptVersion === null) continue;
          const key = `${ev.subjectId}:${ev.receiptVersion}:${ev.payerParticipantId}`;
          const list = eventsByReceiptVersionPayer.get(key) ?? [];
          list.push(mapEvent(ev));
          eventsByReceiptVersionPayer.set(key, list);
        }

        for (const receipt of receiptsRes.rows) {
          const allocations = Array.isArray(receipt.allocations) ? receipt.allocations : [];
          const ownAllocation = allocations.find(a => a.userId === userId);
          const ownShareCents = Math.max(0, Number(ownAllocation?.totalCents ?? 0));

          recordSpendingItem({
            day: receipt.day,
            groupId: receipt.groupId,
            groupName: receipt.groupName,
            isCurrentMember: receipt.isCurrentMember,
            ownShareCents,
            fullTotalCents: Math.max(0, Number(receipt.totalCents)),
            isBuyerOrPayer: receipt.payerId === userId,
            kind: 'receipt',
          });

          for (const alloc of allocations) {
            if (alloc.userId === receipt.payerId) continue;
            const owedCents = Math.max(0, Number(alloc.totalCents ?? 0));
            if (owedCents <= 0) continue;
            const pid = tpByExpenseUser.get(`${receipt.expenseId}:${alloc.userId}`);
            const evs = pid ? (eventsByReceiptVersionPayer.get(`${receipt.expenseId}:${receipt.version}:${pid}`) ?? []) : [];
            const breakdown = derivePendingAndDisputedCents(owedCents, evs);
            if (receipt.payerId === userId) {
              owedToYou.confirmedRemainingCents += breakdown.confirmedRemainingCents;
              owedToYou.selfReportedPendingCents += breakdown.selfReportedPendingCents;
              owedToYou.disputedCents += breakdown.disputedCents;
            } else if (alloc.userId === userId) {
              youOwe.confirmedRemainingCents += breakdown.confirmedRemainingCents;
              youOwe.selfReportedPendingCents += breakdown.selfReportedPendingCents;
              youOwe.disputedCents += breakdown.disputedCents;
            }
          }
        }
      }
    }

    const totalCount = purchaseCount + receiptCount;
    const monthlyTrends = [...monthlyMap.values()].sort((a, b) => a.month.localeCompare(b.month));
    const byGroup = [...groupMap.values()].sort((a, b) =>
      b.spendingCents - a.spendingCents || a.groupName.localeCompare(b.groupName),
    );
    const byCategory: CategorySpendingBreakdown[] =
      aggregateGroupSpending(spendingItems, { from: range.from, to: range.to }).byCategory;

    const response: PersonalStatsResponse = {
      mode,
      period: range.period,
      range: { from: range.from, to: range.to },
      currency: 'USD',
      bankVerified: false,
      isSimulated: mode === 'sandbox',
      label: mode === 'sandbox'
        ? 'Simulated sandbox — no real funds or purchases'
        : 'User-reported, not bank-verified',
      personalSpendingCents,
      purchaseCount,
      receiptCount,
      averageContributionCents: totalCount === 0 ? null : Math.round(personalSpendingCents / totalCount),
      buyerOrPayerCount,
      fullGroupValueCents,
      frontedTotalCents,
      monthlyTrends,
      byGroup,
      byCategory,
      reimbursements: { youOwe, owedToYou },
    };

    return response;
  });
}
