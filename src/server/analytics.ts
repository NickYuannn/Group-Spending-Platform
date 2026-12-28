import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import {
  analyticsEventInputSchema,
  computePilotFunnel,
  makeAnalyticsEventKey,
  type AnalyticsEventRow,
} from '../shared/analytics.js';
import type { Auth } from './auth.js';

type LifecycleEvent = Pick<AnalyticsEventRow, 'eventName' | 'mode' | 'groupId'>
  & Partial<Pick<AnalyticsEventRow, 'proposalId' | 'versionId' | 'receiptId' | 'eventKey'>>;

export async function recordAnalyticsEvent(client: PoolClient, event: LifecycleEvent) {
  const eventKey = event.eventKey ?? makeAnalyticsEventKey(event.eventName, event.mode, event.proposalId ?? event.receiptId ?? event.groupId);
  const data = analyticsEventInputSchema.parse({ ...event, eventKey });
  await client.query(
    `INSERT INTO "analytics_event" (id, "eventKey", "eventName", mode, "isSimulated", "groupId", "proposalId", "versionId", "receiptId", "createdAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())
     ON CONFLICT ("eventKey") DO NOTHING`,
    [randomUUID(), data.eventKey, data.eventName, data.mode, data.mode === 'sandbox',
      data.groupId, data.proposalId ?? null, data.versionId ?? null, data.receiptId ?? null],
  );
}

export async function recordGroupActivation(client: PoolClient, groupId: string) {
  const members = await client.query('SELECT 1 FROM "membership" WHERE "groupId" = $1 LIMIT 3', [groupId]);
  if (members.rowCount === 3) {
    await recordAnalyticsEvent(client, { eventName: 'group_activated', mode: 'none', groupId });
  }
}

export function registerAnalytics(app: FastifyInstance, auth: Auth, pool: Pool) {
  app.get('/api/analytics/summary', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });

    const rows = await pool.query<{
      id: string;
      eventKey: string;
      eventName: AnalyticsEventRow['eventName'];
      mode: AnalyticsEventRow['mode'];
      groupId: string;
      proposalId: string | null;
      versionId: string | null;
      receiptId: string | null;
      createdAt: Date | string;
      proposalStatus: string | null;
    }>(
      `SELECT ae.id, ae."eventKey", ae."eventName", ae.mode,
              ae."groupId", ae."proposalId", ae."versionId", ae."receiptId", ae."createdAt", p.status AS "proposalStatus"
       FROM "analytics_event" ae
       LEFT JOIN "proposal" p ON p.id = ae."proposalId" AND p."groupId" = ae."groupId"
       WHERE ae."groupId" IN (SELECT "groupId" FROM "membership" WHERE "userId" = $1)
       ORDER BY ae.seq ASC`,
      [session.user.id],
    );
    const groups = await pool.query<{ groupId: string; activatedAt: Date | null }>(
      `SELECT mine."groupId", invited."createdAt" AS "activatedAt"
       FROM "membership" mine
       LEFT JOIN LATERAL (
         SELECT "createdAt" FROM "membership"
         WHERE "groupId" = mine."groupId"
         ORDER BY "createdAt", "userId" OFFSET 2 LIMIT 1
       ) invited ON true
       WHERE mine."userId" = $1`,
      [session.user.id],
    );
    const activatedGroups = new Map<string, string>();
    for (const group of groups.rows) {
      if (group.activatedAt !== null) activatedGroups.set(group.groupId, group.activatedAt.toISOString());
    }
    const submitted = new Set(rows.rows.flatMap(row =>
      row.proposalId && row.proposalStatus && row.proposalStatus !== 'DRAFT' ? [row.proposalId] : [],
    ));
    const summary = computePilotFunnel(rows.rows.map(r => ({
      id: r.id,
      eventKey: r.eventKey,
      eventName: r.eventName,
      mode: r.mode,
      groupId: r.groupId,
      proposalId: r.proposalId,
      versionId: r.versionId,
      receiptId: r.receiptId,
      occurredAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : new Date(r.createdAt).toISOString(),
    })), submitted, activatedGroups);
    const groupsCreated = groups.rows.length;
    return {
      ...summary,
      groupsCreated,
      metrics: {
        ...summary.metrics,
        groupActivationRate: {
          numerator: summary.groupsActivated,
          denominator: groupsCreated,
          rate: groupsCreated ? summary.groupsActivated / groupsCreated : null,
        },
      },
    };
  });
}
