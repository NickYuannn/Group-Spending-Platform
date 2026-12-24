import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { idParamsSchema } from '../shared/contracts.js';
import { deriveFundingSummary } from '../shared/sandbox.js';
import {
  externalSettlementSchema,
  nonBuyerReimbursementCents,
  sandboxSettleSchema,
  settlementWarning,
  type SettlementRecordView,
  type SettlementSummary,
} from '../shared/settlement.js';
import type { Auth } from './auth.js';
import { hashIdempotencyPayload, readProposalLedger, recordAuditEvent } from './ledger.js';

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
  requestHash: string;
  amountCents: number;
  currency: 'USD';
  status: 'settled' | 'self_reported_unverified';
  isSimulated: boolean;
  verified: boolean;
  reference: string | null;
  createdBy: string;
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
    amountCents: row.amountCents,
    currency: 'USD',
    status: row.status,
    isSimulated: row.isSimulated,
    verified: row.verified,
    reference: row.reference,
    createdBy: row.createdBy,
    createdAt: toIso(row.createdAt)!,
  };
}

export function registerSettlement(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  async function actor(request: FastifyRequest): Promise<string | null> {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  function invalidOrigin(request: FastifyRequest): boolean {
    return !['GET', 'HEAD'].includes(request.method)
      && !!request.headers.origin
      && request.headers.origin !== new URL(baseURL).origin;
  }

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
    const parts = await client.query<{ userId: string; amountCents: number | null }>(
      'SELECT "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "userId" COLLATE "C"',
      [v.id],
    );
    const rec = await client.query<{ id: string; mode: 'sandbox' | 'pilot'; buyerId: string; finalTotalCents: number }>(
      'SELECT id, mode, "buyerId", "finalTotalCents" FROM "purchase_record" WHERE "proposalId" = $1 AND "versionId" = $2',
      [proposalId, v.id],
    );
    return {
      versionId: v.id as string,
      version: v.version as number,
      totalCents: v.totalCents as number | null,
      buyerId: v.buyerId as string | null,
      shares: parts.rows.map(p => ({ userId: p.userId, amountCents: p.amountCents ?? -1 })),
      purchaseRecord: rec.rowCount === 1 ? rec.rows[0] : null,
    };
  }

  async function buildSummary(client: PoolClient, proposal: ProposalRow): Promise<SettlementSummary | null> {
    const ctx = await loadVersionAndRecord(client, proposal.id, proposal.currentVersion);
    if (!ctx) return null;
    const rows = await client.query<SettlementDbRow>(
      `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId",
              "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy", "createdAt"
       FROM "settlement"
       WHERE "proposalId" = $1 AND "versionId" = $2
       ORDER BY seq ASC`,
      [proposal.id, ctx.versionId],
    );
    const buyerShare = ctx.buyerId ? (ctx.shares.find(s => s.userId === ctx.buyerId)?.amountCents ?? 0) : 0;
    const nonBuyerRequiredCents = ctx.totalCents !== null && ctx.buyerId ? nonBuyerReimbursementCents(ctx.totalCents, buyerShare) : 0;
    const settlements = rows.rows.map(mapSettlement);
    const sandboxSettledCents = settlements
      .filter(s => s.mode === 'sandbox' && s.status === 'settled')
      .reduce((sum, s) => sum + s.amountCents, 0);
    const externalReportedCents = settlements
      .filter(s => s.mode === 'pilot' && s.status === 'self_reported_unverified')
      .reduce((sum, s) => sum + s.amountCents, 0);
    const mode = ctx.purchaseRecord?.mode ?? proposal.mode ?? null;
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
    };
  }

  app.get('/api/proposals/:id/settlement', async (request, reply) => {
    reply.header('cache-control', 'no-store');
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
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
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
        `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId",
                "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy", "createdAt"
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
        // Zero-reimbursement settlements have an audit event rather than a positive-amount row.
        const replay = await client.query(
          `SELECT 1 FROM "audit_event"
           WHERE "proposalId" = $1 AND "versionId" = $2 AND "actorId" = $3
             AND action = 'settlement.sandbox_settled'
             AND details::jsonb @> jsonb_build_object(
               'amountCents', 0, 'idempotencyKey', $4::text, 'requestHash', $5::text
             )`,
          [proposal.id, ctx.versionId, userId, input.data.idempotencyKey, requestHash],
        );
        if (replay.rowCount === 1) {
          const summary = await buildSummary(client, proposal);
          await client.query('COMMIT');
          return reply.code(200).send(summary);
        }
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

      // If non-buyer required reimbursement > 0, record the single sandbox settlement row
      if (funding.requiredCents > 0) {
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
            input.data.reference ?? 'Simulated buyer reimbursement',
            userId,
          ],
        );
      }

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

  app.post('/api/proposals/:id/settlement/external', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = externalSettlementSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid external payment report' });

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
      if (!ctx.buyerId || !ctx.purchaseRecord || ctx.purchaseRecord.mode !== 'pilot') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'External reimbursement reports require a pilot purchased proposal' });
      }
      if (!['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED'].includes(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'External reimbursement cannot be reported in current status' });
      }
      if (userId === ctx.buyerId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Non-buyer participants report their external reimbursements' });
      }

      const requestHash = hashIdempotencyPayload({
        action: 'external_settlement',
        proposalId: proposal.id,
        versionId: ctx.versionId,
        userId,
        amountCents: input.data.amountCents,
        reference: input.data.reference,
      });
      const existingKey = await client.query<SettlementDbRow>(
        `SELECT id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId",
                "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy", "createdAt"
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

      await client.query(
        `INSERT INTO "settlement" (
          id, "proposalId", "versionId", "purchaseRecordId", mode, "recipientId", "payerId",
          "idempotencyKey", "requestHash", "amountCents", currency, status, "isSimulated", verified, reference, "createdBy"
        )
        VALUES ($1, $2, $3, $4, 'pilot', $5, $6, $7, $8, $9, 'USD', 'self_reported_unverified', false, false, $10, $11)`,
        [
          randomUUID(),
          proposal.id,
          ctx.versionId,
          ctx.purchaseRecord.id,
          ctx.buyerId,
          userId,
          input.data.idempotencyKey,
          requestHash,
          input.data.amountCents,
          input.data.reference,
          userId,
        ],
      );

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
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({
          idempotencyKey: input.data.idempotencyKey,
          amountCents: input.data.amountCents,
          verified: false,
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
  });
}
