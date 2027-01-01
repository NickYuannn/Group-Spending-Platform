import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { idParamsSchema } from '../shared/contracts.js';
import type { Auth } from './auth.js';
import { getAuthenticatedGuest } from './guests.js';
import { getAuthenticatedGroupGuest } from './groupInvites.js';
import { receiptImageBodyLimit, receiptImageInput, sanitizeReceiptPng } from './receiptAttachment.js';

function sendImage(reply: FastifyReply, image?: Buffer) {
  if (!image) return reply.code(404).send({ error: 'Evidence not found' });
  return reply.header('content-disposition', 'attachment; filename="purchase-evidence.png"')
    .header('x-content-type-options', 'nosniff')
    .type('application/octet-stream').send(image);
}

export function registerPurchaseEvidence(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const origin = new URL(baseURL).origin;
  const path = '/api/proposals/:id/purchase-evidence';
  const guestPath = '/api/guest/proposal/purchase-evidence';

  async function authorize(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'private, no-store');
    if (request.method !== 'GET' && request.method !== 'HEAD' &&
        request.headers.origin && request.headers.origin !== origin) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }
  }

  async function registeredActor(request: FastifyRequest) {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  app.get(path, { onRequest: authorize }, async (request, reply) => {
    const userId = await registeredActor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return sendImage(reply);
    const result = await pool.query<{ image: Buffer }>(
      `SELECT a.image FROM purchase_attachment a JOIN purchase_record r ON r.id = a."purchaseRecordId"
       JOIN proposal p ON p.id = r."proposalId"
       JOIN proposal_version v ON v.id = r."versionId" AND v.version = p."currentVersion"
       JOIN membership m ON m."groupId" = p."groupId" AND m."userId" = $2
       JOIN proposal_participant pp ON pp."versionId" = v.id AND pp."userId" = $2
       WHERE p.id = $1 AND a."expiresAt" > clock_timestamp()`,
      [params.data.id, userId],
    );
    return sendImage(reply, result.rows[0]?.image);
  });

  app.get(guestPath, { onRequest: authorize }, async (request, reply) => {
    const guest = await getAuthenticatedGuest(pool, request);
    if (!guest) return reply.code(401).send({ error: 'Unauthorized' });
    if (guest.subjectType !== 'proposal') return sendImage(reply);
    const result = await pool.query<{ image: Buffer }>(
      `SELECT a.image FROM purchase_attachment a JOIN purchase_record r ON r.id = a."purchaseRecordId"
       JOIN proposal p ON p.id = r."proposalId"
       JOIN proposal_version v ON v.id = r."versionId" AND v.version = p."currentVersion"
       JOIN proposal_participant pp ON pp."versionId" = v.id AND pp."participantId" = $2
       JOIN transaction_participant tp ON tp.id = pp."participantId" AND tp.kind = 'guest' AND tp.status = 'active'
       JOIN guest_session gs ON gs.id = $3 AND gs."participantId" = tp.id
       WHERE p.id = $1 AND gs."revokedAt" IS NULL AND gs."expiresAt" > clock_timestamp()
         AND a."expiresAt" > clock_timestamp()`,
      [guest.subjectId, guest.participantId, guest.sessionId],
    );
    return sendImage(reply, result.rows[0]?.image);
  });

  app.get('/api/group-guest/proposals/:id/purchase-evidence', { onRequest: authorize }, async (request, reply) => {
    const guest = await getAuthenticatedGroupGuest(pool, request);
    if (guest?.status !== 'active' || !guest.username) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return sendImage(reply);
    const result = await pool.query<{ image: Buffer }>(
      `SELECT a.image FROM purchase_attachment a JOIN purchase_record r ON r.id = a."purchaseRecordId"
       JOIN proposal p ON p.id = r."proposalId"
       JOIN proposal_version v ON v.id = r."versionId" AND v.version = p."currentVersion"
       JOIN proposal_participant pp ON pp."versionId" = v.id
       JOIN transaction_participant tp ON tp.id = pp."participantId" AND tp."subjectId" = p.id
         AND tp."subjectType" = 'proposal' AND tp.status = 'active'
       JOIN group_guest_member gm ON gm.id = tp."groupGuestMemberId" AND gm."groupId" = p."groupId"
       WHERE p.id = $1 AND gm.id = $2 AND gm."sessionTokenHash" = $3 AND gm.status = 'active'
         AND gm."sessionRevokedAt" IS NULL AND gm."sessionExpiresAt" > clock_timestamp()
         AND a."expiresAt" > clock_timestamp()`,
      [params.data.id, guest.id, guest.sessionTokenHash],
    );
    return sendImage(reply, result.rows[0]?.image);
  });

  app.route({
    url: path,
    method: ['PUT', 'DELETE'],
    bodyLimit: receiptImageBodyLimit,
    onRequest: authorize,
    async handler(request, reply) {
      const userId = await registeredActor(request);
      if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
      const params = idParamsSchema.safeParse(request.params);
      if (!params.success) return reply.code(404).send({ error: 'Not found' });

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const locked = await client.query(
          `SELECT p.id FROM proposal p JOIN membership m ON m."groupId" = p."groupId"
           WHERE p.id = $1 AND m."userId" = $2 FOR UPDATE OF p FOR SHARE OF m`,
          [params.data.id, userId],
        );
        if (!locked.rowCount) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'Not found' });
        }
        const purchase = await client.query<{ id: string; buyerId: string }>(
          `SELECT r.id, r."buyerId" FROM purchase_record r JOIN proposal p ON p.id = r."proposalId"
           JOIN proposal_version v ON v.id = r."versionId" AND v.version = p."currentVersion"
           JOIN proposal_participant pp ON pp."versionId" = v.id AND pp."userId" = $2
           WHERE p.id = $1 AND r.mode = 'pilot'`,
          [params.data.id, userId],
        );
        const record = purchase.rows[0];
        if (!record) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'Not found' });
        }
        if (record.buyerId !== userId) {
          await client.query('ROLLBACK');
          return reply.code(403).send({ error: 'Only the designated buyer can modify purchase evidence' });
        }
        if (request.method === 'DELETE') {
          await client.query('DELETE FROM purchase_attachment WHERE "purchaseRecordId" = $1', [record.id]);
          await client.query('COMMIT');
          return { attached: false };
        }
        const input = receiptImageInput.safeParse(request.body);
        const image = input.success ? await sanitizeReceiptPng(Buffer.from(input.data.pngBase64, 'base64')) : null;
        if (!image) {
          await client.query('ROLLBACK');
          return reply.code(400).send({ error: 'Provide a valid redacted PNG attachment up to 1 MiB' });
        }
        await client.query(
          `INSERT INTO purchase_attachment ("purchaseRecordId", image, "expiresAt")
           VALUES ($1, $2, clock_timestamp() + interval '30 days')
           ON CONFLICT ("purchaseRecordId") DO UPDATE SET image = EXCLUDED.image, "expiresAt" = EXCLUDED."expiresAt"`,
          [record.id, image],
        );
        await client.query('COMMIT');
        return { attached: true };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  });

  function purgeExpiredEvidence() {
    void pool.query('DELETE FROM purchase_attachment WHERE "expiresAt" <= clock_timestamp()')
      .catch(() => app.log.error('Expired purchase evidence cleanup failed'));
  }
  let cleanup: NodeJS.Timeout | undefined;
  app.addHook('onReady', async () => {
    purgeExpiredEvidence();
    cleanup = setInterval(purgeExpiredEvidence, 60 * 60 * 1000).unref();
  });
  app.addHook('onClose', async () => clearInterval(cleanup));
}
