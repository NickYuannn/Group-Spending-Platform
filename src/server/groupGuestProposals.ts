import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { groupGuestProposalDraftSchema } from '../shared/contracts.js';
import { recordAnalyticsEvent } from './analytics.js';
import { GROUP_ARCHIVED_ERROR, lockGroup } from './deletionGuards.js';
import type { DiscoveryService } from './discovery.js';
import { getAuthenticatedGroupGuest } from './groupInvites.js';

export function registerGroupGuestProposals(app: FastifyInstance, pool: Pool, discovery: DiscoveryService) {
  const path = '/api/group-guest/proposals';
  app.get(path, async (request, reply) => {
    const guest = await getAuthenticatedGroupGuest(pool, request);
    if (guest?.status !== 'active' || !guest.username) {
      return reply.code(401).send({ error: 'Active group guest account required' });
    }
    const results = await pool.query(
      `SELECT p.id, v.item, p.status
       FROM "group_guest_member" gm
       JOIN "proposal" p ON p."groupId" = gm."groupId"
       JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       JOIN "transaction_participant" tp ON tp."subjectId" = p.id AND tp."subjectType" = 'proposal'
         AND tp."groupGuestMemberId" = gm.id AND tp.status = 'active'
       WHERE gm.id = $1 AND gm."sessionTokenHash" = $2 AND gm."sessionRevokedAt" IS NULL
         AND gm."sessionExpiresAt" > clock_timestamp() AND gm.status = 'active'
       ORDER BY p."createdAt" DESC, p.id`,
      [guest.id, guest.sessionTokenHash],
    );
    return { proposals: results.rows };
  });

  app.post(path, async (request, reply) => {
    const guest = await getAuthenticatedGroupGuest(pool, request);
    if (guest?.status !== 'active' || !guest.username) {
      return reply.code(401).send({ error: 'Active group guest account required' });
    }
    const input = groupGuestProposalDraftSchema.safeParse(request.body);
    if (!input.success || input.data.item.includes('\0') || input.data.requirements.includes('\0')) {
      return reply.code(400).send({ error: 'Invalid proposal' });
    }
    if (discovery.links.isBooking(input.data.productUrl)) {
      return reply.code(400).send({ error: 'Ask the organizer to review the full booking total before adding the link.' });
    }
    const { item, budgetCents, requirements, productUrl, totalCents } = input.data;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const group = await lockGroup(client, guest.groupId, 'FOR SHARE');
      const current = group && await getAuthenticatedGroupGuest(client, request, true);
      if (!group || !current || current.id !== guest.id || current.status !== 'active') {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Active group guest account required' });
      }
      if (group.archivedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: GROUP_ARCHIVED_ERROR });
      }
      const proposalId = randomUUID();
      const participantId = randomUUID();
      const versionId = randomUUID();
      await client.query(
        `INSERT INTO "proposal" (id, "groupId", "createdByGroupGuestId", "currentVersion")
         VALUES ($1,$2,$3,1)`, [proposalId, group.id, current.id],
      );
      await client.query(
        `INSERT INTO "transaction_participant" (id, "subjectType", "subjectId", kind, "displayName", "groupGuestMemberId")
         VALUES ($1,'proposal',$2,'guest',$3,$4)`, [participantId, proposalId, current.displayName, current.id],
      );
      await client.query(
        `INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements,
                                         "productUrl", "totalCents", "revisionGuestActorId")
         VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8)`,
        [versionId, proposalId, item, budgetCents, requirements, productUrl, totalCents, participantId],
      );
      await recordAnalyticsEvent(client, { eventName: 'proposal_created', mode: 'none', groupId: group.id, proposalId, versionId });
      await client.query('COMMIT');
      return reply.code(201).send({ id: proposalId, version: 1, status: 'DRAFT' });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}
