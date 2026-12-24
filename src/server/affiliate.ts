import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  affiliateClickSchema,
  affiliateCommissionSchema,
  resolveAffiliateLink,
  summarizeAffiliateEvents,
  type AffiliateProgramConfig,
} from '../shared/affiliate.js';
import type { Auth } from './auth.js';

export type AffiliateOptions = {
  programs?: readonly AffiliateProgramConfig[];
};

export function registerAffiliate(
  app: FastifyInstance,
  auth: Auth,
  pool: Pool,
  baseURL: string,
  options: AffiliateOptions = {},
) {
  const programs = options.programs ?? [];

  app.post('/api/affiliate/click', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (request.headers.origin && request.headers.origin !== new URL(baseURL).origin) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });
    const input = affiliateClickSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid affiliate click request' });

    if (input.data.proposalId) {
      const member = await pool.query(
        'SELECT 1 FROM "proposal" p JOIN "membership" m ON m."groupId" = p."groupId" AND m."userId" = $2 WHERE p.id = $1',
        [input.data.proposalId, session.user.id],
      );
      if (member.rowCount !== 1) return reply.code(404).send({ error: 'Not found' });
    }

    const resolved = resolveAffiliateLink(input.data.destinationUrl, programs);
    const inserted = await pool.query(
      `INSERT INTO "affiliate_link_event" (
        id, "eventKind", "offerId", "proposalId", merchant, "programId", "isAffiliate",
        "destinationUrl", "commissionCents", currency, "idempotencyKey"
      )
      VALUES ($1, 'click', $2, $3, $4, $5, $6, $7, NULL, 'USD', $8)
      ON CONFLICT ("idempotencyKey") DO NOTHING
      RETURNING id`,
      [
        randomUUID(),
        input.data.offerId ?? null,
        input.data.proposalId ?? null,
        input.data.merchant,
        resolved.programId,
        resolved.isAffiliate,
        resolved.url,
        input.data.idempotencyKey,
      ],
    );
    return reply.code(inserted.rowCount === 1 ? 201 : 200).send({
      ...resolved,
      deduplicated: inserted.rowCount === 0,
    });
  });

  app.post('/api/affiliate/commission', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (request.headers.origin && request.headers.origin !== new URL(baseURL).origin) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });
    const input = affiliateCommissionSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid commission record' });

    const program = programs.find(p => p.programId === input.data.programId && p.eligible);
    if (!program) return reply.code(409).send({ error: 'Affiliate program is not eligible or configured' });

    const inserted = await pool.query(
      `INSERT INTO "affiliate_link_event" (
        id, "eventKind", "offerId", "proposalId", merchant, "programId", "isAffiliate",
        "destinationUrl", "commissionCents", currency, "idempotencyKey"
      )
      VALUES ($1, 'confirmed_commission', $2, $3, $4, $5, true, $6, $7, 'USD', $8)
      ON CONFLICT ("idempotencyKey") DO NOTHING
      RETURNING id`,
      [
        randomUUID(),
        input.data.offerId ?? null,
        input.data.proposalId ?? null,
        input.data.merchant,
        program.programId,
        input.data.destinationUrl,
        input.data.commissionCents,
        input.data.idempotencyKey,
      ],
    );
    return reply.code(inserted.rowCount === 1 ? 201 : 200).send({
      recorded: true,
      deduplicated: inserted.rowCount === 0,
    });
  });

  app.get('/api/affiliate/summary', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });
    const rows = await pool.query<{ eventKind: 'click' | 'confirmed_commission'; isAffiliate: boolean; commissionCents: number | null }>(
      `SELECT "eventKind", "isAffiliate", "commissionCents" FROM "affiliate_link_event" ORDER BY seq ASC`,
    );
    return summarizeAffiliateEvents(rows.rows);
  });
}
