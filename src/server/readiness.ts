import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { idParamsSchema } from '../shared/contracts.js';
import {
  DEFAULT_REMINDER_AFTER_HOURS,
  acknowledgeEarlyPurchaseSchema,
  buildEventNotificationDedupeKey,
  buildReminderDedupeKey,
  deriveReadinessState,
  formatReadinessUsd,
  isApprovedReadinessStatus,
  updateNotificationPreferencesSchema,
  type InAppNotificationView,
  type NotificationPreferenceView,
  type NotificationType,
  type ProposalReadinessSummary,
  type PurchaseEarlyAckView,
  type ReadinessEventInput,
} from '../shared/readiness.js';
import type { ReimbursementEventView, SettlementRecordView } from '../shared/settlement.js';
import type { Auth } from './auth.js';
import { hashIdempotencyPayload, recordAuditEvent, type QueryableClient } from './ledger.js';
import { readRecipientSnapshot } from './payouts.js';
import {
  loadVersionParticipants,
  readReimbursementEvents,
  type VersionParticipantRow,
} from './reimbursement.js';

type ProposalRow = {
  id: string;
  groupId: string;
  status: string;
  currentVersion: number;
  mode: 'sandbox' | 'pilot' | null;
};

type VersionRow = {
  id: string;
  version: number;
  item: string;
  totalCents: number | null;
  buyerId: string | null;
};

type EarlyAckDbRow = {
  id: string;
  seq: string | number;
  proposalId: string;
  versionId: string;
  buyerUserId: string;
  outstandingCents: number;
  unpaidCount: number;
  disputedCount: number;
  partialCount: number;
  reportedUnconfirmedCount: number;
  reason: string | null;
  acknowledgedAt: Date | string;
  idempotencyKey: string;
  requestHash: string;
};

type NotificationDbRow = {
  id: string;
  proposalId: string | null;
  versionId: string | null;
  type: NotificationType;
  dedupeKey: string;
  title: string;
  body: string;
  createdAt: Date | string;
  readAt: Date | string | null;
};

type PreferenceDbRow = {
  userId: string;
  paymentActivityEnabled: boolean;
  reminderEnabled: boolean;
  reminderAfterHours: number;
  updatedAt: Date | string;
};

type SettlementDbRow = {
  id: string;
  proposalId: string;
  versionId: string;
  purchaseRecordId: string;
  mode: 'sandbox' | 'pilot';
  recipientId: string;
  payerId: string | null;
  payerParticipantId: string | null;
  requestHash: string;
  amountCents: number;
  currency: 'USD';
  status: 'settled' | 'self_reported_unverified';
  isSimulated: boolean;
  verified: boolean;
  reference: string | null;
  createdBy: string | null;
  createdByParticipantId: string | null;
  createdAt: Date | string;
};

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoNullable(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function mapEarlyAck(row: EarlyAckDbRow): PurchaseEarlyAckView {
  return {
    id: row.id,
    seq: Number(row.seq),
    proposalId: row.proposalId,
    versionId: row.versionId,
    buyerUserId: row.buyerUserId,
    outstandingCents: Number(row.outstandingCents),
    unpaidCount: Number(row.unpaidCount),
    disputedCount: Number(row.disputedCount),
    partialCount: Number(row.partialCount),
    reportedUnconfirmedCount: Number(row.reportedUnconfirmedCount),
    reason: row.reason,
    acknowledgedAt: toIso(row.acknowledgedAt),
  };
}

function mapNotification(row: NotificationDbRow): InAppNotificationView {
  return {
    id: row.id,
    proposalId: row.proposalId,
    versionId: row.versionId,
    type: row.type,
    dedupeKey: row.dedupeKey,
    title: row.title,
    body: row.body,
    createdAt: toIso(row.createdAt),
    readAt: toIsoNullable(row.readAt),
  };
}

function mapSettlement(row: SettlementDbRow): SettlementRecordView {
  return {
    id: row.id,
    proposalId: row.proposalId,
    versionId: row.versionId,
    purchaseRecordId: row.purchaseRecordId,
    mode: row.mode,
    recipientId: row.recipientId,
    payerId: row.payerId,
    payerParticipantId: row.payerParticipantId,
    amountCents: Number(row.amountCents),
    currency: 'USD',
    status: row.status,
    isSimulated: row.isSimulated,
    verified: row.verified,
    reference: row.reference,
    createdBy: row.createdBy,
    createdByParticipantId: row.createdByParticipantId,
    createdAt: toIso(row.createdAt),
  };
}

function truncateText(text: string, maxLen: number): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

function eventToReadinessInput(e: ReimbursementEventView): ReadinessEventInput {
  return {
    id: e.id,
    seq: e.seq,
    versionId: e.versionId,
    payerParticipantId: e.payerParticipantId,
    recipientSnapshotId: e.recipientSnapshotId,
    eventType: e.eventType,
    direction: e.direction,
    amountCents: e.amountCents,
    note: e.note,
    createdAt: e.createdAt,
  };
}

export async function readNotificationPreferences(
  client: QueryableClient,
  userId: string,
): Promise<NotificationPreferenceView> {
  const res = await client.query<PreferenceDbRow>(
    `SELECT "userId", "paymentActivityEnabled", "reminderEnabled", "reminderAfterHours", "updatedAt"
     FROM "notification_preference"
     WHERE "userId" = $1`,
    [userId],
  );
  if (res.rowCount !== 1) {
    return {
      paymentActivityEnabled: true,
      reminderEnabled: true,
      reminderAfterHours: DEFAULT_REMINDER_AFTER_HOURS,
      updatedAt: null,
    };
  }
  const row = res.rows[0];
  return {
    paymentActivityEnabled: row.paymentActivityEnabled,
    reminderEnabled: row.reminderEnabled,
    reminderAfterHours: Number(row.reminderAfterHours),
    updatedAt: toIso(row.updatedAt),
  };
}

export type EmitPaymentNotificationInput = {
  userId: string;
  proposalId: string | null;
  versionId: string | null;
  type: NotificationType;
  dedupeKey: string;
  title: string;
  body: string;
  createdAt?: string | null;
};

/**
 * Inserts a deduplicated in-app notification respecting user preferences.
 * Never throws on duplicate dedupeKey; never sends paid SMS/email.
 */
export async function emitPaymentNotification(
  client: QueryableClient,
  input: EmitPaymentNotificationInput,
): Promise<boolean> {
  const prefs = await readNotificationPreferences(client, input.userId);
  if (input.type === 'unreviewed_report_reminder') {
    if (!prefs.reminderEnabled) return false;
  } else if (!prefs.paymentActivityEnabled) {
    return false;
  }

  const title = truncateText(input.title.trim(), 200);
  const body = truncateText(input.body.trim(), 1000);
  if (!title || !body) return false;

  const res = input.createdAt
    ? await client.query(
        `INSERT INTO "in_app_notification" (id, "userId", "proposalId", "versionId", type, "dedupeKey", title, body, "createdAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT ("dedupeKey") DO NOTHING`,
        [randomUUID(), input.userId, input.proposalId, input.versionId, input.type, input.dedupeKey, title, body, input.createdAt],
      )
    : await client.query(
        `INSERT INTO "in_app_notification" (id, "userId", "proposalId", "versionId", type, "dedupeKey", title, body, "createdAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp())
         ON CONFLICT ("dedupeKey") DO NOTHING`,
        [randomUUID(), input.userId, input.proposalId, input.versionId, input.type, input.dedupeKey, title, body],
      );
  return (res.rowCount ?? 0) > 0;
}

async function readAllPriorVersionEvents(
  client: QueryableClient,
  proposalId: string,
  currentVersionId: string,
): Promise<ReadinessEventInput[]> {
  const res = await client.query<{
    id: string;
    seq: string | number;
    versionId: string | null;
    payerParticipantId: string;
    recipientSnapshotId: string | null;
    eventType: ReimbursementEventView['eventType'];
    direction: ReimbursementEventView['direction'];
    amountCents: number;
    note: string | null;
    createdAt: Date | string;
  }>(
    `SELECT id, seq, "versionId", "payerParticipantId", "recipientSnapshotId",
            "eventType", direction, "amountCents", note, "createdAt"
     FROM "settlement_event"
     WHERE "proposalId" = $1 AND ("versionId" IS NULL OR "versionId" <> $2)
     ORDER BY seq ASC`,
    [proposalId, currentVersionId],
  );
  return res.rows.map(row => ({
    id: row.id,
    seq: Number(row.seq),
    versionId: row.versionId,
    payerParticipantId: row.payerParticipantId,
    recipientSnapshotId: row.recipientSnapshotId,
    eventType: row.eventType,
    direction: row.direction,
    amountCents: Number(row.amountCents),
    note: row.note,
    createdAt: toIso(row.createdAt),
  }));
}

async function loadPreviousVersionTotal(
  client: QueryableClient,
  proposalId: string,
  currentVersion: number,
): Promise<number | null> {
  if (currentVersion <= 1) return null;
  const res = await client.query<{ totalCents: number | null }>(
    `SELECT "totalCents"
     FROM "proposal_version"
     WHERE "proposalId" = $1 AND version < $2 AND "totalCents" IS NOT NULL
     ORDER BY version DESC
     LIMIT 1`,
    [proposalId, currentVersion],
  );
  if (res.rowCount !== 1 || res.rows[0].totalCents === null) return null;
  return Number(res.rows[0].totalCents);
}

async function loadProposalReadinessContext(
  client: PoolClient,
  proposal: ProposalRow,
): Promise<{
  version: VersionRow;
  participants: VersionParticipantRow[];
  events: ReimbursementEventView[];
  priorVersionEvents: ReadinessEventInput[];
  previousTotalCents: number | null;
  purchaseFinalTotalCents: number | null;
  recipientSnapshotId: string | null;
  earlyAckHistory: PurchaseEarlyAckView[];
  nowMs: number;
} | null> {
  const vRes = await client.query<VersionRow>(
    `SELECT id, version, item, "totalCents", "buyerId"
     FROM "proposal_version"
     WHERE "proposalId" = $1 AND version = $2`,
    [proposal.id, proposal.currentVersion],
  );
  if (vRes.rowCount !== 1) return null;
  const version: VersionRow = {
    id: vRes.rows[0].id,
    version: Number(vRes.rows[0].version),
    item: vRes.rows[0].item,
    totalCents: vRes.rows[0].totalCents === null ? null : Number(vRes.rows[0].totalCents),
    buyerId: vRes.rows[0].buyerId,
  };

  const nowRes = await client.query<{ now: Date | string }>('SELECT clock_timestamp() AS now');
  const nowMs = nowRes.rows[0].now instanceof Date
    ? nowRes.rows[0].now.getTime()
    : Date.parse(String(nowRes.rows[0].now));

  const participants = await loadVersionParticipants(client, version.id);
  const legacyRes = await client.query<SettlementDbRow>(
    `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId", "payerParticipantId",
            "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy", "createdByParticipantId", "createdAt"
     FROM "settlement"
     WHERE "proposalId" = $1 AND "versionId" = $2
     ORDER BY seq ASC`,
    [proposal.id, version.id],
  );
  const events = proposal.mode === 'pilot'
    ? await readReimbursementEvents(client, proposal.id, version.id, legacyRes.rows.map(mapSettlement), participants)
    : [];
  const priorVersionEvents = proposal.mode === 'sandbox'
    ? []
    : await readAllPriorVersionEvents(client, proposal.id, version.id);
  const previousTotalCents = await loadPreviousVersionTotal(client, proposal.id, version.version);

  const recRes = await client.query<{ finalTotalCents: number }>(
    `SELECT "finalTotalCents" FROM "purchase_record" WHERE "proposalId" = $1 AND "versionId" = $2`,
    [proposal.id, version.id],
  );
  const purchaseFinalTotalCents = recRes.rowCount === 1 ? Number(recRes.rows[0].finalTotalCents) : null;

  const snapshot = await readRecipientSnapshot(client, 'proposal', proposal.id, version.id);

  const ackRes = await client.query<EarlyAckDbRow>(
    `SELECT id, seq, "proposalId", "versionId", "buyerUserId",
            "outstandingCents", "unpaidCount", "disputedCount", "partialCount",
            "reportedUnconfirmedCount", reason, "acknowledgedAt", "idempotencyKey", "requestHash"
     FROM "purchase_early_ack"
     WHERE "proposalId" = $1 AND "versionId" = $2
     ORDER BY seq DESC`,
    [proposal.id, version.id],
  );

  return {
    version,
    participants,
    events,
    priorVersionEvents,
    previousTotalCents,
    purchaseFinalTotalCents,
    recipientSnapshotId: snapshot?.id ?? null,
    earlyAckHistory: ackRes.rows.map(mapEarlyAck),
    nowMs,
  };
}

function buildPaymentNotificationContent(
  item: string,
  participantName: string,
  event: ReimbursementEventView,
): { type: Exclude<NotificationType, 'unreviewed_report_reminder'>; targetRole: 'recipient' | 'payer'; title: string; body: string } | null {
  const amount = formatReadinessUsd(event.amountCents);
  const safeItem = truncateText(item, 60);
  const safeName = truncateText(participantName, 60);

  switch (event.eventType) {
    case 'reported':
      return {
        type: 'payment_reported',
        targetRole: 'recipient',
        title: `Payment reported: ${safeItem}`,
        body: `${safeName} reported sending ${amount} (unverified — not bank-verified). Review and confirm or dispute once checked.`,
      };
    case 'confirmed':
      return {
        type: 'payment_confirmed',
        targetRole: 'payer',
        title: `Payment confirmed: ${safeItem}`,
        body: `The buyer confirmed receiving ${amount} for your share (manual confirmation — not bank-verified).`,
      };
    case 'recipient_recorded':
      return {
        type: 'payment_confirmed',
        targetRole: 'payer',
        title: `Payment recorded: ${safeItem}`,
        body: `The buyer recorded receiving ${amount} toward your share (manual record — not bank-verified).`,
      };
    case 'disputed':
      return {
        type: 'payment_disputed',
        targetRole: 'payer',
        title: `Payment disputed: ${safeItem}`,
        body: `The buyer disputed a payment report for your share${event.amountCents > 0 ? ` (${amount})` : ''}. Check the proposal readiness view for details.`,
      };
    case 'refund_requested':
      return {
        type: 'refund_requested',
        targetRole: event.attribution === 'participant_refund_requested' ? 'recipient' : 'payer',
        title: `Refund requested: ${safeItem}`,
        body: event.attribution === 'participant_refund_requested'
          ? `${safeName} requested a ${amount} manual refund (not bank-verified).`
          : `The buyer noted a ${amount} manual refund request on your share (not bank-verified).`,
      };
    case 'refunded':
      return {
        type: 'refunded',
        targetRole: 'payer',
        title: `Refund recorded: ${safeItem}`,
        body: `The buyer recorded a ${amount} manual refund for your share (not bank-verified).`,
      };
    case 'corrected':
      return null;
  }
}

async function syncProposalNotifications(
  client: PoolClient,
  proposal: ProposalRow,
  ctx: NonNullable<Awaited<ReturnType<typeof loadProposalReadinessContext>>>,
  readiness: ReturnType<typeof deriveReadinessState>,
  filterTargetUserId?: string,
): Promise<void> {
  if (proposal.mode !== 'pilot') return;

  const participantById = new Map(ctx.participants.map(p => [p.participantId, p]));

  // 1. Sync payment activity notifications from settlement_event rows (deduplicated by dedupeKey).
  for (const event of ctx.events) {
    const content = buildPaymentNotificationContent(
      ctx.version.item,
      participantById.get(event.payerParticipantId)?.displayName ?? 'A participant',
      event,
    );
    if (!content) continue;
    const payerUserId = participantById.get(event.payerParticipantId)?.userId ?? null;
    const targetUserId = content.targetRole === 'recipient' ? event.recipientUserId : payerUserId;
    if (!targetUserId) continue;
    if (filterTargetUserId && targetUserId !== filterTargetUserId) continue;

    await emitPaymentNotification(client, {
      userId: targetUserId,
      proposalId: proposal.id,
      versionId: ctx.version.id,
      type: content.type,
      dedupeKey: buildEventNotificationDedupeKey(event.id, content.type, targetUserId),
      title: content.title,
      body: content.body,
      createdAt: event.createdAt,
    });
  }

  // 2. Lazily emit deduplicated reminders for buyer's due unreviewed payment reports.
  if (ctx.version.buyerId && (!filterTargetUserId || ctx.version.buyerId === filterTargetUserId)) {
    const buyerPrefs = await readNotificationPreferences(client, ctx.version.buyerId);
    if (buyerPrefs.reminderEnabled) {
      for (const obligation of readiness.obligations) {
        if (!obligation.isReminderEligible || !obligation.unreviewedReportEventId) continue;
        const safeItem = truncateText(ctx.version.item, 60);
        const safeName = truncateText(obligation.displayName, 60);
        const amount = formatReadinessUsd(obligation.reportedCents > 0 ? obligation.reportedCents : obligation.owedCents);
        await emitPaymentNotification(client, {
          userId: ctx.version.buyerId,
          proposalId: proposal.id,
          versionId: ctx.version.id,
          type: 'unreviewed_report_reminder',
          dedupeKey: buildReminderDedupeKey(
            proposal.id,
            ctx.version.id,
            obligation.participantId,
            obligation.unreviewedReportEventId,
          ),
          title: `Reminder: unreviewed payment for ${safeItem}`,
          body: `${safeName} reported a payment (${amount}, not bank-verified) over ${buyerPrefs.reminderAfterHours}h ago. Please confirm or dispute it.`,
        });
      }
    }
  }
}

export function registerReadiness(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const expectedOrigin = new URL(baseURL).origin;

  async function actor(request: FastifyRequest): Promise<string | null> {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  function invalidOrigin(request: FastifyRequest): boolean {
    return !['GET', 'HEAD'].includes(request.method)
      && !!request.headers.origin
      && request.headers.origin !== expectedOrigin;
  }

  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0];
    if (
      /^\/api\/proposals\/[^/]+\/readiness(\/|$)/.test(pathname)
      || pathname === '/api/notifications'
      || /^\/api\/notifications\/[^/]+\/read\/?$/.test(pathname)
      || pathname === '/api/account/notification-preferences'
    ) {
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      if (invalidOrigin(request)) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
  });

  async function lockProposalForMember(
    client: PoolClient,
    proposalId: string,
    userId: string,
    readOnly = false,
  ): Promise<ProposalRow | null> {
    const res = await client.query<ProposalRow>(
      `SELECT id, "groupId", status, "currentVersion", mode
       FROM "proposal"
       WHERE id = $1
       ${readOnly ? 'FOR SHARE' : 'FOR UPDATE'}`,
      [proposalId],
    );
    if (res.rowCount !== 1) return null;
    const row = res.rows[0];
    const member = await client.query(
      'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
      [row.groupId, userId],
    );
    return member.rowCount === 1 ? row : null;
  }

  async function buildSummaryForProposal(
    client: PoolClient,
    proposal: ProposalRow,
    callerUserId: string,
    syncReminders: boolean,
  ): Promise<ProposalReadinessSummary | null> {
    const ctx = await loadProposalReadinessContext(client, proposal);
    if (!ctx) return null;

    const buyerPrefs = ctx.version.buyerId
      ? await readNotificationPreferences(client, ctx.version.buyerId)
      : {
          paymentActivityEnabled: true,
          reminderEnabled: true,
          reminderAfterHours: DEFAULT_REMINDER_AFTER_HOURS,
          updatedAt: null,
        };

    const readiness = deriveReadinessState({
      status: proposal.status,
      mode: proposal.mode,
      versionId: ctx.version.id,
      totalCents: ctx.version.totalCents,
      buyerId: ctx.version.buyerId,
      participants: ctx.participants,
      events: ctx.events.map(eventToReadinessInput),
      priorVersionEvents: ctx.priorVersionEvents,
      previousTotalCents: ctx.previousTotalCents,
      purchaseFinalTotalCents: ctx.purchaseFinalTotalCents,
      currentRecipientSnapshotId: ctx.recipientSnapshotId,
      nowMs: ctx.nowMs,
      reminderAfterHours: buyerPrefs.reminderAfterHours,
    });

    if (syncReminders && proposal.mode === 'pilot') {
      await syncProposalNotifications(client, proposal, ctx, readiness);
    }

    const canAcknowledgeEarly =
      proposal.mode !== 'sandbox'
      && ctx.version.buyerId === callerUserId
      && isApprovedReadinessStatus(proposal.status)
      && readiness.needsEarlyPurchaseAck;

    const visibleReminderHours = ctx.version.buyerId === callerUserId
      ? buyerPrefs.reminderAfterHours
      : DEFAULT_REMINDER_AFTER_HOURS;

    return {
      proposalId: proposal.id,
      versionId: ctx.version.id,
      version: ctx.version.version,
      item: ctx.version.item,
      status: proposal.status,
      buyerId: ctx.version.buyerId,
      totalCents: ctx.version.totalCents,
      recipientSnapshotId: ctx.recipientSnapshotId,
      reminderAfterHours: visibleReminderHours,
      earlyAck: ctx.earlyAckHistory[0] ?? null,
      earlyAckHistory: ctx.earlyAckHistory,
      canAcknowledgeEarly,
      ...readiness,
    };
  }

  app.get('/api/proposals/:id/readiness', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId, true);
      if (!proposal) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const summary = await buildSummaryForProposal(client, proposal, userId, true);
      await client.query('COMMIT');
      return summary;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/readiness/acknowledge-early', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = acknowledgeEarlyPurchaseSchema.safeParse(request.body);
    if (!input.success) {
      return reply.code(400).send({ error: input.error.issues[0]?.message ?? 'Invalid early-purchase acknowledgement' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId, false);
      if (!proposal) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const ctx = await loadProposalReadinessContext(client, proposal);
      if (!ctx || !ctx.participants.some(p => p.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (!ctx.version.buyerId || ctx.version.buyerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the designated buyer can acknowledge an early purchase' });
      }

      const requestHash = hashIdempotencyPayload({
        action: 'acknowledge_early_purchase',
        proposalId: proposal.id,
        versionId: ctx.version.id,
        userId,
        reason: input.data.reason ?? null,
      });

      const existingKey = await client.query<EarlyAckDbRow>(
        `SELECT id, seq, "proposalId", "versionId", "buyerUserId",
                "outstandingCents", "unpaidCount", "disputedCount", "partialCount",
                "reportedUnconfirmedCount", reason, "acknowledgedAt", "idempotencyKey", "requestHash"
         FROM "purchase_early_ack"
         WHERE "idempotencyKey" = $1`,
        [input.data.idempotencyKey],
      );
      if (existingKey.rowCount === 1) {
        const rec = existingKey.rows[0];
        if (
          rec.proposalId !== proposal.id
          || rec.versionId !== ctx.version.id
          || rec.buyerUserId !== userId
          || rec.requestHash !== requestHash
        ) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const summary = await buildSummaryForProposal(client, proposal, userId, false);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }

      if (proposal.mode === 'sandbox') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Sandbox proposals use simulated prefunding and do not accept manual early-purchase acknowledgements' });
      }
      if (!isApprovedReadinessStatus(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Unanimous participant approval is required before acknowledging an early purchase' });
      }

      const buyerPrefs = await readNotificationPreferences(client, userId);
      const readiness = deriveReadinessState({
        status: proposal.status,
        mode: proposal.mode,
        versionId: ctx.version.id,
        totalCents: ctx.version.totalCents,
        buyerId: ctx.version.buyerId,
        participants: ctx.participants,
        events: ctx.events.map(eventToReadinessInput),
        priorVersionEvents: ctx.priorVersionEvents,
        previousTotalCents: ctx.previousTotalCents,
        purchaseFinalTotalCents: ctx.purchaseFinalTotalCents,
        currentRecipientSnapshotId: ctx.recipientSnapshotId,
        nowMs: ctx.nowMs,
        reminderAfterHours: buyerPrefs.reminderAfterHours,
      });

      if (readiness.isReadyToPurchase) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'All non-buyer obligations are already recipient-confirmed; early-purchase acknowledgement is not needed' });
      }

      const ackId = randomUUID();
      await client.query(
        `INSERT INTO "purchase_early_ack" (
          id, "proposalId", "versionId", "buyerUserId",
          "outstandingCents", "unpaidCount", "disputedCount", "partialCount",
          "reportedUnconfirmedCount", reason, "acknowledgedAt", "idempotencyKey", "requestHash"
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, clock_timestamp(), $11, $12)`,
        [
          ackId,
          proposal.id,
          ctx.version.id,
          userId,
          readiness.totals.outstandingCents,
          readiness.unpaidCount,
          readiness.disputedCount,
          readiness.partialCount,
          readiness.reportedUnconfirmedCount,
          input.data.reason ?? null,
          input.data.idempotencyKey,
          requestHash,
        ],
      );

      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: ctx.version.id,
        actorId: userId,
        action: 'readiness.early_purchase_acknowledged',
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({
          ackId,
          outstandingCents: readiness.totals.outstandingCents,
          unpaidCount: readiness.unpaidCount,
          disputedCount: readiness.disputedCount,
          partialCount: readiness.partialCount,
          reportedUnconfirmedCount: readiness.reportedUnconfirmedCount,
          bankVerified: false,
          isSimulated: false,
        }),
      });

      const summary = await buildSummaryForProposal(client, proposal, userId, false);
      await client.query('COMMIT');
      return reply.code(201).send(summary);
    } catch (error) {
      await client.query('ROLLBACK');
      if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === '23505') {
        return reply.code(409).send({ error: 'Duplicate early-purchase acknowledgement idempotency key' });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  app.get('/api/notifications', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Lazily sync payment activity and due reminders across the user's active pilot proposals.
      const proposalsRes = await client.query<ProposalRow>(
        `SELECT DISTINCT p.id, p."groupId", p.status, p."currentVersion", p.mode
         FROM "proposal" p
         JOIN "proposal_version" pv ON pv."proposalId" = p.id AND pv.version = p."currentVersion"
         JOIN "membership" m ON m."groupId" = p."groupId" AND m."userId" = $1
         LEFT JOIN "proposal_participant" pp ON pp."versionId" = pv.id AND pp."userId" = $1
         WHERE p.mode = 'pilot'
           AND (pv."buyerId" = $1 OR pp."userId" = $1)`,
        [userId],
      );

      const userPrefs = await readNotificationPreferences(client, userId);
      for (const proposal of proposalsRes.rows) {
        const ctx = await loadProposalReadinessContext(client, proposal);
        if (!ctx) continue;
        const readiness = deriveReadinessState({
          status: proposal.status,
          mode: proposal.mode,
          versionId: ctx.version.id,
          totalCents: ctx.version.totalCents,
          buyerId: ctx.version.buyerId,
          participants: ctx.participants,
          events: ctx.events.map(eventToReadinessInput),
          priorVersionEvents: ctx.priorVersionEvents,
          previousTotalCents: ctx.previousTotalCents,
          purchaseFinalTotalCents: ctx.purchaseFinalTotalCents,
          currentRecipientSnapshotId: ctx.recipientSnapshotId,
          nowMs: ctx.nowMs,
          reminderAfterHours: userPrefs.reminderAfterHours,
        });
        await syncProposalNotifications(client, proposal, ctx, readiness, userId);
      }

      const listRes = await client.query<NotificationDbRow>(
        `SELECT id, "proposalId", "versionId", type, "dedupeKey", title, body, "createdAt", "readAt"
         FROM "in_app_notification"
         WHERE "userId" = $1
         ORDER BY "createdAt" DESC, id DESC
         LIMIT 100`,
        [userId],
      );
      const unreadRes = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM "in_app_notification"
         WHERE "userId" = $1 AND "readAt" IS NULL`,
        [userId],
      );

      await client.query('COMMIT');
      return {
        notifications: listRes.rows.map(mapNotification),
        unreadCount: Number(unreadRes.rows[0]?.count ?? '0'),
        preferences: userPrefs,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/notifications/:id/read', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const res = await pool.query<NotificationDbRow>(
      `UPDATE "in_app_notification"
       SET "readAt" = COALESCE("readAt", clock_timestamp())
       WHERE id = $1 AND "userId" = $2
       RETURNING id, "proposalId", "versionId", type, "dedupeKey", title, body, "createdAt", "readAt"`,
      [params.data.id, userId],
    );
    if (res.rowCount !== 1) return reply.code(404).send({ error: 'Not found' });
    return { notification: mapNotification(res.rows[0]) };
  });

  app.get('/api/account/notification-preferences', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const preferences = await readNotificationPreferences(pool, userId);
    return { preferences };
  });

  app.patch('/api/account/notification-preferences', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const parsed = updateNotificationPreferencesSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid notification preferences' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await readNotificationPreferences(client, userId);
      const nextPaymentActivity = parsed.data.paymentActivityEnabled ?? current.paymentActivityEnabled;
      const nextReminderEnabled = parsed.data.reminderEnabled ?? current.reminderEnabled;
      const nextReminderAfterHours = parsed.data.reminderAfterHours ?? current.reminderAfterHours;

      const res = await client.query<PreferenceDbRow>(
        `INSERT INTO "notification_preference" ("userId", "paymentActivityEnabled", "reminderEnabled", "reminderAfterHours", "updatedAt")
         VALUES ($1, $2, $3, $4, clock_timestamp())
         ON CONFLICT ("userId") DO UPDATE
         SET "paymentActivityEnabled" = EXCLUDED."paymentActivityEnabled",
             "reminderEnabled" = EXCLUDED."reminderEnabled",
             "reminderAfterHours" = EXCLUDED."reminderAfterHours",
             "updatedAt" = clock_timestamp()
         RETURNING "userId", "paymentActivityEnabled", "reminderEnabled", "reminderAfterHours", "updatedAt"`,
        [userId, nextPaymentActivity, nextReminderEnabled, nextReminderAfterHours],
      );
      await client.query('COMMIT');
      const row = res.rows[0];
      return {
        preferences: {
          paymentActivityEnabled: row.paymentActivityEnabled,
          reminderEnabled: row.reminderEnabled,
          reminderAfterHours: Number(row.reminderAfterHours),
          updatedAt: toIso(row.updatedAt),
        },
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}
