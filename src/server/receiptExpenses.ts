import { ensureRegisteredParticipant } from './guests.js';
import { hashIdempotencyPayload } from './ledger.js';
import { findSettlementEventByKey, insertSettlementEvent, readReceiptReimbursementEvents } from './reimbursement.js';
import { deriveObligationState, reportReimbursementSchema, correctReimbursementSchema, disputeReimbursementSchema, confirmReimbursementSchema } from '../shared/settlement.js';
import { calculateReceiptSplit, receiptSplitOverridesSchema } from '../shared/receiptSplits.js';
import { MAX_RECEIPT_CLAIMS, receiptClaimActionSchema, summarizeReceiptClaims, type ReceiptClaim } from '../shared/receiptClaims.js';
import { createHash, randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { idParamsSchema } from '../shared/contracts.js';
import { isDatabaseText, receiptDraftSchema, receiptEditSchema, reconcileReceipt, type ReceiptDraft } from '../shared/receiptExpenses.js';
import type { Auth } from './auth.js';
import { receiptImageBodyLimit, receiptImageInput, sanitizeReceiptPng } from './receiptAttachment.js';
import { receiptOcrSchema, receiptOcrWarnings } from '../shared/receiptOcr.js';
import type { ReceiptOcrProvider } from './receiptOcr.js';
import { recordAnalyticsEvent } from './analytics.js';
import { GROUP_ARCHIVED_ERROR, lockGroup } from './deletionGuards.js';

const versionParams = idParamsSchema.extend({ version: z.coerce.number().int().min(1).max(2_147_483_647) });

const reimbursementAction = z.discriminatedUnion('action', [
  reportReimbursementSchema.omit({ payerParticipantId: true }).extend({ action: z.literal('report') }),
  confirmReimbursementSchema.omit({ payerParticipantId: true, settlementId: true }).extend({
    action: z.literal('confirm'), payerId: z.string().min(1).max(128), expectedLastEventId: z.uuid().optional(),
  }),
  disputeReimbursementSchema.omit({ payerParticipantId: true, settlementId: true, amountCents: true }).extend({
    action: z.literal('dispute'), payerId: z.string().min(1).max(128), expectedLastEventId: z.uuid().optional(),
  }),
  correctReimbursementSchema.omit({ payerParticipantId: true }).extend({ action: z.literal('correct'), payerId: z.string().min(1).max(128) }),
]);

type Revision = ReceiptDraft & { expenseId: string; version: number; createdBy: string; createdAt: Date; claims: ReceiptClaim[] };
type ReadySplit = Extract<ReturnType<typeof calculateReceiptSplit>, { ready: true }>;
type SavedSplit = { splitKey: string; allocations: ReadySplit['participants'] };
type SplitConfirmation = { userId: string; acceptedPayerRole: boolean };

function receiptSplitKey(revision: Revision, split: ReadySplit) {
  return createHash('sha256').update(JSON.stringify([revision.expenseId, revision.version, split])).digest('hex');
}

async function loadSavedSplit(client: Pool | PoolClient, revision: Revision) {
  const { rows } = await client.query<SavedSplit>(
    'SELECT "splitKey", allocations FROM receipt_split WHERE "expenseId" = $1 AND version = $2',
    [revision.expenseId, revision.version],
  );
  return rows[0] ?? null;
}

async function loadSplitConfirmations(client: Pool | PoolClient, revision: Revision) {
  const { rows } = await client.query<SplitConfirmation>(
    'SELECT "userId", "acceptedPayerRole" FROM receipt_split_confirmation WHERE "expenseId" = $1 AND version = $2 ORDER BY "userId"',
    [revision.expenseId, revision.version],
  );
  return rows;
}

function splitIsFinalized(revision: Revision, confirmations: SplitConfirmation[]) {
  const confirmed = new Map(confirmations.map(row => [row.userId, row.acceptedPayerRole]));
  return confirmed.get(revision.payerId) === true && revision.participantIds.every(userId => confirmed.has(userId));
}

type ReceiptEvents = Awaited<ReturnType<typeof readReceiptReimbursementEvents>>;

function outstandingReports(events: ReceiptEvents) {
  let outstanding = 0;
  for (const event of events) {
    if (event.eventType === 'reported') outstanding += event.amountCents;
    if (event.eventType === 'confirmed') outstanding -= event.amountCents;
    if (event.eventType === 'disputed') outstanding = 0;
  }
  return outstanding;
}

async function loadReceiptObligations(client: Pool, revision: Revision, split: SavedSplit, viewerId: string) {
  const events = await readReceiptReimbursementEvents(client, revision.expenseId, revision.version);
  const { rows } = await client.query<{ userId: string; id: string }>(
    'SELECT "userId", id FROM transaction_participant WHERE "subjectType" = $1 AND "subjectId" = $2',
    ['receipt', revision.expenseId],
  );
  const participants = new Map(rows.map(row => [row.userId, row.id]));
  return split.allocations.filter(row => row.userId !== revision.payerId &&
    row.totalCents > 0 && (viewerId === revision.payerId || row.userId === viewerId))
    .map(row => {
      const relevant = events.filter(event => event.payerParticipantId === participants.get(row.userId));
      return {
        userId: row.userId,
        recipientUserId: revision.payerId,
        ...deriveObligationState(row.totalCents, relevant),
        pendingReportCents: outstandingReports(relevant),
        events: relevant,
        bankVerified: false as const,
      };
    });
}

type Expense = { id: string; groupId: string; createdBy: string; cancelledAt: Date | null };
type ErrorStatus = 400 | 403 | 404 | 409;

function error(reply: FastifyReply, status: ErrorStatus, message: string) {
  reply.code(status).send({ error: message });
}

async function saveRevision(client: PoolClient, expenseId: string, version: number, userId: string, draft: ReceiptDraft, claims: ReceiptClaim[] = []) {
  const { merchant, purchasedOn, currency, payerId, participantIds, items, discountCents, taxCents, feeCents, tipCents, totalCents } = draft;
  const result = await client.query<Revision>(
    `INSERT INTO receipt_revision ("expenseId", version, merchant, "purchasedOn", currency, "payerId", "participantIds",
       items, "discountCents", "taxCents", "feeCents", "tipCents", "totalCents", "createdBy", claims)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     RETURNING *, "purchasedOn"::text`,
    [expenseId, version, merchant, purchasedOn, currency, payerId, participantIds, JSON.stringify(items),
      discountCents, taxCents, feeCents, tipCents, totalCents, userId, JSON.stringify(claims)],
  );
  return withReconciliation(result.rows[0]);
}

function withReconciliation(revision: Revision) {
  return {
    ...revision,
    reconciliation: reconcileReceipt(revision),
    claimSummary: summarizeReceiptClaims(revision, revision.claims),
  };
}

async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (cause) {
    await client.query('ROLLBACK');
    throw cause;
  } finally {
    client.release();
  }
}

async function isMember(client: PoolClient, groupId: string, userId: string) {
  const membership = await client.query(
    'SELECT 1 FROM membership WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE', [groupId, userId],
  );
  return membership.rowCount === 1;
}

async function participantsAreMembers(client: PoolClient, groupId: string, participantIds: string[]) {
  const membership = await client.query(
    'SELECT 1 FROM membership WHERE "groupId" = $1 AND "userId" = ANY($2::text[]) FOR SHARE', [groupId, participantIds],
  );
  return membership.rowCount === participantIds.length;
}

async function readReceiptSuggestions(ocr: ReceiptOcrProvider, image: Buffer) {
  try {
    const result = receiptOcrSchema.safeParse(await ocr(image));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function registerReceiptExpenses(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string, ocr?: ReceiptOcrProvider) {
  const origin = new URL(baseURL).origin;
  const actors = new WeakMap<FastifyRequest, string>();
  async function authorize(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'private, no-store');
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin && request.headers.origin !== origin) {
      await reply.code(403).send({ error: 'Forbidden origin' });
      return;
    }
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) {
      await reply.code(401).send({ error: 'Unauthorized' });
      return;
    }
    actors.set(request, session.user.id);
  }

  function actor(request: FastifyRequest) {
    return actors.get(request)!;
  }

  // The expense lock serializes revisions and attachment writes. Recheck
  // membership and read the current revision in statements after acquiring it.
  async function mutate(
    reply: FastifyReply,
    id: string,
    userId: string,
    action: (client: PoolClient, expense: Expense, groupArchived: boolean) => Promise<unknown>,
    access: 'creator' | 'member' = 'creator',
  ) {
    return transaction(pool, async client => {
      // Unlocked lookup so canonical lock order is always group -> receipt_expense.
      const candidate = await client.query<{ groupId: string }>(
        'SELECT "groupId" FROM receipt_expense WHERE id = $1',
        [id],
      );
      const group = candidate.rows[0] && await lockGroup(client, candidate.rows[0].groupId, 'FOR SHARE');
      if (!group) return error(reply, 404, 'Not found');
      const locked = await client.query<Expense>(
        `SELECT e.* FROM receipt_expense e JOIN membership m ON m."groupId" = e."groupId"
         WHERE e.id = $1 AND m."userId" = $2 FOR UPDATE OF e`, [id, userId],
      );
      const expense = locked.rows[0];
      if (!expense || !await isMember(client, expense.groupId, userId)) {
        return error(reply, 404, 'Not found');
      }
      if (access === 'creator' && expense.createdBy !== userId) return error(reply, 403, 'Only the receipt creator may edit it');
      return action(client, expense, group.archivedAt !== null);
    });
  }

  async function isRecurringManagedReceipt(client: PoolClient, expenseId: string): Promise<boolean> {
    const res = await client.query('SELECT 1 FROM recurring_instance WHERE "expenseId" = $1', [expenseId]);
    return (res.rowCount ?? 0) > 0;
  }

  app.get('/api/groups/:id/receipt-expenses', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const result = await pool.query<{ expenses: unknown[] }>(
      `SELECT COALESCE((
         SELECT json_agg(recent ORDER BY recent."createdAt" DESC, recent.id DESC) FROM (
           SELECT e.id, e."createdAt", e."cancelledAt", r.version, r.merchant, r."purchasedOn", r.currency, r."totalCents"
           FROM receipt_expense e
           JOIN LATERAL (
             SELECT * FROM receipt_revision WHERE "expenseId" = e.id ORDER BY version DESC LIMIT 1
           ) r ON true
           WHERE e."groupId" = m."groupId"
           ORDER BY e."createdAt" DESC, e.id DESC LIMIT 100
         ) recent
       ), '[]') AS expenses FROM membership m WHERE m."groupId" = $1 AND m."userId" = $2`,
      [params.data.id, actor(request)],
    );
    return result.rows[0] ?? error(reply, 404, 'Not found');
  });

  let extractionActive = false;
  app.post('/api/groups/:id/receipt-expenses/extract', {
    onRequest: authorize, bodyLimit: receiptImageBodyLimit,
  }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const viewer = actor(request);
    const groupId = params.data.id;
    const canAccess = async () => (await pool.query(
      'SELECT 1 FROM membership WHERE "groupId" = $1 AND "userId" = $2', [groupId, viewer],
    )).rowCount === 1;
    if (!await canAccess()) return error(reply, 404, 'Not found');
    const input = receiptImageInput.safeParse(request.body);
    if (!input.success) return error(reply, 400, 'Provide a redacted PNG attachment up to 1 MiB');
    if (!ocr) return reply.code(503).send({ status: 'manual_entry', reason: 'provider_unavailable' });
    if (extractionActive) return reply.code(503).send({ status: 'manual_entry', reason: 'provider_busy' });
    extractionActive = true;
    try {
      const image = await sanitizeReceiptPng(Buffer.from(input.data.pngBase64, 'base64'));
      if (!image) return error(reply, 400, 'Invalid PNG attachment');
      const suggestions = await readReceiptSuggestions(ocr, image);
      if (!await canAccess()) return error(reply, 404, 'Not found');
      if (!suggestions) return reply.code(503).send({ status: 'manual_entry', reason: 'provider_failed' });
      return { status: 'review_required', suggestions, warnings: receiptOcrWarnings(suggestions) };
    } finally {
      extractionActive = false;
    }
  });

  app.post('/api/groups/:id/receipt-expenses', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const draft = receiptDraftSchema.safeParse(request.body);
    const userId = actor(request);
    const groupId = params.data.id;
    const result = await transaction(pool, async client => {
      const lockedGroup = await lockGroup(client, groupId, 'FOR SHARE');
      if (!lockedGroup || !await isMember(client, groupId, userId)) return error(reply, 404, 'Not found');
      if (lockedGroup.archivedAt !== null) return error(reply, 409, GROUP_ARCHIVED_ERROR);
      if (!draft.success) {
        reply.code(400).send({ error: 'Invalid receipt', issues: draft.error.issues });
        return;
      }
      if (!await participantsAreMembers(client, groupId, draft.data.participantIds)) {
        return error(reply, 400, 'Participants must be group members');
      }
      const id = randomUUID();
      await client.query('INSERT INTO receipt_expense (id, "groupId", "createdBy") VALUES ($1, $2, $3)', [id, groupId, userId]);
      const revision = await saveRevision(client, id, 1, userId, draft.data);
      await recordAnalyticsEvent(client, { eventName: 'receipt_created', mode: 'none', groupId, receiptId: id });
      return { id, revision };
    });
    return reply.sent ? result : reply.code(201).send(result);
  });

  async function readRevision(request: FastifyRequest, reply: FastifyReply) {
    const params = versionParams.partial({ version: true }).safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const result = await pool.query<Revision & { groupId: string; expenseCreatorId: string; hasAttachment: boolean; cancelledAt: Date | null }>(
      `SELECT r.*, r."purchasedOn"::text, e."groupId", e."createdBy" AS "expenseCreatorId", e."cancelledAt", EXISTS (
         SELECT 1 FROM receipt_attachment a WHERE a."expenseId" = e.id AND a."expiresAt" > clock_timestamp()
       ) AS "hasAttachment"
       FROM receipt_expense e JOIN membership m ON m."groupId" = e."groupId"
       JOIN receipt_revision r ON r."expenseId" = e.id
       WHERE e.id = $1 AND m."userId" = $2 AND ($3::integer IS NULL OR r.version = $3)
       ORDER BY r.version DESC LIMIT 1`,
      [params.data.id, actor(request), params.data.version ?? null],
    );
    if (!result.rows[0]) return error(reply, 404, 'Not found');
    const { groupId, expenseCreatorId, hasAttachment, cancelledAt, ...revision } = result.rows[0];
    return { id: params.data.id, groupId, createdBy: expenseCreatorId, hasAttachment, cancelledAt, revision: withReconciliation(revision) };
  }
  app.get('/api/receipt-expenses/:id', { onRequest: authorize }, readRevision);
  app.get('/api/receipt-expenses/:id/revisions/:version', { onRequest: authorize }, readRevision);

  app.post('/api/receipt-expenses/:id/split-preview', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const input = z.strictObject({
      expectedVersion: receiptEditSchema.shape.expectedVersion,
      overrides: receiptSplitOverridesSchema.optional(),
    }).safeParse(request.body);
    if (!input.success) return error(reply, 400, 'Invalid receipt split');
    const userId = actor(request);
    const { rows: [revision] } = await pool.query<Revision & { cancelledAt: Date | null }>(
      `SELECT r.*, r."purchasedOn"::text, e."cancelledAt"
       FROM receipt_expense e
       JOIN membership m ON m."groupId" = e."groupId" AND m."userId" = $2
       JOIN receipt_revision r ON r."expenseId" = e.id
       WHERE e.id = $1 ORDER BY r.version DESC LIMIT 1`,
      [params.data.id, userId],
    );
    if (!revision) return error(reply, 404, 'Not found');
    if (!revision.participantIds.includes(userId)) return error(reply, 403, 'Only receipt participants may preview a split');
    if (revision.version !== input.data.expectedVersion) return error(reply, 409, 'Receipt version changed');
    const saved = await loadSavedSplit(pool, revision);
    const split = saved
      ? { ready: true as const, totalCents: revision.totalCents, participants: saved.allocations }
      : calculateReceiptSplit(revision, revision.claims, input.data.overrides);
    const confirmations = saved ? await loadSplitConfirmations(pool, revision) : [];
    const finalized = !revision.cancelledAt && splitIsFinalized(revision, confirmations);
    const reimbursements = finalized && saved
      ? await loadReceiptObligations(pool, revision, saved, userId)
      : [];
    return {
      id: params.data.id,
      version: revision.version,
      payerId: revision.payerId,
      split,
      splitKey: saved?.splitKey ?? (split.ready ? receiptSplitKey(revision, split) : null),
      confirmations,
      cancelled: revision.cancelledAt !== null,
      finalized,
      reimbursements,
    };
  });

  app.post('/api/receipt-expenses/:id/confirm', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const input = z.strictObject({
      expectedVersion: receiptEditSchema.shape.expectedVersion,
      splitKey: z.string().regex(/^[0-9a-f]{64}$/u),
      acceptPayerRole: z.boolean(),
      overrides: receiptSplitOverridesSchema.optional(),
    }).safeParse(request.body);
    if (!input.success) return error(reply, 400, 'Invalid receipt confirmation');
    const { expectedVersion, splitKey, acceptPayerRole, overrides } = input.data;
    const userId = actor(request);
    return mutate(reply, params.data.id, userId, async (client, expense) => {
      if (expense.cancelledAt) return error(reply, 409, 'Receipt was cancelled');
      if (await isRecurringManagedReceipt(client, expense.id)) {
        return error(reply, 409, 'This expense is managed by a recurring agreement. Use the recurring expenses section instead.');
      }
      const { rows: [revision] } = await client.query<Revision>(
        'SELECT *, "purchasedOn"::text FROM receipt_revision WHERE "expenseId" = $1 ORDER BY version DESC LIMIT 1',
        [expense.id],
      );
      if (!revision.participantIds.includes(userId)) return error(reply, 403, 'Only receipt participants may confirm a split');
      if (revision.version !== expectedVersion) return error(reply, 409, 'Receipt version changed');
      if (acceptPayerRole !== (userId === revision.payerId)) {
        return error(reply, 400, 'The original payer must explicitly accept their role');
      }
      if (!await participantsAreMembers(client, expense.groupId, revision.participantIds)) {
        return error(reply, 409, 'Receipt participants have changed. Correct the receipt before confirming.');
      }
      const saved = await loadSavedSplit(client, revision);
      if (saved) {
        if (saved.splitKey !== splitKey) return error(reply, 409, 'Review the saved split before confirming');
      } else {
        if (overrides && Object.keys(overrides).length > 0 && userId !== revision.payerId) {
          return error(reply, 403, 'Only the original payer may set custom adjustments for confirmation');
        }
        const split = calculateReceiptSplit(revision, revision.claims, overrides);
        if (!split.ready) return error(reply, 409, 'Resolve receipt and claim errors before confirming');
        if (receiptSplitKey(revision, split) !== splitKey) return error(reply, 409, 'Review the current split before confirming');
        await client.query(
          'INSERT INTO receipt_split ("expenseId", version, "splitKey", allocations) VALUES ($1, $2, $3, $4)',
          [expense.id, revision.version, splitKey, JSON.stringify(split.participants)],
        );
      }
      await client.query(
        `INSERT INTO receipt_split_confirmation ("expenseId", version, "userId", "acceptedPayerRole")
         VALUES ($1, $2, $3, $4)
         ON CONFLICT ("expenseId", version, "userId") DO NOTHING`,
        [expense.id, revision.version, userId, acceptPayerRole],
      );
      const confirmations = await loadSplitConfirmations(client, revision);
      const finalized = splitIsFinalized(revision, confirmations);
      if (finalized) {
        await recordAnalyticsEvent(client, {
          eventName: 'receipt_split_confirmed', mode: 'none', groupId: expense.groupId, receiptId: expense.id,
          eventKey: `receipt_split_confirmed:none:${expense.id}:v${revision.version}`,
        });
      }
      return { id: expense.id, version: revision.version, confirmations, finalized };
    }, 'member');
  });

  app.post('/api/receipt-expenses/:id/reimbursements', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const parsed = reimbursementAction.safeParse(request.body);
    if (!parsed.success) return error(reply, 400, 'Invalid reimbursement action');
    const input = parsed.data;
    const textFields = [input.note, 'reference' in input ? input.reference : undefined];
    if (textFields.some(value => value && !isDatabaseText(value))) {
      return error(reply, 400, 'Reimbursement notes and references contain invalid characters');
    }
    const userId = actor(request);
    return mutate(reply, params.data.id, userId, async (client, expense) => {
      if (expense.cancelledAt) return error(reply, 409, 'Receipt was cancelled');
      const { rows: [revision] } = await client.query<Revision>(
        'SELECT *, "purchasedOn"::text FROM receipt_revision WHERE "expenseId" = $1 ORDER BY version DESC LIMIT 1',
        [expense.id],
      );
      if (!revision.participantIds.includes(userId)) return error(reply, 403, 'Receipt participant required');
      if (revision.version !== input.expectedVersion) return error(reply, 409, 'Receipt version changed');
      if (input.action !== 'report' && userId !== revision.payerId) {
        return error(reply, 403, 'Only the original payer may review reimbursement reports');
      }
      const payerId = input.action === 'report' ? userId : input.payerId;
      if (payerId === revision.payerId) return error(reply, 400, 'The original payer never owes a reimbursement');
      const split = await loadSavedSplit(client, revision);
      if (!split || !splitIsFinalized(revision, await loadSplitConfirmations(client, revision))) {
        return error(reply, 409, 'Everyone must confirm this receipt split first');
      }
      const share = split.allocations.find(participant => participant.userId === payerId);
      if (!share || share.totalCents <= 0) return error(reply, 404, 'Reimbursement obligation not found');

      const requestHash = hashIdempotencyPayload({ expenseId: expense.id, userId, input });
      const idempotencyKey = 'rcpt-' + hashIdempotencyPayload([expense.id, userId, input.idempotencyKey]);
      const replay = await findSettlementEventByKey(client, idempotencyKey);
      if (replay) {
        if (replay.subjectType !== 'receipt' || replay.subjectId !== expense.id || replay.receiptVersion !== revision.version ||
          replay.actorUserId !== userId || replay.requestHash !== requestHash) {
          return error(reply, 409, 'Reimbursement request key already used');
        }
        return { id: replay.id, version: revision.version, bankVerified: false };
      }

      const participantId = await ensureRegisteredParticipant(client, 'receipt', expense.id, payerId, expense.createdBy);
      const events = (await readReceiptReimbursementEvents(client, expense.id, revision.version))
        .filter(event => event.payerParticipantId === participantId);
      if ((input.action === 'confirm' || input.action === 'dispute') &&
        input.expectedLastEventId && events.at(-1)?.id !== input.expectedLastEventId) {
        return error(reply, 409, 'Reimbursement history changed. Refresh the receipt and review the latest reports.');
      }
      const metrics = deriveObligationState(share.totalCents, events);
      const unreviewed = outstandingReports(events);
      if (input.action === 'report' && input.amountCents > metrics.outstandingCents - unreviewed) {
        return error(reply, 409, 'Amount exceeds the outstanding reimbursement after pending reports');
      }
      if (input.action === 'confirm' && input.confirmedAmountCents > Math.min(metrics.outstandingCents, unreviewed)) {
        return error(reply, 409, 'Amount exceeds the pending reports or outstanding reimbursement');
      }
      if (input.action === 'dispute' && unreviewed <= 0) return error(reply, 409, 'No pending reimbursement report to dispute');
      if (input.action === 'correct') {
        if (events.length === 0) return error(reply, 409, 'There is no reimbursement history to correct');
        const adjusted = metrics.netConfirmedCents + (input.direction === 'credit' ? input.amountCents : -input.amountCents);
        if (adjusted < 0 || adjusted + unreviewed > share.totalCents) {
          return error(reply, 409, 'Correction exceeds the balance after pending reports');
        }
      }

      const attribution = {
        report: 'participant_reported',
        confirm: 'recipient_confirmed',
        dispute: 'recipient_disputed',
        correct: 'recipient_correction',
      } as const;
      const eventType = { report: 'reported', confirm: 'confirmed', dispute: 'disputed', correct: 'corrected' } as const;
      const result = await insertSettlementEvent(client, {
        receiptId: expense.id,
        receiptVersion: revision.version,
        payerParticipantId: participantId,
        recipientUserId: revision.payerId,
        actorUserId: userId,
        eventType: eventType[input.action],
        attribution: attribution[input.action],
        direction: input.action === 'confirm' ? 'credit' : input.action === 'correct' ? input.direction : 'memo',
        amountCents: input.action === 'confirm' ? input.confirmedAmountCents : input.action === 'dispute' ? unreviewed : input.amountCents,
        method: 'method' in input ? input.method : null,
        reference: 'reference' in input ? input.reference : null,
        note: input.note,
        occurredAt: 'occurredAt' in input ? input.occurredAt : null,
        idempotencyKey,
        requestHash,
      });
      if (input.action === 'report') {
        await recordAnalyticsEvent(client, {
          eventName: 'receipt_reimbursement_reported', mode: 'none', groupId: expense.groupId, receiptId: expense.id,
          eventKey: `receipt_reimbursement_reported:none:${expense.id}:${result.id}`,
        });
      }
      reply.code(201);
      return { id: result.id, version: revision.version, bankVerified: false };
    }, 'member');
  });

  app.put('/api/receipt-expenses/:id/revision', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    return mutate(reply, params.data.id, actor(request), async (client, expense, groupArchived) => {
      if (expense.cancelledAt) return error(reply, 409, 'Receipt was cancelled');
      if (await isRecurringManagedReceipt(client, expense.id)) {
        return error(reply, 409, 'This expense is managed by a recurring agreement. Use the recurring expenses section instead.');
      }
      const edit = receiptEditSchema.safeParse(request.body);
      if (!edit.success) {
        reply.code(400).send({ error: 'Invalid receipt', issues: edit.error.issues });
        return;
      }
      const current = await client.query<{ version: number; participantIds: string[] }>(
        'SELECT version, "participantIds" FROM receipt_revision WHERE "expenseId" = $1 ORDER BY version DESC LIMIT 1', [expense.id],
      );
      const revision = current.rows[0];
      if (revision.version !== edit.data.expectedVersion) return error(reply, 409, 'Receipt version changed');
      if (groupArchived && (revision.participantIds.length !== edit.data.receipt.participantIds.length ||
          edit.data.receipt.participantIds.some(id => !revision.participantIds.includes(id)))) {
        return error(reply, 409, GROUP_ARCHIVED_ERROR);
      }
      if ((await readReceiptReimbursementEvents(client, expense.id, edit.data.expectedVersion)).length) {
        return error(reply, 409, 'Resolve reimbursement activity before correcting this receipt');
      }
      if (!await participantsAreMembers(client, expense.groupId, edit.data.receipt.participantIds)) {
        return error(reply, 400, 'Participants must be group members');
      }
      return { id: expense.id, revision: await saveRevision(client, expense.id, edit.data.expectedVersion + 1, expense.createdBy, edit.data.receipt) };
    });
  });

  app.post('/api/receipt-expenses/:id/claims', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const input = receiptClaimActionSchema.safeParse(request.body);
    if (!input.success) return error(reply, 400, 'Invalid receipt claim');
    const userId = actor(request);
    return mutate(reply, params.data.id, userId, async (client, expense) => {
      if (expense.cancelledAt) return error(reply, 409, 'Receipt was cancelled');
      if (await isRecurringManagedReceipt(client, expense.id)) {
        return error(reply, 409, 'This expense is managed by a recurring agreement. Use the recurring expenses section instead.');
      }
      const { rows: [current] } = await client.query<Revision>(
        'SELECT *, "purchasedOn"::text FROM receipt_revision WHERE "expenseId" = $1 ORDER BY version DESC LIMIT 1',
        [expense.id],
      );
      if (!current?.participantIds.includes(userId)) return error(reply, 403, 'Only receipt participants may edit claims');
      const action = input.data;
      const existing = current.claims.find(claim => claim.id === action.claimId);
      if (action.action === 'claim' && existing) {
        const identical = existing.ownerId === userId && existing.lineIndex === action.lineIndex &&
          existing.quantity === action.quantity && existing.invitedIds.length === action.shareWith.length &&
          action.shareWith.every(id => existing.invitedIds.includes(id)) &&
          new Set(action.shareWith).size === action.shareWith.length;
        return identical
          ? { id: expense.id, revision: withReconciliation(current) }
          : error(reply, 409, 'Claim ID already used');
      }
      if (action.expectedVersion !== current.version) return error(reply, 409, 'Receipt version changed');
      if ((await readReceiptReimbursementEvents(client, expense.id, current.version)).length) {
        return error(reply, 409, 'Claims cannot change after reimbursement activity begins');
      }


      let claims = current.claims;
      if (action.action === 'claim') {
        if (claims.length >= MAX_RECEIPT_CLAIMS) {
          return error(reply, 409, 'This receipt has reached its claim limit. Release a claim before adding another.');
        }
        if (new Set(action.shareWith).size !== action.shareWith.length ||
          action.shareWith.some(id => id === userId || !current.participantIds.includes(id)) ||
          (action.shareWith.length && !await participantsAreMembers(client, expense.groupId, action.shareWith))) {
          return error(reply, 400, 'Select distinct current participants to share this item');
        }
        const line = summarizeReceiptClaims(current, claims)[action.lineIndex];
        if (!line) return error(reply, 400, 'Receipt line does not exist');
        if (action.quantity > line.availableQuantity) return error(reply, 409, 'That quantity is no longer available');
        claims = [...claims, {
          id: action.claimId, lineIndex: action.lineIndex, quantity: action.quantity, ownerId: userId,
          extraCentUnits: Math.min(action.quantity, line.availableExtraCentUnits),
          invitedIds: action.shareWith, acceptedIds: [],
        }];
      } else {
        if (!existing) return error(reply, 404, 'Claim not found');
        if (action.action === 'unclaim') {
          if (existing.ownerId !== userId) return error(reply, 403, 'Only the owner may unclaim this item');
          claims = claims.filter(claim => claim.id !== existing.id);
        } else {
          if (!existing.invitedIds.includes(userId)) return error(reply, 403, 'You were not invited to share this item');
          if (action.action === 'decline') {
            claims = claims.filter(claim => claim.id !== existing.id);
          } else {
            if (existing.acceptedIds.includes(userId)) return { id: expense.id, revision: withReconciliation(current) };
            claims = claims.map(claim => claim.id === existing.id
              ? { ...claim, acceptedIds: [...claim.acceptedIds, userId] }
              : claim);
          }
        }
      }

      const revision = await saveRevision(client, expense.id, current.version + 1, userId, current, claims);
      const summary = summarizeReceiptClaims(revision, revision.claims);
      if (summary.every(line => line.claimedQuantity === revision.items[line.lineIndex].quantity)) {
        await recordAnalyticsEvent(client, {
          eventName: 'receipt_claims_completed', mode: 'none', groupId: expense.groupId, receiptId: expense.id,
          eventKey: `receipt_claims_completed:none:${expense.id}:v${revision.version}`,
        });
      }
      return { id: expense.id, revision };
    }, 'member');
  });

  app.post('/api/receipt-expenses/:id/cancel', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const input = z.strictObject({ expectedVersion: receiptEditSchema.shape.expectedVersion }).safeParse(request.body);
    if (!input.success) return error(reply, 400, 'Invalid cancellation');
    const userId = actor(request);
    return mutate(reply, params.data.id, userId, async (client, expense) => {
      if (await isRecurringManagedReceipt(client, expense.id)) {
        return error(reply, 409, 'This expense is managed by a recurring agreement. Use the recurring expenses section instead.');
      }
      const { rows: [current] } = await client.query<{ version: number; payerId: string }>(
        'SELECT version, "payerId" FROM receipt_revision WHERE "expenseId" = $1 ORDER BY version DESC LIMIT 1',
        [expense.id],
      );
      if (expense.createdBy !== userId && current.payerId !== userId) return error(reply, 403, 'Only the creator or payer may cancel');
      if (current.version !== input.data.expectedVersion) return error(reply, 409, 'Receipt version changed');
      if ((await readReceiptReimbursementEvents(client, expense.id, current.version)).length) {
        return error(reply, 409, 'A receipt with reimbursement history cannot be cancelled');
      }
      await client.query(
        'UPDATE receipt_expense SET "cancelledAt" = COALESCE("cancelledAt", clock_timestamp()) WHERE id = $1',
        [expense.id],
      );
      return { id: expense.id, version: current.version, cancelled: true };
    }, 'member');
  });

  app.put('/api/receipt-expenses/:id/attachment', {
    onRequest: authorize,
    bodyLimit: receiptImageBodyLimit,
  }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    return mutate(reply, params.data.id, actor(request), async (client, expense) => {
      const input = receiptImageInput.safeParse(request.body);
      if (!input.success) return error(reply, 400, 'Provide a redacted PNG attachment up to 1 MiB');
      const image = await sanitizeReceiptPng(Buffer.from(input.data.pngBase64, 'base64'));
      if (!image) return error(reply, 400, 'Invalid PNG attachment');
      await client.query(
        `INSERT INTO receipt_attachment ("expenseId", image, "expiresAt")
         VALUES ($1, $2, clock_timestamp() + interval '30 days')
         ON CONFLICT ("expenseId") DO UPDATE SET image = EXCLUDED.image, "expiresAt" = EXCLUDED."expiresAt"`,
        [expense.id, image],
      );
      return { attached: true };
    });
  });

  app.get('/api/receipt-expenses/:id/attachment', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const result = await pool.query<{ image: Buffer }>(
      `SELECT a.image FROM receipt_attachment a JOIN receipt_expense e ON e.id = a."expenseId"
       JOIN membership m ON m."groupId" = e."groupId"
       WHERE a."expenseId" = $1 AND m."userId" = $2 AND a."expiresAt" > clock_timestamp()`,
      [params.data.id, actor(request)],
    );
    if (!result.rows[0]) return error(reply, 404, 'Not found');
    return reply.header('content-disposition', 'attachment; filename="receipt.png"')
      .header('x-content-type-options', 'nosniff')
      .type('application/octet-stream').send(result.rows[0].image);
  });

  app.delete('/api/receipt-expenses/:id/attachment', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    return mutate(reply, params.data.id, actor(request), async (client, expense) => {
      await client.query('DELETE FROM receipt_attachment WHERE "expenseId" = $1', [expense.id]);
      return { attached: false };
    });
  });

  function purgeExpiredAttachments() {
    void pool.query('DELETE FROM receipt_attachment WHERE "expiresAt" <= clock_timestamp()')
      .catch(() => app.log.error('Expired receipt attachment cleanup failed'));
  }
  let cleanup: NodeJS.Timeout | undefined;
  app.addHook('onReady', async () => {
    purgeExpiredAttachments();
    cleanup = setInterval(purgeExpiredAttachments, 60 * 60 * 1000).unref();
  });
  app.addHook('onClose', async () => clearInterval(cleanup));
}
