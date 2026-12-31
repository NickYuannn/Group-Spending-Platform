import { z } from 'zod';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { idParamsSchema } from '../shared/contracts.js';
import { isDemoMerchantUrl } from '../shared/discovery.js';
import {
  aggregateGroupSpending,
  groupSpendingQuerySchema,
  type GroupSpendingMode,
  type SpendingItem,
} from '../shared/groupSpending.js';
import {
  deriveMemberBalance,
  memberBalanceQuerySchema,
  type BilateralObligation,
} from '../shared/memberBalance.js';
import { resolveStatsDateRange } from '../shared/personalStats.js';
import type {
  MinimalReimbursementEvent,
  ReimbursementEventType,
  ReimbursementDirection,
} from '../shared/settlement.js';
import type { Auth } from './auth.js';
import { mergeLegacySettlementEvents } from './reimbursement.js';

// Spending eligibility shared with #83/#113: cancelled/refunded/expired/failed proposals never
// count as actual spending; only reported pilot purchases in those statuses carry settlement flow.
const EXCLUDED_SPENDING_STATUSES = new Set(['CANCELLED', 'REFUNDED', 'EXPIRED', 'FAILED']);
const PILOT_REIMBURSEMENT_STATUSES = new Set(['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED']);
const PENDING_REPORTED_STATUSES = new Set(['APPROVED', 'CHECKOUT_OPENED']);
const PENDING_SANDBOX_STATUSES = new Set(['AWAITING_FUNDING', 'READY_FOR_CHECKOUT', 'APPROVED']);

type GroupRow = { id: string; name: string; archivedAt: Date | string | null };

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
  finalTotalCents: number | null;
  productUrl: string | null;
  provenanceKind: string | null;
  purchaseRecordId: string | null;
  purchaseMode: 'sandbox' | 'pilot' | null;
  day: string | null;
};

type ParticipantRow = {
  versionId: string;
  participantId: string;
  userId: string | null;
  kind: 'registered' | 'guest';
  amountCents: number | null;
};

type SettlementEventRow = {
  id: string;
  seq: string | number;
  versionId: string | null;
  subjectId: string;
  receiptVersion: number | null;
  payerParticipantId: string;
  eventType: ReimbursementEventType;
  direction: ReimbursementDirection;
  amountCents: number;
  occurredAt: Date | string | null;
  createdAt: Date | string;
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

type ReceiptRow = {
  expenseId: string;
  version: number;
  merchant: string;
  payerId: string;
  totalCents: number;
  day: string;
  allocations: { userId: string; totalCents: number }[];
};

type ReceiptParticipantRow = { expenseId: string; participantId: string; userId: string | null };

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toMinimalEvent(row: SettlementEventRow): MinimalReimbursementEvent {
  return {
    eventType: row.eventType,
    direction: row.direction,
    amountCents: Number(row.amountCents),
    note: null,
    createdAt: toIso(row.createdAt)!,
  };
}

export function registerGroupStats(app: FastifyInstance, auth: Auth, pool: Pool) {
  // Shared authorization: 401 unauthenticated, 404 for non-members and missing groups
  // (anti-enumeration), archived groups remain readable by existing members.
  async function authorizeGroup(userId: string, groupId: string) {
    const res = await pool.query<GroupRow>(
      `SELECT g.id, g.name, g."archivedAt"
       FROM "group" g
       JOIN "membership" m ON m."groupId" = g.id AND m."userId" = $2
       WHERE g.id = $1`,
      [groupId, userId],
    );
    return res.rowCount === 1 ? res.rows[0] : null;
  }

  // Load every proposal/receipt obligation in a group with its reimbursement events, in the given
  // mode, using the same eligibility as #113. Returns bilateral obligations between registered
  // members only (guests excluded from registered balances).
  async function loadGroupObligations(groupId: string, mode: GroupSpendingMode): Promise<BilateralObligation[]> {
    const obligations: BilateralObligation[] = [];

    const proposalRes = await pool.query<ProposalRow>(
      `SELECT p.id AS "proposalId", v.id AS "versionId", v.version, p.status,
              p.mode AS "proposalMode", p."fundingVersionId", v.item, v."buyerId",
              v."totalCents", r."finalTotalCents", v."productUrl", o."provenanceKind",
              r.id AS "purchaseRecordId", r.mode AS "purchaseMode",
              COALESCE(r."purchasedOn", (r."createdAt" AT TIME ZONE 'UTC')::date)::text AS day
       FROM "proposal" p
       JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       LEFT JOIN "purchase_record" r ON r."proposalId" = p.id AND r."versionId" = v.id
       LEFT JOIN "product_offer" o ON o.id = v."offerId"
       WHERE p."groupId" = $1`,
      [groupId],
    );

    const eligiblePilot: ProposalRow[] = [];
    const eligibleSandbox: ProposalRow[] = [];
    for (const row of proposalRes.rows) {
      if (EXCLUDED_SPENDING_STATUSES.has(row.status)) continue;
      const hasPurchase = row.purchaseRecordId !== null && row.purchaseMode !== null && row.day !== null;
      if (!hasPurchase) continue;
      const isDemo = isDemoMerchantUrl(row.productUrl, row.provenanceKind);
      if (mode === 'reported' && row.purchaseMode === 'pilot' && !isDemo && PILOT_REIMBURSEMENT_STATUSES.has(row.status)) {
        eligiblePilot.push(row);
      } else if (mode === 'sandbox' && row.purchaseMode === 'sandbox' && row.status === 'PURCHASE_RECORDED') {
        eligibleSandbox.push(row);
      }
    }

    const versionIds = [...eligiblePilot, ...eligibleSandbox].map(r => r.versionId);
    if (versionIds.length > 0) {
      const participantsRes = await pool.query<ParticipantRow>(
        `SELECT pp."versionId", pp."participantId", pp."userId", tp.kind, pp."amountCents"
         FROM "proposal_participant" pp
         JOIN "transaction_participant" tp ON tp.id = pp."participantId"
         WHERE pp."versionId" = ANY($1::text[])`,
        [versionIds],
      );
      const byVersion = new Map<string, ParticipantRow[]>();
      for (const p of participantsRes.rows) {
        const list = byVersion.get(p.versionId) ?? [];
        list.push(p);
        byVersion.set(p.versionId, list);
      }

      if (eligiblePilot.length > 0) {
        const pilotVersionIds = eligiblePilot.map(r => r.versionId);
        const [legacyRes, eventRes] = await Promise.all([
          pool.query<LegacySettlementRow>(
            `SELECT id, "proposalId", "versionId", mode, status, "recipientId", "payerId",
                    "payerParticipantId", "amountCents", "createdBy", "createdByParticipantId", "createdAt"
             FROM "settlement" WHERE "versionId" = ANY($1::text[]) AND mode = 'pilot' ORDER BY seq ASC`,
            [pilotVersionIds],
          ),
          pool.query<SettlementEventRow>(
            `SELECT id, seq, "versionId", "subjectId", "receiptVersion", "payerParticipantId",
                    "eventType", direction, "amountCents", "occurredAt", "createdAt"
             FROM "settlement_event"
             WHERE "subjectType" = 'proposal' AND "versionId" = ANY($1::text[]) ORDER BY seq ASC`,
            [pilotVersionIds],
          ),
        ]);
        const legacyByVersion = new Map<string, LegacySettlementRow[]>();
        for (const s of legacyRes.rows) {
          const list = legacyByVersion.get(s.versionId) ?? [];
          list.push(s);
          legacyByVersion.set(s.versionId, list);
        }
        const eventsByVersion = new Map<string, SettlementEventRow[]>();
        for (const e of eventRes.rows) {
          if (!e.versionId) continue;
          const list = eventsByVersion.get(e.versionId) ?? [];
          list.push(e);
          eventsByVersion.set(e.versionId, list);
        }

        for (const prop of eligiblePilot) {
          if (!prop.buyerId) continue;
          const buyerId = prop.buyerId;
          const participants = byVersion.get(prop.versionId) ?? [];
          const legacy = (legacyByVersion.get(prop.versionId) ?? []).map(s => ({
            ...s, reference: null, amountCents: Number(s.amountCents), createdAt: toIso(s.createdAt)!,
          }));
          const mapped = (eventsByVersion.get(prop.versionId) ?? []).map(e => ({
            id: e.id, seq: Number(e.seq), subjectType: 'proposal' as const, subjectId: prop.proposalId,
            proposalId: prop.proposalId, versionId: prop.versionId, settlementId: null,
            recipientSnapshotId: null, payerParticipantId: e.payerParticipantId, recipientUserId: buyerId,
            eventType: e.eventType, attribution: 'participant_reported' as const, direction: e.direction,
            amountCents: Number(e.amountCents), currency: 'USD' as const, mode: 'pilot' as const,
            isSimulated: false as const, bankVerified: false as const, method: null, reference: null, note: null,
            occurredAt: toIso(e.occurredAt), actorUserId: null, actorParticipantId: null,
            createdAt: toIso(e.createdAt)!, isLegacyBackfill: false,
          }));
          const merged = mergeLegacySettlementEvents(prop.proposalId, prop.versionId, mapped, legacy, participants);
          const eventsByPayer = new Map<string, MinimalReimbursementEvent[]>();
          for (const ev of merged) {
            const list = eventsByPayer.get(ev.payerParticipantId) ?? [];
            list.push({ eventType: ev.eventType, direction: ev.direction, amountCents: ev.amountCents, note: null, createdAt: ev.createdAt });
            eventsByPayer.set(ev.payerParticipantId, list);
          }
          for (const p of participants) {
            if (p.userId === buyerId || p.kind !== 'registered' || !p.userId) continue;
            const owedCents = Math.max(0, Number(p.amountCents ?? 0));
            if (owedCents <= 0) continue;
            obligations.push({
              kind: 'purchase', id: prop.proposalId, title: prop.item, date: prop.day!, version: Number(prop.version),
              fromUserId: p.userId, toUserId: buyerId, owedCents, events: eventsByPayer.get(p.participantId) ?? [],
            });
          }
        }
      }

      for (const prop of eligibleSandbox) {
        if (!prop.buyerId) continue;
        for (const p of byVersion.get(prop.versionId) ?? []) {
          if (p.userId === prop.buyerId || p.kind !== 'registered' || !p.userId) continue;
          const owedCents = Math.max(0, Number(p.amountCents ?? 0));
          if (owedCents <= 0) continue;
          obligations.push({
            kind: 'purchase', id: prop.proposalId, title: prop.item, date: prop.day!, version: Number(prop.version),
            fromUserId: p.userId, toUserId: prop.buyerId, owedCents, events: [],
          });
        }
      }
    }

    if (mode === 'reported') {
      const receiptsRes = await pool.query<ReceiptRow>(
        `SELECT e.id AS "expenseId", r.version, r.merchant, r."payerId", r."totalCents",
                r."purchasedOn"::text AS day, s.allocations
         FROM "receipt_expense" e
         JOIN LATERAL (SELECT rr.* FROM "receipt_revision" rr WHERE rr."expenseId" = e.id ORDER BY rr.version DESC LIMIT 1) r ON true
         JOIN "receipt_split" s ON s."expenseId" = r."expenseId" AND s.version = r.version
         WHERE e."groupId" = $1 AND e."cancelledAt" IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM unnest(r."participantIds") person(id)
             LEFT JOIN "receipt_split_confirmation" c
               ON c."expenseId" = r."expenseId" AND c.version = r.version AND c."userId" = person.id
             WHERE c."userId" IS NULL OR (person.id = r."payerId" AND NOT c."acceptedPayerRole"))`,
        [groupId],
      );
      if (receiptsRes.rows.length > 0) {
        const expenseIds = receiptsRes.rows.map(r => r.expenseId);
        const [tpRes, evRes] = await Promise.all([
          pool.query<ReceiptParticipantRow>(
            `SELECT "subjectId" AS "expenseId", id AS "participantId", "userId"
             FROM "transaction_participant"
             WHERE "subjectType" = 'receipt' AND "subjectId" = ANY($1::text[]) AND "userId" IS NOT NULL`,
            [expenseIds],
          ),
          pool.query<SettlementEventRow>(
            `SELECT id, seq, "versionId", "subjectId", "receiptVersion", "payerParticipantId",
                    "eventType", direction, "amountCents", "occurredAt", "createdAt"
             FROM "settlement_event"
             WHERE "subjectType" = 'receipt' AND "subjectId" = ANY($1::text[]) ORDER BY seq ASC`,
            [expenseIds],
          ),
        ]);
        const pidByExpenseUser = new Map<string, string>();
        for (const tp of tpRes.rows) if (tp.userId) pidByExpenseUser.set(`${tp.expenseId}:${tp.userId}`, tp.participantId);
        const eventsByReceiptVersionPayer = new Map<string, MinimalReimbursementEvent[]>();
        for (const e of evRes.rows) {
          if (e.receiptVersion === null) continue;
          const key = `${e.subjectId}:${e.receiptVersion}:${e.payerParticipantId}`;
          const list = eventsByReceiptVersionPayer.get(key) ?? [];
          list.push(toMinimalEvent(e));
          eventsByReceiptVersionPayer.set(key, list);
        }
        for (const receipt of receiptsRes.rows) {
          const allocations = Array.isArray(receipt.allocations) ? receipt.allocations : [];
          for (const alloc of allocations) {
            if (!alloc.userId || alloc.userId === receipt.payerId) continue;
            const owedCents = Math.max(0, Number(alloc.totalCents ?? 0));
            if (owedCents <= 0) continue;
            const pid = pidByExpenseUser.get(`${receipt.expenseId}:${alloc.userId}`);
            const evs = pid ? (eventsByReceiptVersionPayer.get(`${receipt.expenseId}:${receipt.version}:${pid}`) ?? []) : [];
            obligations.push({
              kind: 'receipt', id: receipt.expenseId, title: receipt.merchant, date: receipt.day,
              version: Number(receipt.version), fromUserId: alloc.userId, toUserId: receipt.payerId, owedCents, events: evs,
            });
          }
        }
      }
    }

    return obligations;
  }

  // Load group-wide spending items (full item totals, with the viewer's own share) and the
  // separately-tracked planned/pending amounts, using the same classification as #83.
  async function loadGroupSpending(groupId: string, viewerId: string, mode: GroupSpendingMode): Promise<{
    items: SpendingItem[];
    plannedTotalCents: number;
    plannedViewerShareCents: number;
  }> {
    const items: SpendingItem[] = [];
    let plannedTotalCents = 0;
    let plannedViewerShareCents = 0;

    const proposalRes = await pool.query<ProposalRow & { ownShareCents: number | null }>(
      `SELECT p.id AS "proposalId", v.id AS "versionId", v.version, p.status,
              p.mode AS "proposalMode", p."fundingVersionId", v.item, v."buyerId",
              v."totalCents", r."finalTotalCents", v."productUrl", o."provenanceKind",
              r.id AS "purchaseRecordId", r.mode AS "purchaseMode",
              COALESCE(r."purchasedOn", (r."createdAt" AT TIME ZONE 'UTC')::date)::text AS day,
              own."amountCents" AS "ownShareCents"
       FROM "proposal" p
       JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       LEFT JOIN "purchase_record" r ON r."proposalId" = p.id AND r."versionId" = v.id
       LEFT JOIN "product_offer" o ON o.id = v."offerId"
       LEFT JOIN "proposal_participant" own ON own."versionId" = v.id AND own."userId" = $2
       WHERE p."groupId" = $1`,
      [groupId, viewerId],
    );

    for (const row of proposalRes.rows) {
      if (EXCLUDED_SPENDING_STATUSES.has(row.status)) continue;
      const ownShareCents = Math.max(0, Number(row.ownShareCents ?? 0));
      const hasPurchase = row.purchaseRecordId !== null && row.purchaseMode !== null && row.day !== null;
      const isDemo = isDemoMerchantUrl(row.productUrl, row.provenanceKind);
      const isSandboxLifecycle =
        row.purchaseMode === 'sandbox' || row.proposalMode === 'sandbox'
        || row.fundingVersionId === row.versionId
        || row.status === 'AWAITING_FUNDING' || row.status === 'READY_FOR_CHECKOUT';

      if (hasPurchase) {
        const matchesMode = mode === 'sandbox' ? row.purchaseMode === 'sandbox' : row.purchaseMode === 'pilot' && !isDemo;
        if (matchesMode) {
          items.push({
            kind: 'purchase', day: row.day!,
            fullTotalCents: Math.max(0, Number(row.finalTotalCents ?? 0)),
            ownShareCents, category: null,
          });
        }
        continue;
      }
      if (row.status === 'REFUND_PENDING') continue;
      const amountCents = Math.max(0, Number(row.totalCents ?? 0));
      if (mode === 'sandbox') {
        if (isSandboxLifecycle && PENDING_SANDBOX_STATUSES.has(row.status)) {
          plannedTotalCents += amountCents;
          plannedViewerShareCents += ownShareCents;
        }
      } else if (!isSandboxLifecycle && !isDemo && PENDING_REPORTED_STATUSES.has(row.status)) {
        plannedTotalCents += amountCents;
        plannedViewerShareCents += ownShareCents;
      }
    }

    if (mode === 'reported') {
      const receiptsRes = await pool.query<ReceiptRow>(
        `SELECT e.id AS "expenseId", r.version, r.merchant, r."payerId", r."totalCents",
                r."purchasedOn"::text AS day, s.allocations
         FROM "receipt_expense" e
         JOIN LATERAL (SELECT rr.* FROM "receipt_revision" rr WHERE rr."expenseId" = e.id ORDER BY rr.version DESC LIMIT 1) r ON true
         JOIN "receipt_split" s ON s."expenseId" = r."expenseId" AND s.version = r.version
         WHERE e."groupId" = $1 AND e."cancelledAt" IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM unnest(r."participantIds") person(id)
             LEFT JOIN "receipt_split_confirmation" c
               ON c."expenseId" = r."expenseId" AND c.version = r.version AND c."userId" = person.id
             WHERE c."userId" IS NULL OR (person.id = r."payerId" AND NOT c."acceptedPayerRole"))`,
        [groupId],
      );
      for (const receipt of receiptsRes.rows) {
        const allocations = Array.isArray(receipt.allocations) ? receipt.allocations : [];
        const ownShareCents = Math.max(0, Number(allocations.find(a => a.userId === viewerId)?.totalCents ?? 0));
        items.push({
          kind: 'receipt', day: receipt.day,
          fullTotalCents: Math.max(0, Number(receipt.totalCents)),
          ownShareCents, category: null,
        });
      }
    }

    return { items, plannedTotalCents, plannedViewerShareCents };
  }

  app.get('/api/groups/:id/spending', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid group ID' });
    const query = groupSpendingQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid spending query' });

    const group = await authorizeGroup(session.user.id, params.data.id);
    if (!group) return reply.code(404).send({ error: 'Group not found' });

    const todayRes = await pool.query<{ today: string }>(
      `SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS today`,
    );
    const range = resolveStatsDateRange(query.data, todayRes.rows[0].today);
    const mode = query.data.mode;

    const [{ items, plannedTotalCents, plannedViewerShareCents }, obligations] = await Promise.all([
      loadGroupSpending(params.data.id, session.user.id, mode),
      loadGroupObligations(params.data.id, mode),
    ]);

    const spending = aggregateGroupSpending(items, { from: range.from, to: range.to });

    // Gross outstanding owed/receivable from the viewer's perspective, from confirmed-remaining.
    let grossOwedByViewerCents = 0;
    let grossReceivableByViewerCents = 0;
    for (const ob of obligations) {
      const balance = deriveMemberBalance({ viewerId: session.user.id, memberId: ob.fromUserId === session.user.id ? ob.toUserId : ob.fromUserId, obligations: [ob] });
      grossOwedByViewerCents += balance.viewerOwesOutstandingCents;
      grossReceivableByViewerCents += balance.memberOwesOutstandingCents;
    }

    return {
      groupId: params.data.id,
      groupName: group.name,
      archivedAt: toIso(group.archivedAt),
      mode,
      period: range.period,
      range: { from: range.from, to: range.to },
      currency: 'USD' as const,
      bankVerified: false as const,
      isSimulated: mode === 'sandbox',
      label: mode === 'sandbox' ? 'Simulated sandbox — no real funds or purchases' : 'User-reported, not bank-verified',
      totalSpentCents: spending.totalSpentCents,
      viewerShareCents: spending.viewerShareCents,
      purchaseCount: spending.purchaseCount,
      receiptCount: spending.receiptCount,
      byCategory: spending.byCategory,
      plannedTotalCents,
      plannedViewerShareCents,
      grossOwedByViewerCents,
      grossReceivableByViewerCents,
    };
  });

  app.get('/api/groups/:id/members/:memberId/balance', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.extend({ memberId: z.string().min(1).max(255) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid member reference' });
    const query = memberBalanceQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid balance query' });

    const group = await authorizeGroup(session.user.id, params.data.id);
    if (!group) return reply.code(404).send({ error: 'Group not found' });
    if (params.data.memberId === session.user.id) {
      return reply.code(400).send({ error: 'Choose another member' });
    }
    // The selected member must be a current member of this group (existence-safe 404 otherwise).
    const memberRes = await pool.query<{ name: string }>(
      `SELECT u.name FROM "membership" m JOIN "user" u ON u.id = m."userId" WHERE m."groupId" = $1 AND m."userId" = $2`,
      [params.data.id, params.data.memberId],
    );
    if (memberRes.rowCount !== 1) return reply.code(404).send({ error: 'Member not found' });

    const obligations = await loadGroupObligations(params.data.id, query.data.mode);
    const pairObligations = obligations.filter(ob =>
      (ob.fromUserId === session.user.id && ob.toUserId === params.data.memberId)
      || (ob.fromUserId === params.data.memberId && ob.toUserId === session.user.id));

    const balance = deriveMemberBalance({
      viewerId: session.user.id,
      memberId: params.data.memberId,
      obligations: pairObligations,
    });

    return {
      ...balance,
      memberName: memberRes.rows[0].name,
      mode: query.data.mode,
      isSimulated: query.data.mode === 'sandbox',
      disclaimer: 'Manually confirmed, user-reported — not bank-verified. A net is informational only and never cancels or reassigns debts.',
    };
  });
}
