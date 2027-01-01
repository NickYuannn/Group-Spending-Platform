import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { idParamsSchema } from '../shared/contracts.js';
import { deriveFundingSummary } from '../shared/sandbox.js';
import {
  confirmReimbursementSchema,
  correctReimbursementSchema,
  deriveOverallReimbursementStatus,
  disputeReimbursementSchema,
  externalSettlementSchema,
  nonBuyerReimbursementCents,
  overallConfirmationLabel,
  recordObservedReimbursementSchema,
  recordRefundSchema,
  reportReimbursementSchema,
  requestRefundSchema,
  sandboxSettleSchema,
  settlementWarning,
  type ReimbursementMethod,
  type SettlementRecordView,
  type SettlementSummary,
} from '../shared/settlement.js';
import { recordAnalyticsEvent } from './analytics.js';
import type { Auth } from './auth.js';
import { hashIdempotencyPayload, readProposalLedger, recordAuditEvent } from './ledger.js';
import { readRecipientSnapshot } from './payouts.js';
import {
  buildObligationsAndTotals,
  findSettlementEventByKey,
  insertSettlementEvent,
  loadVersionParticipants,
  readReimbursementEvents,
  type VersionParticipantRow,
} from './reimbursement.js';

type ProposalRow = {
  id: string;
  groupId: string;
  status: string;
  currentVersion: number;
  fundingVersionId: string | null;
  fundingStartedAt: Date | string | null;
  fundingExpiresAt: Date | string | null;
  cancelledAt: Date | string | null;
  expiredAt: Date | string | null;
  mode: 'sandbox' | 'pilot' | null;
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

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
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
    createdAt: toIso(row.createdAt)!,
  };
}

function isPilotReportableStatus(status: string): boolean {
  return status === 'PURCHASE_REPORTED' || status === 'EXTERNAL_SETTLEMENT_REPORTED';
}

export function registerSettlement(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string, sandboxEnabled = true) {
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
    if (/^\/api\/proposals\/[^/]+\/settlement(\/|$)/.test(pathname)) {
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
      `SELECT id, "groupId", status, "currentVersion", "fundingVersionId",
              "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt", mode
       FROM "proposal"
       WHERE id = $1
       ${readOnly ? 'FOR SHARE' : 'FOR UPDATE'}`,
      [proposalId],
    );
    if (!res.rowCount) return null;
    const row = res.rows[0];
    const member = await client.query(
      'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
      [row.groupId, userId],
    );
    return member.rowCount === 1 ? row : null;
  }

  async function loadVersionAndRecord(client: PoolClient, proposalId: string, version: number) {
    const vRes = await client.query(
      'SELECT id, version, "totalCents", "buyerId" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
      [proposalId, version],
    );
    if (!vRes.rowCount) return null;
    const v = vRes.rows[0];
    const participants = await loadVersionParticipants(client, v.id as string);
    const rec = await client.query<{ id: string; mode: 'sandbox' | 'pilot'; buyerId: string; finalTotalCents: number }>(
      'SELECT id, mode, "buyerId", "finalTotalCents" FROM "purchase_record" WHERE "proposalId" = $1 AND "versionId" = $2',
      [proposalId, v.id],
    );
    return {
      versionId: v.id as string,
      version: v.version as number,
      totalCents: v.totalCents === null ? null : Number(v.totalCents),
      buyerId: v.buyerId as string | null,
      participants,
      shares: participants
        .filter((p): p is VersionParticipantRow & { userId: string } => p.userId !== null)
        .map(p => ({ userId: p.userId, amountCents: p.amountCents ?? -1 })),
      purchaseRecord: rec.rowCount === 1 ? rec.rows[0] : null,
    };
  }

  async function buildSummary(client: PoolClient, proposal: ProposalRow): Promise<SettlementSummary | null> {
    const ctx = await loadVersionAndRecord(client, proposal.id, proposal.currentVersion);
    if (!ctx) return null;
    const rows = await client.query<SettlementDbRow>(
      `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId", "payerParticipantId",
              "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy", "createdByParticipantId", "createdAt"
       FROM "settlement"
       WHERE "proposalId" = $1 AND "versionId" = $2
       ORDER BY seq ASC`,
      [proposal.id, ctx.versionId],
    );
    const buyerShare = ctx.buyerId
      ? (ctx.participants.find(p => p.userId === ctx.buyerId)?.amountCents ?? 0)
      : 0;
    const nonBuyerRequiredCents = ctx.totalCents !== null && ctx.buyerId
      ? nonBuyerReimbursementCents(ctx.totalCents, buyerShare)
      : 0;
    const settlements = rows.rows.map(mapSettlement);
    const sandboxSettledCents = settlements
      .filter(s => s.mode === 'sandbox' && s.status === 'settled')
      .reduce((sum, s) => sum + s.amountCents, 0);
    const externalReportedCents = settlements
      .filter(s => s.mode === 'pilot' && s.status === 'self_reported_unverified')
      .reduce((sum, s) => sum + s.amountCents, 0);
    const mode = ctx.purchaseRecord?.mode ?? proposal.mode ?? null;
    const recipientSnapshot = await readRecipientSnapshot(client, 'proposal', proposal.id, ctx.versionId);

    const events = mode === 'pilot'
      ? await readReimbursementEvents(client, proposal.id, ctx.versionId, settlements, ctx.participants)
      : [];
    const { obligations, totals } = mode === 'pilot'
      ? buildObligationsAndTotals(ctx.buyerId, ctx.participants, events)
      : {
          obligations: [],
          totals: {
            owedCents: nonBuyerRequiredCents,
            reportedCents: 0,
            recipientRecordedCents: 0,
            adjustmentCents: 0,
            confirmedCents: 0,
            refundedCents: 0,
            netConfirmedCents: 0,
            outstandingCents: 0,
            overpaidCents: 0,
            pendingRefundRequestedCents: 0,
          },
        };
    const overallStatus = deriveOverallReimbursementStatus(mode, proposal.status, obligations);

    return {
      proposalId: proposal.id,
      versionId: ctx.versionId,
      version: ctx.version,
      status: proposal.status,
      mode,
      buyerId: ctx.buyerId,
      nonBuyerRequiredCents,
      sandboxSettledCents,
      externalReportedCents,
      remainingExternalUnreportedCents: Math.max(0, nonBuyerRequiredCents - externalReportedCents),
      isSimulated: mode === 'sandbox',
      verified: mode === 'sandbox' && proposal.status === 'SETTLED' && sandboxSettledCents === nonBuyerRequiredCents,
      warning: settlementWarning(mode),
      settlements,
      subjectType: 'proposal',
      bankVerified: false,
      overallStatus,
      confirmationLabel: overallConfirmationLabel(overallStatus),
      recipientSnapshot,
      totals,
      obligations,
      events,
    };
  }

  async function validateSettlementTarget(
    client: PoolClient,
    proposalId: string,
    versionId: string,
    settlementId: string | undefined,
    payerParticipantId: string,
    participants: readonly VersionParticipantRow[],
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    if (!settlementId) return { ok: true };
    const res = await client.query<{
      id: string;
      proposalId: string;
      versionId: string;
      mode: string;
      payerId: string | null;
      payerParticipantId: string | null;
    }>(
      `SELECT id, "proposalId", "versionId", mode, "payerId", "payerParticipantId"
       FROM "settlement"
       WHERE id = $1`,
      [settlementId],
    );
    if (res.rowCount !== 1) return { ok: false, status: 404, error: 'Referenced settlement report not found' };
    const s = res.rows[0];
    if (s.proposalId !== proposalId || s.versionId !== versionId || s.mode !== 'pilot') {
      return { ok: false, status: 409, error: 'Referenced settlement report does not belong to this pilot proposal version' };
    }
    const target = participants.find(p => p.participantId === payerParticipantId);
    const matchesPayer =
      s.payerParticipantId === payerParticipantId
      || (s.payerParticipantId === null && target?.userId !== null && s.payerId === target?.userId);
    if (!matchesPayer) {
      return { ok: false, status: 409, error: 'Referenced settlement report does not match the specified participant' };
    }
    return { ok: true };
  }

  app.get('/api/proposals/:id/settlement', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId, true);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const summary = await buildSummary(client, proposal);
      await client.query('COMMIT');
      return summary;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/settlement/sandbox', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    if (!sandboxEnabled) return reply.code(403).send({ error: 'Sandbox simulation is disabled on this server.' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = sandboxSettleSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid sandbox settlement request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const ctx = await loadVersionAndRecord(client, proposal.id, proposal.currentVersion);
      if (!ctx || !ctx.shares.some(s => s.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (!ctx.buyerId || ctx.buyerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the designated buyer can trigger sandbox settlement' });
      }

      const requestHash = hashIdempotencyPayload({
        action: 'sandbox_settle',
        proposalId: proposal.id,
        versionId: ctx.versionId,
        userId,
        reference: input.data.reference ?? null,
      });

      const existingKey = await client.query<SettlementDbRow>(
        `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId", "payerParticipantId",
                "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy", "createdByParticipantId", "createdAt"
         FROM "settlement"
         WHERE "idempotencyKey" = $1`,
        [input.data.idempotencyKey],
      );
      if (existingKey.rowCount === 1) {
        const rec = existingKey.rows[0];
        if (rec.proposalId !== proposal.id || rec.versionId !== ctx.versionId || rec.createdBy !== userId || rec.requestHash !== requestHash) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const summary = await buildSummary(client, proposal);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }

      if (proposal.status === 'SETTLED') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Sandbox settlement has already been completed for this version' });
      }
      if (proposal.status !== 'PURCHASE_RECORDED' || proposal.mode !== 'sandbox' || !ctx.purchaseRecord || ctx.purchaseRecord.mode !== 'sandbox') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Sandbox settlement requires PURCHASE_RECORDED status in sandbox mode' });
      }
      if (proposal.fundingVersionId !== ctx.versionId || ctx.totalCents === null
        || ctx.purchaseRecord.buyerId !== ctx.buyerId || ctx.purchaseRecord.finalTotalCents !== ctx.totalCents) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Simulated funding and purchase must match the approved version' });
      }

      const { events, ledgerEntries } = await readProposalLedger(client, proposal.id, ctx.versionId);
      const funding = deriveFundingSummary({
        proposalId: proposal.id,
        versionId: ctx.versionId,
        version: ctx.version,
        status: 'READY_FOR_CHECKOUT',
        totalCents: ctx.totalCents,
        buyerId: ctx.buyerId,
        shares: ctx.shares,
        fundingStartedAt: toIso(proposal.fundingStartedAt),
        fundingExpiresAt: toIso(proposal.fundingExpiresAt),
        cancelledAt: toIso(proposal.cancelledAt),
        expiredAt: toIso(proposal.expiredAt),
        events,
        ledgerEntries,
      });
      if (!funding.checkoutEligible || funding.availableCents !== funding.requiredCents) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Simulated funding is no longer available for settlement' });
      }

      await client.query(
        `INSERT INTO "settlement" (
          id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId",
          "idempotencyKey", "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy"
        )
        VALUES ($1, $2, $3, $4, 'sandbox', $5, NULL, $6, $7, $8, 'USD', 'settled', true, true, $9, $10)`,
        [
          randomUUID(),
          proposal.id,
          ctx.versionId,
          ctx.purchaseRecord.id,
          ctx.buyerId,
          input.data.idempotencyKey,
          requestHash,
          funding.requiredCents,
          input.data.reference ?? (funding.requiredCents === 0 ? 'No simulated reimbursement due' : 'Simulated buyer reimbursement'),
          userId,
        ],
      );

      const updated = await client.query<ProposalRow>(
        `UPDATE "proposal"
         SET status = 'SETTLED', "settledAt" = clock_timestamp()
         WHERE id = $1
         RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                   "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt", mode`,
        [proposal.id],
      );
      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: ctx.versionId,
        actorId: userId,
        action: 'settlement.sandbox_settled',
        statusTransition: { previous: proposal.status, next: updated.rows[0].status },
        environment: 'sandbox',
        isSimulated: true,
        details: JSON.stringify({
          idempotencyKey: input.data.idempotencyKey,
          requestHash,
          amountCents: funding.requiredCents,
          isSimulated: true,
          verified: true,
        }),
      });
      await recordAnalyticsEvent(client, {
        eventName: 'sandbox_settled', mode: 'sandbox', groupId: proposal.groupId,
        proposalId: proposal.id, versionId: ctx.versionId,
      });
      const summary = await buildSummary(client, updated.rows[0]);
      await client.query('COMMIT');
      return reply.code(201).send(summary);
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

  async function handleParticipantReport(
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
    actionName: 'external_settlement' | 'reimbursement_report',
  ) {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const ctx = await loadVersionAndRecord(client, proposal.id, proposal.currentVersion);
      const callerParticipant = ctx?.participants.find(p => p.userId === userId) ?? null;
      if (!ctx || !callerParticipant) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (!ctx.buyerId || !ctx.purchaseRecord || ctx.purchaseRecord.mode !== 'pilot') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'External reimbursement reports require a pilot purchased proposal' });
      }
      if (!isPilotReportableStatus(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'External reimbursement cannot be reported in current status' });
      }
      if (userId === ctx.buyerId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Non-buyer participants report their external reimbursements' });
      }
      if (input.payerParticipantId && input.payerParticipantId !== callerParticipant.participantId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'You can only report your own reimbursement obligation' });
      }

      const requestHash = hashIdempotencyPayload({
        action: actionName,
        proposalId: proposal.id,
        versionId: ctx.versionId,
        userId,
        amountCents: input.amountCents,
        method: input.method ?? null,
        reference: input.reference ?? null,
        occurredAt: input.occurredAt ?? null,
        note: input.note ?? null,
      });

      const existingSettlement = await client.query<SettlementDbRow>(
        `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId", "payerParticipantId",
                "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy", "createdByParticipantId", "createdAt"
         FROM "settlement"
         WHERE "idempotencyKey" = $1`,
        [input.idempotencyKey],
      );
      if (existingSettlement.rowCount === 1) {
        const rec = existingSettlement.rows[0];
        if (rec.proposalId !== proposal.id || rec.versionId !== ctx.versionId || rec.createdBy !== userId || rec.requestHash !== requestHash) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const summary = await buildSummary(client, proposal);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }

      const existingEvent = await findSettlementEventByKey(client, input.idempotencyKey);
      if (existingEvent) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
      }

      const snapshot = await readRecipientSnapshot(client, 'proposal', proposal.id, ctx.versionId);
      const settlementId = randomUUID();
      await client.query(
        `INSERT INTO "settlement" (
          id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId", "payerParticipantId",
          "idempotencyKey", "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy"
        )
        VALUES ($1, $2, $3, $4, 'pilot', $5, $6, $7, $8, $9, $10, 'USD', 'self_reported_unverified', false, false, $11, $12)`,
        [
          settlementId,
          proposal.id,
          ctx.versionId,
          ctx.purchaseRecord.id,
          ctx.buyerId,
          userId,
          callerParticipant.participantId,
          input.idempotencyKey,
          requestHash,
          input.amountCents,
          input.reference ?? null,
          userId,
        ],
      );

      await insertSettlementEvent(client, {
        proposalId: proposal.id,
        versionId: ctx.versionId,
        settlementId,
        recipientSnapshotId: snapshot?.id ?? null,
        payerParticipantId: callerParticipant.participantId,
        recipientUserId: ctx.buyerId,
        eventType: 'reported',
        attribution: 'participant_reported',
        direction: 'memo',
        amountCents: input.amountCents,
        method: input.method ?? null,
        reference: input.reference ?? null,
        note: input.note ?? null,
        occurredAt: input.occurredAt ?? null,
        actorUserId: userId,
        actorParticipantId: callerParticipant.participantId,
        idempotencyKey: input.idempotencyKey,
        requestHash,
      });

      const updated = await client.query<ProposalRow>(
        `UPDATE "proposal"
         SET status = 'EXTERNAL_SETTLEMENT_REPORTED', "settledAt" = COALESCE("settledAt", clock_timestamp())
         WHERE id = $1
         RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                   "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt", mode`,
        [proposal.id],
      );
      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: ctx.versionId,
        actorId: userId,
        action: 'settlement.external_reported',
        statusTransition: { previous: proposal.status, next: updated.rows[0].status, payerParticipantId: callerParticipant.participantId },
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({
          idempotencyKey: input.idempotencyKey,
          payerParticipantId: callerParticipant.participantId,
          recipientSnapshotId: snapshot?.id ?? null,
          method: input.method ?? null,
          amountCents: input.amountCents,
          verified: false,
          bankVerified: false,
          isSimulated: false,
        }),
      });
      const summary = await buildSummary(client, updated.rows[0]);
      await client.query('COMMIT');
      return reply.code(201).send(summary);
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

  // Preserved #14 endpoint (backward-compatible)
  app.post('/api/proposals/:id/settlement/external', async (request, reply) => {
    const input = externalSettlementSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid external payment report' });
    return handleParticipantReport(request, reply, input.data, 'external_settlement');
  });

  // New M7 structured participant report endpoint
  app.post('/api/proposals/:id/settlement/report', async (request, reply) => {
    const input = reportReimbursementSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid reimbursement report' });
    return handleParticipantReport(request, reply, input.data, 'reimbursement_report');
  });

  async function runRecipientEventEndpoint(
    request: FastifyRequest,
    reply: import('fastify').FastifyReply,
    params: {
      expectedVersion: number;
      payerParticipantId: string;
      settlementId?: string;
      idempotencyKey: string;
      eventType: 'confirmed' | 'disputed' | 'recipient_recorded' | 'corrected' | 'refunded';
      attribution: 'recipient_confirmed' | 'recipient_disputed' | 'recipient_recorded' | 'recipient_correction' | 'recipient_refunded';
      direction: 'credit' | 'debit' | 'memo';
      amountCents: number;
      method?: ReimbursementMethod;
      reference?: string;
      occurredAt?: string;
      note?: string;
      auditAction: string;
      requestHashPayload: Record<string, unknown>;
      checkBalance?: (netConfirmedCents: number) => string | null;
    },
  ) {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const idParsed = idParamsSchema.safeParse(request.params);
    if (!idParsed.success) return reply.code(404).send({ error: 'Not found' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, idParsed.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const ctx = await loadVersionAndRecord(client, proposal.id, proposal.currentVersion);
      if (!ctx || !ctx.participants.some(p => p.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== params.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (!ctx.buyerId || !ctx.purchaseRecord || ctx.purchaseRecord.mode !== 'pilot') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'External reimbursement tracking requires a pilot purchased proposal' });
      }
      if (!isPilotReportableStatus(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Reimbursement actions are not available in current proposal status' });
      }
      if (userId !== ctx.buyerId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the designated recipient (buyer) can perform this action' });
      }

      const target = ctx.participants.find(p => p.participantId === params.payerParticipantId);
      if (!target) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Participant obligation not found on current version' });
      }
      if (target.userId === ctx.buyerId) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Buyer share is not an external reimbursement obligation' });
      }

      const requestHash = hashIdempotencyPayload({
        ...params.requestHashPayload,
        proposalId: proposal.id,
        versionId: ctx.versionId,
        userId,
        payerParticipantId: params.payerParticipantId,
      });

      const existingEvent = await findSettlementEventByKey(client, params.idempotencyKey);
      if (existingEvent) {
        if (
          existingEvent.proposalId !== proposal.id
          || existingEvent.versionId !== ctx.versionId
          || existingEvent.actorUserId !== userId
          || existingEvent.requestHash !== requestHash
        ) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const summary = await buildSummary(client, proposal);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }

      const existingSettlementKey = await client.query('SELECT 1 FROM "settlement" WHERE "idempotencyKey" = $1', [params.idempotencyKey]);
      if (existingSettlementKey.rowCount === 1) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
      }

      const validTarget = await validateSettlementTarget(
        client,
        proposal.id,
        ctx.versionId,
        params.settlementId,
        params.payerParticipantId,
        ctx.participants,
      );
      if (!validTarget.ok) {
        await client.query('ROLLBACK');
        return reply.code(validTarget.status).send({ error: validTarget.error });
      }

      if (params.checkBalance) {
        const legacyRows = await client.query<SettlementDbRow>(
          `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId", "payerParticipantId",
                  "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy", "createdByParticipantId", "createdAt"
           FROM "settlement"
           WHERE "proposalId" = $1 AND "versionId" = $2
           ORDER BY seq ASC`,
          [proposal.id, ctx.versionId],
        );
        const events = await readReimbursementEvents(client, proposal.id, ctx.versionId, legacyRows.rows.map(mapSettlement), ctx.participants);
        const { obligations } = buildObligationsAndTotals(ctx.buyerId, ctx.participants, events);
        const own = obligations.find(o => o.participantId === params.payerParticipantId);
        const balanceError = params.checkBalance(own?.netConfirmedCents ?? 0);
        if (balanceError) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: balanceError });
        }
      }

      const snapshot = await readRecipientSnapshot(client, 'proposal', proposal.id, ctx.versionId);
      const buyerParticipant = ctx.participants.find(p => p.userId === userId);
      await insertSettlementEvent(client, {
        proposalId: proposal.id,
        versionId: ctx.versionId,
        settlementId: params.settlementId ?? null,
        recipientSnapshotId: snapshot?.id ?? null,
        payerParticipantId: params.payerParticipantId,
        recipientUserId: ctx.buyerId,
        eventType: params.eventType,
        attribution: params.attribution,
        direction: params.direction,
        amountCents: params.amountCents,
        method: params.method ?? null,
        reference: params.reference ?? null,
        note: params.note ?? null,
        occurredAt: params.occurredAt ?? null,
        actorUserId: userId,
        actorParticipantId: buyerParticipant?.participantId ?? null,
        idempotencyKey: params.idempotencyKey,
        requestHash,
      });

      let currentProposal = proposal;
      if (proposal.status === 'PURCHASE_REPORTED' && ['confirmed', 'recipient_recorded'].includes(params.eventType)) {
        const updated = await client.query<ProposalRow>(
          `UPDATE "proposal"
           SET status = 'EXTERNAL_SETTLEMENT_REPORTED', "settledAt" = COALESCE("settledAt", clock_timestamp())
           WHERE id = $1
           RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                     "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt", mode`,
          [proposal.id],
        );
        currentProposal = updated.rows[0];
      }

      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: ctx.versionId,
        actorId: userId,
        action: params.auditAction,
        statusTransition: { previous: proposal.status, next: currentProposal.status, payerParticipantId: params.payerParticipantId },
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({
          idempotencyKey: params.idempotencyKey,
          payerParticipantId: params.payerParticipantId,
          recipientSnapshotId: snapshot?.id ?? null,
          eventType: params.eventType,
          direction: params.direction,
          method: params.method ?? null,
          amountCents: params.amountCents,
          verified: false,
          bankVerified: false,
          isSimulated: false,
        }),
      });

      const summary = await buildSummary(client, currentProposal);
      await client.query('COMMIT');
      return reply.code(201).send(summary);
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

  app.post('/api/proposals/:id/settlement/confirm', async (request, reply) => {
    const input = confirmReimbursementSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid reimbursement confirmation' });
    return runRecipientEventEndpoint(request, reply, {
      expectedVersion: input.data.expectedVersion,
      payerParticipantId: input.data.payerParticipantId,
      settlementId: input.data.settlementId,
      idempotencyKey: input.data.idempotencyKey,
      eventType: 'confirmed',
      attribution: 'recipient_confirmed',
      direction: 'credit',
      amountCents: input.data.confirmedAmountCents,
      method: input.data.method,
      reference: input.data.reference,
      occurredAt: input.data.occurredAt,
      note: input.data.note,
      auditAction: 'settlement.recipient_confirmed',
      requestHashPayload: {
        action: 'confirm',
        settlementId: input.data.settlementId ?? null,
        confirmedAmountCents: input.data.confirmedAmountCents,
        method: input.data.method ?? null,
        reference: input.data.reference ?? null,
        occurredAt: input.data.occurredAt ?? null,
        note: input.data.note ?? null,
      },
    });
  });

  app.post('/api/proposals/:id/settlement/dispute', async (request, reply) => {
    const input = disputeReimbursementSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid reimbursement dispute' });
    return runRecipientEventEndpoint(request, reply, {
      expectedVersion: input.data.expectedVersion,
      payerParticipantId: input.data.payerParticipantId,
      settlementId: input.data.settlementId,
      idempotencyKey: input.data.idempotencyKey,
      eventType: 'disputed',
      attribution: 'recipient_disputed',
      direction: 'memo',
      amountCents: input.data.amountCents ?? 0,
      note: input.data.note,
      auditAction: 'settlement.recipient_disputed',
      requestHashPayload: {
        action: 'dispute',
        settlementId: input.data.settlementId ?? null,
        amountCents: input.data.amountCents ?? 0,
        note: input.data.note,
      },
    });
  });

  app.post('/api/proposals/:id/settlement/record', async (request, reply) => {
    const input = recordObservedReimbursementSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid observed payment record' });
    return runRecipientEventEndpoint(request, reply, {
      expectedVersion: input.data.expectedVersion,
      payerParticipantId: input.data.payerParticipantId,
      idempotencyKey: input.data.idempotencyKey,
      eventType: 'recipient_recorded',
      attribution: 'recipient_recorded',
      direction: 'credit',
      amountCents: input.data.amountCents,
      method: input.data.method,
      reference: input.data.reference,
      occurredAt: input.data.occurredAt,
      note: input.data.note,
      auditAction: 'settlement.recipient_recorded',
      requestHashPayload: {
        action: 'record_observed',
        amountCents: input.data.amountCents,
        method: input.data.method,
        reference: input.data.reference ?? null,
        occurredAt: input.data.occurredAt ?? null,
        note: input.data.note ?? null,
      },
    });
  });

  app.post('/api/proposals/:id/settlement/correct', async (request, reply) => {
    const input = correctReimbursementSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid reimbursement correction' });
    return runRecipientEventEndpoint(request, reply, {
      expectedVersion: input.data.expectedVersion,
      payerParticipantId: input.data.payerParticipantId,
      idempotencyKey: input.data.idempotencyKey,
      eventType: 'corrected',
      attribution: 'recipient_correction',
      direction: input.data.direction,
      amountCents: input.data.amountCents,
      note: input.data.note,
      auditAction: 'settlement.recipient_corrected',
      requestHashPayload: {
        action: 'correct',
        direction: input.data.direction,
        amountCents: input.data.amountCents,
        note: input.data.note,
      },
      checkBalance: input.data.direction === 'debit'
        ? (netConfirmedCents) =>
            input.data.amountCents > netConfirmedCents
              ? 'Debit correction cannot reduce net confirmed amount below zero'
              : null
        : undefined,
    });
  });

  app.post('/api/proposals/:id/settlement/refund', async (request, reply) => {
    const input = recordRefundSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid manual refund record' });
    return runRecipientEventEndpoint(request, reply, {
      expectedVersion: input.data.expectedVersion,
      payerParticipantId: input.data.payerParticipantId,
      idempotencyKey: input.data.idempotencyKey,
      eventType: 'refunded',
      attribution: 'recipient_refunded',
      direction: 'debit',
      amountCents: input.data.amountCents,
      method: input.data.method,
      reference: input.data.reference,
      occurredAt: input.data.occurredAt,
      note: input.data.note,
      auditAction: 'settlement.recipient_refunded',
      requestHashPayload: {
        action: 'refund',
        amountCents: input.data.amountCents,
        method: input.data.method ?? null,
        reference: input.data.reference ?? null,
        occurredAt: input.data.occurredAt ?? null,
        note: input.data.note ?? null,
      },
      checkBalance: (netConfirmedCents) =>
        input.data.amountCents > netConfirmedCents
          ? 'Refund amount cannot exceed net confirmed amount'
          : null,
    });
  });

  app.post('/api/proposals/:id/settlement/refund-request', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = requestRefundSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid refund request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const ctx = await loadVersionAndRecord(client, proposal.id, proposal.currentVersion);
      const callerParticipant = ctx?.participants.find(p => p.userId === userId) ?? null;
      if (!ctx || !callerParticipant) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (!ctx.buyerId || !ctx.purchaseRecord || ctx.purchaseRecord.mode !== 'pilot') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Refund requests require a pilot purchased proposal' });
      }
      if (!isPilotReportableStatus(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Refund requests are not available in current proposal status' });
      }

      const isBuyer = userId === ctx.buyerId;
      const targetParticipantId = input.data.payerParticipantId ?? callerParticipant.participantId;
      if (!isBuyer && targetParticipantId !== callerParticipant.participantId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'You can only request a refund for your own obligation' });
      }
      const target = ctx.participants.find(p => p.participantId === targetParticipantId);
      if (!target) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Participant obligation not found on current version' });
      }
      if (target.userId === ctx.buyerId) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Buyer share is not an external reimbursement obligation' });
      }

      const requestHash = hashIdempotencyPayload({
        action: 'refund_request',
        proposalId: proposal.id,
        versionId: ctx.versionId,
        userId,
        payerParticipantId: targetParticipantId,
        amountCents: input.data.amountCents,
        note: input.data.note,
      });

      const existingEvent = await findSettlementEventByKey(client, input.data.idempotencyKey);
      if (existingEvent) {
        if (
          existingEvent.proposalId !== proposal.id
          || existingEvent.versionId !== ctx.versionId
          || existingEvent.actorUserId !== userId
          || existingEvent.requestHash !== requestHash
        ) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const summary = await buildSummary(client, proposal);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }

      const legacyRows = await client.query<SettlementDbRow>(
        `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId", "payerParticipantId",
                "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy", "createdByParticipantId", "createdAt"
         FROM "settlement"
         WHERE "proposalId" = $1 AND "versionId" = $2
         ORDER BY seq ASC`,
        [proposal.id, ctx.versionId],
      );
      const events = await readReimbursementEvents(client, proposal.id, ctx.versionId, legacyRows.rows.map(mapSettlement), ctx.participants);
      const { obligations } = buildObligationsAndTotals(ctx.buyerId, ctx.participants, events);
      const own = obligations.find(o => o.participantId === targetParticipantId);
      if (input.data.amountCents > (own?.netConfirmedCents ?? 0)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Refund request cannot exceed net confirmed amount' });
      }

      const snapshot = await readRecipientSnapshot(client, 'proposal', proposal.id, ctx.versionId);
      await insertSettlementEvent(client, {
        proposalId: proposal.id,
        versionId: ctx.versionId,
        recipientSnapshotId: snapshot?.id ?? null,
        payerParticipantId: targetParticipantId,
        recipientUserId: ctx.buyerId,
        eventType: 'refund_requested',
        attribution: isBuyer ? 'recipient_refund_requested' : 'participant_refund_requested',
        direction: 'memo',
        amountCents: input.data.amountCents,
        note: input.data.note,
        actorUserId: userId,
        actorParticipantId: callerParticipant.participantId,
        idempotencyKey: input.data.idempotencyKey,
        requestHash,
      });

      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: ctx.versionId,
        actorId: userId,
        action: 'settlement.refund_requested',
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({
          idempotencyKey: input.data.idempotencyKey,
          payerParticipantId: targetParticipantId,
          recipientSnapshotId: snapshot?.id ?? null,
          amountCents: input.data.amountCents,
          verified: false,
          bankVerified: false,
          isSimulated: false,
        }),
      });

      const summary = await buildSummary(client, proposal);
      await client.query('COMMIT');
      return reply.code(201).send(summary);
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
