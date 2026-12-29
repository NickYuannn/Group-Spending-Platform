import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { MAX_CENTS } from '../shared/allocation.js';
import {
  FUNDING_CURRENCY,
  SANDBOX_ENVIRONMENT,
  fundingEventTypeSchema,
  idempotencyKeySchema,
  type FundingEventRecord,
  type FundingEventType,
  type LedgerDirection,
  type LedgerEntryKind,
  type LedgerEntryRecord,
} from '../shared/sandbox.js';

export type QueryableClient = Pick<PoolClient, 'query'>;

export class LedgerConflictError extends Error {
  readonly statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = 'LedgerConflictError';
  }
}

export const EVENT_TO_LEDGER: Record<
  FundingEventType,
  { entryKind: LedgerEntryKind; direction: LedgerDirection }
> = {
  pending: { entryKind: 'deposit_pending', direction: 'memo' },
  succeeded: { entryKind: 'deposit_succeeded', direction: 'credit' },
  failed: { entryKind: 'deposit_failed', direction: 'memo' },
  refund_pending: { entryKind: 'refund_pending', direction: 'memo' },
  refunded: { entryKind: 'refund_succeeded', direction: 'debit' },
};

function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a, ch => ch.codePointAt(0)!);
  const right = Array.from(b, ch => ch.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}

function canonicalizeJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Cannot hash non-finite number');
    }
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalizeJson(item))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`Unsupported object type in idempotency payload: ${String(value.constructor?.name ?? 'object')}`);
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => compareCodePoints(left, right));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalizeJson(entryValue)}`).join(',')}}`;
  }
  throw new Error(`Unsupported value type in idempotency payload: ${typeof value}`);
}

export function hashIdempotencyPayload(payload: unknown): string {
  const normalized = payload === undefined ? 'null' : canonicalizeJson(payload);
  return createHash('sha256').update(normalized).digest('hex');
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export type RecordFundingEventInput = {
  proposalId: string;
  versionId: string;
  contributionId: string;
  userId: string;
  idempotencyKey: string;
  requestHash: string;
  providerRef: string;
  eventType: FundingEventType;
  amountCents: number;
  currency?: 'USD';
  environment?: 'sandbox';
  isSimulated?: true;
  reason?: string | null;
  createdBy: string;
  auditAction?: string;
  auditDetails?: string | null;
};

export type RecordFundingEventResult = {
  event: FundingEventRecord;
  ledgerEntry: LedgerEntryRecord;
  replayed: boolean;
};

type JoinedEventRow = {
  event_id: string;
  event_proposal_id: string;
  event_version_id: string;
  event_contribution_id: string;
  event_user_id: string;
  event_idempotency_key: string;
  event_request_hash: string;
  event_provider_ref: string;
  event_event_type: FundingEventType;
  event_amount_cents: number;
  event_currency: 'USD';
  event_environment: 'sandbox';
  event_is_simulated: true;
  event_reason: string | null;
  event_created_by: string;
  event_created_at: Date | string;
  ledger_id: string;
  ledger_entry_kind: LedgerEntryKind;
  ledger_direction: LedgerDirection;
  ledger_created_at: Date | string;
};

function mapJoinedRow(row: JoinedEventRow): { event: FundingEventRecord; ledgerEntry: LedgerEntryRecord } {
  const event: FundingEventRecord = {
    id: row.event_id,
    proposalId: row.event_proposal_id,
    versionId: row.event_version_id,
    contributionId: row.event_contribution_id,
    userId: row.event_user_id,
    providerRef: row.event_provider_ref,
    eventType: row.event_event_type,
    amountCents: row.event_amount_cents,
    currency: FUNDING_CURRENCY,
    environment: SANDBOX_ENVIRONMENT,
    isSimulated: true,
    reason: row.event_reason,
    createdBy: row.event_created_by,
    createdAt: toIsoString(row.event_created_at),
  };
  const ledgerEntry: LedgerEntryRecord = {
    id: row.ledger_id,
    proposalId: row.event_proposal_id,
    versionId: row.event_version_id,
    contributionId: row.event_contribution_id,
    eventId: row.event_id,
    userId: row.event_user_id,
    entryKind: row.ledger_entry_kind,
    direction: row.ledger_direction,
    amountCents: row.event_amount_cents,
    currency: FUNDING_CURRENCY,
    environment: SANDBOX_ENVIRONMENT,
    isSimulated: true,
    createdAt: toIsoString(row.ledger_created_at),
  };
  return { event, ledgerEntry };
}

function assertPositiveCents(amountCents: number): void {
  if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_CENTS) {
    throw new Error('Funding amount must be a positive integer in USD cents');
  }
}

function assertSandboxInvariant(input: {
  currency?: string;
  environment?: string;
  isSimulated?: boolean;
}): void {
  if (input.currency !== undefined && input.currency !== FUNDING_CURRENCY) {
    throw new Error('Only USD currency is supported in sandbox ledger');
  }
  if (input.environment !== undefined && input.environment !== SANDBOX_ENVIRONMENT) {
    throw new Error('Only sandbox environment is supported in sandbox ledger');
  }
  if (input.isSimulated !== undefined && input.isSimulated !== true) {
    throw new Error('Sandbox ledger records must always be marked simulated');
  }
}

/**
 * Atomically records an immutable funding_event, matching ledger_entry, and audit_event.
 * Safe under concurrent duplicate idempotencyKey writes: identical requests replay with
 * replayed=true, while mismatched requests throw LedgerConflictError (HTTP 409).
 */
export async function recordFundingEventAndLedger(
  client: QueryableClient,
  input: RecordFundingEventInput,
): Promise<RecordFundingEventResult> {
  const idempotencyKey = idempotencyKeySchema.parse(input.idempotencyKey);
  const eventType = fundingEventTypeSchema.parse(input.eventType);
  assertPositiveCents(input.amountCents);
  assertSandboxInvariant(input);
  if (!input.requestHash || input.requestHash.trim().length === 0) {
    throw new Error('requestHash is required');
  }
  if (!input.providerRef || input.providerRef.trim().length === 0) {
    throw new Error('providerRef is required');
  }

  const { entryKind, direction } = EVENT_TO_LEDGER[eventType];
  const eventId = randomUUID();
  const ledgerEntryId = randomUUID();
  const auditEventId = randomUUID();
  const auditAction = (input.auditAction ?? `funding.${eventType}`).trim();
  const auditDetails =
    input.auditDetails !== undefined
      ? input.auditDetails
      : JSON.stringify({
          eventType,
          contributionId: input.contributionId,
          providerRef: input.providerRef,
          amountCents: input.amountCents,
          currency: FUNDING_CURRENCY,
          environment: SANDBOX_ENVIRONMENT,
          isSimulated: true,
        });

  const inserted = await client.query<JoinedEventRow>(
    `WITH inserted_event AS (
      INSERT INTO "funding_event" (
        id, "proposalId", "versionId", "contributionId", "userId",
        "idempotencyKey", "requestHash", "providerRef", "eventType",
        "amountCents", currency, environment, "isSimulated", reason, "createdBy"
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'USD', 'sandbox', true, $11, $12)
      ON CONFLICT ("idempotencyKey") DO NOTHING
      RETURNING
        id, "proposalId", "versionId", "contributionId", "userId",
        "idempotencyKey", "requestHash", "providerRef", "eventType",
        "amountCents", currency, environment, "isSimulated", reason, "createdBy", "createdAt"
    ),
    inserted_ledger AS (
      INSERT INTO "ledger_entry" (
        id, "proposalId", "versionId", "contributionId", "eventId", "userId",
        "entryKind", direction, "amountCents", currency, environment, "isSimulated", "createdAt"
      )
      SELECT
        $13, ie."proposalId", ie."versionId", ie."contributionId", ie.id, ie."userId",
        $14, $15, ie."amountCents", 'USD', 'sandbox', true, ie."createdAt"
      FROM inserted_event ie
      RETURNING
        id, "proposalId", "versionId", "contributionId", "eventId", "userId",
        "entryKind", direction, "amountCents", currency, environment, "isSimulated", "createdAt"
    ),
    inserted_audit AS (
      INSERT INTO "audit_event" (
        id, "proposalId", "versionId", "actorId", action, environment, "isSimulated", details, "createdAt"
      )
      SELECT
        $16, ie."proposalId", ie."versionId", ie."createdBy", $17, 'sandbox', true, $18, ie."createdAt"
      FROM inserted_event ie
    )
    SELECT
      ie.id AS event_id,
      ie."proposalId" AS event_proposal_id,
      ie."versionId" AS event_version_id,
      ie."contributionId" AS event_contribution_id,
      ie."userId" AS event_user_id,
      ie."idempotencyKey" AS event_idempotency_key,
      ie."requestHash" AS event_request_hash,
      ie."providerRef" AS event_provider_ref,
      ie."eventType" AS event_event_type,
      ie."amountCents" AS event_amount_cents,
      ie.currency AS event_currency,
      ie.environment AS event_environment,
      ie."isSimulated" AS event_is_simulated,
      ie.reason AS event_reason,
      ie."createdBy" AS event_created_by,
      ie."createdAt" AS event_created_at,
      il.id AS ledger_id,
      il."entryKind" AS ledger_entry_kind,
      il.direction AS ledger_direction,
      il."createdAt" AS ledger_created_at
    FROM inserted_event ie
    JOIN inserted_ledger il ON il."eventId" = ie.id`,
    [
      eventId,
      input.proposalId,
      input.versionId,
      input.contributionId,
      input.userId,
      idempotencyKey,
      input.requestHash,
      input.providerRef,
      eventType,
      input.amountCents,
      input.reason ?? null,
      input.createdBy,
      ledgerEntryId,
      entryKind,
      direction,
      auditEventId,
      auditAction,
      auditDetails,
    ],
  );

  if (inserted.rowCount === 1) {
    const mapped = mapJoinedRow(inserted.rows[0]);
    return { ...mapped, replayed: false };
  }

  const existingResult = await client.query<JoinedEventRow>(
    `SELECT
      fe.id AS event_id,
      fe."proposalId" AS event_proposal_id,
      fe."versionId" AS event_version_id,
      fe."contributionId" AS event_contribution_id,
      fe."userId" AS event_user_id,
      fe."idempotencyKey" AS event_idempotency_key,
      fe."requestHash" AS event_request_hash,
      fe."providerRef" AS event_provider_ref,
      fe."eventType" AS event_event_type,
      fe."amountCents" AS event_amount_cents,
      fe.currency AS event_currency,
      fe.environment AS event_environment,
      fe."isSimulated" AS event_is_simulated,
      fe.reason AS event_reason,
      fe."createdBy" AS event_created_by,
      fe."createdAt" AS event_created_at,
      le.id AS ledger_id,
      le."entryKind" AS ledger_entry_kind,
      le.direction AS ledger_direction,
      le."createdAt" AS ledger_created_at
    FROM "funding_event" fe
    JOIN "ledger_entry" le ON le."eventId" = fe.id
    WHERE fe."idempotencyKey" = $1`,
    [idempotencyKey],
  );

  if (existingResult.rowCount !== 1) {
    throw new LedgerConflictError('Idempotency key conflict occurred without an existing ledger record');
  }

  const existing = existingResult.rows[0];
  if (
    existing.event_request_hash !== input.requestHash ||
    existing.event_proposal_id !== input.proposalId ||
    existing.event_version_id !== input.versionId ||
    existing.event_user_id !== input.userId ||
    existing.event_event_type !== eventType ||
    existing.event_amount_cents !== input.amountCents ||
    existing.event_contribution_id !== input.contributionId ||
    existing.event_provider_ref !== input.providerRef
  ) {
    throw new LedgerConflictError('Idempotency key was already used with a different request payload');
  }

  const mapped = mapJoinedRow(existing);
  return { ...mapped, replayed: true };
}

export type RecordAuditEventInput = {
  proposalId: string;
  versionId?: string | null;
  actorId?: string | null;
  actorParticipantId?: string | null;
  action: string;
  environment?: 'sandbox' | 'pilot';
  isSimulated?: boolean;
  details?: string | null;
  statusTransition?: { previous: string; next: string; payerParticipantId?: string };
};

export async function recordAuditEvent(
  client: QueryableClient,
  input: RecordAuditEventInput,
): Promise<void> {
  const environment = input.environment ?? 'sandbox';
  if (environment !== 'sandbox' && environment !== 'pilot') {
    throw new Error('Audit event environment must be sandbox or pilot');
  }
  const isSimulated = environment === 'sandbox';
  if (input.isSimulated !== undefined && input.isSimulated !== isSimulated) {
    throw new Error(`Audit event isSimulated must be ${String(isSimulated)} for ${environment}`);
  }
  const action = input.action.trim();
  if (action.length === 0) {
    throw new Error('Audit event action must not be empty');
  }
  if (!input.actorId && !input.actorParticipantId) {
    throw new Error('Audit event requires actorId or actorParticipantId');
  }
  await client.query(
    `INSERT INTO "audit_event" (
      id, "proposalId", "versionId", "actorId", "actorParticipantId", action, environment, "isSimulated", details, "statusTransition"
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [randomUUID(), input.proposalId, input.versionId ?? null, input.actorId ?? null, input.actorParticipantId ?? null,
      action, environment, isSimulated, input.details ?? null, input.statusTransition ? JSON.stringify(input.statusTransition) : null],
  );
}

type FundingEventRow = {
  id: string;
  proposalId: string;
  versionId: string;
  contributionId: string;
  userId: string;
  providerRef: string;
  eventType: FundingEventType;
  amountCents: number;
  currency: 'USD';
  environment: 'sandbox';
  isSimulated: true;
  reason: string | null;
  createdBy: string;
  createdAt: Date | string;
};

type LedgerEntryRow = {
  id: string;
  proposalId: string;
  versionId: string;
  contributionId: string;
  eventId: string;
  userId: string;
  entryKind: LedgerEntryKind;
  direction: LedgerDirection;
  amountCents: number;
  currency: 'USD';
  environment: 'sandbox';
  isSimulated: true;
  createdAt: Date | string;
};

export async function readProposalLedger(
  client: QueryableClient,
  proposalId: string,
  versionId: string,
): Promise<{ events: FundingEventRecord[]; ledgerEntries: LedgerEntryRecord[] }> {
  const [eventsResult, entriesResult] = await Promise.all([
    client.query<FundingEventRow>(
      `SELECT
        id, "proposalId", "versionId", "contributionId", "userId",
        "providerRef", "eventType", "amountCents", currency, environment,
        "isSimulated", reason, "createdBy", "createdAt"
      FROM "funding_event"
      WHERE "proposalId" = $1 AND "versionId" = $2
      ORDER BY seq ASC`,
      [proposalId, versionId],
    ),
    client.query<LedgerEntryRow>(
      `SELECT
        id, "proposalId", "versionId", "contributionId", "eventId", "userId",
        "entryKind", direction, "amountCents", currency, environment,
        "isSimulated", "createdAt"
      FROM "ledger_entry"
      WHERE "proposalId" = $1 AND "versionId" = $2
      ORDER BY seq ASC`,
      [proposalId, versionId],
    ),
  ]);

  return {
    events: eventsResult.rows.map(row => ({
      ...row,
      currency: FUNDING_CURRENCY,
      environment: SANDBOX_ENVIRONMENT,
      isSimulated: true,
      createdAt: toIsoString(row.createdAt),
    })),
    ledgerEntries: entriesResult.rows.map(row => ({
      ...row,
      currency: FUNDING_CURRENCY,
      environment: SANDBOX_ENVIRONMENT,
      isSimulated: true,
      createdAt: toIsoString(row.createdAt),
    })),
  };
}
