import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  deriveObligationState,
  deriveReimbursementTotals,
  type GuestObligationView,
  type GuestReimbursementEventView,
  type ReimbursementAttribution,
  type ReimbursementDirection,
  type ReimbursementEventType,
  type ReimbursementEventView,
  type ReimbursementMethod,
  type ReimbursementObligationView,
  type ReimbursementTotals,
  type SettlementRecordView,
} from '../shared/settlement.js';
import type { QueryableClient } from './ledger.js';

export type VersionParticipantRow = {
  participantId: string;
  /** Strictly from proposal_participant.userId — NULL for guests and converted guests. */
  userId: string | null;
  displayName: string;
  kind: 'registered' | 'guest';
  amountCents: number | null;
};

type SettlementEventDbRow = {
  id: string;
  seq: string | number;
  subjectType: 'proposal' | 'receipt';
  subjectId: string;
  proposalId: string | null;
  versionId: string | null;
  receiptVersion?: number | null;
  settlementId: string | null;
  recipientSnapshotId: string | null;
  payerParticipantId: string;
  recipientUserId: string;
  eventType: ReimbursementEventType;
  attribution: ReimbursementAttribution;
  direction: ReimbursementDirection;
  amountCents: number;
  currency: 'USD';
  mode: 'pilot';
  isSimulated: false;
  bankVerified: false;
  method: ReimbursementMethod | null;
  reference: string | null;
  note: string | null;
  occurredAt: Date | string | null;
  actorUserId: string | null;
  actorParticipantId: string | null;
  idempotencyKey: string;
  requestHash: string;
  createdAt: Date | string;
};

export type StoredEventRow = SettlementEventDbRow;

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapEventRow(row: SettlementEventDbRow): ReimbursementEventView {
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
    reference: row.reference,
    note: row.note,
    occurredAt: toIso(row.occurredAt),
    actorUserId: row.actorUserId,
    actorParticipantId: row.actorParticipantId,
    createdAt: toIso(row.createdAt)!,
    isLegacyBackfill: false,
  };
}

/**
 * Loads all registered and guest participants on a proposal version.
 * Intentionally reads `pp."userId"` (NOT `tp."userId"`) to preserve the
 * guestConversion.ts privacy invariant (never leaking converted guest userIds).
 */
export async function loadVersionParticipants(
  client: QueryableClient,
  versionId: string,
): Promise<VersionParticipantRow[]> {
  const res = await client.query<{
    participantId: string;
    userId: string | null;
    displayName: string;
    kind: 'registered' | 'guest';
    amountCents: number | null;
  }>(
    `SELECT tp.id AS "participantId",
            pp."userId" AS "userId",
            tp."displayName" AS "displayName",
            tp.kind AS "kind",
            pp."amountCents" AS "amountCents"
     FROM "proposal_participant" pp
     JOIN "transaction_participant" tp ON tp.id = pp."participantId"
     WHERE pp."versionId" = $1
     ORDER BY tp.id COLLATE "C"`,
    [versionId],
  );
  return res.rows.map(row => ({
    participantId: row.participantId,
    userId: row.userId,
    displayName: row.displayName,
    kind: row.kind,
    amountCents: row.amountCents === null ? null : Number(row.amountCents),
  }));
}

export function mergeLegacySettlementEvents(
  proposalId: string,
  versionId: string,
  realEvents: readonly ReimbursementEventView[],
  legacySettlements: readonly Pick<
    SettlementRecordView,
    'id' | 'mode' | 'status' | 'payerParticipantId' | 'payerId' | 'recipientId' | 'amountCents' | 'reference' | 'createdBy' | 'createdByParticipantId' | 'createdAt'
  >[],
  participants: readonly Pick<VersionParticipantRow, 'participantId' | 'userId'>[],
): ReimbursementEventView[] {
  const linkedSettlementIds = new Set(
    realEvents.map(e => e.settlementId).filter((id): id is string => id !== null),
  );
  const participantByUserId = new Map<string, string>();
  for (const p of participants) {
    if (p.userId) participantByUserId.set(p.userId, p.participantId);
  }

  const unlinkedLegacy = legacySettlements.filter(
    s => s.mode === 'pilot' && s.status === 'self_reported_unverified' && !linkedSettlementIds.has(s.id),
  );
  const syntheticEvents: ReimbursementEventView[] = [];
  unlinkedLegacy.forEach((s, index) => {
    const resolvedPid = s.payerParticipantId ?? (s.payerId ? participantByUserId.get(s.payerId) ?? null : null);
    if (!resolvedPid) return;
    syntheticEvents.push({
      id: `legacy-${s.id}`,
      seq: -(unlinkedLegacy.length - index),
      subjectType: 'proposal',
      subjectId: proposalId,
      proposalId,
      versionId,
      settlementId: s.id,
      recipientSnapshotId: null,
      payerParticipantId: resolvedPid,
      recipientUserId: s.recipientId,
      eventType: 'reported',
      attribution: 'participant_reported',
      direction: 'memo',
      amountCents: s.amountCents,
      currency: 'USD',
      mode: 'pilot',
      isSimulated: false,
      bankVerified: false,
      method: null,
      reference: s.reference,
      note: null,
      occurredAt: null,
      actorUserId: s.createdBy,
      actorParticipantId: s.createdByParticipantId,
      createdAt: s.createdAt,
      isLegacyBackfill: true,
    });
  });

  return [...syntheticEvents, ...realEvents];
}

export async function readReimbursementEvents(
  client: QueryableClient,
  proposalId: string,
  versionId: string,
  legacySettlements: readonly SettlementRecordView[],
  participants: readonly VersionParticipantRow[],
): Promise<ReimbursementEventView[]> {
  const res = await client.query<SettlementEventDbRow>(
    `SELECT id, seq, "subjectType", "subjectId", "proposalId", "versionId",
            "settlementId", "recipientSnapshotId", "payerParticipantId", "recipientUserId",
            "eventType", attribution, direction, "amountCents", currency, mode,
            "isSimulated", "bankVerified", method, reference, note, "occurredAt",
            "actorUserId", "actorParticipantId", "idempotencyKey", "requestHash", "createdAt"
     FROM "settlement_event"
     WHERE "proposalId" = $1 AND "versionId" = $2
     ORDER BY seq ASC`,
    [proposalId, versionId],
  );

  return mergeLegacySettlementEvents(proposalId, versionId, res.rows.map(mapEventRow), legacySettlements, participants);
}

export function buildObligationsAndTotals(
  buyerId: string | null,
  participants: readonly VersionParticipantRow[],
  events: readonly ReimbursementEventView[],
): { obligations: ReimbursementObligationView[]; totals: ReimbursementTotals } {
  const eventsByPayer = new Map<string, ReimbursementEventView[]>();
  for (const event of events) {
    const list = eventsByPayer.get(event.payerParticipantId) ?? [];
    list.push(event);
    eventsByPayer.set(event.payerParticipantId, list);
  }

  const obligations: ReimbursementObligationView[] = [];
  for (const p of participants) {
    // Buyer's own share is NEVER an external transfer obligation.
    if (buyerId && p.userId === buyerId) continue;
    const owedCents = p.amountCents !== null && p.amountCents >= 0 ? p.amountCents : 0;
    const payerEvents = eventsByPayer.get(p.participantId) ?? [];
    const state = deriveObligationState(owedCents, payerEvents);
    obligations.push({
      participantId: p.participantId,
      userId: p.userId,
      displayName: p.displayName,
      kind: p.kind,
      bankVerified: false,
      ...state,
    });
  }

  return {
    obligations,
    totals: deriveReimbursementTotals(obligations),
  };
}

export function buildGuestObligationView(
  guestParticipantId: string,
  obligations: readonly ReimbursementObligationView[],
  events: readonly ReimbursementEventView[],
): GuestObligationView | null {
  const own = obligations.find(o => o.participantId === guestParticipantId);
  if (!own) return null;
  const ownEvents: GuestReimbursementEventView[] = events
    .filter(e => e.payerParticipantId === guestParticipantId)
    .map(e => ({
      id: e.id,
      seq: e.seq,
      eventType: e.eventType,
      attribution: e.attribution,
      direction: e.direction,
      amountCents: e.amountCents,
      currency: 'USD',
      bankVerified: false,
      method: e.method,
      reference: e.reference,
      note: e.note,
      occurredAt: e.occurredAt,
      createdAt: e.createdAt,
    }));

  return {
    participantId: own.participantId,
    owedCents: own.owedCents,
    reportedCents: own.reportedCents,
    recipientRecordedCents: own.recipientRecordedCents,
    adjustmentCents: own.adjustmentCents,
    confirmedCents: own.confirmedCents,
    refundedCents: own.refundedCents,
    netConfirmedCents: own.netConfirmedCents,
    outstandingCents: own.outstandingCents,
    overpaidCents: own.overpaidCents,
    pendingRefundRequestedCents: own.pendingRefundRequestedCents,
    status: own.status,
    disputeNote: own.disputeNote,
    refundRequestNote: own.refundRequestNote,
    bankVerified: false,
    events: ownEvents,
  };
}

export async function readReceiptReimbursementEvents(client: QueryableClient, expenseId: string, version: number) {
  const { rows } = await client.query<SettlementEventDbRow>(
    'SELECT * FROM settlement_event WHERE "subjectType" = $1 AND "subjectId" = $2 AND "receiptVersion" = $3 ORDER BY seq',
    ['receipt', expenseId, version],
  );
  return rows.map(mapEventRow);
}

export async function findSettlementEventByKey(
  client: QueryableClient,
  idempotencyKey: string,
): Promise<StoredEventRow | null> {
  const res = await client.query<SettlementEventDbRow>(
    `SELECT id, seq, "subjectType", "subjectId", "proposalId", "versionId", "receiptVersion",
            "settlementId", "recipientSnapshotId", "payerParticipantId", "recipientUserId",
            "eventType", attribution, direction, "amountCents", currency, mode,
            "isSimulated", "bankVerified", method, reference, note, "occurredAt",
            "actorUserId", "actorParticipantId", "idempotencyKey", "requestHash", "createdAt"
     FROM "settlement_event"
     WHERE "idempotencyKey" = $1`,
    [idempotencyKey],
  );
  return res.rowCount === 1 ? res.rows[0] : null;
}

export type InsertSettlementEventInput = (
  { proposalId: string; versionId: string; receiptId?: never; receiptVersion?: never }
  | { receiptId: string; receiptVersion: number; proposalId?: never; versionId?: never }
) & {
  settlementId?: string | null;
  recipientSnapshotId?: string | null;
  payerParticipantId: string;
  recipientUserId: string;
  eventType: ReimbursementEventType;
  attribution: ReimbursementAttribution;
  direction: ReimbursementDirection;
  amountCents: number;
  method?: ReimbursementMethod | null;
  reference?: string | null;
  note?: string | null;
  occurredAt?: string | null;
  actorUserId?: string | null;
  actorParticipantId?: string | null;
  idempotencyKey: string;
  requestHash: string;
};

export async function insertSettlementEvent(
  client: PoolClient,
  input: InsertSettlementEventInput,
): Promise<ReimbursementEventView> {
  const res = await client.query<SettlementEventDbRow>(
    `INSERT INTO "settlement_event" (
      id, "subjectType", "subjectId", "proposalId", "versionId", "receiptVersion",
      "settlementId", "recipientSnapshotId", "payerParticipantId", "recipientUserId",
      "eventType", attribution, direction, "amountCents", currency, mode,
      "isSimulated", "bankVerified", method, reference, note, "occurredAt",
      "actorUserId", "actorParticipantId", "idempotencyKey", "requestHash"
    )
    VALUES (
      $1, $20, $2, $21, $3, $22,
      $4, $5, $6, $7,
      $8, $9, $10, $11, 'USD', 'pilot',
      false, false, $12, $13, $14, $15,
      $16, $17, $18, $19
    )
    RETURNING id, seq, "subjectType", "subjectId", "proposalId", "versionId",
              "settlementId", "recipientSnapshotId", "payerParticipantId", "recipientUserId",
              "eventType", attribution, direction, "amountCents", currency, mode,
              "isSimulated", "bankVerified", method, reference, note, "occurredAt",
              "actorUserId", "actorParticipantId", "idempotencyKey", "requestHash", "createdAt"`,
    [
      randomUUID(),
      input.proposalId ?? input.receiptId,
      input.versionId ?? null,
      input.settlementId ?? null,
      input.recipientSnapshotId ?? null,
      input.payerParticipantId,
      input.recipientUserId,
      input.eventType,
      input.attribution,
      input.direction,
      input.amountCents,
      input.method ?? null,
      input.reference ?? null,
      input.note ?? null,
      input.occurredAt ?? null,
      input.actorUserId ?? null,
      input.actorParticipantId ?? null,
      input.idempotencyKey,
      input.requestHash,
      input.receiptId ? 'receipt' : 'proposal',
      input.proposalId ?? null,
      input.receiptVersion ?? null,
    ],
  );
  return mapEventRow(res.rows[0]);
}
