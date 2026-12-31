import type { Pool, PoolClient } from 'pg';
import { deriveObligationState, type ReimbursementEventType } from '../shared/settlement.js';

import { deriveFundingSummary } from '../shared/sandbox.js';
import { readProposalLedger } from './ledger.js';

type Queryable = Pool | PoolClient;

export const GROUP_ARCHIVED_ERROR = 'This group is archived and cannot accept new activity.';

export type GroupLockMode = 'FOR SHARE' | 'FOR NO KEY UPDATE' | 'FOR UPDATE';

export interface LockedGroupRow {
  id: string;
  name: string;
  ownerId: string;
  createdAt: Date | string;
  archivedAt: Date | string | null;
}

export interface GroupDeletionCounts {
  members: number;
  pendingInvites: number;
  pendingLinkInvites: number;
  pendingDirectInvites: number;
  pendingPrivateInvites: number;
  groupGuestMembers: number;
  transactionGuestInvites: number;
  transactionGuestSessions: number;
  transactionPreviewLinks: number;
  receiptAttachments: number;
  draftProposals: number;
  draftReceipts: number;
  pendingRecurringTemplates: number;
  protectedProposals: number;
  protectedReceipts: number;
  protectedRecurringTemplates: number;
  outstandingCents: number;
  externalPendingRefundCents: number;
  sandboxAvailableCents: number;
  sandboxRemainingCents: number;
  sandboxPendingRefundCents: number;
  auditEvents: number;
  settlementEvents: number;
}

export interface GroupDeletionStatus {
  groupId: string;
  groupName: string;
  canDelete: boolean;
  archived: boolean;
  archivedAt: string | null;
  reasons: string[];
  counts: GroupDeletionCounts;
}

export interface ProposalDeletionCheck {
  proposalId: string;
  canDelete: boolean;
  reasons: string[];
}

export interface ReceiptDeletionCheck {
  receiptId: string;
  canDelete: boolean;
  reasons: string[];
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Canonical group-level lock helper. Always acquire this lock BEFORE locking
 * child rows (`proposal`, `receipt_expense`, `invitation`, `direct_group_invite`,
 * `private_group_invite`, `group_guest_member`) to prevent deadlocks against
 * group deletion or archiving (`FOR UPDATE`).
 */
export async function lockGroup(
  client: PoolClient,
  groupId: string,
  mode: GroupLockMode = 'FOR SHARE',
): Promise<LockedGroupRow | null> {
  const result = await client.query<LockedGroupRow>(
    `SELECT id, name, "ownerId", "createdAt", "archivedAt"
     FROM "group"
     WHERE id = $1
     ${mode}`,
    [groupId],
  );
  return result.rows[0] ?? null;
}

/**
 * Locks a group and ensures it exists and is not archived. Returns 404 when the
 * group is missing and 409 when archived.
 */
export async function assertGroupActive(
  client: PoolClient,
  groupId: string,
  mode: GroupLockMode = 'FOR SHARE',
): Promise<{ ok: true; group: LockedGroupRow } | { ok: false; status: 404 | 409; error: string }> {
  const groupRow = await lockGroup(client, groupId, mode);
  if (!groupRow) {
    return { ok: false, status: 404, error: 'Not found' };
  }
  if (groupRow.archivedAt !== null) {
    return { ok: false, status: 409, error: GROUP_ARCHIVED_ERROR };
  }
  return { ok: true, group: groupRow };
}

interface ProposalProtectionRow {
  id: string;
  status: string;
  fundingVersionId: string | null;
  checkoutOpenedAt: Date | string | null;
  mode: string | null;
  hasDecision: boolean;
  hasFundingEvent: boolean;
  hasLedgerEntry: boolean;
  hasAuditEvent: boolean;
  hasPurchaseRecord: boolean;
  hasPurchaseActivity: boolean;
  hasSettlement: boolean;
  hasSettlementEvent: boolean;
  hasPurchaseEarlyAck: boolean;
  hasRecipientSnapshot: boolean;
  auditCount: number;
  settlementEventCount: number;
}

function summarizeProposalProtection(row: ProposalProtectionRow): string[] {
  const reasons: string[] = [];
  // A NEEDED planning item (Looking to Buy, #109) is as uncommitted as a DRAFT: no price,
  // participants, consent, funding, or obligations, so it is deletable on the same terms.
  if (row.status !== 'DRAFT' && row.status !== 'NEEDED') reasons.push(`status is ${row.status}`);
  if (row.fundingVersionId !== null) reasons.push('funding has been started');
  if (row.checkoutOpenedAt !== null) reasons.push('checkout was opened');
  if (row.mode !== null) reasons.push(`mode is ${row.mode}`);
  if (row.hasDecision) reasons.push('recorded decisions exist');
  if (row.hasFundingEvent) reasons.push('funding events exist');
  if (row.hasLedgerEntry) reasons.push('ledger entries exist');
  if (row.hasAuditEvent) reasons.push('audit events exist');
  if (row.hasPurchaseRecord) reasons.push('purchase record exists');
  if (row.hasPurchaseActivity) reasons.push('purchase activity history exists');
  if (row.hasSettlement) reasons.push('settlement record exists');
  if (row.hasSettlementEvent) reasons.push('settlement events exist');
  if (row.hasPurchaseEarlyAck) reasons.push('early purchase acknowledgment exists');
  if (row.hasRecipientSnapshot) reasons.push('payment recipient snapshot exists');
  return reasons;
}

const PROPOSAL_PROTECTION_SELECT = `
  SELECT p.id, p.status, p."fundingVersionId", p."checkoutOpenedAt", p.mode,
    EXISTS (
      SELECT 1 FROM "proposal_decision" d
      JOIN "proposal_version" pv ON pv.id = d."versionId"
      WHERE pv."proposalId" = p.id
    ) AS "hasDecision",
    EXISTS (SELECT 1 FROM "funding_event" fe WHERE fe."proposalId" = p.id) AS "hasFundingEvent",
    EXISTS (SELECT 1 FROM "ledger_entry" le WHERE le."proposalId" = p.id) AS "hasLedgerEntry",
    EXISTS (SELECT 1 FROM "audit_event" ae WHERE ae."proposalId" = p.id) AS "hasAuditEvent",
    EXISTS (SELECT 1 FROM "purchase_record" pr WHERE pr."proposalId" = p.id) AS "hasPurchaseRecord",
    EXISTS (SELECT 1 FROM "purchase_activity" pa WHERE pa."proposalId" = p.id) AS "hasPurchaseActivity",
    EXISTS (SELECT 1 FROM "settlement" s WHERE s."proposalId" = p.id) AS "hasSettlement",
    EXISTS (
      SELECT 1 FROM "settlement_event" se
      WHERE se."proposalId" = p.id OR (se."subjectType" = 'proposal' AND se."subjectId" = p.id)
    ) AS "hasSettlementEvent",
    EXISTS (SELECT 1 FROM "purchase_early_ack" pea WHERE pea."proposalId" = p.id) AS "hasPurchaseEarlyAck",
    EXISTS (
      SELECT 1 FROM "payment_recipient_snapshot" prs
      WHERE prs."subjectType" = 'proposal' AND prs."subjectId" = p.id
    ) AS "hasRecipientSnapshot",
    (SELECT count(*)::int FROM "audit_event" ae WHERE ae."proposalId" = p.id) AS "auditCount",
    (
      SELECT count(*)::int FROM "settlement_event" se
      WHERE se."proposalId" = p.id OR (se."subjectType" = 'proposal' AND se."subjectId" = p.id)
    ) AS "settlementEventCount"
  FROM "proposal" p
`;

interface ReceiptProtectionRow {
  id: string;
  hasConfirmation: boolean;
  hasSettlementEvent: boolean;
  hasRecipientSnapshot: boolean;
  settlementEventCount: number;
}

function summarizeReceiptProtection(row: ReceiptProtectionRow): string[] {
  const reasons: string[] = [];
  if (row.hasConfirmation) reasons.push('split confirmations exist');
  if (row.hasSettlementEvent) reasons.push('reimbursement events exist');
  if (row.hasRecipientSnapshot) reasons.push('payment recipient snapshot exists');
  return reasons;
}

const RECEIPT_PROTECTION_SELECT = `
  SELECT r.id,
    EXISTS (
      SELECT 1 FROM "receipt_split_confirmation" rsc WHERE rsc."expenseId" = r.id
    ) AS "hasConfirmation",
    EXISTS (
      SELECT 1 FROM "settlement_event" se
      WHERE se."subjectType" = 'receipt' AND se."subjectId" = r.id
    ) AS "hasSettlementEvent",
    EXISTS (
      SELECT 1 FROM "payment_recipient_snapshot" prs
      WHERE prs."subjectType" = 'receipt' AND prs."subjectId" = r.id
    ) AS "hasRecipientSnapshot",
    (
      SELECT count(*)::int FROM "settlement_event" se
      WHERE se."subjectType" = 'receipt' AND se."subjectId" = r.id
    ) AS "settlementEventCount"
  FROM "receipt_expense" r
`;

/**
 * Authoritative single-proposal deletion guard (reusable by #130 and #110).
 */
export async function checkProposalDeletable(
  db: Queryable,
  proposalId: string,
): Promise<ProposalDeletionCheck> {
  const result = await db.query<ProposalProtectionRow>(
    `${PROPOSAL_PROTECTION_SELECT} WHERE p.id = $1`,
    [proposalId],
  );
  const row = result.rows[0];
  if (!row) {
    return { proposalId, canDelete: false, reasons: ['Proposal not found'] };
  }
  const reasons = summarizeProposalProtection(row);
  return { proposalId, canDelete: reasons.length === 0, reasons };
}

/**
 * Authoritative single-receipt deletion guard.
 */
export async function checkReceiptDeletable(
  db: Queryable,
  receiptId: string,
): Promise<ReceiptDeletionCheck> {
  const result = await db.query<ReceiptProtectionRow>(
    `${RECEIPT_PROTECTION_SELECT} WHERE r.id = $1`,
    [receiptId],
  );
  const row = result.rows[0];
  if (!row) {
    return { receiptId, canDelete: false, reasons: ['Receipt not found'] };
  }
  const reasons = summarizeReceiptProtection(row);
  return { receiptId, canDelete: reasons.length === 0, reasons };
}

const OBLIGATION_PROPOSAL_STATUSES = [
  'APPROVED',
  'CHECKOUT_OPENED',
  'PURCHASE_RECORDED',
  'PURCHASE_REPORTED',
  'EXTERNAL_SETTLEMENT_REPORTED',
];

async function computeSandboxBalances(db: Queryable, groupId: string) {
  const proposals = await db.query<{
    proposalId: string; versionId: string; version: number; status: string;
    buyerId: string; totalCents: number; shares: { userId: string; amountCents: number }[];
    fundingStartedAt: Date | string | null; fundingExpiresAt: Date | string | null;
    cancelledAt: Date | string | null; expiredAt: Date | string | null;
  }>(
    `SELECT p.id AS "proposalId", v.id AS "versionId", v.version, p.status, v."buyerId", v."totalCents",
            p."fundingStartedAt", p."fundingExpiresAt", p."cancelledAt", p."expiredAt",
            (SELECT jsonb_agg(jsonb_build_object('userId', pp."userId", 'amountCents', pp."amountCents"))
             FROM proposal_participant pp WHERE pp."versionId" = v.id) AS shares
     FROM proposal p JOIN proposal_version v ON v.id = p."fundingVersionId"
     WHERE p."groupId" = $1 AND p.status IN ('AWAITING_FUNDING', 'READY_FOR_CHECKOUT',
       'CHECKOUT_OPENED', 'PURCHASE_RECORDED', 'REFUND_PENDING')`,
    [groupId],
  );
  let sandboxAvailableCents = 0;
  let sandboxRemainingCents = 0;
  let sandboxPendingRefundCents = 0;
  for (const proposal of proposals.rows) {
    const { events, ledgerEntries } = await readProposalLedger(db, proposal.proposalId, proposal.versionId);
    if (proposal.status === 'REFUND_PENDING') {
      const currentEvents = new Map(events.map(event => [event.contributionId, event]));
      for (const event of currentEvents.values()) {
        if (event.eventType === 'refund_pending') sandboxPendingRefundCents += event.amountCents;
      }
      continue;
    }
    const summary = deriveFundingSummary({
      ...proposal,
      fundingStartedAt: toIsoOrNull(proposal.fundingStartedAt),
      fundingExpiresAt: toIsoOrNull(proposal.fundingExpiresAt),
      cancelledAt: toIsoOrNull(proposal.cancelledAt),
      expiredAt: toIsoOrNull(proposal.expiredAt),
      events, ledgerEntries,
    });
    sandboxAvailableCents += summary.availableCents;
    sandboxRemainingCents += summary.remainingCents;
  }
  return { sandboxAvailableCents, sandboxRemainingCents, sandboxPendingRefundCents };
}

async function computeOutstandingBalances(db: Queryable, groupId: string) {
  let outstandingCents = 0;
  let externalPendingRefundCents = 0;

  // Protected proposals: sum unpaid non-buyer shares minus confirmed reimbursement events.
  // Do NOT filter on settledAt IS NULL because settlement.ts sets settledAt on the first
  // self-reported (unconfirmed/partial) payment. Rely on status exclusion + deriveObligationState.
  const proposalShares = await db.query<{
    proposalId: string;
    versionId: string;
    participantId: string;
    amountCents: number;
  }>(
    `SELECT p.id AS "proposalId", v.id AS "versionId", pp."participantId", pp."amountCents"::int AS "amountCents"
     FROM "proposal" p
     JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
     JOIN "proposal_participant" pp ON pp."versionId" = v.id
     WHERE p."groupId" = $1
       AND p.status = ANY($2::text[])
       AND p.mode IS DISTINCT FROM 'sandbox'
       AND p."fundingVersionId" IS NULL
       AND p."cancelledAt" IS NULL
       AND p."expiredAt" IS NULL
       AND v."totalCents" IS NOT NULL
       AND v."buyerId" IS NOT NULL
       AND (pp."userId" IS NULL OR pp."userId" <> v."buyerId")
       AND pp."amountCents" IS NOT NULL
       AND pp."amountCents" > 0`,
    [groupId, OBLIGATION_PROPOSAL_STATUSES],
  );

  if (proposalShares.rows.length > 0) {
    const versionIds = [...new Set(proposalShares.rows.map(r => r.versionId))];
    const eventsRes = await db.query<{
      proposalId: string;
      versionId: string;
      payerParticipantId: string;
      eventType: ReimbursementEventType;
      direction: 'credit' | 'debit' | 'memo';
      amountCents: number;
      note: string | null;
      createdAt: Date | string;
    }>(
      `SELECT "proposalId", "versionId", "payerParticipantId", "eventType", direction, "amountCents"::int AS "amountCents", note, "createdAt"
       FROM "settlement_event"
       WHERE "subjectType" = 'proposal' AND "versionId" = ANY($1::text[])
       ORDER BY seq ASC`,
      [versionIds],
    );
    const eventsByKey = new Map<string, Array<{ eventType: ReimbursementEventType; direction: 'credit' | 'debit' | 'memo'; amountCents: number; note: string | null; createdAt: string }>>();
    for (const ev of eventsRes.rows) {
      const key = `${ev.proposalId}:${ev.versionId}:${ev.payerParticipantId}`;
      const list = eventsByKey.get(key) ?? [];
      list.push({
        eventType: ev.eventType,
        direction: ev.direction,
        amountCents: ev.amountCents,
        note: ev.note,
        createdAt: toIsoOrNull(ev.createdAt) ?? '',
      });
      eventsByKey.set(key, list);
    }
    for (const share of proposalShares.rows) {
      const events = eventsByKey.get(`${share.proposalId}:${share.versionId}:${share.participantId}`) ?? [];
      const derived = deriveObligationState(share.amountCents, events);
      outstandingCents += derived.outstandingCents;
      externalPendingRefundCents += derived.pendingRefundRequestedCents;
    }
  }

  // Protected receipts: finalized, non-cancelled receipts with positive non-payer allocations.
  const receiptRows = await db.query<{
    expenseId: string;
    version: number;
    payerId: string;
    participantIds: string[];
    allocations: Array<{ userId: string; totalCents: number }>;
  }>(
    `SELECT e.id AS "expenseId", r.version, r."payerId", r."participantIds", rs.allocations
     FROM "receipt_expense" e
     JOIN LATERAL (
       SELECT version, "payerId", "participantIds"
       FROM "receipt_revision"
       WHERE "expenseId" = e.id
       ORDER BY version DESC
       LIMIT 1
     ) r ON true
     JOIN "receipt_split" rs ON rs."expenseId" = e.id AND rs.version = r.version
     WHERE e."groupId" = $1
       AND e."cancelledAt" IS NULL
       AND EXISTS (
         SELECT 1 FROM "receipt_split_confirmation" c
         WHERE c."expenseId" = e.id AND c.version = r.version AND c."userId" = r."payerId" AND c."acceptedPayerRole" = true
       )
       AND NOT EXISTS (
         SELECT 1 FROM unnest(r."participantIds") AS pid(uid)
         WHERE NOT EXISTS (
           SELECT 1 FROM "receipt_split_confirmation" c
           WHERE c."expenseId" = e.id AND c.version = r.version AND c."userId" = pid.uid
         )
       )`,
    [groupId],
  );

  if (receiptRows.rows.length > 0) {
    const expenseIds = receiptRows.rows.map(r => r.expenseId);
    const participantsRes = await db.query<{ subjectId: string; userId: string; id: string }>(
      `SELECT "subjectId", "userId", id FROM "transaction_participant"
       WHERE "subjectType" = 'receipt' AND "subjectId" = ANY($1::text[]) AND "userId" IS NOT NULL`,
      [expenseIds],
    );
    const participantMap = new Map<string, string>();
    for (const row of participantsRes.rows) {
      participantMap.set(`${row.subjectId}:${row.userId}`, row.id);
    }
    const eventsRes = await db.query<{
      subjectId: string;
      receiptVersion: number;
      payerParticipantId: string;
      eventType: ReimbursementEventType;
      direction: 'credit' | 'debit' | 'memo';
      amountCents: number;
      note: string | null;
      createdAt: Date | string;
    }>(
      `SELECT "subjectId", "receiptVersion", "payerParticipantId", "eventType", direction, "amountCents"::int AS "amountCents", note, "createdAt"
       FROM "settlement_event"
       WHERE "subjectType" = 'receipt' AND "subjectId" = ANY($1::text[])
       ORDER BY seq ASC`,
      [expenseIds],
    );
    const eventsByKey = new Map<string, Array<{ eventType: ReimbursementEventType; direction: 'credit' | 'debit' | 'memo'; amountCents: number; note: string | null; createdAt: string }>>();
    for (const ev of eventsRes.rows) {
      const key = `${ev.subjectId}:${ev.receiptVersion}:${ev.payerParticipantId}`;
      const list = eventsByKey.get(key) ?? [];
      list.push({
        eventType: ev.eventType,
        direction: ev.direction,
        amountCents: ev.amountCents,
        note: ev.note,
        createdAt: toIsoOrNull(ev.createdAt) ?? '',
      });
      eventsByKey.set(key, list);
    }
    for (const receipt of receiptRows.rows) {
      for (const allocation of receipt.allocations) {
        if (allocation.userId === receipt.payerId || allocation.totalCents <= 0) continue;
        const pid = participantMap.get(`${receipt.expenseId}:${allocation.userId}`);
        const events = pid ? (eventsByKey.get(`${receipt.expenseId}:${receipt.version}:${pid}`) ?? []) : [];
        const derived = deriveObligationState(allocation.totalCents, events);
        outstandingCents += derived.outstandingCents;
        externalPendingRefundCents += derived.pendingRefundRequestedCents;
      }
    }
  }

  return { outstandingCents, externalPendingRefundCents };
}

/**
 * Authoritative group deletion eligibility evaluation.
 * Call inside a transaction AFTER `lockGroup(client, groupId, 'FOR UPDATE')`
 * when performing deletion, or read-only for `GET /api/groups/:id/deletion-status`.
 */
export async function evaluateGroupDeletionStatus(
  db: Queryable,
  groupId: string,
): Promise<GroupDeletionStatus | null> {
  const groupRes = await db.query<{
    id: string;
    name: string;
    archivedAt: Date | string | null;
  }>('SELECT id, name, "archivedAt" FROM "group" WHERE id = $1', [groupId]);
  const groupRow = groupRes.rows[0];
  if (!groupRow) return null;

  // Execute sequentially so callers passing a single PoolClient inside a transaction
  // never overlap queries on the same connection.
  const countsRes = await db.query<{
    members: number;
    pendingLinkInvites: number;
    pendingDirectInvites: number;
    pendingPrivateInvites: number;
    groupGuestMembers: number;
    transactionGuestInvites: number;
    transactionGuestSessions: number;
    transactionPreviewLinks: number;
    receiptAttachments: number;
  }>(
    `WITH subjects AS (
      SELECT 'proposal' AS kind, id FROM proposal WHERE "groupId" = $1
      UNION ALL SELECT 'receipt', id FROM receipt_expense WHERE "groupId" = $1
    )
    SELECT
      (SELECT count(*)::int FROM "membership" WHERE "groupId" = $1) AS members,
      (SELECT count(*)::int FROM "invitation"
        WHERE "groupId" = $1 AND "acceptedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp()
      ) AS "pendingLinkInvites",
      (SELECT count(*)::int FROM "direct_group_invite"
        WHERE "groupId" = $1 AND status = 'PENDING' AND "expiresAt" > clock_timestamp()
      ) AS "pendingDirectInvites",
      (SELECT count(*)::int FROM "private_group_invite"
        WHERE "groupId" = $1 AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp()
          AND ("maxUses" IS NULL OR "useCount" < "maxUses")
      ) AS "pendingPrivateInvites",
      (SELECT count(*)::int FROM "group_guest_member" WHERE "groupId" = $1) AS "groupGuestMembers",
      (SELECT count(*)::int FROM guest_invitation i JOIN subjects s ON s.kind = i."subjectType" AND s.id = i."subjectId") AS "transactionGuestInvites",
      (SELECT count(*)::int FROM guest_session gs JOIN subjects s ON s.kind = gs."subjectType" AND s.id = gs."subjectId") AS "transactionGuestSessions",
      (SELECT count(*)::int FROM transaction_preview_link pl JOIN subjects s ON s.kind = pl."subjectType" AND s.id = pl."subjectId") AS "transactionPreviewLinks",
      (SELECT count(*)::int FROM receipt_attachment a JOIN subjects s ON s.kind = 'receipt' AND s.id = a."expenseId") AS "receiptAttachments"`,
    [groupId],
  );
  const proposalsRes = await db.query<ProposalProtectionRow>(
    `${PROPOSAL_PROTECTION_SELECT} WHERE p."groupId" = $1`,
    [groupId],
  );
  const receiptsRes = await db.query<ReceiptProtectionRow>(
    `${RECEIPT_PROTECTION_SELECT} WHERE r."groupId" = $1`,
    [groupId],
  );
  const recurringRes = await db.query<{
    pendingRecurringTemplates: number;
    protectedRecurringTemplates: number;
    recurringInstances: number;
  }>(
    `SELECT
      count(*) FILTER (WHERE "firstActivatedAt" IS NULL AND state = 'pending')::int AS "pendingRecurringTemplates",
      count(*) FILTER (WHERE "firstActivatedAt" IS NOT NULL OR state <> 'pending')::int AS "protectedRecurringTemplates",
      (SELECT count(*)::int FROM "recurring_instance" ri
       JOIN "recurring_template" rt ON rt.id = ri."templateId"
       WHERE rt."groupId" = $1) AS "recurringInstances"
     FROM "recurring_template"
     WHERE "groupId" = $1`,
    [groupId],
  );
  const outstandingBalances = await computeOutstandingBalances(db, groupId);
  const sandboxBalances = await computeSandboxBalances(db, groupId);

  let draftProposals = 0;
  let protectedProposals = 0;
  let auditEvents = 0;
  let settlementEvents = 0;
  for (const row of proposalsRes.rows) {
    auditEvents += row.auditCount;
    settlementEvents += row.settlementEventCount;
    if (summarizeProposalProtection(row).length === 0) draftProposals += 1;
    else protectedProposals += 1;
  }

  let draftReceipts = 0;
  let protectedReceipts = 0;
  for (const row of receiptsRes.rows) {
    settlementEvents += row.settlementEventCount;
    if (summarizeReceiptProtection(row).length === 0) draftReceipts += 1;
    else protectedReceipts += 1;
  }

  const { pendingRecurringTemplates, protectedRecurringTemplates, recurringInstances } = recurringRes.rows[0];
  const baseCounts = countsRes.rows[0];
  const counts: GroupDeletionCounts = {
    members: baseCounts.members,
    pendingLinkInvites: baseCounts.pendingLinkInvites,
    pendingDirectInvites: baseCounts.pendingDirectInvites,
    pendingPrivateInvites: baseCounts.pendingPrivateInvites,
    pendingInvites: baseCounts.pendingLinkInvites + baseCounts.pendingDirectInvites + baseCounts.pendingPrivateInvites,
    groupGuestMembers: baseCounts.groupGuestMembers,
    transactionGuestInvites: baseCounts.transactionGuestInvites,
    transactionGuestSessions: baseCounts.transactionGuestSessions,
    transactionPreviewLinks: baseCounts.transactionPreviewLinks,
    receiptAttachments: baseCounts.receiptAttachments,
    draftProposals,
    draftReceipts,
    pendingRecurringTemplates,
    protectedProposals,
    protectedReceipts,
    protectedRecurringTemplates,
    ...outstandingBalances,
    ...sandboxBalances,
    auditEvents,
    settlementEvents,
  };

  const reasons: string[] = [];
  if (protectedProposals > 0) {
    reasons.push(
      protectedProposals === 1
        ? '1 submitted, decided, or historical proposal must be preserved.'
        : `${protectedProposals} submitted, decided, or historical proposals must be preserved.`,
    );
  }
  if (protectedReceipts > 0) {
    reasons.push(
      protectedReceipts === 1
        ? '1 confirmed or reimbursed receipt must be preserved.'
        : `${protectedReceipts} confirmed or reimbursed receipts must be preserved.`,
    );
  }
  if (protectedRecurringTemplates > 0) {
    reasons.push(
      protectedRecurringTemplates === 1
        ? '1 approved or historical recurring agreement must be preserved.'
        : `${protectedRecurringTemplates} approved or historical recurring agreements must be preserved.`,
    );
  }
  if (recurringInstances > 0) {
    reasons.push(
      recurringInstances === 1
        ? '1 generated or reviewed recurring expense must be preserved.'
        : `${recurringInstances} generated or reviewed recurring expenses must be preserved.`,
    );
  }
  if (outstandingBalances.outstandingCents > 0) {
    reasons.push(`${formatCents(outstandingBalances.outstandingCents)} in outstanding obligations remain and cannot be erased.`);
  }
  if (auditEvents > 0 || settlementEvents > 0) {
    reasons.push('Immutable audit or settlement history exists for this group.');
  }

  const archivedAt = toIsoOrNull(groupRow.archivedAt);
  return {
    groupId: groupRow.id,
    groupName: groupRow.name,
    canDelete: protectedProposals === 0 && protectedReceipts === 0 && protectedRecurringTemplates === 0 && recurringInstances === 0,
    archived: archivedAt !== null,
    archivedAt,
    reasons,
    counts,
  };
}

/**
 * Deletes draft-only proposal rows and their non-protected dependents in strict
 * FK-safe order. Caller MUST hold appropriate group/proposal locks and have
 * verified `checkProposalDeletable` passes for every ID in `proposalIds`.
 */
export async function deleteDraftProposals(client: PoolClient, proposalIds: readonly string[]): Promise<void> {
  if (proposalIds.length === 0) return;
  await client.query(
    'DELETE FROM "transaction_preview_link" WHERE "subjectType" = \'proposal\' AND "subjectId" = ANY($1::text[])',
    [proposalIds],
  );
  await client.query(
    'DELETE FROM "guest_session" WHERE "subjectType" = \'proposal\' AND "subjectId" = ANY($1::text[])',
    [proposalIds],
  );
  await client.query(
    'DELETE FROM "guest_invitation" WHERE "subjectType" = \'proposal\' AND "subjectId" = ANY($1::text[])',
    [proposalIds],
  );
  await client.query(
    `DELETE FROM "proposal_participant"
     WHERE "versionId" IN (SELECT id FROM "proposal_version" WHERE "proposalId" = ANY($1::text[]))`,
    [proposalIds],
  );
  await client.query(
    'DELETE FROM "proposal_join_request" WHERE "proposalId" = ANY($1::text[])',
    [proposalIds],
  );
  // Do NOT delete from proposal_decision or payment_recipient_snapshot here:
  // checkProposalDeletable guarantees zero rows exist, so keeping these
  // deletes absent ensures any future guard regression fails loudly.
  await client.query(
    `DELETE FROM "in_app_notification"
     WHERE "proposalId" = ANY($1::text[])
        OR "versionId" IN (SELECT id FROM "proposal_version" WHERE "proposalId" = ANY($1::text[]))`,
    [proposalIds],
  );
  // Delete proposal_version before product_offer because offerId is ON DELETE NO ACTION.
  await client.query(
    'DELETE FROM "proposal_version" WHERE "proposalId" = ANY($1::text[])',
    [proposalIds],
  );
  await client.query(
    'DELETE FROM "product_offer" WHERE "proposalId" = ANY($1::text[])',
    [proposalIds],
  );
  await client.query(
    'DELETE FROM "proposal" WHERE id = ANY($1::text[])',
    [proposalIds],
  );
  await client.query(
    'DELETE FROM "transaction_participant" WHERE "subjectType" = \'proposal\' AND "subjectId" = ANY($1::text[])',
    [proposalIds],
  );
}

/**
 * Deletes an eligible unused group and all of its draft/invite dependents in
 * strict FK-safe order. Caller MUST hold `FOR UPDATE` on `"group"` and have
 * verified `evaluateGroupDeletionStatus(client, groupId).canDelete === true`.
 */
export async function deleteEligibleGroupContents(client: PoolClient, groupId: string): Promise<void> {
  const proposalIdsRes = await client.query<{ id: string }>(
    'SELECT id FROM "proposal" WHERE "groupId" = $1',
    [groupId],
  );
  const proposalIds = proposalIdsRes.rows.map(row => row.id);
  await deleteDraftProposals(client, proposalIds);

  const receiptIdsRes = await client.query<{ id: string }>(
    'SELECT id FROM "receipt_expense" WHERE "groupId" = $1',
    [groupId],
  );
  const receiptIds = receiptIdsRes.rows.map(row => row.id);

  if (receiptIds.length > 0) {
    await client.query(
      'DELETE FROM "transaction_preview_link" WHERE "subjectType" = \'receipt\' AND "subjectId" = ANY($1::text[])',
      [receiptIds],
    );
    await client.query(
      'DELETE FROM "guest_session" WHERE "subjectType" = \'receipt\' AND "subjectId" = ANY($1::text[])',
      [receiptIds],
    );
    await client.query(
      'DELETE FROM "guest_invitation" WHERE "subjectType" = \'receipt\' AND "subjectId" = ANY($1::text[])',
      [receiptIds],
    );
    await client.query(
      'DELETE FROM "transaction_participant" WHERE "subjectType" = \'receipt\' AND "subjectId" = ANY($1::text[])',
      [receiptIds],
    );
    // Deleting receipt_expense cascades receipt_revision, receipt_split, and receipt_attachment safely.
    await client.query(
      'DELETE FROM "receipt_expense" WHERE id = ANY($1::text[])',
      [receiptIds],
    );
  }

  // Delete purely pending unapproved recurring templates (cascades revisions & consents).
  await client.query('DELETE FROM "recurring_template" WHERE "groupId" = $1', [groupId]);
  // Delete group_guest_member before private_group_invite because inviteId is ON DELETE NO ACTION.
  await client.query('DELETE FROM "group_guest_member" WHERE "groupId" = $1', [groupId]);
  await client.query('DELETE FROM "private_group_invite" WHERE "groupId" = $1', [groupId]);
  await client.query('DELETE FROM "invitation" WHERE "groupId" = $1', [groupId]);
  await client.query('DELETE FROM "direct_group_invite" WHERE "groupId" = $1', [groupId]);
  await client.query('DELETE FROM "membership" WHERE "groupId" = $1', [groupId]);
  await client.query('DELETE FROM "group" WHERE id = $1', [groupId]);
}
