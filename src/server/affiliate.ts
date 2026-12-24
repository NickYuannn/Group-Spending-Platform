import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { affiliateCommissionSchema, resolveAffiliateLink, summarizeAffiliateEvents, type AffiliateProgramConfig } from '../shared/affiliate.js';
import { isValidMerchantUrl } from '../shared/checkout.js';
import { idParamsSchema } from '../shared/contracts.js';
import { idempotencyKeySchema } from '../shared/sandbox.js';
import type { Auth } from './auth.js';
import { hashIdempotencyPayload } from './ledger.js';

export type AffiliateOptions = { programs?: readonly AffiliateProgramConfig[] };

const programSchema = z.object({
  programId: z.string().trim().min(1).max(120),
  merchant: z.string().trim().min(1).max(120),
  allowedHosts: z.array(z.string().trim().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i)).min(1),
  eligible: z.boolean(),
  disclosureText: z.string().trim().max(300),
  queryParamName: z.string().trim().regex(/^[A-Za-z0-9_-]+$/).max(100),
  queryParamValue: z.string().trim().min(1).max(200),
}).strict();

export async function loadAffiliatePrograms(path?: string): Promise<AffiliateProgramConfig[]> {
  if (!path) return [];
  return z.array(programSchema).parse(JSON.parse(await readFile(path, 'utf8')));
}

const clickRequest = z.object({
  expectedVersion: z.number().int().min(1),
  idempotencyKey: idempotencyKeySchema,
}).strict();

function merchantPage(url: string) {
  const destination = new URL(url);
  return destination.origin + destination.pathname;
}

function scopedClickKey(versionId: string, rawKey: string) {
  return `click:${hashIdempotencyPayload({ kind: 'click', versionId, idempotencyKey: rawKey })}`;
}

function scopedCommissionKey(programId: string, rawKey: string) {
  return `commission:${hashIdempotencyPayload({ kind: 'confirmed_commission', programId, idempotencyKey: rawKey })}`;
}

export function registerAffiliate(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string, options: AffiliateOptions = {}) {
  const programs = options.programs ?? [];
  app.post('/api/proposals/:id/affiliate/click', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (request.headers.origin && request.headers.origin !== new URL(baseURL).origin) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = clickRequest.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid affiliate click request' });

    const proposal = await pool.query<{
      status: string; mode: string | null; currentVersion: number; versionId: string;
      buyerId: string | null; offerId: string | null; productUrl: string | null;
    }>(
      'SELECT p.status, p.mode, p."currentVersion", v.id AS "versionId", v."buyerId", v."offerId", v."productUrl" ' +
      'FROM "proposal" p JOIN "membership" m ON m."groupId" = p."groupId" AND m."userId" = $2 ' +
      'JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion" WHERE p.id = $1',
      [params.data.id, session.user.id],
    );
    const row = proposal.rows[0];
    if (!row) return reply.code(404).send({ error: 'Not found' });
    if (row.buyerId !== session.user.id) return reply.code(403).send({ error: 'Designated buyer required' });
    if (row.currentVersion !== input.data.expectedVersion || row.mode !== 'pilot' || row.status !== 'CHECKOUT_OPENED') {
      return reply.code(409).send({ error: 'Current pilot checkout required' });
    }
    if (!isValidMerchantUrl(row.productUrl)) return reply.code(409).send({ error: 'Merchant URL unavailable' });
    const link = resolveAffiliateLink(row.productUrl, programs);
    if (!link.isAffiliate) return reply.code(204).send();

    const destination = merchantPage(link.url);
    const merchant = programs.find(program => program.programId === link.programId)?.merchant ?? new URL(destination).hostname;
    const idempotencyKey = scopedClickKey(row.versionId, input.data.idempotencyKey);
    const inserted = await pool.query(
      `INSERT INTO "affiliate_link_event" (
        id, "eventKind", "offerId", "proposalId", merchant, "programId", "isAffiliate",
        "destinationUrl", currency, "idempotencyKey"
      ) VALUES ($1, 'click', $2, $3, $4, $5, true, $6, 'USD', $7)
      ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING id`,
      [randomUUID(), row.offerId, params.data.id, merchant, link.programId, destination, idempotencyKey],
    );
    if (inserted.rowCount) return reply.code(201).send({ recorded: true });
    const prior = await pool.query(
      `SELECT 1 FROM "affiliate_link_event" WHERE "idempotencyKey" = $1 AND "eventKind" = 'click'
       AND "proposalId" = $2 AND "offerId" IS NOT DISTINCT FROM $3 AND "programId" = $4 AND "destinationUrl" = $5`,
      [idempotencyKey, params.data.id, row.offerId, link.programId, destination],
    );
    if (!prior.rowCount) return reply.code(409).send({ error: 'Affiliate event key already used' });
    return reply.code(200).send({ recorded: true });
  });
}

/** Use only in the trusted operator process after matching a program statement. */
export async function recordConfirmedAffiliateCommission(pool: Pool, programs: readonly AffiliateProgramConfig[], input: unknown) {
  const event = affiliateCommissionSchema.parse(input);
  const link = resolveAffiliateLink(event.destinationUrl, programs);
  if (!link.isAffiliate || link.programId !== event.programId || !programs.some(program =>
    program.programId === event.programId && program.merchant === event.merchant
  )) {
    throw new Error('Affiliate program is not eligible for this merchant');
  }

  const destination = merchantPage(event.destinationUrl);
  const idempotencyKey = scopedCommissionKey(event.programId, event.idempotencyKey);
  const params = [
    event.offerId ?? null, event.proposalId ?? null, event.merchant, event.programId,
    destination, event.commissionCents, idempotencyKey,
  ];
  const inserted = await pool.query(
    `INSERT INTO "affiliate_link_event" (
      "offerId", "proposalId", merchant, "programId", "destinationUrl", "commissionCents",
      "idempotencyKey", id, "eventKind", "isAffiliate", currency
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'confirmed_commission', true, 'USD')
    ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING id`,
    [...params, randomUUID()],
  );
  if (inserted.rowCount) return { recorded: true, deduplicated: false };
  const prior = await pool.query(
    `SELECT 1 FROM "affiliate_link_event"
     WHERE "offerId" IS NOT DISTINCT FROM $1 AND "proposalId" IS NOT DISTINCT FROM $2
       AND merchant = $3 AND "programId" = $4 AND "destinationUrl" = $5
       AND "commissionCents" = $6 AND "idempotencyKey" = $7 AND "eventKind" = 'confirmed_commission'`,
    params,
  );
  if (!prior.rowCount) throw new Error('Affiliate event key already used');
  return { recorded: true, deduplicated: true };
}

export async function readAffiliateSummary(pool: Pool) {
  const rows = await pool.query<Parameters<typeof summarizeAffiliateEvents>[0][number]>(
    'SELECT "eventKind", "isAffiliate", "commissionCents" FROM "affiliate_link_event" ORDER BY seq ASC',
  );
  return summarizeAffiliateEvents(rows.rows);
}
