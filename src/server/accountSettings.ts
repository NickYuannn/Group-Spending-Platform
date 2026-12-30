import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { updateProfileSchema } from '../shared/contracts.js';
import type { Auth } from './auth.js';

export function registerAccountSettings(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const allowedOrigin = new URL(baseURL).origin;

  async function actor(request: FastifyRequest) {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/account/profile')) {
      reply.header('cache-control', 'no-store');
      if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin && request.headers.origin !== allowedOrigin) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
  });

  app.patch('/api/account/profile', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const parsed = updateProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid profile details' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query<{ id: string; name: string; email: string }>(
        `UPDATE "user"
         SET name = $2, "updatedAt" = clock_timestamp()
         WHERE id = $1
         RETURNING id, name, email`,
        [userId, parsed.data.name],
      );
      if (updated.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      // Keep registered participant snapshots aligned with the user's current display name.
      // Guest and converted guest display names remain untouched.
      await client.query(
        `UPDATE "transaction_participant"
         SET "displayName" = $2
         WHERE kind = 'registered' AND "userId" = $1`,
        [userId, parsed.data.name],
      );
      await client.query('COMMIT');
      return { user: updated.rows[0] };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}
