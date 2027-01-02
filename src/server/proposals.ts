import { loadProposalJoinRequests } from './proposalJoinRequests.js';
import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { acceptCounterofferSchema, archiveProposalSchema, cancelProposalSchema, claimNeedSchema, claimRemainingSchema, createProposalSchema, decisionSchema, deleteProposalSchema, editDraftProposalSchema, editNeedSchema, idParamsSchema, listProposalsQuerySchema, needDraftSchema, proposalDraftSchema, releaseNeedSchema, reviseProposalSchema, submitProposalSchema } from '../shared/contracts.js';
import type { z } from 'zod';
import { recordAnalyticsEvent } from './analytics.js';
import type { Auth } from './auth.js';
import { ensureRegisteredParticipant, ensureRegisteredParticipants } from './guests.js';
import { GROUP_ARCHIVED_ERROR, checkProposalDeletable, deleteDraftProposals, lockGroup } from './deletionGuards.js';
import { allocate, allocateNegotiation, allocatePartial, maxCounterofferCents, unallocatedCents } from '../shared/allocation.js';
import { isFundingLockedStatus } from '../shared/sandbox.js';
import { isProposalLockedStatus } from '../shared/checkout.js';
import { DiscoveryService } from './discovery.js';
import { resolveLocalOfferImagePath, type OfferSelection, type ProductOfferSnapshot } from '../shared/discovery.js';
import { bookingOfferSourceName, cleanImportUrl, sameImportLocation } from '../shared/linkImport.js';

type Draft = z.infer<typeof proposalDraftSchema>;
type ResolvedNewOffer = { kind: 'insert'; offer: ProductOfferSnapshot } | { kind: 'existing'; id: string } | { kind: 'none' };
const bookingConfirmationError = 'Confirm the full booking total before saving.';

export function registerProposals(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string, discovery = new DiscoveryService()) {
  async function actor(request: FastifyRequest) {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }
  async function members(client: PoolClient, groupId: string, userIds: string[]) {
    const uniqueIds = [...new Set(userIds)];
    const result = await client.query('SELECT "userId" FROM "membership" WHERE "groupId" = $1 AND "userId" = ANY($2::text[]) FOR SHARE', [groupId, uniqueIds]);
    return result.rowCount === uniqueIds.length;
  }
  async function isGroupMember(groupId: string, userId: string) {
    const result = await pool.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2', [groupId, userId]);
    return result.rowCount === 1;
  }
  async function resolveIncomingOffer(draft: Pick<Draft, 'offer' | 'totalCents' | 'productUrl'>, userId: string): Promise<{ ok: true; value: ResolvedNewOffer } | { ok: false; status: number; error: string }> {
    const selection: OfferSelection | null | undefined = draft.offer;
    if (selection?.source !== 'manual' && discovery.links.isBooking(draft.productUrl)) {
      return { ok: false, status: 400, error: bookingConfirmationError };
    }
    if (!selection) return { ok: true, value: { kind: 'none' } };
    if (selection.source === 'existing') return { ok: true, value: { kind: 'existing', id: selection.id } };
    if (selection.source === 'manual') {
      const offer = discovery.manual(selection.offer);
      let booking = selection.bookingTotalConfirmed || discovery.links.isBooking(draft.productUrl) || discovery.links.isBooking(offer.url);
      if (selection.importProof) {
        const observation = discovery.links.verifyProof(selection.importProof, userId, offer.url);
        if (!observation) return { ok: false, status: 400, error: 'Link import expired or changed. Import again or enter the offer manually.' };
        booking ||= observation.kind === 'booking';
        offer.observedAt = observation.observedAt;
        offer.provenance.sourceUrl = observation.sourceUrl;
        offer.provenance.sourceName = 'Link import · reviewed estimate';
      }
      if (booking) {
        if (!selection.bookingTotalConfirmed || draft.totalCents !== offer.priceCents || cleanImportUrl(draft.productUrl ?? '')?.href !== offer.url) {
          return { ok: false, status: 400, error: bookingConfirmationError };
        }
        offer.provenance.sourceName = bookingOfferSourceName;
        offer.shipping = { status: 'unknown' };
        offer.tax = { status: 'unknown' };
      }
      return { ok: true, value: { kind: 'insert', offer: { ...offer, externalId: null } } };
    }
    const resolved = await discovery.resolveCatalogOffer(selection.offerId);
    if (resolved.status === 'ok') {
      if (discovery.links.isBooking(resolved.offer.url)) return { ok: false, status: 400, error: bookingConfirmationError };
      return { ok: true, value: { kind: 'insert', offer: resolved.offer } };
    }
    if (resolved.status === 'not_found') return { ok: false, status: 400, error: 'Selected catalog offer is no longer available' };
    if (resolved.status === 'unconfigured') return { ok: false, status: 409, error: 'Product catalog is not configured' };
    if (resolved.status === 'invalid_amount') return { ok: false, status: 400, error: 'Catalog offer amount exceeds supported USD integer cents' };
    if (resolved.status === 'rate_limited') return { ok: false, status: 503, error: 'Product catalog is temporarily rate limited' };
    return { ok: false, status: 503, error: 'Product catalog is temporarily unavailable' };
  }
  async function persistOffer(client: PoolClient, proposalId: string, userId: string, resolved: ResolvedNewOffer, draft: Draft, currentVersion?: number): Promise<{ offerId: string | null; productUrl?: string; error?: string }> {
    let productUrl = draft.productUrl;
    let existingId: string | null = null;
    if (resolved.kind === 'existing') {
      const existing = await client.query<{ id: string; url: string; sourceName: string; provenanceKind: string }>(
        'SELECT id, url, "sourceName", "provenanceKind" FROM "product_offer" WHERE id = $1 AND "proposalId" = $2',
        [resolved.id, proposalId],
      );
      const row = existing.rows[0];
      if (!row) return { offerId: '', error: 'Invalid offer reference' };
      if ((row.provenanceKind === 'manual' && row.sourceName === bookingOfferSourceName) || discovery.links.isBooking(row.url)) {
        return { offerId: '', error: bookingConfirmationError };
      }
      productUrl = row.url;
      existingId = row.id;
    }
    if (resolved.kind === 'insert') productUrl = resolved.offer.url;
    if (currentVersion !== undefined && productUrl) {
      const previous = await client.query<{ url: string; sourceUrl: string; observedAt: Date }>(
        `SELECT po.url, po."sourceUrl", po."observedAt" FROM "proposal_version" v
         JOIN "product_offer" po ON po.id = v."offerId"
         WHERE v."proposalId" = $1 AND v.version = $2 AND po."provenanceKind" = 'manual' AND po."sourceName" = $3`,
        [proposalId, currentVersion, bookingOfferSourceName],
      );
      const observed = previous.rows[0];
      if (observed && sameImportLocation(observed.url, productUrl)) {
        if (resolved.kind !== 'insert' || resolved.offer.provenance.kind !== 'manual' || resolved.offer.provenance.sourceName !== bookingOfferSourceName) {
          return { offerId: '', error: bookingConfirmationError };
        }
        if (draft.offer?.source === 'manual' && !draft.offer.importProof) {
          resolved.offer.observedAt = observed.observedAt.toISOString();
          resolved.offer.provenance.sourceUrl = observed.sourceUrl;
        }
      }
    }
    if (resolved.kind !== 'insert') return { offerId: existingId, ...(existingId && productUrl ? { productUrl } : {}) };
    const o = resolved.offer;
    const offerId = randomUUID();
    await client.query(
      `INSERT INTO "product_offer" (id, "proposalId", "externalId", title, merchant, url, "priceCents", currency, "shippingStatus", "shippingCents", "taxStatus", "taxCents", "observedAt", "retrievedAt", "provenanceKind", "sourceName", "sourceUrl", verified, "createdBy")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,false,$18)`,
      [
        offerId, proposalId, o.externalId ?? null, o.title, o.merchant, o.url, o.priceCents, o.currency,
        o.shipping.status, o.shipping.status === 'known' ? o.shipping.cents : null,
        o.tax.status, o.tax.status === 'known' ? o.tax.cents : null,
        o.observedAt, o.retrievedAt, o.provenance.kind, o.provenance.sourceName, o.provenance.sourceUrl, userId,
      ],
    );
    return { offerId, productUrl: o.url };
  }
  async function saveVersion(
    client: PoolClient,
    proposalId: string,
    version: number,
    userId: string,
    draft: Draft,
    offerId: string | null = null,
    selectedGuests: { id: string; displayName: string }[] = [],
    guestShares?: { groupGuestMemberId: string; amountCents: number }[],
    existingGuestParticipantIds: string[] = [],
    existingGuestShares?: { participantId: string; amountCents: number }[],
    buyerId: string | null = null,
  ) {
    const id = randomUUID();
    await client.query('INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "buyerId", "offerId", "createdBy") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [id, proposalId, version, draft.item, draft.budgetCents, draft.requirements, draft.productUrl, draft.totalCents, buyerId, offerId, userId]);
    const participantMap = await ensureRegisteredParticipants(client, 'proposal', proposalId, draft.participantIds, userId);
    await client.query(
      'INSERT INTO "proposal_participant" ("versionId", "participantId", "userId") SELECT $1, p.pid, p.uid FROM unnest($2::text[], $3::text[]) AS p(pid, uid)',
      [id, draft.participantIds.map(uid => participantMap.get(uid)!), draft.participantIds],
    );
    const guestPids: string[] = [...existingGuestParticipantIds];
    const guestShareByPid = new Map<string, number>();
    if (selectedGuests.length > 0) {
      for (const guest of selectedGuests) {
        const pid = randomUUID();
        await client.query(
          `INSERT INTO "transaction_participant" (id, "subjectType", "subjectId", kind, "displayName", status, "createdBy", "groupGuestMemberId")
           VALUES ($1,'proposal',$2,'guest',$3,'active',$4,$5)`,
          [pid, proposalId, guest.displayName, userId, guest.id],
        );
        guestPids.push(pid);
        const matched = guestShares?.find(s => s.groupGuestMemberId === guest.id);
        if (matched) guestShareByPid.set(pid, matched.amountCents);
      }
    }
    if (existingGuestShares) {
      for (const share of existingGuestShares) guestShareByPid.set(share.participantId, share.amountCents);
    }
    if (guestPids.length > 0) {
      await client.query(
        'INSERT INTO "proposal_participant" ("versionId", "participantId", "userId") SELECT $1, pid, NULL FROM unnest($2::text[]) AS g(pid)',
        [id, guestPids],
      );
    }
    if (draft.totalCents !== null) {
      const mode = draft.allocation?.mode ?? 'equal';
      await client.query('UPDATE "proposal_version" SET "allocationMode" = $2 WHERE id = $1', [id, mode]);
      if (guestPids.length === 0) {
        const { shares } = allocateNegotiation(draft.totalCents, draft.participantIds, draft.allocation);
        await client.query('UPDATE "proposal_participant" p SET "amountCents" = s.amount FROM unnest($2::text[], $3::integer[]) AS s(uid, amount) WHERE p."versionId" = $1 AND p."userId" = s.uid', [id, shares.map(share => share.userId), shares.map(share => share.amountCents)]);
      } else {
        const allPids = [
          ...draft.participantIds.map(uid => participantMap.get(uid)!),
          ...guestPids,
        ];
        const combinedAllocation = draft.allocation?.mode === 'custom'
          ? {
              mode: 'custom' as const,
              shares: [
                ...draft.allocation.shares.map(share => ({ userId: participantMap.get(share.userId)!, amountCents: share.amountCents })),
                ...guestPids.map(pid => ({ userId: pid, amountCents: guestShareByPid.get(pid)! })),
              ],
            }
          : { mode: 'equal' as const };
        const { shares } = allocateNegotiation(draft.totalCents, allPids, combinedAllocation);
        await client.query('UPDATE "proposal_participant" p SET "amountCents" = s.amount FROM unnest($2::text[], $3::integer[]) AS s(pid, amount) WHERE p."versionId" = $1 AND p."participantId" = s.pid', [id, shares.map(share => share.userId), shares.map(share => share.amountCents)]);
      }
    }
    return id;
  }
  async function loadCurrentVersionShares(client: PoolClient, versionId: string) {
    const rows = await client.query<{ participantId: string; userId: string | null; amountCents: number | null }>(
      'SELECT "participantId", "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "participantId" COLLATE "C"',
      [versionId],
    );
    return rows.rows.map(r => ({ participantId: r.participantId, userId: r.userId, amountCents: Number(r.amountCents ?? 0) }));
  }
  async function savePartialVersionByParticipantId(
    client: PoolClient,
    proposalId: string,
    version: number,
    userId: string,
    row: { item: string; budgetCents: number; requirements: string; productUrl: string | null; totalCents: number; buyerId: string | null; offerId: string | null },
    entries: { participantId: string; userId: string | null; amountCents: number }[],
  ) {
    const pids = entries.map(e => e.participantId);
    const validated = allocatePartial(row.totalCents, pids, {
      mode: 'custom',
      shares: entries.map(e => ({ userId: e.participantId, amountCents: e.amountCents })),
    });
    const uidByPid = new Map(entries.map(e => [e.participantId, e.userId]));
    const id = randomUUID();
    await client.query(
      'INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "allocationMode", "buyerId", "offerId", "createdBy") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,\'custom\',$9,$10,$11)',
      [id, proposalId, version, row.item, row.budgetCents, row.requirements, row.productUrl, row.totalCents, row.buyerId, row.offerId, userId],
    );
    await client.query(
      `INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents")
       SELECT $1, s.pid, s.uid, s.amount FROM unnest($2::text[], $3::text[], $4::integer[]) AS s(pid, uid, amount)`,
      [
        id,
        validated.shares.map(s => s.userId),
        validated.shares.map(s => uidByPid.get(s.userId) ?? null),
        validated.shares.map(s => s.amountCents),
      ],
    );
    return { id, unallocatedCents: validated.unallocatedCents };
  }
  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/proposals')) {
      reply.header('cache-control', 'no-store');
      if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin && request.headers.origin !== new URL(baseURL).origin) return reply.code(403).send({ error: 'Forbidden origin' });
    }
  });
  app.get('/api/groups/:id/proposals', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const query = listProposalsQuerySchema.safeParse(request.query ?? {});
    if (!query.success) return reply.code(400).send({ error: 'Invalid query' });
    const includeArchived = query.data.includeArchived !== 'false';
    const member = await pool.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2', [params.data.id, userId]);
    if (!member.rowCount) return reply.code(404).send({ error: 'Not found' });
    const result = await pool.query(`
      SELECT p.id, p.status, p."currentVersion", p."createdAt", p.mode, p."claimedBy", p."createdBy",
        p."cancelledAt", p."cancelledBy", p."cancellationReason", p."archivedAt", p."archivedBy",
        v.item, v."budgetCents", v.requirements, v."totalCents", v.currency, v."buyerId",
        COALESCE(v."buyerId" = $2, false) AS "isBuyer",
        (viewer."participantId" IS NOT NULL) AS "isParticipant",
        viewer."amountCents" AS "yourShareCents",
        viewer_decision.type AS "yourDecisionType",
        (SELECT count(*)::int FROM "proposal_participant" pp WHERE pp."versionId" = v.id) AS "participantCount",
        (SELECT count(*)::int FROM "proposal_decision" d
          JOIN "proposal_participant" pp ON pp."versionId" = d."versionId" AND pp."participantId" = d."participantId"
          WHERE d."versionId" = v.id AND d.type = 'approve') AS "approvedCount",
        CASE
          WHEN v."totalCents" IS NOT NULL AND v."buyerId" IS NOT NULL
            THEN GREATEST(0, v."totalCents" - COALESCE(buyer_part."amountCents", 0))::int
          ELSE NULL
        END AS "nonBuyerRequiredCents",
        COALESCE((SELECT sum(s."amountCents")::bigint FROM "settlement" s
          WHERE s."proposalId" = p.id AND s."versionId" = v.id AND s.mode = 'pilot' AND s.status = 'self_reported_unverified'), 0) AS "externalReportedCents",
        COALESCE((SELECT sum(s."amountCents")::bigint FROM "settlement" s
          WHERE s."proposalId" = p.id AND s."versionId" = v.id AND s.mode = 'pilot' AND s.status = 'self_reported_unverified' AND s."payerId" = $2), 0) AS "yourExternalReportedCents",
        COALESCE((SELECT sum(s."amountCents")::bigint FROM "settlement" s
          WHERE s."proposalId" = p.id AND s."versionId" = v.id AND s.mode = 'sandbox' AND s.status = 'settled'), 0) AS "sandboxSettledCents",
        COALESCE(p.mode = 'sandbox' OR (p.mode IS NULL AND p."fundingVersionId" = v.id), false) AS "isSimulated",
        po."externalId" AS "offerExternalId"
      FROM "proposal" p
      JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
      LEFT JOIN "proposal_participant" viewer ON viewer."versionId" = v.id AND viewer."userId" = $2
      LEFT JOIN "proposal_participant" buyer_part ON buyer_part."versionId" = v.id AND buyer_part."userId" = v."buyerId"
      LEFT JOIN "proposal_decision" viewer_decision ON viewer_decision."versionId" = v.id AND viewer_decision."userId" = $2
      LEFT JOIN "product_offer" po ON po.id = v."offerId"
      WHERE p."groupId" = $1 ORDER BY p."createdAt", p.id
    `, [params.data.id, userId]);
    const toIso = (value: unknown) => value instanceof Date ? value.toISOString() : (value ? new Date(value as string).toISOString() : null);
    const proposals = result.rows.map(({
      offerExternalId,
      createdAt,
      cancelledAt,
      archivedAt,
      externalReportedCents,
      yourExternalReportedCents,
      sandboxSettledCents,
      ...row
    }) => ({
      ...row,
      createdAt: toIso(createdAt),
      cancelledAt: toIso(cancelledAt),
      archivedAt: toIso(archivedAt),
      externalReportedCents: Number(externalReportedCents ?? 0),
      yourExternalReportedCents: Number(yourExternalReportedCents ?? 0),
      sandboxSettledCents: Number(sandboxSettledCents ?? 0),
      imagePath: resolveLocalOfferImagePath(offerExternalId as string | null),
    })).filter(p => {
      if (includeArchived || !p.archivedAt) return true;
      const required = p.nonBuyerRequiredCents as number | null;
      const hasOutstanding =
        (p.status === 'PURCHASE_REPORTED' || p.status === 'EXTERNAL_SETTLEMENT_REPORTED') && (required === null || required - p.externalReportedCents > 0)
        || (p.status === 'PURCHASE_RECORDED' && (p.isSimulated ? (required === null || required - p.sandboxSettledCents > 0) : true))
        || (p.status === 'SETTLED' && p.mode === 'pilot');
      return hasOutstanding;
    });
    return { proposals };
  });
  app.get('/api/proposals/:id', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const result = await pool.query(
      `SELECT p.id, p."groupId", g."ownerId" AS "groupOwnerId", p.status, p."currentVersion",
              p."createdBy", p."createdAt", p."cancelledAt", p."cancelledBy", p."cancellationReason",
              p."archivedAt", p."archivedBy", p."fundingVersionId", p.mode
       FROM "proposal" p
       JOIN "group" g ON g.id = p."groupId"
       JOIN "membership" m ON m."groupId" = p."groupId" AND m."userId" = $2
       WHERE p.id = $1`,
      [params.data.id, userId],
    );
    if (!result.rowCount) return reply.code(404).send({ error: 'Not found' });
    const versions = await pool.query(`SELECT v.id, v.version, v.item, v."budgetCents", v.requirements, v."productUrl", v."totalCents", v.currency, v."buyerId", v."createdBy", v."createdAt",
      CASE WHEN po.id IS NULL THEN NULL ELSE json_build_object(
        'id', po.id,
        'externalId', po."externalId",
        'title', po.title,
        'merchant', po.merchant,
        'url', po.url,
        'priceCents', po."priceCents",
        'currency', po.currency,
        'shipping', CASE WHEN po."shippingStatus" = 'known' THEN json_build_object('status', 'known', 'cents', po."shippingCents") ELSE json_build_object('status', 'unknown') END,
        'tax', CASE WHEN po."taxStatus" = 'known' THEN json_build_object('status', 'known', 'cents', po."taxCents") ELSE json_build_object('status', 'unknown') END,
        'observedAt', po."observedAt",
        'retrievedAt', po."retrievedAt",
        'provenance', json_build_object('kind', po."provenanceKind", 'sourceName', po."sourceName", 'sourceUrl', po."sourceUrl", 'verified', po.verified)
      ) END AS offer,
      COALESCE((SELECT json_agg(json_build_object('userId', d."userId")) FROM "proposal_decision" d WHERE d."versionId" = v.id AND d.type = 'approve' AND d."userId" IS NOT NULL), '[]'::json) AS approvals,
      COALESCE((SELECT json_agg(json_build_object('userId', d."userId", 'type', d.type, 'amountCents', d."amountCents")) FROM "proposal_decision" d WHERE d."versionId" = v.id AND d.type <> 'approve' AND d."userId" IS NOT NULL), '[]'::json) AS responses,
      ARRAY(SELECT pp."userId" FROM "proposal_participant" pp WHERE pp."versionId" = v.id AND pp."userId" IS NOT NULL ORDER BY pp."userId" COLLATE "C") AS "participantIds",
      COALESCE((
        SELECT json_agg(
          json_build_object(
            'participantId', tp.id,
            'displayName', tp."displayName",
            'amountCents', pp."amountCents",
            'approved', EXISTS (SELECT 1 FROM "proposal_decision" d WHERE d."versionId" = v.id AND d."participantId" = tp.id AND d.type = 'approve'),
            'responses', COALESCE((SELECT json_agg(json_build_object('type', d.type, 'amountCents', d."amountCents") ORDER BY d."createdAt", d."participantId") FROM "proposal_decision" d WHERE d."versionId" = v.id AND d."participantId" = tp.id AND d.type <> 'approve'), '[]'::json)
          )
          ORDER BY tp.id COLLATE "C"
        )
        FROM "proposal_participant" pp
        JOIN "transaction_participant" tp ON tp.id = pp."participantId"
        WHERE pp."versionId" = v.id AND pp."userId" IS NULL
      ), '[]'::json) AS "guestParticipants",
      COALESCE((SELECT sum(pp."amountCents")::bigint FROM "proposal_participant" pp WHERE pp."versionId" = v.id), 0) AS "totalAllocatedCents",
      CASE WHEN v."allocationMode" IS NULL THEN NULL ELSE json_build_object('mode', v."allocationMode", 'shares',
        (SELECT json_agg(json_build_object('userId', pp."userId", 'amountCents', pp."amountCents") ORDER BY pp."userId" COLLATE "C")
        FROM "proposal_participant" pp WHERE pp."versionId" = v.id AND pp."userId" IS NOT NULL)) END AS allocation
      FROM "proposal_version" v LEFT JOIN "product_offer" po ON po.id = v."offerId" WHERE v."proposalId" = $1 ORDER BY v.version`, [params.data.id]);
    const current = versions.rows.find(version => version.version === result.rows[0].currentVersion);
    const joinRequests = current
      ? await loadProposalJoinRequests(pool, params.data.id, current.id, { userId })
      : [];
    const linkedParticipant = current && await pool.query(
      `SELECT 1 FROM "proposal_participant" pp JOIN "transaction_participant" tp ON tp.id = pp."participantId"
       WHERE pp."versionId" = $1 AND pp."userId" IS NULL AND tp."userId" = $2`,
      [current.id, userId],
    );
    return {
      proposal: result.rows[0],
      joinRequests,
      alreadyLinkedAsGuest: Boolean(linkedParticipant && linkedParticipant.rowCount),
      versions: versions.rows.map(({ totalAllocatedCents, ...v }) => ({
        ...v,
        unallocatedCents: v.totalCents === null ? null : Number(v.totalCents) - Number(totalAllocatedCents ?? 0),
      })),
    };
  });
  app.post('/api/groups/:id/proposals', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = createProposalSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid proposal' });
    if (!await isGroupMember(params.data.id, userId)) return reply.code(404).send({ error: 'Not found' });
    if (input.data.offer?.source === 'existing') return reply.code(400).send({ error: 'Invalid offer reference' });
    const resolvedOffer = await resolveIncomingOffer(input.data, userId);
    if (!resolvedOffer.ok) return reply.code(resolvedOffer.status).send({ error: resolvedOffer.error });
    const requestedGuestIds = input.data.groupGuestMemberIds ?? [];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lockedGroup = await lockGroup(client, params.data.id, 'FOR SHARE');
      if (!lockedGroup || !await members(client, params.data.id, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (lockedGroup.archivedAt !== null) { await client.query('ROLLBACK'); return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR }); }
      if (!await members(client, params.data.id, input.data.participantIds)) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Participants must be group members' }); }
      let selectedGuests: { id: string; displayName: string }[] = [];
      if (requestedGuestIds.length > 0) {
        if (lockedGroup.ownerId !== userId) {
          await client.query('ROLLBACK');
          return reply.code(403).send({ error: 'Only the group organizer can include group guests' });
        }
        const guestRes = await client.query<{ id: string; displayName: string }>(
          `SELECT id, "displayName" FROM "group_guest_member"
           WHERE "groupId" = $1 AND status = 'active' AND username IS NOT NULL AND id = ANY($2::text[])
           ORDER BY id FOR SHARE`,
          [params.data.id, requestedGuestIds],
        );
        if (guestRes.rowCount !== requestedGuestIds.length) {
          await client.query('ROLLBACK');
          return reply.code(400).send({ error: 'Selected guests must be active group guests' });
        }
        selectedGuests = guestRes.rows;
      }
      const id = randomUUID();
      await client.query('INSERT INTO "proposal" (id, "groupId", "createdBy", "currentVersion") VALUES ($1,$2,$3,1)', [id, params.data.id, userId]);
      const persisted = await persistOffer(client, id, userId, resolvedOffer.value, input.data);
      const draft: Draft = persisted.productUrl ? { ...input.data, productUrl: persisted.productUrl } : input.data;
      const defaultBuyerId = draft.participantIds.includes(userId) ? userId : null;
      const versionId = await saveVersion(client, id, 1, userId, draft, persisted.offerId, selectedGuests, input.data.guestShares, [], undefined, defaultBuyerId);
      await recordAnalyticsEvent(client, { eventName: 'proposal_created', mode: 'none', groupId: params.data.id, proposalId: id, versionId });
      await client.query('COMMIT');
      return reply.code(201).send({ id, version: 1, status: 'DRAFT' });
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  // ---- Looking to Buy planning needs (#109) ----
  // A need is the same logical proposal in a NEEDED planning status: title-only, optional notes
  // and a single optional rough budget, no participants, buyer, price, or obligation. Claiming it
  // transitions NEEDED -> DRAFT and adds the claimer so the existing negotiation/allocation/consent
  // flow takes over with no duplicate item and no lost history.
  app.post('/api/groups/:id/needs', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = needDraftSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid need' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lockedGroup = await lockGroup(client, params.data.id, 'FOR SHARE');
      if (!lockedGroup || !await members(client, params.data.id, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (lockedGroup.archivedAt !== null) { await client.query('ROLLBACK'); return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR }); }
      const id = randomUUID();
      await client.query('INSERT INTO "proposal" (id, "groupId", "createdBy", "currentVersion", status) VALUES ($1,$2,$3,1,\'NEEDED\')', [id, params.data.id, userId]);
      const versionId = randomUUID();
      // budgetCents is NOT NULL; 0 is the "no budget set" sentinel. totalCents/buyer stay null (no price or obligation yet).
      await client.query(
        'INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "offerId", "createdBy") VALUES ($1,$2,1,$3,$4,$5,NULL,NULL,NULL,$6)',
        [versionId, id, input.data.item, input.data.budgetCents ?? 0, input.data.notes ?? '', userId],
      );
      await client.query('COMMIT');
      return reply.code(201).send({ id, version: 1, status: 'NEEDED' });
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.put('/api/proposals/:id/need', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = editNeedSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid need' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (groupLock.lockedGroup.archivedAt !== null) { await client.query('ROLLBACK'); return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR }); }
      const proposal = result.rows[0];
      if (proposal.status !== 'NEEDED' || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Need changed or is no longer editable' }); }
      // Edit in place: a need has no history, consent, or obligations, so keep the same version.
      await client.query(
        'UPDATE "proposal_version" SET item = $2, "budgetCents" = $3, requirements = $4 WHERE "proposalId" = $1 AND version = $5',
        [proposal.id, input.data.item, input.data.budgetCents ?? 0, input.data.notes ?? '', proposal.currentVersion],
      );
      await client.query('COMMIT');
      return { id: proposal.id, version: proposal.currentVersion, status: 'NEEDED' };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.post('/api/proposals/:id/claim-need', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = claimNeedSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid claim' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (groupLock.lockedGroup.archivedAt !== null) { await client.query('ROLLBACK'); return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR }); }
      const proposal = result.rows[0];
      // One active claim per need in v1: only a NEEDED item can be claimed.
      if (proposal.status !== 'NEEDED' || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Need changed or is already claimed' }); }
      const versionRow = await client.query<{ id: string }>('SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2', [proposal.id, proposal.currentVersion]);
      const versionId = versionRow.rows[0].id;
      // Add the claimer as a participant so they become the buyer candidate through the normal
      // draft -> revision -> approval flow; no price or obligation is created by claiming.
      const participantId = await ensureRegisteredParticipant(client, 'proposal', proposal.id, userId, userId);
      await client.query(
        'INSERT INTO "proposal_participant" ("versionId", "participantId", "userId") VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [versionId, participantId, userId],
      );
      await client.query('UPDATE "proposal" SET status = \'DRAFT\', "claimedBy" = $2 WHERE id = $1', [proposal.id, userId]);
      await client.query('COMMIT');
      return { id: proposal.id, version: proposal.currentVersion, status: 'DRAFT', claimedBy: userId };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.post('/api/proposals/:id/release-need', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = releaseNeedSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid release' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query<{ id: string; groupId: string; status: string; currentVersion: number; claimedBy: string | null; groupOwnerId: string }>(
        `SELECT p.id, p."groupId", p.status, p."currentVersion", p."claimedBy", g."ownerId" AS "groupOwnerId"
         FROM "proposal" p JOIN "group" g ON g.id = p."groupId" WHERE p.id = $1 FOR UPDATE OF p`,
        [params.data.id],
      );
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (groupLock.lockedGroup.archivedAt !== null) { await client.query('ROLLBACK'); return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR }); }
      const proposal = result.rows[0];
      // Only an unsubmitted claimed draft can revert to a need; submitted negotiation uses cancel.
      if (proposal.status !== 'DRAFT' || proposal.claimedBy === null || proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'This item cannot be returned to Looking to Buy' });
      }
      if (proposal.claimedBy !== userId && proposal.groupOwnerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the claimer or group owner can release this claim' });
      }
      const versionRow = await client.query<{ id: string }>('SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2', [proposal.id, proposal.currentVersion]);
      const versionId = versionRow.rows[0].id;
      // Clear the claim's working participants/allocation but keep the logical item and its version.
      await client.query('DELETE FROM "proposal_participant" WHERE "versionId" = $1', [versionId]);
      await client.query('UPDATE "proposal_version" SET "productUrl" = NULL, "totalCents" = NULL, "allocationMode" = NULL, "buyerId" = NULL WHERE id = $1', [versionId]);
      await client.query('UPDATE "proposal" SET status = \'NEEDED\', "claimedBy" = NULL WHERE id = $1', [proposal.id]);
      await client.query('COMMIT');
      return { id: proposal.id, version: proposal.currentVersion, status: 'NEEDED' };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  async function lockProposalInGroup(client: PoolClient, proposalId: string) {
    // Unlocked lookup so canonical lock order is always group -> proposal.
    const candidate = await client.query<{ groupId: string }>('SELECT "groupId" FROM "proposal" WHERE id = $1', [proposalId]);
    if (!candidate.rowCount) return null;
    const lockedGroup = await lockGroup(client, candidate.rows[0].groupId, 'FOR SHARE');
    if (!lockedGroup) return null;
    return { lockedGroup };
  }
  app.put('/api/proposals/:id/draft', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = editDraftProposalSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid proposal' });
    const access = await pool.query('SELECT p.id FROM "proposal" p JOIN "membership" m ON m."groupId" = p."groupId" AND m."userId" = $2 WHERE p.id = $1', [params.data.id, userId]);
    if (!access.rowCount) return reply.code(404).send({ error: 'Not found' });
    const resolvedOffer = await resolveIncomingOffer(input.data, userId);
    if (!resolvedOffer.ok) return reply.code(resolvedOffer.status).send({ error: resolvedOffer.error });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      // Lock proposal alone before looking up its current version so concurrent version bumps
      // do not cause EvalPlanQual INNER JOIN misses (404 instead of 409).
      const result = await client.query(
        'SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE',
        [params.data.id],
      );
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (groupLock.lockedGroup.archivedAt !== null) { await client.query('ROLLBACK'); return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR }); }
      const proposal = result.rows[0];
      if (proposal.status !== 'DRAFT' || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Proposal changed or is not a draft' }); }
      const versionRes = await client.query<{ id: string; buyerId: string | null }>(
        'SELECT id, "buyerId" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
        [proposal.id, proposal.currentVersion],
      );
      const existingGuestsRes = await client.query<{ participantId: string }>(
        'SELECT "participantId" FROM "proposal_participant" WHERE "versionId" = $1 AND "userId" IS NULL ORDER BY "participantId" COLLATE "C"',
        [versionRes.rows[0].id],
      );
      const existingGuestIds = existingGuestsRes.rows.map(row => row.participantId);
      if (existingGuestIds.length > 0) {
        if (!input.data.preserveGuests && !input.data.guestParticipantShares) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: 'Cannot edit a draft containing guests with registered-only participants; use guest management controls so guests are not removed silently.' });
        }
        if (input.data.guestParticipantShares) {
          const suppliedIds = new Set(input.data.guestParticipantShares.map(s => s.participantId));
          if (suppliedIds.size !== existingGuestIds.length || existingGuestIds.some(id => !suppliedIds.has(id))) {
            await client.query('ROLLBACK');
            return reply.code(409).send({ error: 'Draft guests changed. Reload before saving.' });
          }
        }
        if (input.data.participantIds.length + existingGuestIds.length > 100) {
          await client.query('ROLLBACK');
          return reply.code(400).send({ error: 'Too many participants' });
        }
      } else if (input.data.preserveGuests || input.data.guestParticipantShares) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Draft guests changed. Reload before saving.' });
      }
      if (!await members(client, proposal.groupId, input.data.participantIds)) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Participants must be group members' }); }
      const persisted = await persistOffer(client, proposal.id, userId, resolvedOffer.value, input.data, proposal.currentVersion);
      if (persisted.error) { await client.query('ROLLBACK'); return reply.code(400).send({ error: persisted.error }); }
      const version = proposal.currentVersion + 1;
      const draft: Draft = persisted.productUrl ? { ...input.data, productUrl: persisted.productUrl } : input.data;
      const previousBuyerId = versionRes.rows[0].buyerId;
      const preservedBuyerId = previousBuyerId && draft.participantIds.includes(previousBuyerId) ? previousBuyerId : null;
      await saveVersion(client, proposal.id, version, userId, draft, persisted.offerId, [], undefined, existingGuestIds, input.data.guestParticipantShares, preservedBuyerId);
      await client.query('UPDATE "proposal" SET "currentVersion" = $2 WHERE id = $1', [proposal.id, version]);
      await client.query('COMMIT');
      return { id: proposal.id, version, status: 'DRAFT' };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.post('/api/proposals/:id/submit', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = submitProposalSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid proposal' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (groupLock.lockedGroup.archivedAt !== null) { await client.query('ROLLBACK'); return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR }); }
      const proposal = result.rows[0];
      if (proposal.status !== 'DRAFT' || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Proposal changed or is not a draft' }); }
      const current = await client.query(
        `SELECT v.id, v.item, v."budgetCents", v.requirements, v."productUrl", v."totalCents", v."allocationMode", v."buyerId", v."offerId",
                po."provenanceKind", po."sourceName", po."priceCents"
         FROM "proposal_version" v LEFT JOIN "product_offer" po ON po.id = v."offerId"
         WHERE v."proposalId" = $1 AND v.version = $2`,
        [proposal.id, proposal.currentVersion],
      );
      const row = current.rows[0];
      if (row.totalCents === null) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Total required for submission' }); }
      const reviewedBooking = row.provenanceKind === 'manual' && row.sourceName === bookingOfferSourceName;
      if ((reviewedBooking || discovery.links.isBooking(row.productUrl)) && (!reviewedBooking || row.priceCents !== row.totalCents)) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: bookingConfirmationError });
      }
      const participants = await client.query<{ participantId: string; userId: string | null; amountCents: number | null }>(
        'SELECT "participantId", "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "participantId" COLLATE "C"',
        [row.id],
      );
      if (!participants.rows.length) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Participants must be group members' }); }
      const registeredIds = participants.rows.filter(e => e.userId !== null).map(e => e.userId!);
      if (registeredIds.length && !await members(client, proposal.groupId, registeredIds)) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Participants must be group members' }); }
      const version = proposal.currentVersion + 1;
      const versionId = randomUUID();
      const pids = participants.rows.map(e => e.participantId);
      const shares = row.allocationMode === 'custom'
        ? allocateNegotiation(Number(row.totalCents), pids, { mode: 'custom', shares: participants.rows.map(e => ({ userId: e.participantId, amountCents: Number(e.amountCents ?? 0) })) }).shares
        : allocate(Number(row.totalCents), pids, { mode: 'equal' });
      const uidByPid = new Map(participants.rows.map(e => [e.participantId, e.userId]));
      const submittedBuyerId = row.buyerId && registeredIds.includes(row.buyerId as string) ? (row.buyerId as string) : null;
      await client.query(
        'INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "allocationMode", "buyerId", "offerId", "createdBy") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [versionId, proposal.id, version, row.item, row.budgetCents, row.requirements, row.productUrl, row.totalCents, row.allocationMode ?? 'equal', submittedBuyerId, (row.offerId as string | null) ?? null, userId],
      );
      await client.query(
        `INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents")
         SELECT $1, s.pid, s.uid, s.amount FROM unnest($2::text[], $3::text[], $4::integer[]) AS s(pid, uid, amount)`,
        [versionId, shares.map(s => s.userId), shares.map(s => uidByPid.get(s.userId) ?? null), shares.map(s => s.amountCents)],
      );
      await client.query('UPDATE "proposal" SET "currentVersion" = $2, status = \'NEGOTIATING\' WHERE id = $1', [proposal.id, version]);
      await client.query('COMMIT');
      return { id: proposal.id, version, status: 'NEGOTIATING' };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.put('/api/proposals/:id/revision', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = reviseProposalSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid proposal' });
    const access = await pool.query('SELECT p.id FROM "proposal" p JOIN "membership" m ON m."groupId" = p."groupId" AND m."userId" = $2 WHERE p.id = $1', [params.data.id, userId]);
    if (!access.rowCount) return reply.code(404).send({ error: 'Not found' });
    const resolvedOffer = await resolveIncomingOffer(input.data, userId);
    if (!resolvedOffer.ok) return reply.code(resolvedOffer.status).send({ error: resolvedOffer.error });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const proposal = result.rows[0];
      const current = await client.query('SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2', [proposal.id, proposal.currentVersion]);
      proposal.versionId = current.rows[0].id;
      const participant = await client.query('SELECT 1 FROM "proposal_participant" WHERE "versionId" = $1 AND "userId" = $2', [proposal.versionId, userId]);
      if (!participant.rowCount) { await client.query('ROLLBACK'); return reply.code(403).send({ error: 'Participant required' }); }
      if (isProposalLockedStatus(proposal.status)) {
        const msg = isFundingLockedStatus(proposal.status)
          ? 'Cancel or refund simulated funding before changing this proposal.'
          : 'Reopen or finish checkout before changing this proposal.';
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: msg });
      }
      if (!['NEGOTIATING', 'APPROVED'].includes(proposal.status) || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Proposal changed or cannot be revised' }); }
      if (groupLock.lockedGroup.archivedAt !== null) {
        const currentShares = await loadCurrentVersionShares(client, proposal.versionId);
        const userIds = new Set(currentShares.map(share => share.userId));
        if (currentShares.length !== input.data.participantIds.length || input.data.participantIds.some(id => !userIds.has(id))) {
          await client.query('ROLLBACK');
          return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
        }
      }
      const guestPresent = await client.query('SELECT 1 FROM "proposal_participant" WHERE "versionId" = $1 AND "userId" IS NULL LIMIT 1', [proposal.versionId]);
      if (guestPresent.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Cannot revise a mixed registered/guest proposal with registered-only participants; use guest management controls so guests are not removed silently.' });
      }
      if (!await members(client, proposal.groupId, input.data.participantIds)) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Participants must be group members' }); }
      const persisted = await persistOffer(client, proposal.id, userId, resolvedOffer.value, input.data, proposal.currentVersion);
      if (persisted.error) { await client.query('ROLLBACK'); return reply.code(400).send({ error: persisted.error }); }
      const version = proposal.currentVersion + 1;
      const draft: Draft = persisted.productUrl ? { ...input.data, productUrl: persisted.productUrl } : input.data;
      const versionId = await saveVersion(client, proposal.id, version, userId, draft, persisted.offerId);
      await client.query('UPDATE "proposal_version" SET "buyerId" = $2 WHERE id = $1', [versionId, input.data.buyerId]);
      await client.query('UPDATE "proposal" SET "currentVersion" = $2, status = \'NEGOTIATING\' WHERE id = $1', [proposal.id, version]);
      await client.query('COMMIT');
      return { id: proposal.id, version, status: 'NEGOTIATING' };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  for (const action of ['approve', 'respond'] as const) app.post(`/api/proposals/:id/${action}`, async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = action === 'approve' ? submitProposalSchema.safeParse(request.body) : decisionSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid decision' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (!await lockProposalInGroup(client, params.data.id)) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const proposal = result.rows[0];
      const current = await client.query('SELECT id, "buyerId", "totalCents" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2', [proposal.id, proposal.currentVersion]);
      proposal.versionId = current.rows[0].id;
      proposal.buyerId = current.rows[0].buyerId;
      const currentTotal = current.rows[0].totalCents === null ? null : Number(current.rows[0].totalCents);
      const currentShares = await loadCurrentVersionShares(client, proposal.versionId as string);
      const remaining = currentTotal === null ? 0 : unallocatedCents(currentTotal, currentShares.map(s => ({ userId: s.participantId, amountCents: s.amountCents })));
      const participant = await client.query('SELECT 1 FROM "proposal_participant" WHERE "versionId" = $1 AND "userId" = $2', [proposal.versionId, userId]);
      if (!participant.rowCount) { await client.query('ROLLBACK'); return reply.code(403).send({ error: 'Participant required' }); }
      if (isProposalLockedStatus(proposal.status)) {
        const msg = isFundingLockedStatus(proposal.status)
          ? 'Cancel or refund simulated funding before changing this proposal.'
          : 'Reopen or finish checkout before changing this proposal.';
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: msg });
      }
      if (!['NEGOTIATING', 'APPROVED'].includes(proposal.status) || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Proposal changed or cannot be decided' }); }
      if (action === 'approve' && !proposal.buyerId) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Buyer required' }); }
      if (action === 'approve' && currentTotal === null) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Total required before approving' }); }
      if (action === 'approve' && remaining !== 0) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: remaining > 0
            ? 'Assign the remaining unallocated balance before approving'
            : 'Reduce overallocated shares to match the total before approving',
        });
      }
      const decision = 'type' in input.data ? input.data.type : 'approve';
      const amount = 'amountCents' in input.data ? input.data.amountCents : null;
      const decisionParticipantId = await ensureRegisteredParticipant(client, 'proposal', proposal.id, userId, userId);
      if (decision === 'counteroffer' && currentTotal !== null && typeof amount === 'number') {
        const maxAllowed = maxCounterofferCents(currentTotal, currentShares, decisionParticipantId);
        if (amount > maxAllowed) {
          await client.query('ROLLBACK');
          return reply.code(400).send({
            error: `Counteroffer cannot exceed $${(maxAllowed / 100).toFixed(2)} with the other current shares.`,
          });
        }
      }
      await client.query('INSERT INTO "proposal_decision" ("versionId", "participantId", "userId", type, "amountCents") VALUES ($1,$2,$3,$4,$5) ON CONFLICT ("versionId", "userId") DO UPDATE SET type = EXCLUDED.type, "amountCents" = EXCLUDED."amountCents", "createdAt" = NOW()', [proposal.versionId, decisionParticipantId, userId, decision, amount]);
      const pending = await client.query('SELECT 1 FROM "proposal_participant" pp LEFT JOIN "proposal_decision" d ON d."versionId" = pp."versionId" AND d."participantId" = pp."participantId" AND d.type = \'approve\' WHERE pp."versionId" = $1 AND d."participantId" IS NULL LIMIT 1', [proposal.versionId]);
      const status = (pending.rowCount || currentTotal === null || remaining !== 0) ? 'NEGOTIATING' : 'APPROVED';
      await client.query('UPDATE "proposal" SET status = $2 WHERE id = $1', [proposal.id, status]);
      if (status === 'APPROVED') {
        await recordAnalyticsEvent(client, {
          eventName: 'proposal_approved', mode: 'none', groupId: proposal.groupId,
          proposalId: proposal.id, versionId: proposal.versionId,
        });
      }
      await client.query('COMMIT');
      return { id: proposal.id, version: proposal.currentVersion, status };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.post('/api/proposals/:id/claim', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = claimRemainingSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid claim amount' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (!await lockProposalInGroup(client, params.data.id)) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const proposal = result.rows[0];
      if (isProposalLockedStatus(proposal.status)) {
        const msg = isFundingLockedStatus(proposal.status)
          ? 'Cancel or refund simulated funding before changing this proposal.'
          : 'Reopen or finish checkout before changing this proposal.';
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: msg });
      }
      if (!['NEGOTIATING', 'APPROVED'].includes(proposal.status) || proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal changed or cannot be updated' });
      }
      const current = await client.query(
        'SELECT id, item, "budgetCents", requirements, "productUrl", "totalCents", "buyerId", "offerId" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
        [proposal.id, proposal.currentVersion],
      );
      const row = current.rows[0];
      const currentShares = await loadCurrentVersionShares(client, row.id as string);
      if (!currentShares.some(share => share.userId === userId)) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Participant required' });
      }
      if (row.totalCents === null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Total required before claiming remaining balance' });
      }
      const totalCents = Number(row.totalCents);
      const remaining = unallocatedCents(totalCents, currentShares.map(s => ({ userId: s.participantId, amountCents: s.amountCents })));
      if (remaining <= 0) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'No unallocated balance remaining' });
      }
      const claimCents = input.data.amountCents ?? remaining;
      if (claimCents > remaining) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Claim exceeds the remaining unallocated balance' });
      }
      const nextEntries = currentShares.map(share => share.userId === userId ? { ...share, amountCents: share.amountCents + claimCents } : share);
      const nextVersion = proposal.currentVersion + 1;
      const saved = await savePartialVersionByParticipantId(
        client,
        proposal.id as string,
        nextVersion,
        userId,
        {
          item: row.item as string,
          budgetCents: Number(row.budgetCents),
          requirements: row.requirements as string,
          productUrl: row.productUrl as string | null,
          totalCents,
          buyerId: row.buyerId as string | null,
          offerId: row.offerId as string | null,
        },
        nextEntries,
      );
      await client.query('UPDATE "proposal" SET "currentVersion" = $2, status = \'NEGOTIATING\' WHERE id = $1', [proposal.id, nextVersion]);
      await client.query('COMMIT');
      return { id: proposal.id, version: nextVersion, status: 'NEGOTIATING', unallocatedCents: saved.unallocatedCents };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.post('/api/proposals/:id/accept-counteroffer', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = acceptCounterofferSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid counteroffer acceptance' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (!await lockProposalInGroup(client, params.data.id)) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query(
        'SELECT p.id, p."groupId", g."ownerId" AS "groupOwnerId", p.status, p."currentVersion" FROM "proposal" p JOIN "group" g ON g.id = p."groupId" WHERE p.id = $1 FOR UPDATE OF p',
        [params.data.id],
      );
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const proposal = result.rows[0];
      if (proposal.groupOwnerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the group owner can accept counteroffers' });
      }
      if (isProposalLockedStatus(proposal.status)) {
        const msg = isFundingLockedStatus(proposal.status)
          ? 'Cancel or refund simulated funding before changing this proposal.'
          : 'Reopen or finish checkout before changing this proposal.';
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: msg });
      }
      if (!['NEGOTIATING', 'APPROVED'].includes(proposal.status) || proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal changed or cannot accept counteroffers' });
      }
      const current = await client.query(
        'SELECT id, item, "budgetCents", requirements, "productUrl", "totalCents", "buyerId", "offerId" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
        [proposal.id, proposal.currentVersion],
      );
      const row = current.rows[0];
      if (row.totalCents === null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Total required before accepting a counteroffer' });
      }
      const isGuestTarget = input.data.participantId !== undefined;
      const decision = isGuestTarget
        ? await client.query(
          'SELECT "amountCents" FROM "proposal_decision" WHERE "versionId" = $1 AND "participantId" = $2 AND "userId" IS NULL AND type = \'counteroffer\'',
          [row.id, input.data.participantId],
        )
        : await client.query(
          'SELECT "amountCents" FROM "proposal_decision" WHERE "versionId" = $1 AND "userId" = $2 AND type = \'counteroffer\'',
          [row.id, input.data.userId],
        );
      if (!decision.rowCount || decision.rows[0].amountCents === null) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Counteroffer not found for this participant' });
      }
      const counterCents = Number(decision.rows[0].amountCents);
      const currentShares = await loadCurrentVersionShares(client, row.id as string);
      const matchesTarget = (share: { participantId: string; userId: string | null }) =>
        isGuestTarget
          ? share.participantId === input.data.participantId && share.userId === null
          : share.userId === input.data.userId;
      if (!currentShares.some(matchesTarget)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Counteroffer author is no longer a participant' });
      }
      const totalCents = Number(row.totalCents);
      const nextEntries = currentShares.map(share => matchesTarget(share) ? { ...share, amountCents: counterCents } : share);
      const nextUnallocated = unallocatedCents(totalCents, nextEntries.map(s => ({ userId: s.participantId, amountCents: s.amountCents })));
      if (nextUnallocated < 0) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Counteroffer exceeds remaining total; revise shares manually.' });
      }
      const nextVersion = proposal.currentVersion + 1;
      const saved = await savePartialVersionByParticipantId(
        client,
        proposal.id as string,
        nextVersion,
        userId,
        {
          item: row.item as string,
          budgetCents: Number(row.budgetCents),
          requirements: row.requirements as string,
          productUrl: row.productUrl as string | null,
          totalCents,
          buyerId: row.buyerId as string | null,
          offerId: row.offerId as string | null,
        },
        nextEntries,
      );
      await client.query('UPDATE "proposal" SET "currentVersion" = $2, status = \'NEGOTIATING\' WHERE id = $1', [proposal.id, nextVersion]);
      await client.query('COMMIT');
      return { id: proposal.id, version: nextVersion, status: 'NEGOTIATING', unallocatedCents: saved.unallocatedCents };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });

  app.delete('/api/proposals/:id', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = deleteProposalSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid delete request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query<{
        id: string;
        groupId: string;
        groupOwnerId: string;
        createdBy: string;
        status: string;
        currentVersion: number;
      }>(
        `SELECT p.id, p."groupId", g."ownerId" AS "groupOwnerId", p."createdBy", p.status, p."currentVersion"
         FROM "proposal" p
         JOIN "group" g ON g.id = p."groupId"
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [params.data.id],
      );
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const proposal = result.rows[0];
      if (proposal.createdBy !== userId && proposal.groupOwnerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the proposal creator or group owner can delete this draft' });
      }
      if (groupLock.lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (proposal.status !== 'DRAFT' && proposal.status !== 'NEEDED') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Only draft or planning items can be permanently deleted; cancel submitted proposals instead.' });
      }
      const guard = await checkProposalDeletable(client, proposal.id);
      if (!guard.canDelete) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: guard.reasons[0] ?? 'Proposal has protected history and cannot be deleted.',
          reasons: guard.reasons,
        });
      }
      await deleteDraftProposals(client, [proposal.id]);
      await client.query('COMMIT');
      return reply.code(200).send({ deleted: true, id: proposal.id });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/cancel', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = cancelProposalSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid cancellation request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query<{
        id: string;
        groupId: string;
        groupOwnerId: string;
        createdBy: string;
        status: string;
        currentVersion: number;
        fundingVersionId: string | null;
        cancelledAt: Date | string | null;
        cancelledBy: string | null;
        cancellationReason: string | null;
      }>(
        `SELECT p.id, p."groupId", g."ownerId" AS "groupOwnerId", p."createdBy", p.status,
                p."currentVersion", p."fundingVersionId", p."cancelledAt", p."cancelledBy", p."cancellationReason"
         FROM "proposal" p
         JOIN "group" g ON g.id = p."groupId"
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [params.data.id],
      );
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const proposal = result.rows[0];
      if (proposal.createdBy !== userId && proposal.groupOwnerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the proposal creator or group owner can cancel this proposal' });
      }
      if (groupLock.lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      if (proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (proposal.status === 'CANCELLED') {
        const cancelledAt = proposal.cancelledAt instanceof Date
          ? proposal.cancelledAt.toISOString()
          : (proposal.cancelledAt ? new Date(proposal.cancelledAt).toISOString() : null);
        await client.query('COMMIT');
        return reply.code(200).send({
          id: proposal.id,
          status: 'CANCELLED',
          version: proposal.currentVersion,
          cancelledAt,
          cancelledBy: proposal.cancelledBy,
          cancellationReason: proposal.cancellationReason,
        });
      }
      if (proposal.status === 'DRAFT') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Draft proposals should be deleted rather than cancelled.' });
      }
      if (['EXPIRED', 'REFUNDED'].includes(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal is already closed.' });
      }
      if (['AWAITING_FUNDING', 'READY_FOR_CHECKOUT', 'REFUND_PENDING'].includes(proposal.status) || proposal.fundingVersionId !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Simulated funding is active on this proposal. Use the funding cancellation or refund flow instead.' });
      }
      if (['CHECKOUT_OPENED', 'PURCHASE_RECORDED', 'PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED', 'SETTLED'].includes(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Financial or purchase activity already exists for this proposal. Use the checkout, refund, or reimbursement reconciliation flow instead.' });
      }
      const financialCheck = await client.query<{ hasActivity: boolean }>(
        `SELECT (
           EXISTS (SELECT 1 FROM "funding_event" WHERE "proposalId" = $1)
           OR EXISTS (SELECT 1 FROM "ledger_entry" WHERE "proposalId" = $1)
           OR EXISTS (SELECT 1 FROM "purchase_record" WHERE "proposalId" = $1)
           OR EXISTS (SELECT 1 FROM "settlement" WHERE "proposalId" = $1)
           OR EXISTS (SELECT 1 FROM "settlement_event" WHERE "proposalId" = $1 OR ("subjectType" = 'proposal' AND "subjectId" = $1))
         ) AS "hasActivity"`,
        [proposal.id],
      );
      if (financialCheck.rows[0]?.hasActivity) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Financial or purchase activity already exists for this proposal. Use the checkout, refund, or reimbursement reconciliation flow instead.' });
      }
      if (!['NEGOTIATING', 'APPROVED'].includes(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal cannot be cancelled in its current status.' });
      }

      const currentVersionRes = await client.query<{ id: string; item: string }>(
        'SELECT id, item FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2',
        [proposal.id, proposal.currentVersion],
      );
      const currentVersion = currentVersionRes.rows[0];
      const reason = input.data.reason && input.data.reason.length > 0 ? input.data.reason : null;

      const updated = await client.query<{ cancelledAt: Date | string }>(
        `UPDATE "proposal"
         SET status = 'CANCELLED',
             "cancelledAt" = clock_timestamp(),
             "cancelledBy" = $2,
             "cancellationReason" = $3
         WHERE id = $1
         RETURNING "cancelledAt"`,
        [proposal.id, userId, reason],
      );

      await client.query(
        `UPDATE "proposal_join_request"
         SET status = 'stale', "updatedAt" = clock_timestamp()
         WHERE "proposalId" = $1 AND status = 'pending'`,
        [proposal.id],
      );
      await client.query(
        `UPDATE "guest_invitation"
         SET "revokedAt" = clock_timestamp(), "revokedBy" = $2
         WHERE "subjectType" = 'proposal' AND "subjectId" = $1 AND "redeemedAt" IS NULL AND "revokedAt" IS NULL`,
        [proposal.id, userId],
      );
      await client.query(
        `UPDATE "transaction_preview_link"
         SET "revokedAt" = clock_timestamp(), "revokedBy" = $2
         WHERE "subjectType" = 'proposal' AND "subjectId" = $1 AND "revokedAt" IS NULL`,
        [proposal.id, userId],
      );

      await client.query(
        `INSERT INTO "purchase_activity" ("proposalId", "versionId", "actorId", "actorRole", action, mode, "previousStatus", "nextStatus")
         VALUES ($1, $2, $3, 'organizer', 'proposal_cancelled', NULL, $4, 'CANCELLED')`,
        [proposal.id, currentVersion.id, userId, proposal.status],
      );
      await client.query(
        `INSERT INTO "audit_event" (id, "proposalId", "versionId", "actorId", action, environment, "isSimulated", details, "statusTransition")
         VALUES ($1, $2, $3, $4, 'proposal.cancelled', 'pilot', false, $5, $6)`,
        [
          randomUUID(),
          proposal.id,
          currentVersion.id,
          userId,
          JSON.stringify({ version: proposal.currentVersion, reason }),
          JSON.stringify({ previous: proposal.status, next: 'CANCELLED' }),
        ],
      );

      const participantUsers = await client.query<{ userId: string }>(
        'SELECT DISTINCT "userId" FROM "proposal_participant" WHERE "versionId" = $1 AND "userId" IS NOT NULL',
        [currentVersion.id],
      );
      for (const participant of participantUsers.rows) {
        if (participant.userId === userId) continue;
        const body = reason
          ? `“${currentVersion.item}” was cancelled. Reason: ${reason}`
          : `“${currentVersion.item}” was cancelled by the organizer.`;
        await client.query(
          `INSERT INTO "in_app_notification" (id, "userId", "proposalId", "versionId", type, "dedupeKey", title, body)
           VALUES ($1, $2, $3, $4, 'proposal_cancelled', $5, $6, $7)
           ON CONFLICT ("dedupeKey") DO NOTHING`,
          [
            randomUUID(),
            participant.userId,
            proposal.id,
            currentVersion.id,
            `proposal-cancelled:${proposal.id}:${participant.userId}`,
            `Proposal cancelled: ${currentVersion.item}`.slice(0, 200),
            body.slice(0, 1000),
          ],
        );
      }

      await client.query('COMMIT');
      const cancelledAt = updated.rows[0].cancelledAt instanceof Date
        ? updated.rows[0].cancelledAt.toISOString()
        : new Date(updated.rows[0].cancelledAt).toISOString();
      return reply.code(200).send({
        id: proposal.id,
        status: 'CANCELLED',
        version: proposal.currentVersion,
        cancelledAt,
        cancelledBy: userId,
        cancellationReason: reason,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  const ARCHIVABLE_PROPOSAL_STATUSES = new Set([
    'SETTLED',
    'CANCELLED',
    'EXPIRED',
    'REFUNDED',
    'PURCHASE_RECORDED',
    'PURCHASE_REPORTED',
    'EXTERNAL_SETTLEMENT_REPORTED',
  ]);

  app.post('/api/proposals/:id/archive', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = archiveProposalSchema.safeParse(request.body ?? {});
    if (!input.success) return reply.code(400).send({ error: 'Invalid archive request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query<{
        id: string;
        groupId: string;
        groupOwnerId: string;
        createdBy: string;
        status: string;
        currentVersion: number;
      }>(
        `SELECT p.id, p."groupId", g."ownerId" AS "groupOwnerId", p."createdBy", p.status, p."currentVersion"
         FROM "proposal" p
         JOIN "group" g ON g.id = p."groupId"
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [params.data.id],
      );
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const proposal = result.rows[0];
      if (proposal.createdBy !== userId && proposal.groupOwnerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the proposal creator or group owner can archive this proposal' });
      }
      if (groupLock.lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      if (input.data.expectedVersion !== undefined && proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      if (!ARCHIVABLE_PROPOSAL_STATUSES.has(proposal.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Only completed, purchased, or closed proposals can be archived.' });
      }
      const updated = await client.query<{ archivedAt: Date | string; archivedBy: string }>(
        `UPDATE "proposal"
         SET "archivedAt" = COALESCE("archivedAt", clock_timestamp()),
             "archivedBy" = COALESCE("archivedBy", $2)
         WHERE id = $1
         RETURNING "archivedAt", "archivedBy"`,
        [proposal.id, userId],
      );
      await client.query('COMMIT');
      const archivedAt = updated.rows[0].archivedAt instanceof Date
        ? updated.rows[0].archivedAt.toISOString()
        : new Date(updated.rows[0].archivedAt).toISOString();
      return reply.code(200).send({
        id: proposal.id,
        status: proposal.status,
        archivedAt,
        archivedBy: updated.rows[0].archivedBy,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/api/proposals/:id/unarchive', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = archiveProposalSchema.safeParse(request.body ?? {});
    if (!input.success) return reply.code(400).send({ error: 'Invalid unarchive request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const groupLock = await lockProposalInGroup(client, params.data.id);
      if (!groupLock) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const result = await client.query<{
        id: string;
        groupId: string;
        groupOwnerId: string;
        createdBy: string;
        status: string;
        currentVersion: number;
      }>(
        `SELECT p.id, p."groupId", g."ownerId" AS "groupOwnerId", p."createdBy", p.status, p."currentVersion"
         FROM "proposal" p
         JOIN "group" g ON g.id = p."groupId"
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [params.data.id],
      );
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const proposal = result.rows[0];
      if (proposal.createdBy !== userId && proposal.groupOwnerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the proposal creator or group owner can restore this proposal' });
      }
      if (groupLock.lockedGroup.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      if (input.data.expectedVersion !== undefined && proposal.currentVersion !== input.data.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Proposal version changed' });
      }
      await client.query(
        'UPDATE "proposal" SET "archivedAt" = NULL, "archivedBy" = NULL WHERE id = $1',
        [proposal.id],
      );
      await client.query('COMMIT');
      return reply.code(200).send({
        id: proposal.id,
        status: proposal.status,
        archivedAt: null,
        archivedBy: null,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}
