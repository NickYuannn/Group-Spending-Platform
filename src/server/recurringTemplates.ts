import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { idParamsSchema } from '../shared/contracts.js';
import type { SnapshotPayoutMethod } from '../shared/payout.js';
import {
  recurringDecisionSchema, recurringLocalDate, recurringMaximumShares, recurringStateChangeSchema, recurringTermsSchema,
  reviseRecurringSchema, type RecurringDecision, type RecurringTemplateState, type RecurringTemplateView, type RecurringTerms,
} from '../shared/recurring.js';
import type { Auth } from './auth.js';
import { GROUP_ARCHIVED_ERROR, lockGroup } from './deletionGuards.js';
import { getAuthenticatedGroupGuest, getLinkedGroupGuest, linkedGroupQuery } from './groupInvites.js';

type Identity = { key: string; name: string; epoch: string };
type GroupScope = { id: string; ownerId: string; archivedAt: Date | string | null };
type Actor = { key: string; userId?: string };
export type TemplateRow = {
  id: string;
  groupId: string;
  createdBy: string;
  version: number;
  state: RecurringTemplateState;
  firstActivatedAt?: Date | string | null;
  lastActivatedAt?: Date | string | null;
  terms: RecurringTerms;
  enrollment: Record<string, string>;
  payoutSnapshot: SnapshotPayoutMethod | null;
};
type ErrorStatus = 400 | 401 | 403 | 404 | 409;

class RecurringError extends Error {
  constructor(readonly status: ErrorStatus, message: string) { super(message); }
}

const memberParams = idParamsSchema.extend({ templateId: z.uuid() });
const guestParams = z.strictObject({ templateId: z.uuid() });
export const templateSelect = `SELECT t.id, t."groupId", t."createdBy", t."currentVersion" AS version, t.state,
       t."firstActivatedAt", t."lastActivatedAt", r.terms, r.enrollment, r."payoutSnapshot"
       FROM recurring_template t JOIN recurring_revision r ON r."templateId" = t.id AND r.version = t."currentVersion"`;

export async function lockIdentities(client: PoolClient, groupId: string, keys: string[], includeLinkedGuests = false) {
  const registeredIds = keys.filter(key => key.startsWith('u:')).map(key => key.slice(2));
  const guestIds = keys.filter(key => key.startsWith('g:')).map(key => key.slice(2));
  const registered = await client.query<Identity>(
    `SELECT 'u:' || m."userId" AS key, u.name, extract(epoch FROM m."createdAt")::text AS epoch
     FROM membership m JOIN "user" u ON u.id = m."userId"
     WHERE m."groupId" = $1 AND m."userId" = ANY($2::text[]) ORDER BY m."userId" FOR SHARE OF m`,
    [groupId, registeredIds],
  );
  if (guestIds.length === 0) return new Map(registered.rows.map(row => [row.key, row]));
  await client.query(
    `SELECT id FROM group_guest_member WHERE "groupId" = $1 AND id = ANY($2::text[]) ORDER BY id FOR SHARE`,
    [groupId, guestIds],
  );
  const guests = await client.query<Identity>(
    `SELECT 'g:' || id AS key, "displayName" AS name, extract(epoch FROM "createdAt")::text AS epoch
     FROM group_guest_member WHERE "groupId" = $1 AND id = ANY($2::text[])
       AND (status = 'active' OR ($3 AND EXISTS (
         SELECT 1 FROM "user" u WHERE u.id = group_guest_member."convertedToUserId" AND u."deletedAt" IS NULL
       )))`,
    [groupId, guestIds, includeLinkedGuests],
  );
  return new Map([...registered.rows, ...guests.rows].map(row => [row.key, row]));
}

async function lockPayout(client: PoolClient, payerId: string, methodId: string): Promise<SnapshotPayoutMethod | null> {
  const result = await client.query<SnapshotPayoutMethod>(
    `SELECT method, handle, label FROM user_payout_method
     WHERE id = $1 AND "userId" = $2 AND "deletedAt" IS NULL FOR SHARE`,
    [methodId, payerId],
  );
  return result.rows[0] ?? null;
}

async function readDecisions(client: PoolClient, template: TemplateRow) {
  const result = await client.query<{ participantKey: string; action: RecurringDecision }>(
    `SELECT DISTINCT ON ("participantKey") "participantKey", action
     FROM recurring_consent WHERE "templateId" = $1 AND version = $2 ORDER BY "participantKey", seq DESC`,
    [template.id, template.version],
  );
  return new Map(result.rows.map(row => [row.participantKey, row.action]));
}

export function managesRecurring(group: GroupScope, actor: Actor, template: TemplateRow) {
  return actor.userId === group.ownerId || actor.userId === template.createdBy;
}

// The monthly generator must hold the group and template locks, then call this
// within its transaction before creating any obligations from this revision.
export async function recurringEnrollmentStatus(client: PoolClient, template: TemplateRow) {
  const identities = await lockIdentities(client, template.groupId, template.terms.participantKeys, true);
  const membershipsMatch = template.terms.participantKeys.every(key => identities.get(key)?.epoch === template.enrollment[key]);
  const expected = template.payoutSnapshot;
  const latest = template.terms.payoutMethodId &&
    await lockPayout(client, template.terms.payerKey.slice(2), template.terms.payoutMethodId);
  const payoutMatches = !template.terms.payoutMethodId ||
    !!latest && !!expected && latest.method === expected.method && latest.handle === expected.handle && latest.label === expected.label;
  return { identities, authorized: membershipsMatch && payoutMatches };
}

async function view(client: PoolClient, group: GroupScope, actor: Actor, template: TemplateRow): Promise<RecurringTemplateView> {
  const { identities, authorized } = await recurringEnrollmentStatus(client, template);
  const decisions = await readDecisions(client, template);
  const inScope = template.terms.participantKeys.includes(actor.key);
  const maximumShares = new Map(recurringMaximumShares(template.terms)?.map(share => [share.userId, share.amountCents]));
  const { payoutMethodId, ...terms } = template.terms;
  const ended = terms.endsOn !== null && terms.endsOn < recurringLocalDate(new Date(), terms.timeZone);
  return {
    id: template.id,
    version: template.version,
    state: ended ? 'ended' : !authorized && template.state === 'active' ? 'paused' : template.state,
    needsRevision: !authorized || template.state === 'paused',
    canManage: managesRecurring(group, actor, template) && template.state !== 'ended',
    canDecide: authorized && !ended && inScope && ['pending', 'active'].includes(template.state),
    canSetPayout: actor.key === terms.payerKey && template.state !== 'ended',
    terms,
    payoutMethod: inScope && payoutMethodId ? template.payoutSnapshot : null,
    participants: terms.participantKeys.map(key => ({
      key,
      name: identities.get(key)?.name ?? 'Former participant',
      decision: decisions.get(key) ?? null,
      maximumShareCents: maximumShares.get(key) ?? null,
    })),
  };
}

async function saveRevision(client: PoolClient, group: GroupScope, actor: Actor, id: string, version: number, terms: RecurringTerms) {
  const identities = await lockIdentities(client, group.id, terms.participantKeys);
  if (identities.size !== terms.participantKeys.length) throw new RecurringError(400, 'Every participant must be an active member of this group');
  let payout: SnapshotPayoutMethod | null = null;
  const payerId = terms.payerKey.slice(2);
  if (terms.payoutMethodId) {
    if (payerId !== actor.userId) throw new RecurringError(403, 'Only the payer can select their saved payout destination');
    payout = await lockPayout(client, payerId, terms.payoutMethodId);
    if (!payout) throw new RecurringError(400, 'Select an active payout method or agree on payment privately');
  }
  const enrollment = Object.fromEntries([...identities].map(([key, identity]) => [key, identity.epoch]));
  await client.query(
    `INSERT INTO recurring_revision ("templateId", version, "payerId", terms, enrollment, "payoutSnapshot", "createdBy")
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7)`,
    [id, version, payerId, JSON.stringify(terms), JSON.stringify(enrollment), payout ? JSON.stringify(payout) : null, actor.userId],
  );
}

async function current(client: PoolClient, groupId: string, id: string) {
  const lock = await client.query('SELECT id FROM recurring_template WHERE id = $1 AND "groupId" = $2 FOR UPDATE', [id, groupId]);
  if (!lock.rowCount) throw new RecurringError(404, 'Recurring template not found');
  const row = (await client.query<TemplateRow>(templateSelect + ' WHERE t.id = $1', [id])).rows[0];
  if (!row) throw new RecurringError(404, 'Recurring revision not found');
  return row;
}

async function decide(
  client: PoolClient, group: GroupScope, actor: Actor, id: string, body: z.infer<typeof recurringDecisionSchema>,
) {
  if (body.decision === 'accept' && group.archivedAt !== null) {
    throw new RecurringError(409, GROUP_ARCHIVED_ERROR);
  }
  const template = await current(client, group.id, id);
  if (!template.terms.participantKeys.includes(actor.key)) throw new RecurringError(404, 'Recurring template not found');
  if (body.expectedVersion !== template.version) throw new RecurringError(409, 'Recurring terms changed. Review the latest version.');
  const { authorized } = await recurringEnrollmentStatus(client, template);
  if (!authorized) throw new RecurringError(409, 'Membership or payout details changed. A new revision is required.');
  const decisions = await readDecisions(client, template);
  const previous = decisions.get(actor.key);
  if (previous === body.decision) return view(client, group, actor, template);
  const ended = template.terms.endsOn && template.terms.endsOn < recurringLocalDate(new Date(), template.terms.timeZone);
  if (ended || !['pending', 'active'].includes(template.state)) throw new RecurringError(409, 'This revision no longer accepts decisions.');
  if (body.decision === 'withdraw' && previous !== 'accept') throw new RecurringError(409, 'There is no current consent to withdraw.');
  await client.query(
    'INSERT INTO recurring_consent ("templateId", version, "participantKey", action) VALUES ($1, $2, $3, $4)',
    [id, template.version, actor.key, body.decision],
  );
  decisions.set(actor.key, body.decision);
  if (body.decision !== 'accept') {
    template.state = 'paused';
    await client.query("UPDATE recurring_template SET state = 'paused' WHERE id = $1", [id]);
  } else if (template.terms.participantKeys.every(key => decisions.get(key) === 'accept')) {
    template.state = 'active';
    await client.query(
      `UPDATE recurring_template
       SET state = 'active',
           "firstActivatedAt" = COALESCE("firstActivatedAt", clock_timestamp()),
           "lastActivatedAt" = clock_timestamp()
       WHERE id = $1`,
      [id],
    );
  }
  return view(client, group, actor, template);
}

export function registerRecurringTemplates(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const origin = new URL(baseURL).origin;
  const groupPath = '/api/groups/:id/recurring-templates';
  const guestPath = '/api/group-guest/recurring-templates';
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
        throw new RecurringError(404, 'Group not found');
      }
      if (guest) {
        const currentGuest = await getAuthenticatedGroupGuest(client, request);
        if (currentGuest?.id !== guest.id || currentGuest.status !== 'active') {
          throw new RecurringError(401, 'The group guest session is no longer active');
        }
      }
      const result = await run(client, group, actor);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      if (error instanceof RecurringError) return reply.code(error.status).send({ error: error.message });
      throw error;
    } finally {
      client.release();
    }
  }

  const read: Action = async (client, group, actor) => {
    const rows = await client.query<TemplateRow>(
      templateSelect + ` WHERE t."groupId" = $1 AND
       ($2 = $3 OR t."createdBy" = $2 OR (r.terms -> 'participantKeys') ? $4) ORDER BY t."createdAt" DESC, t.id`,
      [group.id, actor.userId ?? null, group.ownerId, actor.key],
    );
    const templates = [];
    for (const row of rows.rows) templates.push(await view(client, group, actor, row));
    return { templates };
  };

  app.get(groupPath, (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Group not found' });
    return scoped(request, reply, params.data.id, read);
  });
  app.get(guestPath, (request, reply) => scoped(request, reply, null, read));

  app.post(groupPath, (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Group not found' });
    return scoped(request, reply, params.data.id, async (client, group, actor) => {
      if (group.archivedAt !== null) throw new RecurringError(409, GROUP_ARCHIVED_ERROR);
      const terms = recurringTermsSchema.safeParse(request.body);
      if (!terms.success) throw new RecurringError(400, terms.error.issues[0]?.message ?? 'Invalid recurring terms');
      const id = randomUUID();
      await client.query('INSERT INTO recurring_template (id, "groupId", "createdBy") VALUES ($1, $2, $3)', [id, group.id, actor.userId]);
      await saveRevision(client, group, actor, id, 1, terms.data);
      const result = await view(client, group, actor, await current(client, group.id, id));
      reply.code(201);
      return result;
    });
  });

  app.put(groupPath + '/:templateId/revision', (request, reply) => {
    const params = memberParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Recurring template not found' });
    return scoped(request, reply, params.data.id, async (client, group, actor) => {
      if (group.archivedAt !== null) throw new RecurringError(409, GROUP_ARCHIVED_ERROR);
      const input = reviseRecurringSchema.safeParse(request.body);
      if (!input.success) throw new RecurringError(400, input.error.issues[0]?.message ?? 'Invalid recurring terms');
      const template = await current(client, group.id, params.data.templateId);
      if (!managesRecurring(group, actor, template) && input.data.terms.payerKey !== actor.key) throw new RecurringError(404, 'Recurring template not found');
      if (!managesRecurring(group, actor, template)) {
        // The nominated payer may attach their selected payout method, but may not change terms.
        const updated = { ...input.data.terms, payoutMethodId: template.terms.payoutMethodId };
        if (template.terms.payerKey !== actor.key || JSON.stringify(updated) !== JSON.stringify(recurringTermsSchema.parse(template.terms))) {
          throw new RecurringError(403, 'Only the organizer can change the recurring terms');
        }
      }
      if (template.state === 'ended' || input.data.expectedVersion !== template.version) {
        throw new RecurringError(409, 'Recurring template ended or the version changed');
      }
      await saveRevision(client, group, actor, template.id, template.version + 1, input.data.terms);
      await client.query("UPDATE recurring_template SET state = 'pending', \"currentVersion\" = $2 WHERE id = $1", [template.id, template.version + 1]);
      return view(client, group, actor, await current(client, group.id, template.id));
    });
  });

  app.post(groupPath + '/:templateId/status', (request, reply) => {
    const params = memberParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Recurring template not found' });
    return scoped(request, reply, params.data.id, async (client, group, actor) => {
      const input = recurringStateChangeSchema.safeParse(request.body);
      if (!input.success) throw new RecurringError(400, 'Invalid recurring action');
      const template = await current(client, group.id, params.data.templateId);
      if (!managesRecurring(group, actor, template)) throw new RecurringError(404, 'Recurring template not found');
      if (template.version !== input.data.expectedVersion || template.state === 'ended') {
        throw new RecurringError(409, 'Recurring template ended or the version changed');
      }
      if (input.data.action === 'resume') {
        if (group.archivedAt !== null) throw new RecurringError(409, GROUP_ARCHIVED_ERROR);
        if (template.state !== 'paused') throw new RecurringError(409, 'Only a paused agreement can resume.');
        // Resume may only reactivate generation when consent is still complete and valid: every
        // participant's latest decision is accept and enrollment/payout snapshots still match.
        // Otherwise a revision must collect fresh consent, so generation stays suspended.
        const { authorized } = await recurringEnrollmentStatus(client, template);
        const decisions = await readDecisions(client, template);
        const consented = authorized
          && template.terms.participantKeys.every(key => decisions.get(key) === 'accept');
        if (!consented) throw new RecurringError(409, 'Collect fresh consent before resuming. Revise the terms to re-enroll participants.');
        await client.query(
          `UPDATE recurring_template
           SET state = 'active',
               "firstActivatedAt" = COALESCE("firstActivatedAt", clock_timestamp()),
               "lastActivatedAt" = clock_timestamp()
           WHERE id = $1`,
          [template.id],
        );
        return view(client, group, actor, { ...template, state: 'active' });
      }
      const state = input.data.action === 'pause' ? 'paused' : 'ended';
      await client.query('UPDATE recurring_template SET state = $2 WHERE id = $1', [template.id, state]);
      return view(client, group, actor, { ...template, state });
    });
  });

  const submitDecision = (templateId: string, request: FastifyRequest): Action => async (client, group, actor) => {
    const input = recurringDecisionSchema.safeParse(request.body);
    if (!input.success) throw new RecurringError(400, 'Invalid recurring decision');
    return decide(client, group, actor, templateId, input.data);
  };
  app.post(groupPath + '/:templateId/decision', (request, reply) => {
    const params = memberParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Recurring template not found' });
    return scoped(request, reply, params.data.id, submitDecision(params.data.templateId, request));
  });
  app.post(guestPath + '/:templateId/decision', (request, reply) => {
    const params = guestParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Recurring template not found' });
    return scoped(request, reply, null, submitDecision(params.data.templateId, request));
  });
}
