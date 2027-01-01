import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { idParamsSchema } from '../shared/contracts.js';
import {
  DEFAULT_FUNDING_TTL_MS,
  FUNDING_CURRENCY,
  SANDBOX_ENVIRONMENT,
  cancelFundingSchema,
  completeRefundsSchema,
  contributionParamsSchema,
  deriveFundingSummary,
  requiredPrefundingCents,
  settlePendingSchema,
  simulateContributionSchema,
  startFundingSchema,
  type CheckoutEligibility,
  type FundingEventRecord,
  type FundingSummary,
} from '../shared/sandbox.js';
import type { Auth } from './auth.js';
import {
  LedgerConflictError,
  hashIdempotencyPayload,
  readProposalLedger,
  recordAuditEvent,
  recordFundingEventAndLedger,
} from './ledger.js';
import { MockSandboxPaymentProvider, type SandboxPaymentProvider } from './sandboxProvider.js';

export type FundingOptions = {
  provider?: SandboxPaymentProvider;
  fundingTtlMs?: number;
  enabled?: boolean;
};

type ProposalLockRow = {
  id: string;
  groupId: string;
  status: string;
  currentVersion: number;
  fundingVersionId: string | null;
  fundingStartedAt: Date | string | null;
  fundingExpiresAt: Date | string | null;
  cancelledAt: Date | string | null;
  expiredAt: Date | string | null;
};

type VersionContext = {
  id: string;
  version: number;
  totalCents: number | null;
  buyerId: string | null;
  shares: { userId: string; amountCents: number }[];
};

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function derivedChildKey(prefix: string, baseKey: string, contributionId: string): string {
  const hash = hashIdempotencyPayload({ prefix, baseKey, contributionId }).slice(0, 32);
  return `${prefix}-${hash}`;
}

function latestEventsByContribution(events: readonly FundingEventRecord[]): Map<string, FundingEventRecord> {
  const map = new Map<string, FundingEventRecord>();
  for (const event of events) {
    map.set(event.contributionId, event);
  }
  return map;
}

export function registerFunding(
  app: FastifyInstance,
  auth: Auth,
  pool: Pool,
  baseURL: string,
  options: FundingOptions = {},
) {
  const provider = options.provider ?? new MockSandboxPaymentProvider();
  const fundingTtlMs = options.fundingTtlMs ?? DEFAULT_FUNDING_TTL_MS;
  const sandboxEnabled = options.enabled ?? true;
  if (!Number.isInteger(fundingTtlMs) || fundingTtlMs <= 0) {
    throw new Error('fundingTtlMs must be a positive integer');
  }

  async function actor(request: FastifyRequest): Promise<string | null> {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  function invalidOrigin(request: FastifyRequest): boolean {
    return !['GET', 'HEAD'].includes(request.method)
      && !!request.headers.origin
      && request.headers.origin !== new URL(baseURL).origin;
  }

  async function isGroupMember(client: PoolClient, groupId: string, userId: string): Promise<boolean> {
    const result = await client.query(
      'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
      [groupId, userId],
    );
    return result.rowCount === 1;
  }

  async function lockProposalForMember(
    client: PoolClient,
    proposalId: string,
    userId: string,
  ): Promise<ProposalLockRow | null> {
    const result = await client.query<ProposalLockRow>(
      `SELECT id, "groupId", status, "currentVersion", "fundingVersionId",
              "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt"
       FROM "proposal"
       WHERE id = $1
       FOR UPDATE`,
      [proposalId],
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    if (!await isGroupMember(client, row.groupId, userId)) return null;
    return row;
  }

  async function loadVersionContext(
    client: PoolClient,
    proposalId: string,
    versionOrId: { version: number } | { versionId: string },
  ): Promise<VersionContext | null> {
    const versionResult = 'versionId' in versionOrId
      ? await client.query(
          'SELECT id, version, "totalCents", "buyerId" FROM "proposal_version" WHERE "proposalId" = $1 AND id = $2',
          [proposalId, versionOrId.versionId],
        )
      : await client.query(
          'SELECT id, version, "totalCents", "buyerId" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
          [proposalId, versionOrId.version],
        );
    if (!versionResult.rowCount) return null;
    const row = versionResult.rows[0];
    const participants = await client.query<{ userId: string | null; amountCents: number | null }>(
      'SELECT "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "participantId" COLLATE "C"',
      [row.id],
    );
    // Sandbox prefunding only supports registered accounts; fail closed cleanly on mixed guest proposals.
    if (participants.rows.some(p => p.userId === null)) return null;
    return {
      id: row.id as string,
      version: row.version as number,
      totalCents: row.totalCents as number | null,
      buyerId: row.buyerId as string | null,
      shares: participants.rows.map(p => ({ userId: p.userId!, amountCents: p.amountCents ?? -1 })),
    };
  }

  function hasValidApprovedSplit(version: VersionContext): boolean {
    if (version.totalCents === null || !version.buyerId || version.shares.length === 0) return false;
    if (version.shares.some(s => !Number.isInteger(s.amountCents) || s.amountCents < 0)) return false;
    if (!version.shares.some(s => s.userId === version.buyerId)) return false;
    return version.shares.reduce((sum, s) => sum + s.amountCents, 0) === version.totalCents;
  }

  async function buildSummary(
    client: PoolClient,
    proposal: ProposalLockRow,
    version: VersionContext,
  ): Promise<FundingSummary> {
    const { events, ledgerEntries } = await readProposalLedger(client, proposal.id, version.id);
    return deriveFundingSummary({
      proposalId: proposal.id,
      versionId: version.id,
      version: version.version,
      status: proposal.status,
      totalCents: version.totalCents!,
      buyerId: version.buyerId!,
      shares: version.shares,
      fundingStartedAt: toIso(proposal.fundingStartedAt),
      fundingExpiresAt: toIso(proposal.fundingExpiresAt),
      cancelledAt: toIso(proposal.cancelledAt),
      expiredAt: toIso(proposal.expiredAt),
      events,
      ledgerEntries,
    });
  }

  async function reverseActiveFunding(
    client: PoolClient,
    proposal: ProposalLockRow,
    version: VersionContext,
    input: { actorId: string; reason: string; delayed: boolean; baseKey: string; prefix: string },
  ): Promise<{ hadRefundPending: boolean; hadRefunded: boolean }> {
    const { events, ledgerEntries } = await readProposalLedger(client, proposal.id, version.id);
    const latestByContribution = latestEventsByContribution(events);

    const netByContribution = new Map<string, { userId: string; netCents: number }>();
    for (const entry of ledgerEntries) {
      const current = netByContribution.get(entry.contributionId) ?? { userId: entry.userId, netCents: 0 };
      if (entry.entryKind === 'deposit_succeeded' && entry.direction === 'credit') {
        current.netCents += entry.amountCents;
      } else if (entry.entryKind === 'refund_succeeded' && entry.direction === 'debit') {
        current.netCents -= entry.amountCents;
      }
      netByContribution.set(entry.contributionId, current);
    }

    let hadRefundPending = false;
    let hadRefunded = false;

    for (const [contributionId, latestEvent] of latestByContribution.entries()) {
      if (latestEvent.eventType === 'pending') {
        const key = derivedChildKey(`${input.prefix}-p`, input.baseKey, contributionId);
        const settled = provider.settlePending({
          contributionId,
          amountCents: latestEvent.amountCents,
          currency: FUNDING_CURRENCY,
          outcome: 'failed',
        });
        await recordFundingEventAndLedger(client, {
          proposalId: proposal.id,
          versionId: version.id,
          contributionId,
          userId: latestEvent.userId,
          idempotencyKey: key,
          requestHash: hashIdempotencyPayload({
            action: 'cancel_pending',
            proposalId: proposal.id,
            versionId: version.id,
            contributionId,
            reason: input.reason,
          }),
          providerRef: settled.providerRef,
          eventType: 'failed',
          amountCents: latestEvent.amountCents,
          reason: input.reason,
          createdBy: input.actorId,
          auditAction: `${input.prefix}.pending_cancelled`,
          auditDetails: JSON.stringify({ contributionId, reason: input.reason, isSimulated: true }),
        });
      } else if (latestEvent.eventType === 'refund_pending') {
        hadRefundPending = true;
      }
    }

    for (const [contributionId, state] of netByContribution.entries()) {
      if (state.netCents <= 0) continue;
      const latestEvent = latestByContribution.get(contributionId);
      if (latestEvent?.eventType === 'refund_pending') {
        hadRefundPending = true;
        continue;
      }
      const key = derivedChildKey(`${input.prefix}-r`, input.baseKey, contributionId);
      const refund = provider.createRefund({
        contributionId,
        amountCents: state.netCents,
        currency: FUNDING_CURRENCY,
        delayed: input.delayed,
        reason: input.reason,
      });
      await recordFundingEventAndLedger(client, {
        proposalId: proposal.id,
        versionId: version.id,
        contributionId,
        userId: state.userId,
        idempotencyKey: key,
        requestHash: hashIdempotencyPayload({
          action: 'refund',
          proposalId: proposal.id,
          versionId: version.id,
          contributionId,
          amountCents: state.netCents,
          delayed: input.delayed,
          reason: input.reason,
        }),
        providerRef: refund.providerRef,
        eventType: refund.eventType,
        amountCents: state.netCents,
        reason: refund.reason,
        createdBy: input.actorId,
        auditAction: refund.eventType === 'refund_pending' ? 'funding.refund_pending' : 'funding.refunded',
        auditDetails: JSON.stringify({
          contributionId,
          amountCents: state.netCents,
          reason: input.reason,
          isSimulated: true,
        }),
      });
      if (refund.eventType === 'refund_pending') hadRefundPending = true;
      else hadRefunded = true;
    }

    return { hadRefundPending, hadRefunded };
  }

  /**
   * Evaluates funding window expiry against database clock_timestamp() AFTER acquiring FOR UPDATE.
   * Per docs/lessons.md, never compare expiry with transaction-start NOW() after a lock wait.
   */
  async function ensureFreshExpiry(
    client: PoolClient,
    proposal: ProposalLockRow,
    actorId: string,
  ): Promise<ProposalLockRow> {
    if (!['AWAITING_FUNDING', 'READY_FOR_CHECKOUT'].includes(proposal.status)) return proposal;
    if (!proposal.fundingExpiresAt || !proposal.fundingVersionId) return proposal;

    const expiryCheck = await client.query<{ expired: boolean }>(
      'SELECT ("fundingExpiresAt" <= clock_timestamp()) AS expired FROM "proposal" WHERE id = $1',
      [proposal.id],
    );
    if (!expiryCheck.rows[0]?.expired) return proposal;

    const version = await loadVersionContext(client, proposal.id, { versionId: proposal.fundingVersionId });
    if (!version) return proposal;

    const { hadRefundPending } = await reverseActiveFunding(client, proposal, version, {
      actorId,
      reason: 'Funding window expired',
      delayed: false,
      baseKey: `expire-${proposal.id}-${version.id}`,
      prefix: 'exp',
    });

    const nextStatus = hadRefundPending ? 'REFUND_PENDING' : 'EXPIRED';
    const updated = await client.query<ProposalLockRow>(
      `UPDATE "proposal"
       SET status = $2, "expiredAt" = clock_timestamp()
       WHERE id = $1
       RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                 "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt"`,
      [proposal.id, nextStatus],
    );
    await recordAuditEvent(client, {
      proposalId: proposal.id,
      versionId: version.id,
      actorId,
      action: 'funding.expired',
      statusTransition: { previous: proposal.status, next: updated.rows[0].status },
      details: JSON.stringify({ nextStatus, environment: SANDBOX_ENVIRONMENT, isSimulated: true }),
    });
    return updated.rows[0];
  }

  async function findExistingIdempotencyKey(
    client: PoolClient,
    idempotencyKey: string,
  ): Promise<{ proposalId: string; versionId: string; userId: string; requestHash: string } | null> {
    const result = await client.query<{
      proposalId: string;
      versionId: string;
      userId: string;
      requestHash: string;
    }>(
      'SELECT "proposalId", "versionId", "userId", "requestHash" FROM "funding_event" WHERE "idempotencyKey" = $1',
      [idempotencyKey],
    );
    return result.rowCount === 1 ? result.rows[0] : null;
  }

  async function maybePromoteReadyForCheckout(
    client: PoolClient,
    proposal: ProposalLockRow,
    version: VersionContext,
    actorId: string,
  ): Promise<{ proposal: ProposalLockRow; summary: FundingSummary }> {
    const summary = await buildSummary(client, proposal, version);
    if (proposal.status === 'AWAITING_FUNDING' && summary.availableCents === summary.requiredCents) {
      const updated = await client.query<ProposalLockRow>(
        `UPDATE "proposal"
         SET status = 'READY_FOR_CHECKOUT'
         WHERE id = $1
         RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                   "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt"`,
        [proposal.id],
      );
      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: version.id,
        actorId,
        action: 'funding.ready_for_checkout',
        statusTransition: { previous: proposal.status, next: updated.rows[0].status },
        details: JSON.stringify({
          requiredCents: summary.requiredCents,
          availableCents: summary.availableCents,
          environment: SANDBOX_ENVIRONMENT,
          isSimulated: true,
        }),
      });
      const updatedSummary = await buildSummary(client, updated.rows[0], version);
      return { proposal: updated.rows[0], summary: updatedSummary };
    }
    return { proposal, summary };
  }

  app.get('/api/proposals/:id/funding', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      proposal = await ensureFreshExpiry(client, proposal, userId);

      const targetVersion = proposal.fundingVersionId
        ? await loadVersionContext(client, proposal.id, { versionId: proposal.fundingVersionId })
        : await loadVersionContext(client, proposal.id, { version: proposal.currentVersion });
      if (!targetVersion || !hasValidApprovedSplit(targetVersion)) {
        await client.query('COMMIT');
        return reply.code(409).send({ error: 'Proposal must be approved with a buyer and valid split before sandbox funding.' });
      }
      if (['DRAFT', 'NEGOTIATING'].includes(proposal.status)) {
        await client.query('COMMIT');
        return reply.code(409).send({ error: 'Proposal must be approved before sandbox funding.' });
      }

      const summary = await buildSummary(client, proposal, targetVersion);
      await client.query('COMMIT');
      return summary;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.get('/api/proposals/:id/checkout-eligibility', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      proposal = await ensureFreshExpiry(client, proposal, userId);

      const targetVersion = proposal.fundingVersionId
        ? await loadVersionContext(client, proposal.id, { versionId: proposal.fundingVersionId })
        : await loadVersionContext(client, proposal.id, { version: proposal.currentVersion });

      if (!targetVersion || !hasValidApprovedSplit(targetVersion)) {
        await client.query('COMMIT');
        const result: CheckoutEligibility = {
          eligible: false,
          reason: `Proposal is not approved for sandbox funding (${proposal.status}).`,
          environment: SANDBOX_ENVIRONMENT,
          isSimulated: true,
          version: proposal.currentVersion,
          requiredCents: 0,
          availableCents: 0,
          pendingCents: 0,
        };
        return result;
      }

      const summary = await buildSummary(client, proposal, targetVersion);
      await client.query('COMMIT');
      const result: CheckoutEligibility = {
        eligible: summary.checkoutEligible,
        reason: summary.checkoutBlockReason ?? 'Simulated prefunding requirements are satisfied.',
        environment: SANDBOX_ENVIRONMENT,
        isSimulated: true,
        version: summary.version,
        requiredCents: summary.requiredCents,
        availableCents: summary.availableCents,
        pendingCents: summary.pendingCents,
      };
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/funding/start', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    if (!sandboxEnabled) return reply.code(403).send({ error: 'Sandbox simulation is disabled on this server.' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = startFundingSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid funding start request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      proposal = await ensureFreshExpiry(client, proposal, userId);

      const currentVersion = await loadVersionContext(client, proposal.id, { version: proposal.currentVersion });
      if (!currentVersion) {
        const guestCheck = await client.query('SELECT 1 FROM "proposal_participant" pp JOIN "proposal_version" v ON v.id = pp."versionId" WHERE v."proposalId" = $1 AND v.version = $2 AND pp."userId" IS NULL LIMIT 1', [proposal.id, proposal.currentVersion]);
        await client.query('ROLLBACK');
        if (guestCheck.rowCount) {
          return reply.code(409).send({ error: 'Simulated sandbox funding is only available for registered-member proposals; use pilot checkout for mixed guest proposals.' });
        }
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (!currentVersion.shares.some(s => s.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }

      const startHash = hashIdempotencyPayload({
        action: 'start_funding',
        proposalId: proposal.id,
        versionId: currentVersion.id,
        userId,
        expectedVersion: input.data.expectedVersion,
      });

      if (proposal.fundingVersionId === currentVersion.id && ['AWAITING_FUNDING', 'READY_FOR_CHECKOUT'].includes(proposal.status)) {
        const priorAudit = await client.query<{ actorId: string; details: string | null }>(
          `SELECT "actorId", details FROM "audit_event"
           WHERE "proposalId" = $1 AND "versionId" = $2 AND action = 'funding.started'
           ORDER BY "createdAt" DESC LIMIT 1`,
          [proposal.id, currentVersion.id],
        );
        const row = priorAudit.rows[0];
        if (row?.details && row.actorId === userId) {
          const parsed = JSON.parse(row.details) as { idempotencyKey?: string; requestHash?: string };
          if (parsed.idempotencyKey === input.data.idempotencyKey && parsed.requestHash === startHash) {
            const summary = await buildSummary(client, proposal, currentVersion);
            await client.query('COMMIT');
            return summary;
          }
        }
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Sandbox funding has already started for this version' });
      }

      if (proposal.status !== 'APPROVED' || !hasValidApprovedSplit(currentVersion)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal must be approved with a buyer and valid split to start sandbox funding' });
      }

      const buyerShare = currentVersion.shares.find(s => s.userId === currentVersion.buyerId)!.amountCents;
      const requiredCents = requiredPrefundingCents(currentVersion.totalCents!, buyerShare);
      const nextStatus = requiredCents === 0 ? 'READY_FOR_CHECKOUT' : 'AWAITING_FUNDING';

      const updated = await client.query<ProposalLockRow>(
        `UPDATE "proposal"
         SET status = $2,
             "fundingVersionId" = $3,
             "fundingStartedAt" = clock_timestamp(),
             "fundingExpiresAt" = clock_timestamp() + ($4::text || ' milliseconds')::interval
         WHERE id = $1
         RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                   "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt"`,
        [proposal.id, nextStatus, currentVersion.id, String(fundingTtlMs)],
      );

      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: currentVersion.id,
        actorId: userId,
        action: 'funding.started',
        statusTransition: { previous: proposal.status, next: updated.rows[0].status },
        details: JSON.stringify({
          idempotencyKey: input.data.idempotencyKey,
          requestHash: startHash,
          requiredCents,
          nextStatus,
          environment: SANDBOX_ENVIRONMENT,
          isSimulated: true,
        }),
      });
      if (nextStatus === 'READY_FOR_CHECKOUT') {
        await recordAuditEvent(client, {
          proposalId: proposal.id,
          versionId: currentVersion.id,
          actorId: userId,
          action: 'funding.ready_for_checkout',
          details: JSON.stringify({ requiredCents: 0, availableCents: 0, isSimulated: true }),
        });
      }

      const summary = await buildSummary(client, updated.rows[0], currentVersion);
      await client.query('COMMIT');
      return reply.code(201).send(summary);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/funding/contributions', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    if (!sandboxEnabled) return reply.code(403).send({ error: 'Sandbox simulation is disabled on this server.' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = simulateContributionSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid simulated contribution request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      proposal = await ensureFreshExpiry(client, proposal, userId);

      const currentVersion = await loadVersionContext(client, proposal.id, { version: proposal.currentVersion });
      if (!currentVersion) {
        const guestCheck = await client.query('SELECT 1 FROM "proposal_participant" pp JOIN "proposal_version" v ON v.id = pp."versionId" WHERE v."proposalId" = $1 AND v.version = $2 AND pp."userId" IS NULL LIMIT 1', [proposal.id, proposal.currentVersion]);
        await client.query('ROLLBACK');
        if (guestCheck.rowCount) {
          return reply.code(409).send({ error: 'Simulated sandbox funding is only available for registered-member proposals; use pilot checkout for mixed guest proposals.' });
        }
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (!currentVersion.shares.some(s => s.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }

      const requestHash = hashIdempotencyPayload({
        action: 'contribute',
        proposalId: proposal.id,
        versionId: currentVersion.id,
        userId,
        outcome: input.data.outcome,
      });

      const existingKey = await findExistingIdempotencyKey(client, input.data.idempotencyKey);
      if (existingKey) {
        if (
          existingKey.proposalId !== proposal.id
          || existingKey.versionId !== currentVersion.id
          || existingKey.userId !== userId
          || existingKey.requestHash !== requestHash
        ) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const summary = await buildSummary(client, proposal, currentVersion);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }

      if (proposal.status !== 'AWAITING_FUNDING' || proposal.fundingVersionId !== currentVersion.id) {
        await client.query('COMMIT');
        return reply.code(409).send({ error: 'Sandbox funding is not active for this proposal version' });
      }
      if (!hasValidApprovedSplit(currentVersion)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal split is invalid for sandbox funding' });
      }
      if (userId === currentVersion.buyerId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Designated buyer covers their own share at checkout' });
      }

      const memberShare = currentVersion.shares.find(s => s.userId === userId)!.amountCents;
      if (memberShare <= 0) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'No simulated deposit is required for a $0.00 share' });
      }

      const currentSummary = await buildSummary(client, proposal, currentVersion);
      const memberStatus = currentSummary.members.find(m => m.userId === userId)!;
      if (memberStatus.availableCents >= memberShare) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Your simulated contribution is already funded' });
      }
      if (memberStatus.activeContributionId) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Resolve your pending simulated contribution before starting another' });
      }

      const contributionId = randomUUID();
      const result = provider.createContribution({
        contributionId,
        amountCents: memberShare,
        currency: FUNDING_CURRENCY,
        outcome: input.data.outcome,
      });

      const recorded = await recordFundingEventAndLedger(client, {
        proposalId: proposal.id,
        versionId: currentVersion.id,
        contributionId,
        userId,
        idempotencyKey: input.data.idempotencyKey,
        requestHash,
        providerRef: result.providerRef,
        eventType: result.eventType,
        amountCents: memberShare,
        reason: result.reason,
        createdBy: userId,
        auditAction: `funding.contribution.${result.eventType}`,
      });

      const { summary } = await maybePromoteReadyForCheckout(client, proposal, currentVersion, userId);
      await client.query('COMMIT');
      return reply.code(recorded.replayed ? 200 : 201).send(summary);
    } catch (error) {
      await client.query('ROLLBACK');
      if (error instanceof LedgerConflictError) {
        return reply.code(409).send({ error: error.message });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/funding/contributions/:contributionId/settle-pending', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    if (!sandboxEnabled) return reply.code(403).send({ error: 'Sandbox simulation is disabled on this server.' });
    const params = contributionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = settlePendingSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid settle-pending request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      proposal = await ensureFreshExpiry(client, proposal, userId);

      const currentVersion = await loadVersionContext(client, proposal.id, { version: proposal.currentVersion });
      if (!currentVersion) {
        const guestCheck = await client.query('SELECT 1 FROM "proposal_participant" pp JOIN "proposal_version" v ON v.id = pp."versionId" WHERE v."proposalId" = $1 AND v.version = $2 AND pp."userId" IS NULL LIMIT 1', [proposal.id, proposal.currentVersion]);
        await client.query('ROLLBACK');
        if (guestCheck.rowCount) {
          return reply.code(409).send({ error: 'Simulated sandbox funding is only available for registered-member proposals; use pilot checkout for mixed guest proposals.' });
        }
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (!currentVersion.shares.some(s => s.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }

      const requestHash = hashIdempotencyPayload({
        action: 'settle_pending',
        proposalId: proposal.id,
        versionId: currentVersion.id,
        contributionId: params.data.contributionId,
        userId,
        outcome: input.data.outcome,
      });

      const existingKey = await findExistingIdempotencyKey(client, input.data.idempotencyKey);
      if (existingKey) {
        if (
          existingKey.proposalId !== proposal.id
          || existingKey.versionId !== currentVersion.id
          || existingKey.userId !== userId
          || existingKey.requestHash !== requestHash
        ) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const summary = await buildSummary(client, proposal, currentVersion);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }

      if (proposal.status !== 'AWAITING_FUNDING' || proposal.fundingVersionId !== currentVersion.id) {
        await client.query('COMMIT');
        return reply.code(409).send({ error: 'Sandbox funding is not active for this proposal version' });
      }

      const { events } = await readProposalLedger(client, proposal.id, currentVersion.id);
      const contributionEvents = events.filter(e => e.contributionId === params.data.contributionId);
      if (contributionEvents.length === 0) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Contribution not found' });
      }
      const latest = contributionEvents[contributionEvents.length - 1];
      if (latest.userId !== userId || userId === currentVersion.buyerId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the contributing member can settle their pending deposit' });
      }
      if (latest.eventType !== 'pending') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Contribution is no longer pending' });
      }

      const result = provider.settlePending({
        contributionId: params.data.contributionId,
        amountCents: latest.amountCents,
        currency: FUNDING_CURRENCY,
        outcome: input.data.outcome,
      });
      await recordFundingEventAndLedger(client, {
        proposalId: proposal.id,
        versionId: currentVersion.id,
        contributionId: params.data.contributionId,
        userId,
        idempotencyKey: input.data.idempotencyKey,
        requestHash,
        providerRef: result.providerRef,
        eventType: result.eventType,
        amountCents: latest.amountCents,
        reason: result.reason,
        createdBy: userId,
        auditAction: `funding.pending.${result.eventType}`,
      });

      const { summary } = await maybePromoteReadyForCheckout(client, proposal, currentVersion, userId);
      await client.query('COMMIT');
      return reply.code(200).send(summary);
    } catch (error) {
      await client.query('ROLLBACK');
      if (error instanceof LedgerConflictError) {
        return reply.code(409).send({ error: error.message });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/funding/cancel', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = cancelFundingSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid cancellation request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      proposal = await ensureFreshExpiry(client, proposal, userId);

      const currentVersion = await loadVersionContext(client, proposal.id, { version: proposal.currentVersion });
      if (!currentVersion) {
        const guestCheck = await client.query('SELECT 1 FROM "proposal_participant" pp JOIN "proposal_version" v ON v.id = pp."versionId" WHERE v."proposalId" = $1 AND v.version = $2 AND pp."userId" IS NULL LIMIT 1', [proposal.id, proposal.currentVersion]);
        await client.query('ROLLBACK');
        if (guestCheck.rowCount) {
          return reply.code(409).send({ error: 'Simulated sandbox funding is only available for registered-member proposals; use pilot checkout for mixed guest proposals.' });
        }
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (!currentVersion.shares.some(s => s.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }

      if (['CANCELLED', 'EXPIRED', 'REFUNDED'].includes(proposal.status)) {
        const summary = await buildSummary(client, proposal, currentVersion);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }
      if (!['AWAITING_FUNDING', 'READY_FOR_CHECKOUT'].includes(proposal.status) || proposal.fundingVersionId !== currentVersion.id) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Sandbox funding cannot be cancelled in its current state' });
      }

      const { hadRefundPending, hadRefunded } = await reverseActiveFunding(client, proposal, currentVersion, {
        actorId: userId,
        reason: 'Sandbox funding cancelled by participant',
        delayed: input.data.simulateDelayedRefund === true,
        baseKey: input.data.idempotencyKey,
        prefix: 'cnl',
      });

      const nextStatus = hadRefundPending ? 'REFUND_PENDING' : hadRefunded ? 'REFUNDED' : 'CANCELLED';
      const updated = await client.query<ProposalLockRow>(
        `UPDATE "proposal"
         SET status = $2, "cancelledAt" = clock_timestamp()
         WHERE id = $1
         RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                   "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt"`,
        [proposal.id, nextStatus],
      );
      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: currentVersion.id,
        actorId: userId,
        action: 'funding.cancelled',
        statusTransition: { previous: proposal.status, next: updated.rows[0].status },
        details: JSON.stringify({
          idempotencyKey: input.data.idempotencyKey,
          nextStatus,
          delayed: input.data.simulateDelayedRefund === true,
          environment: SANDBOX_ENVIRONMENT,
          isSimulated: true,
        }),
      });

      const summary = await buildSummary(client, updated.rows[0], currentVersion);
      await client.query('COMMIT');
      return reply.code(200).send(summary);
    } catch (error) {
      await client.query('ROLLBACK');
      if (error instanceof LedgerConflictError) {
        return reply.code(409).send({ error: error.message });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/funding/refunds/complete', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = completeRefundsSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid refund completion request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }

      const currentVersion = await loadVersionContext(client, proposal.id, { version: proposal.currentVersion });
      if (!currentVersion) {
        const guestCheck = await client.query('SELECT 1 FROM "proposal_participant" pp JOIN "proposal_version" v ON v.id = pp."versionId" WHERE v."proposalId" = $1 AND v.version = $2 AND pp."userId" IS NULL LIMIT 1', [proposal.id, proposal.currentVersion]);
        await client.query('ROLLBACK');
        if (guestCheck.rowCount) {
          return reply.code(409).send({ error: 'Simulated sandbox funding is only available for registered-member proposals; use pilot checkout for mixed guest proposals.' });
        }
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (!currentVersion.shares.some(s => s.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (proposal.status === 'REFUNDED') {
        const summary = await buildSummary(client, proposal, currentVersion);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }
      if (proposal.status !== 'REFUND_PENDING' || proposal.fundingVersionId !== currentVersion.id) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'No pending simulated refunds to complete' });
      }

      const { events } = await readProposalLedger(client, proposal.id, currentVersion.id);
      const latestByContribution = latestEventsByContribution(events);
      for (const [contributionId, latestEvent] of latestByContribution.entries()) {
        if (latestEvent.eventType !== 'refund_pending') continue;
        const completed = provider.completeRefund({
          contributionId,
          amountCents: latestEvent.amountCents,
          currency: FUNDING_CURRENCY,
          reason: 'Simulated refund completed',
        });
        await recordFundingEventAndLedger(client, {
          proposalId: proposal.id,
          versionId: currentVersion.id,
          contributionId,
          userId: latestEvent.userId,
          idempotencyKey: derivedChildKey('rf', input.data.idempotencyKey, contributionId),
          requestHash: hashIdempotencyPayload({
            action: 'complete_refund',
            proposalId: proposal.id,
            versionId: currentVersion.id,
            contributionId,
            amountCents: latestEvent.amountCents,
          }),
          providerRef: completed.providerRef,
          eventType: 'refunded',
          amountCents: latestEvent.amountCents,
          reason: completed.reason,
          createdBy: userId,
          auditAction: 'funding.refund_completed',
        });
      }

      const updated = await client.query<ProposalLockRow>(
        `UPDATE "proposal"
         SET status = 'REFUNDED'
         WHERE id = $1
         RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                   "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt"`,
        [proposal.id],
      );
      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: currentVersion.id,
        actorId: userId,
        action: 'funding.refunds_all_completed',
        statusTransition: { previous: proposal.status, next: updated.rows[0].status },
        details: JSON.stringify({ environment: SANDBOX_ENVIRONMENT, isSimulated: true }),
      });

      const summary = await buildSummary(client, updated.rows[0], currentVersion);
      await client.query('COMMIT');
      return reply.code(200).send(summary);
    } catch (error) {
      await client.query('ROLLBACK');
      if (error instanceof LedgerConflictError) {
        return reply.code(409).send({ error: error.message });
      }
      throw error;
    } finally {
      client.release();
    }
  });
}
