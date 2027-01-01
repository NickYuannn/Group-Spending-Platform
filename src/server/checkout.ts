import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { allocate } from '../shared/allocation.js';
import {
  checkoutModeWarning,
  confirmPurchaseSchema,
  evaluatePriceChange,
  isValidMerchantUrl,
  openCheckoutSchema,
  reopenPriceChangeSchema,
  type CheckoutMode,
  type CheckoutSummary,
  type PurchaseRecordView,
} from '../shared/checkout.js';
import { isDemoMerchantUrl } from '../shared/discovery.js';
import { bookingOfferSourceName } from '../shared/linkImport.js';
import { idParamsSchema } from '../shared/contracts.js';
import { deriveFundingSummary } from '../shared/sandbox.js';
import { recordAnalyticsEvent } from './analytics.js';
import { resolveAffiliateLink, type AffiliateProgramConfig } from '../shared/affiliate.js';
import type { Auth } from './auth.js';
import { loadPurchaseSummary } from './purchaseSummary.js';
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
  mode: CheckoutMode | null;
  checkoutOpenedAt: Date | string | null;
  purchaseRecordedAt: Date | string | null;
  settledAt: Date | string | null;
};

type VersionRow = {
  id: string;
  version: number;
  item: string;
  budgetCents: number;
  requirements: string;
  productUrl: string | null;
  totalCents: number | null;
  buyerId: string | null;
  offerId: string | null;
  demoMerchant: boolean;
  isBooking: boolean;
  shares: { userId: string | null; participantId: string; amountCents: number }[];
};

type PurchaseRecordDbRow = {
  id: string;
  proposalId: string;
  versionId: string;
  mode: CheckoutMode;
  buyerId: string;
  requestHash: string;
  approvedTotalCents: number;
  finalTotalCents: number;
  currency: 'USD';
  merchantUrl: string | null;
  receiptReference: string;
  isSimulated: boolean;
  verifiedFunds: boolean;
  note: string | null;
  recordedBy: string;
  createdAt: Date | string;
};

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapPurchaseRecord(row: PurchaseRecordDbRow): PurchaseRecordView {
  return {
    id: row.id,
    proposalId: row.proposalId,
    versionId: row.versionId,
    mode: row.mode,
    buyerId: row.buyerId,
    approvedTotalCents: row.approvedTotalCents,
    finalTotalCents: row.finalTotalCents,
    currency: 'USD',
    merchantUrl: row.merchantUrl,
    receiptReference: row.receiptReference,
    isSimulated: row.isSimulated,
    verifiedFunds: row.verifiedFunds,
    note: row.note,
    recordedBy: row.recordedBy,
    createdAt: toIso(row.createdAt)!,
  };
}

export function registerCheckout(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string, programs: readonly AffiliateProgramConfig[] = [], sandboxEnabled = true) {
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
    const lockClause = readOnly ? 'FOR SHARE' : 'FOR UPDATE';
    const result = await client.query<ProposalRow>(
      `SELECT id, "groupId", status, "currentVersion", "fundingVersionId",
              "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt",
              mode, "checkoutOpenedAt", "purchaseRecordedAt", "settledAt"
       FROM "proposal"
       WHERE id = $1
       ${lockClause}`,
      [proposalId],
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    const member = await client.query(
      'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
      [row.groupId, userId],
    );
    if (member.rowCount !== 1) return null;
    return row;
  }

  async function loadCurrentVersion(client: PoolClient, proposalId: string, version: number): Promise<VersionRow | null> {
    const res = await client.query(
      `SELECT v.id, v.version, v.item, v."budgetCents", v.requirements, v."productUrl", v."totalCents", v."buyerId",
              v."offerId", o."provenanceKind", o."sourceName"
       FROM "proposal_version" v
       LEFT JOIN "product_offer" o ON o.id = v."offerId"
       WHERE v."proposalId" = $1 AND v.version = $2`,
      [proposalId, version],
    );
    if (!res.rowCount) return null;
    const row = res.rows[0];
    const participants = await client.query<{ participantId: string; userId: string | null; amountCents: number | null }>(
      'SELECT "participantId", "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "participantId" COLLATE "C"',
      [row.id],
    );
    return {
      id: row.id as string,
      version: row.version as number,
      item: row.item as string,
      budgetCents: row.budgetCents as number,
      requirements: row.requirements as string,
      productUrl: row.productUrl as string | null,
      totalCents: row.totalCents as number | null,
      buyerId: row.buyerId as string | null,
      offerId: row.offerId as string | null,
      demoMerchant: isDemoMerchantUrl(row.productUrl, row.provenanceKind),
      isBooking: row.provenanceKind === 'manual' && row.sourceName === bookingOfferSourceName,
      shares: participants.rows.map(p => ({ participantId: p.participantId, userId: p.userId, amountCents: p.amountCents ?? -1 })),
    };
  }

  async function readPurchaseRecord(
    client: PoolClient,
    proposalId: string,
    versionId: string,
  ): Promise<PurchaseRecordDbRow | null> {
    const res = await client.query<PurchaseRecordDbRow>(
      `SELECT id, "proposalId", "versionId", mode, "buyerId", "requestHash",
              "approvedTotalCents", "finalTotalCents", currency, "merchantUrl",
              "receiptReference", "isSimulated", "verifiedFunds", note, "recordedBy", "createdAt"
       FROM "purchase_record"
       WHERE "proposalId" = $1 AND "versionId" = $2`,
      [proposalId, versionId],
    );
    return res.rowCount === 1 ? res.rows[0] : null;
  }

  async function hasExactVersionAllocation(
    client: PoolClient,
    versionId: string,
    totalCents: number | null,
    buyerId: string | null,
  ): Promise<boolean> {
    if (totalCents === null || !buyerId) return false;
    const res = await client.query<{ participantId: string; userId: string | null; amountCents: number | null }>(
      'SELECT "participantId", "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1',
      [versionId],
    );
    if (res.rows.length === 0) return false;
    if (!res.rows.some(r => r.userId === buyerId)) return false;
    if (res.rows.some(r => r.amountCents === null || r.amountCents < 0)) return false;
    const sum = res.rows.reduce((acc, r) => acc + Number(r.amountCents), 0);
    return Number.isSafeInteger(sum) && sum === totalCents;
  }

  async function isSandboxCheckoutEligible(
    client: PoolClient,
    proposal: ProposalRow,
    version: VersionRow,
  ): Promise<boolean> {
    if (proposal.status !== 'READY_FOR_CHECKOUT' && proposal.status !== 'PURCHASE_RECORDED' && proposal.status !== 'SETTLED') {
      return false;
    }
    if (!proposal.fundingVersionId || proposal.fundingVersionId !== version.id) return false;
    if (version.totalCents === null || !version.buyerId) return false;
    // Sandbox prefunding only supports registered-member proposals.
    if (version.shares.some(s => s.userId === null)) return false;
    if (proposal.fundingExpiresAt) {
      const exp = await client.query<{ expired: boolean }>(
        'SELECT ("fundingExpiresAt" <= clock_timestamp()) AS expired FROM "proposal" WHERE id = $1',
        [proposal.id],
      );
      if (exp.rows[0]?.expired && proposal.status === 'READY_FOR_CHECKOUT') return false;
    }
    const { events, ledgerEntries } = await readProposalLedger(client, proposal.id, version.id);
    const summary = deriveFundingSummary({
      proposalId: proposal.id,
      versionId: version.id,
      version: version.version,
      status: 'READY_FOR_CHECKOUT',
      totalCents: version.totalCents,
      buyerId: version.buyerId,
      shares: version.shares.map(s => ({ userId: s.userId!, amountCents: s.amountCents })),
      fundingStartedAt: toIso(proposal.fundingStartedAt),
      fundingExpiresAt: toIso(proposal.fundingExpiresAt),
      cancelledAt: toIso(proposal.cancelledAt),
      expiredAt: toIso(proposal.expiredAt),
      events,
      ledgerEntries,
    });
    return summary.checkoutEligible;
  }

  async function readLatestEarlyAck(
    client: PoolClient,
    proposalId: string,
    versionId: string,
  ): Promise<{ id: string; acknowledgedAt: string; outstandingCents: number; reason: string | null } | null> {
    const res = await client.query<{
      id: string;
      acknowledgedAt: Date | string;
      outstandingCents: number;
      reason: string | null;
    }>(
      `SELECT id, "acknowledgedAt", "outstandingCents", reason
       FROM "purchase_early_ack"
       WHERE "proposalId" = $1 AND "versionId" = $2
       ORDER BY seq DESC
       LIMIT 1`,
      [proposalId, versionId],
    );
    if (res.rowCount !== 1) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      acknowledgedAt: toIso(row.acknowledgedAt)!,
      outstandingCents: Number(row.outstandingCents),
      reason: row.reason,
    };
  }

  async function buildCheckoutSummary(
    client: PoolClient,
    proposal: ProposalRow,
    version: VersionRow,
    userId: string,
  ): Promise<CheckoutSummary & { earlyPurchaseAck: { id: string; acknowledgedAt: string; outstandingCents: number; reason: string | null } | null }> {
    const record = await readPurchaseRecord(client, proposal.id, version.id);
    const earlyPurchaseAck = await readLatestEarlyAck(client, proposal.id, version.id);
    const mode = record?.mode ?? proposal.mode ?? null;
    const sandboxEligible = await isSandboxCheckoutEligible(client, proposal, version);
    const sandboxReady = proposal.status === 'READY_FOR_CHECKOUT' && sandboxEligible;
    const merchantUrl = !version.demoMerchant && isValidMerchantUrl(version.productUrl) ? version.productUrl : null;
    const affiliate = merchantUrl && version.buyerId === userId && mode === 'pilot' && proposal.status === 'CHECKOUT_OPENED'
      ? resolveAffiliateLink(merchantUrl, programs)
      : null;
    const canOpenPilot = proposal.status === 'APPROVED' && !!version.buyerId && version.totalCents !== null && !version.demoMerchant;
    const canOpenSandbox = sandboxEnabled && sandboxReady && !!version.buyerId && version.totalCents !== null && (version.productUrl === null || isValidMerchantUrl(version.productUrl));
    const isSimulated = mode === 'sandbox' || (mode === null && proposal.status === 'READY_FOR_CHECKOUT');
    // Pilot mode MUST NEVER claim verified funds.
    const verifiedFunds = mode === 'sandbox' ? sandboxEligible : false;

    return {
      proposalId: proposal.id,
      versionId: version.id,
      version: version.version,
      status: proposal.status,
      mode,
      buyerId: version.buyerId,
      approvedTotalCents: version.totalCents,
      isBooking: version.isBooking,
      merchantUrl,
      affiliateLink: affiliate?.isAffiliate && affiliate.disclosureText
        ? { url: affiliate.url, disclosure: affiliate.disclosureText }
        : null,
      isSimulated,
      verifiedFunds,
      checkoutOpenedAt: toIso(proposal.checkoutOpenedAt),
      purchaseRecordedAt: toIso(proposal.purchaseRecordedAt),
      settledAt: toIso(proposal.settledAt),
      canOpenSandbox,
      canOpenPilot,
      warning: checkoutModeWarning(isSimulated ? 'sandbox' : mode, sandboxEnabled),
      purchaseRecord: record && version.shares.some(share => share.userId === userId) ? mapPurchaseRecord(record) : null,
      purchaseSummary: record ? await loadPurchaseSummary(client, record.id, userId, null) : undefined,
      earlyPurchaseAck,
    };
  }

  app.get('/api/proposals/:id/checkout', async (request, reply) => {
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
      const version = await loadCurrentVersion(client, proposal.id, proposal.currentVersion);
      if (!version) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const summary = await buildCheckoutSummary(client, proposal, version, userId);
      await client.query('COMMIT');
      return summary;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/checkout/open', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = openCheckoutSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid checkout open request' });
    if (input.data.mode === 'sandbox' && !sandboxEnabled) {
      return reply.code(403).send({ error: 'Sandbox simulation is disabled on this server.' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const version = await loadCurrentVersion(client, proposal.id, proposal.currentVersion);
      if (!version || !version.shares.some(s => s.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (!version.buyerId || version.buyerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the designated buyer can open merchant checkout' });
      }
      if (version.totalCents === null || (version.productUrl !== null && !isValidMerchantUrl(version.productUrl))) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Approved total and a valid HTTP(S) merchant link (when provided) are required' });
      }

      if (input.data.mode === 'pilot' && version.demoMerchant) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Demo offers are only eligible for simulated checkout' });
      }

      const openHash = hashIdempotencyPayload({
        action: 'checkout_open',
        proposalId: proposal.id,
        versionId: version.id,
        userId,
        mode: input.data.mode,
      });

      // Once opened in any mode, accept only an exact idempotent replay; never overwrite checkoutOpenedAt.
      if (proposal.checkoutOpenedAt !== null && proposal.mode !== null) {
        const prior = await client.query<{ actorId: string; details: string | null }>(
          `SELECT "actorId", details FROM "audit_event"
           WHERE "proposalId" = $1 AND "versionId" = $2 AND action = 'checkout.opened'
           ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
          [proposal.id, version.id],
        );
        const row = prior.rows[0];
        if (row?.details && row.actorId === userId && proposal.mode === input.data.mode) {
          const parsed = JSON.parse(row.details) as { idempotencyKey?: string; requestHash?: string };
          if (parsed.idempotencyKey === input.data.idempotencyKey && parsed.requestHash === openHash) {
            const summary = await buildCheckoutSummary(client, proposal, version, userId);
            await client.query('COMMIT');
            return summary;
          }
        }
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Checkout has already been opened for this proposal version' });
      }

      if (input.data.mode === 'sandbox') {
        if (proposal.status !== 'READY_FOR_CHECKOUT') {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Sandbox checkout requires READY_FOR_CHECKOUT status' });
        }
        const eligible = await isSandboxCheckoutEligible(client, proposal, version);
        if (!eligible) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Simulated funding requirements are not satisfied' });
        }
        const updated = await client.query<ProposalRow>(
          `UPDATE "proposal"
           SET mode = 'sandbox', "checkoutOpenedAt" = clock_timestamp()
           WHERE id = $1
           RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                     "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt",
                     mode, "checkoutOpenedAt", "purchaseRecordedAt", "settledAt"`,
          [proposal.id],
        );
        await recordAuditEvent(client, {
          proposalId: proposal.id,
          versionId: version.id,
          actorId: userId,
          action: 'checkout.opened',
          statusTransition: { previous: proposal.status, next: updated.rows[0].status },
          environment: 'sandbox',
          isSimulated: true,
          details: JSON.stringify({
            idempotencyKey: input.data.idempotencyKey,
            requestHash: openHash,
            mode: 'sandbox',
            isSimulated: true,
            verifiedFunds: true,
          }),
        });
        await recordAnalyticsEvent(client, {
          eventName: 'checkout_opened', mode: 'sandbox', groupId: proposal.groupId,
          proposalId: proposal.id, versionId: version.id,
        });
        const summary = await buildCheckoutSummary(client, updated.rows[0], version, userId);
        await client.query('COMMIT');
        return summary;
      }

      // Pilot mode: strictly separate from sandbox funding states!
      if (proposal.status !== 'APPROVED') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Pilot checkout can only open from an APPROVED proposal without active sandbox funding' });
      }
      if (!await hasExactVersionAllocation(client, version.id, version.totalCents, version.buyerId)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal shares must exactly match the current total before opening checkout' });
      }
      const updated = await client.query<ProposalRow>(
        `UPDATE "proposal"
         SET mode = 'pilot', status = 'CHECKOUT_OPENED', "checkoutOpenedAt" = clock_timestamp()
         WHERE id = $1
         RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                   "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt",
                   mode, "checkoutOpenedAt", "purchaseRecordedAt", "settledAt"`,
        [proposal.id],
      );
      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: version.id,
        actorId: userId,
        action: 'checkout.opened',
        statusTransition: { previous: proposal.status, next: updated.rows[0].status },
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({
          idempotencyKey: input.data.idempotencyKey,
          requestHash: openHash,
          mode: 'pilot',
          isSimulated: false,
          verifiedFunds: false,
        }),
      });
      await recordAnalyticsEvent(client, {
        eventName: 'checkout_opened', mode: 'pilot', groupId: proposal.groupId,
        proposalId: proposal.id, versionId: version.id,
      });
      const summary = await buildCheckoutSummary(client, updated.rows[0], version, userId);
      await client.query('COMMIT');
      return summary;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/checkout/confirm', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = confirmPurchaseSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid purchase confirmation request' });
    if (input.data.mode === 'sandbox' && !sandboxEnabled) {
      return reply.code(403).send({ error: 'Sandbox simulation is disabled on this server.' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const version = await loadCurrentVersion(client, proposal.id, proposal.currentVersion);
      if (!version || !version.shares.some(s => s.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (!version.buyerId || version.buyerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the designated buyer can confirm purchase' });
      }
      if (version.totalCents === null || (version.productUrl !== null && !isValidMerchantUrl(version.productUrl))) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Approved total and a valid HTTP(S) merchant link (when provided) are required' });
      }

      const requestHash = hashIdempotencyPayload({
        action: 'checkout_confirm',
        proposalId: proposal.id,
        versionId: version.id,
        userId,
        mode: input.data.mode,
        finalTotalCents: input.data.finalTotalCents,
        receiptReference: input.data.receiptReference,
        ...(input.data.merchant ? { merchant: input.data.merchant } : {}),
        ...(input.data.purchasedOn ? { purchasedOn: input.data.purchasedOn } : {}),
        note: input.data.note ?? null,
      });

      const existingByKey = await client.query<PurchaseRecordDbRow>(
        `SELECT id, "proposalId", "versionId", mode, "buyerId", "requestHash",
                "approvedTotalCents", "finalTotalCents", currency, "merchantUrl",
                "receiptReference", "isSimulated", "verifiedFunds", note, "recordedBy", "createdAt"
         FROM "purchase_record"
         WHERE "idempotencyKey" = $1`,
        [input.data.idempotencyKey],
      );
      if (existingByKey.rowCount === 1) {
        const rec = existingByKey.rows[0];
        if (
          rec.proposalId !== proposal.id
          || rec.versionId !== version.id
          || rec.recordedBy !== userId
          || rec.requestHash !== requestHash
        ) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
        const summary = await buildCheckoutSummary(client, proposal, version, userId);
        await client.query('COMMIT');
        return reply.code(200).send(summary);
      }

      if (input.data.mode === 'pilot' && version.demoMerchant) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Demo offers are only eligible for simulated checkout' });
      }

      if (input.data.mode === 'sandbox') {
        if (proposal.status !== 'READY_FOR_CHECKOUT' || (proposal.mode !== null && proposal.mode !== 'sandbox')) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Sandbox purchase confirmation requires READY_FOR_CHECKOUT status in sandbox mode' });
        }
        const eligible = await isSandboxCheckoutEligible(client, proposal, version);
        if (!eligible) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Simulated funding requirements are not satisfied' });
        }
      } else {
        if (proposal.status !== 'CHECKOUT_OPENED' || proposal.mode !== 'pilot') {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Pilot purchase confirmation requires CHECKOUT_OPENED status in pilot mode' });
        }
        if (!await hasExactVersionAllocation(client, version.id, version.totalCents, version.buyerId)) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Proposal shares must exactly match the current total before recording a purchase' });
        }
      }

      const priceCheck = evaluatePriceChange(version.totalCents, input.data.finalTotalCents);
      if (priceCheck.changed) {
        await recordAuditEvent(client, {
          proposalId: proposal.id,
          versionId: version.id,
          actorId: userId,
          action: 'checkout.price_change_blocked',
          environment: input.data.mode,
          isSimulated: input.data.mode === 'sandbox',
          details: JSON.stringify({
            mode: input.data.mode,
            approvedTotalCents: priceCheck.approvedTotalCents,
            finalTotalCents: priceCheck.finalTotalCents,
            deltaCents: priceCheck.deltaCents,
            direction: priceCheck.direction,
          }),
        });
        await client.query('COMMIT');
        return reply.code(409).send({
          error: 'Final total differs from approved total. Renewed approval is required before completing checkout.',
          code: 'price_changed',
          approvedTotalCents: priceCheck.approvedTotalCents,
          finalTotalCents: priceCheck.finalTotalCents,
          deltaCents: priceCheck.deltaCents,
          direction: priceCheck.direction,
        });
      }

      const isSandbox = input.data.mode === 'sandbox';
      const nextStatus = isSandbox ? 'PURCHASE_RECORDED' : 'PURCHASE_REPORTED';
      const recordId = randomUUID();
      await client.query(
        `INSERT INTO "purchase_record" (
          id, "proposalId", "versionId", mode, "buyerId", "idempotencyKey", "requestHash",
          "approvedTotalCents", "finalTotalCents", currency, "merchantUrl", "receiptReference",
          "isSimulated", "verifiedFunds", note, "recordedBy", merchant, "purchasedOn"
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'USD', $10, $11, $12, $13, $14, $15, $16, $17)`,
        [
          recordId,
          proposal.id,
          version.id,
          input.data.mode,
          userId,
          input.data.idempotencyKey,
          requestHash,
          version.totalCents,
          input.data.finalTotalCents,
          version.productUrl,
          input.data.receiptReference,
          isSandbox,
          isSandbox,
          input.data.note ?? null,
          userId,
          input.data.merchant ?? null,
          input.data.purchasedOn ?? null,
        ],
      );

      const updated = await client.query<ProposalRow>(
        `UPDATE "proposal"
         SET status = $2,
             mode = $3,
             "checkoutOpenedAt" = COALESCE("checkoutOpenedAt", clock_timestamp()),
             "purchaseRecordedAt" = clock_timestamp()
         WHERE id = $1
         RETURNING id, "groupId", status, "currentVersion", "fundingVersionId",
                   "fundingStartedAt", "fundingExpiresAt", "cancelledAt", "expiredAt",
                   mode, "checkoutOpenedAt", "purchaseRecordedAt", "settledAt"`,
        [proposal.id, nextStatus, input.data.mode],
      );

      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: version.id,
        actorId: userId,
        action: isSandbox ? 'checkout.purchase_recorded' : 'checkout.purchase_reported',
        statusTransition: { previous: proposal.status, next: updated.rows[0].status },
        environment: input.data.mode,
        isSimulated: isSandbox,
        details: JSON.stringify({
          purchaseRecordId: recordId,
          mode: input.data.mode,
          finalTotalCents: input.data.finalTotalCents,
          isSimulated: isSandbox,
          verifiedFunds: isSandbox,
        }),
      });

      if (!isSandbox) {
        await recordAnalyticsEvent(client, {
          eventName: 'purchase_reported', mode: 'pilot', groupId: proposal.groupId,
          proposalId: proposal.id, versionId: version.id,
        });
      }
      const summary = await buildCheckoutSummary(client, updated.rows[0], version, userId);
      await client.query('COMMIT');
      return reply.code(201).send(summary);
    } catch (error) {
      await client.query('ROLLBACK');
      if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === '23505') {
        return reply.code(409).send({ error: 'Idempotency key or purchase record conflicts with an existing record' });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/checkout/reopen-price-change', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (invalidOrigin(request)) return reply.code(403).send({ error: 'Forbidden origin' });
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = reopenPriceChangeSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid price-change reopen request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposal = await lockProposalForMember(client, params.data.id, userId);
      if (!proposal) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const version = await loadCurrentVersion(client, proposal.id, proposal.currentVersion);
      if (!version || !version.shares.some(s => s.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      const reopenHash = hashIdempotencyPayload({
        action: 'reopen_price_change',
        proposalId: proposal.id,
        expectedVersion: input.data.expectedVersion,
        userId,
        newTotalCents: input.data.newTotalCents,
        reason: input.data.reason ?? null,
        ...(input.data.bookingTotalConfirmed ? { bookingTotalConfirmed: true } : {}),
      });
      const priorReopens = await client.query<{ actorId: string; versionId: string | null; details: string | null }>(
        `SELECT "actorId", "versionId", details FROM "audit_event"
         WHERE "proposalId" = $1 AND action = 'checkout.reopened_for_price_change'
         ORDER BY "createdAt" DESC, id DESC`,
        [proposal.id],
      );
      for (const prevRow of priorReopens.rows) {
        if (!prevRow.details) continue;
        const parsed = JSON.parse(prevRow.details) as { idempotencyKey?: string; requestHash?: string; newTotalCents?: number; previousVersion?: number };
        if (parsed.idempotencyKey === input.data.idempotencyKey) {
          if (prevRow.actorId === userId && parsed.requestHash === reopenHash) {
            await client.query('COMMIT');
            return reply.code(200).send({
              id: proposal.id,
              version: (parsed.previousVersion ?? input.data.expectedVersion) + 1,
              status: 'NEGOTIATING',
              totalCents: parsed.newTotalCents,
              allocationMode: 'equal',
              replayed: true,
            });
          }
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Idempotency key was already used with a different request payload' });
        }
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (!version.buyerId || version.buyerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the designated buyer can reopen checkout for a price change' });
      }
      if (
        proposal.mode === 'sandbox'
        || ['READY_FOR_CHECKOUT', 'AWAITING_FUNDING', 'REFUND_PENDING'].includes(proposal.status)
      ) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: 'Cancel and refund simulated funding before revising the total for a price change.',
          code: 'refund_required_for_revision',
        });
      }
      if (proposal.status !== 'CHECKOUT_OPENED' || proposal.mode !== 'pilot') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Only an open pilot checkout can be reopened for a changed price' });
      }
      if (input.data.newTotalCents === version.totalCents) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'New total must differ from the current approved total' });
      }
      if (version.isBooking && !input.data.bookingTotalConfirmed) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Confirm the full revised booking total before reopening checkout.' });
      }

      const participantIds = version.shares.map(s => s.participantId);
      const userIdByPid = new Map(version.shares.map(s => [s.participantId, s.userId]));
      const nextShares = allocate(input.data.newTotalCents, participantIds, { mode: 'equal' });
      const nextVersion = proposal.currentVersion + 1;
      const nextVersionId = randomUUID();

      let nextOfferId = version.offerId;
      if (version.isBooking) {
        nextOfferId = randomUUID();
        await client.query(
          `INSERT INTO "product_offer" (id, "proposalId", title, merchant, url, "priceCents", currency,
             "shippingStatus", "taxStatus", "observedAt", "retrievedAt", "provenanceKind", "sourceName", "sourceUrl", verified, "createdBy")
           SELECT $1, "proposalId", title, merchant, url, $2, currency, 'unknown', 'unknown',
             "observedAt", "retrievedAt", "provenanceKind", "sourceName", "sourceUrl", false, $3
           FROM "product_offer" WHERE id = $4 AND "proposalId" = $5`,
          [nextOfferId, input.data.newTotalCents, userId, version.offerId, proposal.id],
        );
      }

      await client.query(
        `INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "allocationMode", "buyerId", "offerId", "createdBy")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'equal', $9, $10, $11)`,
        [
          nextVersionId,
          proposal.id,
          nextVersion,
          version.item,
          version.budgetCents,
          version.requirements,
          version.productUrl,
          input.data.newTotalCents,
          version.buyerId,
          nextOfferId,
          userId,
        ],
      );
      await client.query(
        `INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents")
         SELECT $1, s.pid, s.uid, s.amount FROM unnest($2::text[], $3::text[], $4::integer[]) AS s(pid, uid, amount)`,
        [
          nextVersionId,
          nextShares.map(s => s.userId),
          nextShares.map(s => userIdByPid.get(s.userId) ?? null),
          nextShares.map(s => s.amountCents),
        ],
      );
      await client.query(
        `UPDATE "proposal"
         SET "currentVersion" = $2, status = 'NEGOTIATING', mode = NULL, "checkoutOpenedAt" = NULL
         WHERE id = $1`,
        [proposal.id, nextVersion],
      );
      await recordAuditEvent(client, {
        proposalId: proposal.id,
        versionId: nextVersionId,
        actorId: userId,
        action: 'checkout.reopened_for_price_change',
        environment: 'pilot',
        isSimulated: false,
        details: JSON.stringify({
          idempotencyKey: input.data.idempotencyKey,
          requestHash: reopenHash,
          previousVersion: version.version,
          previousTotalCents: version.totalCents,
          newTotalCents: input.data.newTotalCents,
          ...(version.isBooking ? { bookingTotalConfirmed: true } : {}),
          reason: input.data.reason ?? null,
        }),
      });
      await client.query('COMMIT');
      return reply.code(200).send({
        id: proposal.id,
        version: nextVersion,
        status: 'NEGOTIATING',
        totalCents: input.data.newTotalCents,
        allocationMode: 'equal',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}
