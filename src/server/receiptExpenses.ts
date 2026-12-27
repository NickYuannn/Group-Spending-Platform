import { calculateReceiptSplit, receiptSplitOverridesSchema } from '../shared/receiptSplits.js';
import { MAX_RECEIPT_CLAIMS, receiptClaimActionSchema, summarizeReceiptClaims, type ReceiptClaim } from '../shared/receiptClaims.js';
import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { idParamsSchema } from '../shared/contracts.js';
import { receiptDraftSchema, receiptEditSchema, reconcileReceipt, type ReceiptDraft } from '../shared/receiptExpenses.js';
import type { Auth } from './auth.js';
import { receiptImageLimit, sanitizeReceiptPng } from './receiptAttachment.js';

const attachmentInput = z.strictObject({
  redacted: z.literal(true),
  pngBase64: z.base64().min(1).max(4 * Math.ceil(receiptImageLimit / 3)),
});
const versionParams = idParamsSchema.extend({ version: z.coerce.number().int().min(1).max(2_147_483_647) });

type Revision = ReceiptDraft & { expenseId: string; version: number; createdBy: string; createdAt: Date; claims: ReceiptClaim[] };
type Expense = { id: string; groupId: string; createdBy: string };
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

export function registerReceiptExpenses(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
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
    action: (client: PoolClient, expense: Expense) => Promise<unknown>,
    access: 'creator' | 'member' = 'creator',
  ) {
    return transaction(pool, async client => {
      const locked = await client.query<Expense>(
        `SELECT e.* FROM receipt_expense e JOIN membership m ON m."groupId" = e."groupId"
         WHERE e.id = $1 AND m."userId" = $2 FOR UPDATE OF e`, [id, userId],
      );
      const expense = locked.rows[0];
      if (!expense || !await isMember(client, expense.groupId, userId)) {
        return error(reply, 404, 'Not found');
      }
      if (access === 'creator' && expense.createdBy !== userId) return error(reply, 403, 'Only the receipt creator may edit it');
      return action(client, expense);
    });
  }

  app.get('/api/groups/:id/receipt-expenses', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const result = await pool.query<{ expenses: unknown[] }>(
      `SELECT COALESCE((
         SELECT json_agg(recent ORDER BY recent."createdAt" DESC, recent.id DESC) FROM (
           SELECT e.id, e."createdAt", r.version, r.merchant, r."purchasedOn", r.currency, r."totalCents"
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

  app.post('/api/groups/:id/receipt-expenses', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const draft = receiptDraftSchema.safeParse(request.body);
    const userId = actor(request);
    const groupId = params.data.id;
    const result = await transaction(pool, async client => {
      if (!await isMember(client, groupId, userId)) return error(reply, 404, 'Not found');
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
      return { id, revision };
    });
    return reply.sent ? result : reply.code(201).send(result);
  });

  async function readRevision(request: FastifyRequest, reply: FastifyReply) {
    const params = versionParams.partial({ version: true }).safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    const result = await pool.query<Revision & { groupId: string; hasAttachment: boolean }>(
      `SELECT r.*, r."purchasedOn"::text, e."groupId", EXISTS (
         SELECT 1 FROM receipt_attachment a WHERE a."expenseId" = e.id AND a."expiresAt" > clock_timestamp()
       ) AS "hasAttachment"
       FROM receipt_expense e JOIN membership m ON m."groupId" = e."groupId"
       JOIN receipt_revision r ON r."expenseId" = e.id
       WHERE e.id = $1 AND m."userId" = $2 AND ($3::integer IS NULL OR r.version = $3)
       ORDER BY r.version DESC LIMIT 1`,
      [params.data.id, actor(request), params.data.version ?? null],
    );
    if (!result.rows[0]) return error(reply, 404, 'Not found');
    const { groupId, hasAttachment, ...revision } = result.rows[0];
    return { id: params.data.id, groupId, hasAttachment, revision: withReconciliation(revision) };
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
    const { rows: [revision] } = await pool.query<Revision>(
      `SELECT r.*, r."purchasedOn"::text
       FROM receipt_expense e
       JOIN membership m ON m."groupId" = e."groupId" AND m."userId" = $2
       JOIN receipt_revision r ON r."expenseId" = e.id
       WHERE e.id = $1 ORDER BY r.version DESC LIMIT 1`,
      [params.data.id, userId],
    );
    if (!revision) return error(reply, 404, 'Not found');
    if (!revision.participantIds.includes(userId)) return error(reply, 403, 'Only receipt participants may preview a split');
    if (revision.version !== input.data.expectedVersion) return error(reply, 409, 'Receipt version changed');
    return {
      id: params.data.id,
      version: revision.version,
      split: calculateReceiptSplit(revision, revision.claims, input.data.overrides),
    };
  });

  app.put('/api/receipt-expenses/:id/revision', { onRequest: authorize }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    return mutate(reply, params.data.id, actor(request), async (client, expense) => {
      const edit = receiptEditSchema.safeParse(request.body);
      if (!edit.success) {
        reply.code(400).send({ error: 'Invalid receipt', issues: edit.error.issues });
        return;
      }
      const current = await client.query<{ version: number }>(
        'SELECT version FROM receipt_revision WHERE "expenseId" = $1 ORDER BY version DESC LIMIT 1', [expense.id],
      );
      if (current.rows[0].version !== edit.data.expectedVersion) return error(reply, 409, 'Receipt version changed');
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

      return {
        id: expense.id,
        revision: await saveRevision(client, expense.id, current.version + 1, userId, current, claims),
      };
    }, 'member');
  });

  app.put('/api/receipt-expenses/:id/attachment', {
    onRequest: authorize,
    bodyLimit: 4 * Math.ceil(receiptImageLimit / 3) + 128,
  }, async (request, reply) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return error(reply, 404, 'Not found');
    return mutate(reply, params.data.id, actor(request), async (client, expense) => {
      const input = attachmentInput.safeParse(request.body);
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
