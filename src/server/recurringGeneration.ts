import { createHash, randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { allocate } from '../shared/allocation.js';
import { idParamsSchema } from '../shared/contracts.js';
import type { SnapshotPayoutMethod } from '../shared/payout.js';
import {
  recordRecurringAmountSchema,
  recurringInstanceDecisionSchema,
  recurringLocalDate,
  type RecurringInstanceApproval,
  type RecurringInstanceObligation,
  type RecurringInstanceStatus,
  type RecurringInstanceView,
  type RecurringTerms,
} from '../shared/recurring.js';
import { deriveObligationState } from '../shared/settlement.js';
import type { Auth } from './auth.js';
import { GROUP_ARCHIVED_ERROR, lockGroup } from './deletionGuards.js';
import { getAuthenticatedGroupGuest, getLinkedGroupGuest, linkedGroupQuery } from './groupInvites.js';
import { receiptImageBodyLimit, sanitizeReceiptPng } from './receiptAttachment.js';
import {
  lockIdentities,
  managesRecurring,
  recurringEnrollmentStatus,
  templateSelect,
  type TemplateRow,
} from './recurringTemplates.js';
import { readReceiptReimbursementEvents } from './reimbursement.js';

type GroupScope = { id: string; ownerId: string; archivedAt: Date | string | null };
type Actor = { key: string; userId?: string };
type ErrorStatus = 400 | 401 | 403 | 404 | 409;

class RecurringGenerationError extends Error {
  constructor(readonly status: ErrorStatus, message: string) {
    super(message);
  }
}

type InstanceRow = {
  id: string;
  templateId: string;
  templateVersion: number;
  billingPeriod: string;
  scheduledDate: string;
  status: RecurringInstanceStatus;
  expenseId: string | null;
  recordedTotalCents: number | null;
  billReference: string | null;
  alreadyPaid: boolean;
  payoutSnapshot: SnapshotPayoutMethod | null;
  createdBy: string | null;
  templateCreatedBy: string;
  terms: RecurringTerms;
  hasAttachment: boolean;
};

const MAX_LOOKBACK_MONTHS = 36;
const GUEST_UNSUPPORTED_ERROR = 'Recurring expense generation is currently supported only for registered group members.';
const memberInstanceParams = idParamsSchema.extend({ instanceId: z.uuid() });
const guestInstanceParams = z.strictObject({ instanceId: z.uuid() });

function hasGuestParticipant(terms: Pick<RecurringTerms, 'participantKeys'>): boolean {
  return terms.participantKeys.some(key => key.startsWith('g:'));
}

function nextBillingPeriod(period: string): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  if (month === 12) return `${year + 1}-01`;
  return `${year}-${String(month + 1).padStart(2, '0')}`;
}

function subtractMonths(period: string, months: number): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7)) - 1;
  const total = year * 12 + month - months;
  const targetYear = Math.floor(total / 12);
  const targetMonth = (total % 12) + 1;
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}`;
}

function listCandidatePeriods(startMonth: string, endMonth: string): string[] {
  if (startMonth > endMonth) return [];
  const floorMonth = subtractMonths(endMonth, MAX_LOOKBACK_MONTHS);
  let cursor = startMonth < floorMonth ? floorMonth : startMonth;
  const periods: string[] = [];
  while (cursor <= endMonth) {
    periods.push(cursor);
    cursor = nextBillingPeriod(cursor);
  }
  return periods;
}

function scheduledDateForPeriod(period: string, dayOfMonth: number): string {
  return `${period}-${String(dayOfMonth).padStart(2, '0')}`;
}

function registeredParticipantIds(terms: RecurringTerms): string[] {
  return terms.participantKeys
    .filter(key => key.startsWith('u:'))
    .map(key => key.slice(2));
}

async function createLockedReceiptForInstance(
  client: PoolClient,
  groupId: string,
  createdBy: string,
  terms: RecurringTerms,
  scheduledDate: string,
  totalCents: number,
  pngImage?: Buffer | null,
): Promise<string> {
  if (hasGuestParticipant(terms)) {
    throw new RecurringGenerationError(409, GUEST_UNSUPPORTED_ERROR);
  }
  const expenseId = randomUUID();
  const payerId = terms.payerKey.slice(2);
  const participantIds = registeredParticipantIds(terms);
  const items = [{
    description: terms.title,
    quantity: 1,
    unitCents: totalCents,
    lineCents: totalCents,
    discountCents: 0,
  }];

  await client.query(
    'INSERT INTO receipt_expense (id, "groupId", "createdBy") VALUES ($1, $2, $3)',
    [expenseId, groupId, createdBy],
  );
  await client.query(
    `INSERT INTO receipt_revision (
      "expenseId", version, merchant, "purchasedOn", currency, "payerId",
      "participantIds", items, "discountCents", "taxCents", "feeCents", "tipCents",
      "totalCents", "createdBy", claims
    ) VALUES ($1, 1, $2, $3, 'USD', $4, $5, $6::jsonb, 0, 0, 0, 0, $7, $8, '[]'::jsonb)`,
    [expenseId, terms.title, scheduledDate, payerId, participantIds, JSON.stringify(items), totalCents, createdBy],
  );

  const shares = allocate(totalCents, terms.participantKeys, terms.allocation);
  const allocations = shares.map(share => ({
    userId: share.userId.slice(2),
    itemCents: share.amountCents,
    discountCents: 0,
    taxCents: 0,
    feeCents: 0,
    tipCents: 0,
    totalCents: share.amountCents,
  }));
  const splitKey = createHash('sha256')
    .update(JSON.stringify([expenseId, 1, allocations]))
    .digest('hex');

  await client.query(
    'INSERT INTO receipt_split ("expenseId", version, "splitKey", allocations) VALUES ($1, 1, $2, $3::jsonb)',
    [expenseId, splitKey, JSON.stringify(allocations)],
  );

  if (pngImage) {
    await client.query(
      `INSERT INTO receipt_attachment ("expenseId", image, "expiresAt")
       VALUES ($1, $2, clock_timestamp() + interval '30 days')`,
      [expenseId, pngImage],
    );
  }

  for (const userId of participantIds) {
    await client.query(
      `INSERT INTO receipt_split_confirmation ("expenseId", version, "userId", "acceptedPayerRole")
       VALUES ($1, 1, $2, $3)
       ON CONFLICT ("expenseId", version, "userId") DO NOTHING`,
      [expenseId, userId, userId === payerId],
    );
  }

  return expenseId;
}

/**
 * Idempotently generates current-period recurring instances and surfaces prior
 * missed periods as `MISSED_REVIEW` for all active, authorized templates in an
 * unarchived group. Caller must hold a lock on `"group"` (`FOR SHARE` or higher).
 */
export async function catchUpGroupRecurringInstances(
  client: PoolClient,
  groupId: string,
  now: Date = new Date(),
  actorUserId: string | null = null,
): Promise<{ generated: number; missed: number }> {
  const templates = await client.query<TemplateRow>(
    `${templateSelect}
     WHERE t."groupId" = $1 AND t.state = 'active'
     ORDER BY t.id
     FOR UPDATE OF t`,
    [groupId],
  );

  let generated = 0;
  let missed = 0;

  for (const template of templates.rows) {
    const terms = template.terms;
    if (hasGuestParticipant(terms)) continue;

    const { authorized } = await recurringEnrollmentStatus(client, template);
    const activationAnchor = template.lastActivatedAt ?? template.firstActivatedAt;
    if (!authorized || !activationAnchor) continue;

    const localToday = recurringLocalDate(now, terms.timeZone);
    if (terms.endsOn !== null && terms.endsOn < localToday) continue;

    const activatedDate = recurringLocalDate(new Date(activationAnchor), terms.timeZone);
    const currentPeriod = localToday.slice(0, 7);
    const startMonth = terms.startsOn.slice(0, 7) > activatedDate.slice(0, 7)
      ? terms.startsOn.slice(0, 7)
      : activatedDate.slice(0, 7);

    const periods = listCandidatePeriods(startMonth, currentPeriod);
    for (const period of periods) {
      const scheduledDate = scheduledDateForPeriod(period, terms.dayOfMonth);
      if (scheduledDate < terms.startsOn || scheduledDate < activatedDate) continue;
      if (terms.endsOn !== null && scheduledDate > terms.endsOn) continue;
      if (scheduledDate > localToday) continue;

      const instanceId = randomUUID();
      if (period < currentPeriod) {
        const res = await client.query(
          `INSERT INTO recurring_instance (
            id, "templateId", "templateVersion", "billingPeriod", "scheduledDate",
            status, "expenseId", "recordedTotalCents", "payoutSnapshot", "createdBy"
          ) VALUES ($1, $2, $3, $4, $5, 'MISSED_REVIEW', NULL, NULL, $6::jsonb, $7)
          ON CONFLICT ("templateId", "billingPeriod") DO NOTHING`,
          [
            instanceId,
            template.id,
            template.version,
            period,
            scheduledDate,
            template.payoutSnapshot ? JSON.stringify(template.payoutSnapshot) : null,
            actorUserId,
          ],
        );
        if (res.rowCount === 1) missed += 1;
      } else {
        // Claim the unique (templateId, billingPeriod) slot BEFORE creating any receipt_expense.
        const claimed = await client.query<{ id: string }>(
          `INSERT INTO recurring_instance (
            id, "templateId", "templateVersion", "billingPeriod", "scheduledDate",
            status, "expenseId", "recordedTotalCents", "payoutSnapshot", "createdBy"
          ) VALUES ($1, $2, $3, $4, $5, 'NEEDS_AMOUNT', NULL, NULL, $6::jsonb, $7)
          ON CONFLICT ("templateId", "billingPeriod") DO NOTHING
          RETURNING id`,
          [
            instanceId,
            template.id,
            template.version,
            period,
            scheduledDate,
            template.payoutSnapshot ? JSON.stringify(template.payoutSnapshot) : null,
            actorUserId,
          ],
        );
        if (claimed.rowCount !== 1) continue;

        if (terms.amount.kind === 'fixed') {
          const expenseId = await createLockedReceiptForInstance(
            client,
            groupId,
            template.createdBy,
            terms,
            scheduledDate,
            terms.amount.cents,
          );
          await client.query(
            `UPDATE recurring_instance
             SET status = 'LOCKED', "expenseId" = $2, "recordedTotalCents" = $3, "updatedAt" = clock_timestamp()
             WHERE id = $1`,
            [instanceId, expenseId, terms.amount.cents],
          );
        }
        generated += 1;
      }
    }
  }

  return { generated, missed };
}

/**
 * Runs idempotent recurring instance generation across one group or all active,
 * unarchived groups. Safe to invoke from scheduled jobs, CLI scripts, or tests.
 */
export async function generateDueRecurringInstances(
  pool: Pool,
  options: { groupId?: string; now?: Date; actorUserId?: string | null } = {},
): Promise<{ generated: number; missed: number }> {
  const now = options.now ?? new Date();
  const actorUserId = options.actorUserId ?? null;
  let totalGenerated = 0;
  let totalMissed = 0;

  const groupIds = options.groupId
    ? [options.groupId]
    : (await pool.query<{ groupId: string }>(
      `SELECT DISTINCT t."groupId"
       FROM recurring_template t
       JOIN "group" g ON g.id = t."groupId"
       WHERE t.state = 'active' AND g."archivedAt" IS NULL
       ORDER BY t."groupId"`,
    )).rows.map(row => row.groupId);

  for (const groupId of groupIds) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const group = await lockGroup(client, groupId, 'FOR SHARE');
      if (group && group.archivedAt === null) {
        const result = await catchUpGroupRecurringInstances(client, groupId, now, actorUserId);
        totalGenerated += result.generated;
        totalMissed += result.missed;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  return { generated: totalGenerated, missed: totalMissed };
}

const instanceSelect = `SELECT ri.id, ri."templateId", ri."templateVersion", ri."billingPeriod",
       ri."scheduledDate"::text AS "scheduledDate", ri.status, ri."expenseId",
       ri."recordedTotalCents", ri."billReference", ri."alreadyPaid", ri."payoutSnapshot",
       ri."createdBy", t."createdBy" AS "templateCreatedBy", r.terms,
       (
         EXISTS (
           SELECT 1 FROM receipt_attachment a
           WHERE a."expenseId" = ri."expenseId" AND a."expiresAt" > clock_timestamp()
         )
         OR EXISTS (
           SELECT 1 FROM recurring_instance_attachment ria
           WHERE ria."instanceId" = ri.id AND ria."expiresAt" > clock_timestamp()
         )
       ) AS "hasAttachment"
FROM recurring_instance ri
JOIN recurring_template t ON t.id = ri."templateId"
JOIN recurring_revision r ON r."templateId" = ri."templateId" AND r.version = ri."templateVersion"`;

async function buildInstanceView(
  client: PoolClient,
  group: GroupScope,
  actor: Actor,
  row: InstanceRow,
): Promise<RecurringInstanceView> {
  const terms = row.terms;
  const identities = await lockIdentities(client, group.id, terms.participantKeys, true);
  const inScope = terms.participantKeys.includes(actor.key);
  const canManage = actor.userId === group.ownerId || actor.userId === row.templateCreatedBy;

  const approvalRows = await client.query<{ participantKey: string; decision: 'approve' | 'decline' }>(
    'SELECT "participantKey", decision FROM recurring_instance_approval WHERE "instanceId" = $1',
    [row.id],
  );
  const approvalMap = new Map(approvalRows.rows.map(a => [a.participantKey, a.decision]));

  const shares = row.recordedTotalCents !== null
    ? allocate(row.recordedTotalCents, terms.participantKeys, terms.allocation).map(share => ({
      key: share.userId,
      name: identities.get(share.userId)?.name ?? 'Participant',
      amountCents: share.amountCents,
    }))
    : null;

  const approvals: RecurringInstanceApproval[] = row.status === 'NEEDS_APPROVAL' || row.status === 'LOCKED' || row.status === 'DECLINED'
    ? terms.participantKeys.map(key => ({
      key,
      name: identities.get(key)?.name ?? 'Participant',
      decision: approvalMap.get(key) ?? (row.status === 'LOCKED' ? 'approve' : null),
    }))
    : [];

  let obligations: RecurringInstanceObligation[] = [];
  if (row.status === 'LOCKED' && row.expenseId && shares) {
    const payerId = terms.payerKey.slice(2);
    const events = await readReceiptReimbursementEvents(client, row.expenseId, 1);
    const tpRows = await client.query<{ userId: string; id: string }>(
      'SELECT "userId", id FROM transaction_participant WHERE "subjectType" = $1 AND "subjectId" = $2 AND "userId" IS NOT NULL',
      ['receipt', row.expenseId],
    );
    const tpMap = new Map(tpRows.rows.map(tp => [tp.userId, tp.id]));

    obligations = shares
      .filter(share => share.key.startsWith('u:') && share.key !== terms.payerKey && share.amountCents > 0)
      .filter(share => actor.key === terms.payerKey || actor.key === share.key)
      .map(share => {
        const userId = share.key.slice(2);
        const participantId = tpMap.get(userId);
        const relevant = participantId ? events.filter(ev => ev.payerParticipantId === participantId) : [];
        let pendingReportCents = 0;
        for (const ev of relevant) {
          if (ev.eventType === 'reported') pendingReportCents += ev.amountCents;
          if (ev.eventType === 'confirmed') pendingReportCents -= ev.amountCents;
          if (ev.eventType === 'disputed') pendingReportCents = 0;
        }
        return {
          userId,
          userName: share.name,
          recipientUserId: payerId,
          ...deriveObligationState(share.amountCents, relevant),
          pendingReportCents,
          events: relevant,
        };
      });
  }

  return {
    id: row.id,
    templateId: row.templateId,
    templateVersion: row.templateVersion,
    billingPeriod: row.billingPeriod,
    scheduledDate: row.scheduledDate,
    status: row.status,
    title: terms.title,
    amountKind: terms.amount.kind,
    fixedCents: terms.amount.kind === 'fixed' ? terms.amount.cents : null,
    capCents: terms.amount.kind === 'variable' ? terms.amount.capCents : null,
    payerKey: terms.payerKey,
    payerName: identities.get(terms.payerKey)?.name ?? 'Payer',
    recordedTotalCents: row.recordedTotalCents,
    billReference: row.billReference,
    alreadyPaid: row.alreadyPaid,
    expenseId: row.expenseId,
    hasAttachment: row.hasAttachment,
    canRecordAmount: row.status === 'NEEDS_AMOUNT' && actor.key === terms.payerKey,
    canApprove: row.status === 'NEEDS_APPROVAL' && inScope,
    canReviewMissed: Boolean(actor.userId) && row.status === 'MISSED_REVIEW' && (canManage || inScope),
    shares,
    approvals,
    // Never expose payment links/payout destination until the instance is LOCKED.
    payoutMethod: row.status === 'LOCKED' && inScope ? row.payoutSnapshot : null,
    obligations,
  };
}

/**
 * Canonical lock order helper: caller already holds `group` lock (`FOR SHARE`),
 * then acquires `FOR UPDATE OF t` on `recurring_template` followed by `FOR UPDATE OF ri`
 * on `recurring_instance`.
 */
async function lockTemplateAndInstance(
  client: PoolClient,
  groupId: string,
  templateId: string,
  instanceId: string,
): Promise<{ template: TemplateRow; instance: InstanceRow }> {
  const templateLock = await client.query(
    'SELECT id FROM recurring_template WHERE id = $1 AND "groupId" = $2 FOR UPDATE',
    [templateId, groupId],
  );
  if (!templateLock.rowCount) throw new RecurringGenerationError(404, 'Recurring expense instance not found');

  const instanceLock = await client.query(
    'SELECT id FROM recurring_instance WHERE id = $1 AND "templateId" = $2 FOR UPDATE',
    [instanceId, templateId],
  );
  if (!instanceLock.rowCount) throw new RecurringGenerationError(404, 'Recurring expense instance not found');

  const [templateRes, instanceRes] = await Promise.all([
    client.query<TemplateRow>(`${templateSelect} WHERE t.id = $1`, [templateId]),
    client.query<InstanceRow>(`${instanceSelect} WHERE ri.id = $1`, [instanceId]),
  ]);
  const template = templateRes.rows[0];
  const instance = instanceRes.rows[0];
  if (!template || !instance) throw new RecurringGenerationError(404, 'Recurring expense instance not found');
  return { template, instance };
}

export function registerRecurringGeneration(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const origin = new URL(baseURL).origin;
  const groupBase = '/api/groups/:id';
  const guestBase = '/api/group-guest';
  type Action = (client: PoolClient, group: GroupScope, actor: Actor) => Promise<unknown>;

  async function scoped(request: FastifyRequest, reply: FastifyReply, groupId: string | null, run: Action) {
    reply.header('cache-control', 'private, no-store');
    if (request.method !== 'GET' && request.headers.origin && request.headers.origin !== origin) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }
    const link = groupId === null ? linkedGroupQuery.safeParse(request.query) : null;
    const guest = groupId === null && !link?.success ? await getAuthenticatedGroupGuest(pool, request) : null;
    const session = groupId !== null || link?.success ? await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }) : null;
    if (!session && !guest) return reply.code(401).send({ error: 'Unauthorized' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const targetGroupId = groupId ?? (link?.success ? link.data.linkedGroup : guest?.groupId);
      const group = targetGroupId ? await lockGroup(client, targetGroupId, 'FOR SHARE') : null;
      const linked = link?.success && group && session
        ? await getLinkedGroupGuest(client, session.user.id, group.id, true) : null;
      const actor: Actor = groupId && session
        ? { key: 'u:' + session.user.id, userId: session.user.id }
        : { key: 'g:' + (linked?.id ?? guest?.id) };
      if (!group || !(await lockIdentities(client, group.id, [actor.key], !!linked)).has(actor.key)) {
        throw new RecurringGenerationError(404, 'Group not found');
      }
      if (guest) {
        const currentGuest = await getAuthenticatedGroupGuest(client, request);
        if (currentGuest?.id !== guest.id || currentGuest.status !== 'active') {
          throw new RecurringGenerationError(401, 'The group guest session is no longer active');
        }
      }
      const result = await run(client, group, actor);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      if (error instanceof RecurringGenerationError) {
        return reply.code(error.status).send({ error: error.message });
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function lookupInstanceTemplateId(groupId: string, instanceId: string): Promise<string | null> {
    const res = await pool.query<{ templateId: string }>(
      `SELECT ri."templateId"
       FROM recurring_instance ri
       JOIN recurring_template t ON t.id = ri."templateId"
       WHERE ri.id = $1 AND t."groupId" = $2`,
      [instanceId, groupId],
    );
    return res.rows[0]?.templateId ?? null;
  }

  const listInstances: Action = async (client, group, actor) => {
    if (group.archivedAt === null) {
      await catchUpGroupRecurringInstances(client, group.id, new Date(), null);
    }
    const rows = await client.query<InstanceRow>(
      `${instanceSelect}
       WHERE t."groupId" = $1
         AND ($2 = $3 OR t."createdBy" = $2 OR (r.terms -> 'participantKeys') ? $4)
       ORDER BY ri."scheduledDate" DESC, ri."createdAt" DESC, ri.id DESC`,
      [group.id, actor.userId ?? null, group.ownerId, actor.key],
    );
    const instances: RecurringInstanceView[] = [];
    for (const row of rows.rows) {
      instances.push(await buildInstanceView(client, group, actor, row));
    }
    return { instances };
  };

  app.get(`${groupBase}/recurring-instances`, (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Group not found' });
    return scoped(request, reply, params.data.id, listInstances);
  });

  app.get(`${guestBase}/recurring-instances`, (request, reply) =>
    scoped(request, reply, null, listInstances));

  app.post(`${groupBase}/recurring-templates/catch-up`, (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Group not found' });
    return scoped(request, reply, params.data.id, listInstances);
  });

  app.post(`${groupBase}/recurring-instances/:instanceId/amount`, {
    bodyLimit: receiptImageBodyLimit,
  }, async (request, reply) => {
    const params = memberInstanceParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Recurring expense instance not found' });
    const templateId = await lookupInstanceTemplateId(params.data.id, params.data.instanceId);
    return scoped(request, reply, params.data.id, async (client, group, actor) => {
      if (!templateId) throw new RecurringGenerationError(404, 'Recurring expense instance not found');
      if (group.archivedAt !== null) throw new RecurringGenerationError(409, GROUP_ARCHIVED_ERROR);

      const parsed = recordRecurringAmountSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new RecurringGenerationError(400, parsed.error.issues[0]?.message ?? 'Invalid variable bill amount');
      }

      const { template, instance } = await lockTemplateAndInstance(client, group.id, templateId, params.data.instanceId);
      if (!instance.terms.participantKeys.includes(actor.key)) {
        throw new RecurringGenerationError(404, 'Recurring expense instance not found');
      }
      if (actor.key !== instance.terms.payerKey) {
        throw new RecurringGenerationError(403, 'Only the designated payer may record the variable bill amount');
      }
      if (hasGuestParticipant(instance.terms)) {
        throw new RecurringGenerationError(409, GUEST_UNSUPPORTED_ERROR);
      }
      if (instance.status !== 'NEEDS_AMOUNT') {
        throw new RecurringGenerationError(409, 'This recurring instance is not awaiting an amount');
      }

      let pngImage: Buffer | null = null;
      if (parsed.data.pngBase64) {
        pngImage = await sanitizeReceiptPng(Buffer.from(parsed.data.pngBase64, 'base64'));
        if (!pngImage) throw new RecurringGenerationError(400, 'Invalid PNG attachment');
      }

      const { authorized } = await recurringEnrollmentStatus(client, template);
      const withinCap = instance.terms.amount.kind === 'variable'
        && instance.terms.amount.capCents !== null
        && parsed.data.totalCents <= instance.terms.amount.capCents;
      const autoLock = withinCap
        && authorized
        && template.state === 'active'
        && template.version === instance.templateVersion;

      if (autoLock) {
        const expenseId = await createLockedReceiptForInstance(
          client,
          group.id,
          actor.userId!,
          instance.terms,
          instance.scheduledDate,
          parsed.data.totalCents,
          pngImage,
        );
        await client.query(
          `UPDATE recurring_instance
           SET status = 'LOCKED',
               "expenseId" = $2,
               "recordedTotalCents" = $3,
               "billReference" = $4,
               "alreadyPaid" = $5,
               "updatedAt" = clock_timestamp()
           WHERE id = $1`,
          [
            instance.id,
            expenseId,
            parsed.data.totalCents,
            parsed.data.billReference ?? null,
            parsed.data.alreadyPaid ?? false,
          ],
        );
      } else {
        if (pngImage) {
          await client.query(
            `INSERT INTO recurring_instance_attachment ("instanceId", image, "expiresAt")
             VALUES ($1, $2, clock_timestamp() + interval '30 days')
             ON CONFLICT ("instanceId") DO UPDATE SET image = EXCLUDED.image, "expiresAt" = EXCLUDED."expiresAt"`,
            [instance.id, pngImage],
          );
        }
        await client.query(
          `UPDATE recurring_instance
           SET status = 'NEEDS_APPROVAL',
               "recordedTotalCents" = $2,
               "billReference" = $3,
               "alreadyPaid" = $4,
               "updatedAt" = clock_timestamp()
           WHERE id = $1`,
          [
            instance.id,
            parsed.data.totalCents,
            parsed.data.billReference ?? null,
            parsed.data.alreadyPaid ?? false,
          ],
        );
      }

      const updated = await lockTemplateAndInstance(client, group.id, templateId, instance.id);
      return buildInstanceView(client, group, actor, updated.instance);
    });
  });

  const decideInstance = (instanceId: string, request: FastifyRequest): Action => async (client, group, actor) => {
    if (group.archivedAt !== null) throw new RecurringGenerationError(409, GROUP_ARCHIVED_ERROR);
    const parsed = recurringInstanceDecisionSchema.safeParse(request.body);
    if (!parsed.success) throw new RecurringGenerationError(400, 'Invalid decision');

    const tplLookup = await client.query<{ templateId: string }>(
      `SELECT ri."templateId"
       FROM recurring_instance ri
       JOIN recurring_template t ON t.id = ri."templateId"
       WHERE ri.id = $1 AND t."groupId" = $2`,
      [instanceId, group.id],
    );
    const templateId = tplLookup.rows[0]?.templateId;
    if (!templateId) throw new RecurringGenerationError(404, 'Recurring expense instance not found');

    const { template, instance } = await lockTemplateAndInstance(client, group.id, templateId, instanceId);
    if (!instance.terms.participantKeys.includes(actor.key)) {
      throw new RecurringGenerationError(404, 'Recurring expense instance not found');
    }
    if (instance.status !== 'NEEDS_APPROVAL') {
      throw new RecurringGenerationError(409, 'This recurring instance is not awaiting approval');
    }
    if (hasGuestParticipant(instance.terms)) {
      throw new RecurringGenerationError(409, GUEST_UNSUPPORTED_ERROR);
    }

    if (parsed.data.decision === 'decline') {
      await client.query(
        `INSERT INTO recurring_instance_approval ("instanceId", "participantKey", decision, "decidedAt")
         VALUES ($1, $2, 'decline', clock_timestamp())
         ON CONFLICT ("instanceId", "participantKey")
         DO UPDATE SET decision = 'decline', "decidedAt" = clock_timestamp()`,
        [instance.id, actor.key],
      );
      await client.query(
        'UPDATE recurring_instance SET status = \'DECLINED\', "updatedAt" = clock_timestamp() WHERE id = $1',
        [instance.id],
      );
      await client.query('DELETE FROM recurring_instance_attachment WHERE "instanceId" = $1', [instance.id]);
      const updated = await lockTemplateAndInstance(client, group.id, templateId, instance.id);
      return buildInstanceView(client, group, actor, updated.instance);
    }

    const { authorized } = await recurringEnrollmentStatus(client, template);
    if (!authorized || template.state !== 'active' || template.version !== instance.templateVersion) {
      throw new RecurringGenerationError(409, 'Recurring agreement terms or enrollment changed; revise the agreement before approving.');
    }

    await client.query(
      `INSERT INTO recurring_instance_approval ("instanceId", "participantKey", decision, "decidedAt")
       VALUES ($1, $2, 'approve', clock_timestamp())
       ON CONFLICT ("instanceId", "participantKey")
       DO UPDATE SET decision = 'approve', "decidedAt" = clock_timestamp()`,
      [instance.id, actor.key],
    );

    const approvals = await client.query<{ participantKey: string; decision: string }>(
      'SELECT "participantKey", decision FROM recurring_instance_approval WHERE "instanceId" = $1',
      [instance.id],
    );
    const approvalMap = new Map(approvals.rows.map(a => [a.participantKey, a.decision]));
    const allApproved = instance.terms.participantKeys.every(key => approvalMap.get(key) === 'approve');

    if (allApproved && instance.recordedTotalCents !== null) {
      const pendingAttachment = await client.query<{ image: Buffer }>(
        'SELECT image FROM recurring_instance_attachment WHERE "instanceId" = $1 AND "expiresAt" > clock_timestamp()',
        [instance.id],
      );
      const expenseId = await createLockedReceiptForInstance(
        client,
        group.id,
        instance.terms.payerKey.slice(2),
        instance.terms,
        instance.scheduledDate,
        instance.recordedTotalCents,
        pendingAttachment.rows[0]?.image ?? null,
      );
      await client.query(
        'UPDATE recurring_instance SET status = \'LOCKED\', "expenseId" = $2, "updatedAt" = clock_timestamp() WHERE id = $1',
        [instance.id, expenseId],
      );
      await client.query('DELETE FROM recurring_instance_attachment WHERE "instanceId" = $1', [instance.id]);
    }

    const updated = await lockTemplateAndInstance(client, group.id, templateId, instance.id);
    return buildInstanceView(client, group, actor, updated.instance);
  };

  app.post(`${groupBase}/recurring-instances/:instanceId/decision`, (request, reply) => {
    const params = memberInstanceParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Recurring expense instance not found' });
    return scoped(request, reply, params.data.id, decideInstance(params.data.instanceId, request));
  });

  app.post(`${guestBase}/recurring-instances/:instanceId/decision`, (request, reply) => {
    const params = guestInstanceParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Recurring expense instance not found' });
    return scoped(request, reply, null, decideInstance(params.data.instanceId, request));
  });

  app.post(`${groupBase}/recurring-instances/:instanceId/trigger`, async (request, reply) => {
    const params = memberInstanceParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Recurring expense instance not found' });
    const templateId = await lookupInstanceTemplateId(params.data.id, params.data.instanceId);
    return scoped(request, reply, params.data.id, async (client, group, actor) => {
      if (!templateId) throw new RecurringGenerationError(404, 'Recurring expense instance not found');
      if (group.archivedAt !== null) throw new RecurringGenerationError(409, GROUP_ARCHIVED_ERROR);
      const { template, instance } = await lockTemplateAndInstance(client, group.id, templateId, params.data.instanceId);
      if (!managesRecurring(group, actor, template) && !template.terms.participantKeys.includes(actor.key)) {
        throw new RecurringGenerationError(404, 'Recurring expense instance not found');
      }
      if (hasGuestParticipant(instance.terms)) {
        throw new RecurringGenerationError(409, GUEST_UNSUPPORTED_ERROR);
      }
      if (instance.status !== 'MISSED_REVIEW') {
        throw new RecurringGenerationError(409, 'Only missed periods can be triggered');
      }
      const { authorized } = await recurringEnrollmentStatus(client, template);
      if (!authorized || template.state !== 'active' || template.version !== instance.templateVersion) {
        throw new RecurringGenerationError(409, 'Recurring agreement must be active and authorized to generate');
      }

      if (instance.terms.amount.kind === 'fixed') {
        const expenseId = await createLockedReceiptForInstance(
          client,
          group.id,
          actor.userId ?? template.createdBy,
          instance.terms,
          instance.scheduledDate,
          instance.terms.amount.cents,
        );
        await client.query(
          `UPDATE recurring_instance
           SET status = 'LOCKED', "expenseId" = $2, "recordedTotalCents" = $3, "updatedAt" = clock_timestamp()
           WHERE id = $1`,
          [instance.id, expenseId, instance.terms.amount.cents],
        );
      } else {
        await client.query(
          `UPDATE recurring_instance
           SET status = 'NEEDS_AMOUNT', "updatedAt" = clock_timestamp()
           WHERE id = $1`,
          [instance.id],
        );
      }

      const updated = await lockTemplateAndInstance(client, group.id, templateId, instance.id);
      return buildInstanceView(client, group, actor, updated.instance);
    });
  });

  app.post(`${groupBase}/recurring-instances/:instanceId/skip`, async (request, reply) => {
    const params = memberInstanceParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Recurring expense instance not found' });
    const templateId = await lookupInstanceTemplateId(params.data.id, params.data.instanceId);
    return scoped(request, reply, params.data.id, async (client, group, actor) => {
      if (!templateId) throw new RecurringGenerationError(404, 'Recurring expense instance not found');
      if (group.archivedAt !== null) throw new RecurringGenerationError(409, GROUP_ARCHIVED_ERROR);
      const { template, instance } = await lockTemplateAndInstance(client, group.id, templateId, params.data.instanceId);
      if (!managesRecurring(group, actor, template) && !template.terms.participantKeys.includes(actor.key)) {
        throw new RecurringGenerationError(404, 'Recurring expense instance not found');
      }
      if (instance.status !== 'MISSED_REVIEW') {
        throw new RecurringGenerationError(409, 'Only missed periods can be skipped');
      }

      await client.query(
        'UPDATE recurring_instance SET status = \'SKIPPED\', "updatedAt" = clock_timestamp() WHERE id = $1',
        [instance.id],
      );

      const updated = await lockTemplateAndInstance(client, group.id, templateId, instance.id);
      return buildInstanceView(client, group, actor, updated.instance);
    });
  });

  let timer: NodeJS.Timeout | undefined;
  app.addHook('onReady', async () => {
    timer = setInterval(() => {
      void pool.query('DELETE FROM recurring_instance_attachment WHERE "expiresAt" <= clock_timestamp()')
        .catch(() => app.log.error('Expired recurring instance attachment cleanup failed'));
      void generateDueRecurringInstances(pool).catch(() => app.log.error('Periodic recurring generation failed'));
    }, 6 * 60 * 60 * 1000).unref();
  });
  app.addHook('onClose', async () => clearInterval(timer));
}
