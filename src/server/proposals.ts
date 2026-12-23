import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { decisionSchema, editProposalSchema, idParamsSchema, proposalDraftSchema, reviseProposalSchema, submitProposalSchema } from '../shared/contracts.js';
import type { z } from 'zod';
import type { Auth } from './auth.js';
import { allocate } from '../shared/allocation.js';

type Draft = z.infer<typeof proposalDraftSchema>;

export function registerProposals(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  async function actor(request: FastifyRequest) {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }
  async function members(client: PoolClient, groupId: string, userIds: string[]) {
    const uniqueIds = [...new Set(userIds)];
    const result = await client.query('SELECT "userId" FROM "membership" WHERE "groupId" = $1 AND "userId" = ANY($2::text[]) FOR SHARE', [groupId, uniqueIds]);
    return result.rowCount === uniqueIds.length;
  }
  async function saveVersion(client: PoolClient, proposalId: string, version: number, userId: string, draft: Draft) {
    const id = randomUUID();
    await client.query('INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "createdBy") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [id, proposalId, version, draft.item, draft.budgetCents, draft.requirements, draft.productUrl, draft.totalCents, userId]);
    await client.query('INSERT INTO "proposal_participant" ("versionId", "userId") SELECT $1, unnest($2::text[])', [id, draft.participantIds]);
    if (draft.totalCents !== null) {
      const shares = allocate(draft.totalCents, draft.participantIds, draft.allocation);
      await client.query('UPDATE "proposal_version" SET "allocationMode" = $2 WHERE id = $1', [id, draft.allocation?.mode ?? 'equal']);
      await client.query('UPDATE "proposal_participant" p SET "amountCents" = s.amount FROM unnest($2::text[], $3::integer[]) AS s(uid, amount) WHERE p."versionId" = $1 AND p."userId" = s.uid', [id, shares.map(share => share.userId), shares.map(share => share.amountCents)]);
    }
    return id;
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
    const member = await pool.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2', [params.data.id, userId]);
    if (!member.rowCount) return reply.code(404).send({ error: 'Not found' });
    const result = await pool.query('SELECT p.id, p.status, p."currentVersion", v.item, v."budgetCents", v."totalCents", v.currency FROM "proposal" p JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion" WHERE p."groupId" = $1 ORDER BY p."createdAt", p.id', [params.data.id]);
    return { proposals: result.rows };
  });
  app.get('/api/proposals/:id', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const result = await pool.query('SELECT p.id, p."groupId", p.status, p."currentVersion", p."createdBy", p."createdAt" FROM "proposal" p JOIN "membership" m ON m."groupId" = p."groupId" AND m."userId" = $2 WHERE p.id = $1', [params.data.id, userId]);
    if (!result.rowCount) return reply.code(404).send({ error: 'Not found' });
    const versions = await pool.query(`SELECT v.id, v.version, v.item, v."budgetCents", v.requirements, v."productUrl", v."totalCents", v.currency, v."buyerId", v."createdBy", v."createdAt",
      COALESCE((SELECT json_agg(json_build_object('userId', d."userId")) FROM "proposal_decision" d WHERE d."versionId" = v.id AND d.type = 'approve'), '[]'::json) AS approvals,
      COALESCE((SELECT json_agg(json_build_object('userId', d."userId", 'type', d.type, 'amountCents', d."amountCents")) FROM "proposal_decision" d WHERE d."versionId" = v.id AND d.type <> 'approve'), '[]'::json) AS responses,
      ARRAY(SELECT pp."userId" FROM "proposal_participant" pp WHERE pp."versionId" = v.id ORDER BY pp."userId" COLLATE "C") AS "participantIds",
      CASE WHEN v."allocationMode" IS NULL THEN NULL ELSE json_build_object('mode', v."allocationMode", 'shares',
        (SELECT json_agg(json_build_object('userId', pp."userId", 'amountCents', pp."amountCents") ORDER BY pp."userId" COLLATE "C")
        FROM "proposal_participant" pp WHERE pp."versionId" = v.id)) END AS allocation
      FROM "proposal_version" v WHERE v."proposalId" = $1 ORDER BY v.version`, [params.data.id]);
    return { proposal: result.rows[0], versions: versions.rows };
  });
  app.post('/api/groups/:id/proposals', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = proposalDraftSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid proposal' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (!await members(client, params.data.id, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (!await members(client, params.data.id, input.data.participantIds)) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Participants must be group members' }); }
      const id = randomUUID();
      await client.query('INSERT INTO "proposal" (id, "groupId", "createdBy", "currentVersion") VALUES ($1,$2,$3,1)', [id, params.data.id, userId]);
      await saveVersion(client, id, 1, userId, input.data);
      await client.query('COMMIT');
      return reply.code(201).send({ id, version: 1, status: 'DRAFT' });
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.put('/api/proposals/:id/draft', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = editProposalSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid proposal' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const proposal = result.rows[0];
      if (proposal.status !== 'DRAFT' || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Proposal changed or is not a draft' }); }
      if (!await members(client, proposal.groupId, input.data.participantIds)) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Participants must be group members' }); }
      const version = proposal.currentVersion + 1;
      await saveVersion(client, proposal.id, version, userId, input.data);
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
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const proposal = result.rows[0];
      if (proposal.status !== 'DRAFT' || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Proposal changed or is not a draft' }); }
      const current = await client.query('SELECT id, item, "budgetCents", requirements, "productUrl", "totalCents", "allocationMode" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2', [proposal.id, proposal.currentVersion]);
      const row = current.rows[0];
      if (!row.productUrl || row.totalCents === null) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Product link and total required for submission' }); }
      const participants = await client.query('SELECT "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1', [row.id]);
      const participantIds = participants.rows.map(entry => entry.userId as string);
      if (!participantIds.length || !await members(client, proposal.groupId, participantIds)) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Participants must be group members' }); }
      const version = proposal.currentVersion + 1;
      const allocation = row.allocationMode === 'custom' ? { mode: 'custom' as const, shares: participants.rows } : { mode: 'equal' as const };
      await saveVersion(client, proposal.id, version, userId, { ...row, participantIds, allocation });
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
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const proposal = result.rows[0];
      const current = await client.query('SELECT id FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2', [proposal.id, proposal.currentVersion]);
      proposal.versionId = current.rows[0].id;
      const participant = await client.query('SELECT 1 FROM "proposal_participant" WHERE "versionId" = $1 AND "userId" = $2', [proposal.versionId, userId]);
      if (!participant.rowCount) { await client.query('ROLLBACK'); return reply.code(403).send({ error: 'Participant required' }); }
      if (!['NEGOTIATING', 'APPROVED'].includes(proposal.status) || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Proposal changed or cannot be revised' }); }
      if (!await members(client, proposal.groupId, input.data.participantIds)) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Participants must be group members' }); }
      const version = proposal.currentVersion + 1;
      const versionId = await saveVersion(client, proposal.id, version, userId, input.data);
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
      const result = await client.query('SELECT id, "groupId", status, "currentVersion" FROM "proposal" WHERE id = $1 FOR UPDATE', [params.data.id]);
      if (!result.rowCount || !await members(client, result.rows[0].groupId, [userId])) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      const proposal = result.rows[0];
      const current = await client.query('SELECT id, "buyerId" FROM "proposal_version" WHERE "proposalId" = $1 AND version = $2', [proposal.id, proposal.currentVersion]);
      proposal.versionId = current.rows[0].id;
      proposal.buyerId = current.rows[0].buyerId;
      const participant = await client.query('SELECT 1 FROM "proposal_participant" WHERE "versionId" = $1 AND "userId" = $2', [proposal.versionId, userId]);
      if (!participant.rowCount) { await client.query('ROLLBACK'); return reply.code(403).send({ error: 'Participant required' }); }
      if (!['NEGOTIATING', 'APPROVED'].includes(proposal.status) || proposal.currentVersion !== input.data.expectedVersion) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Proposal changed or cannot be decided' }); }
      if (action === 'approve' && !proposal.buyerId) { await client.query('ROLLBACK'); return reply.code(409).send({ error: 'Buyer required' }); }
      const decision = 'type' in input.data ? input.data.type : 'approve';
      const amount = 'amountCents' in input.data ? input.data.amountCents : null;
      await client.query('INSERT INTO "proposal_decision" ("versionId", "userId", type, "amountCents") VALUES ($1,$2,$3,$4) ON CONFLICT ("versionId", "userId") DO UPDATE SET type = EXCLUDED.type, "amountCents" = EXCLUDED."amountCents", "createdAt" = NOW()', [proposal.versionId, userId, decision, amount]);
      const pending = await client.query('SELECT 1 FROM "proposal_participant" pp LEFT JOIN "proposal_decision" d ON d."versionId" = pp."versionId" AND d."userId" = pp."userId" AND d.type = \'approve\' WHERE pp."versionId" = $1 AND d."userId" IS NULL LIMIT 1', [proposal.versionId]);
      const status = pending.rowCount ? 'NEGOTIATING' : 'APPROVED';
      await client.query('UPDATE "proposal" SET status = $2 WHERE id = $1', [proposal.id, status]);
      await client.query('COMMIT');
      return { id: proposal.id, version: proposal.currentVersion, status };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
}
