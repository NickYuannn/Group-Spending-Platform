import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../shared/groupInvites.js';

export const PASSWORD_RESET_TTL_MINUTES = 15;
export const PASSWORD_RESET_TOKEN_REGEX = /^[a-f0-9]{64}$/;
export const INVALID_RESET_LINK_MESSAGE = 'Invalid or expired reset link.';
const DEFAULT_RATE_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_RATE_MAX = 10;
const MAX_RATE_LIMIT_BUCKETS = 10_000;

export function hashPasswordResetToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

const passwordResetBodySchema = z.object({
  token: z.string(),
  newPassword: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
}).strict();

export type PasswordResetOptions = {
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
};

export async function createPasswordResetLink(
  pool: Pool,
  email: string,
  appUrl: string,
): Promise<{ userId: string; email: string; resetUrl: string; expiresAt: string }> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail || !normalizedEmail.includes('@')) {
    throw new Error('Provide a valid email address.');
  }
  const parsedUrl = new URL(appUrl);
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new Error('APP_URL must use http or https.');
  }
  const origin = parsedUrl.origin;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query<{ id: string; email: string }>(
      `SELECT u.id, u.email
       FROM "user" u
       WHERE LOWER(u.email) = $1
         AND u."deletedAt" IS NULL
       FOR UPDATE`,
      [normalizedEmail],
    );
    if (found.rowCount !== 1) {
      await client.query('ROLLBACK');
      throw new Error(`No active user found for email: ${normalizedEmail}`);
    }
    const target = found.rows[0];
    const credAccount = await client.query(
      `SELECT id FROM "account" WHERE "userId" = $1 AND "providerId" = 'credential' AND password IS NOT NULL LIMIT 1`,
      [target.id],
    );
    if (credAccount.rowCount !== 1) {
      await client.query('ROLLBACK');
      throw new Error(`User has no password account to reset: ${normalizedEmail}`);
    }

    await client.query(
      `UPDATE "password_reset_tokens"
       SET "usedAt" = clock_timestamp()
       WHERE "userId" = $1 AND "usedAt" IS NULL`,
      [target.id],
    );

    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = hashPasswordResetToken(rawToken);
    const inserted = await client.query<{ expiresAt: Date | string }>(
      `INSERT INTO "password_reset_tokens" (id, "userId", "tokenHash", "expiresAt", "createdAt")
       VALUES ($1, $2, $3, clock_timestamp() + ($4::int * INTERVAL '1 minute'), clock_timestamp())
       RETURNING "expiresAt"`,
      [randomUUID(), target.id, tokenHash, PASSWORD_RESET_TTL_MINUTES],
    );
    await client.query('COMMIT');
    const expiresAt = inserted.rows[0].expiresAt;
    return {
      userId: target.id,
      email: target.email,
      resetUrl: `${origin}/reset-password?token=${rawToken}`,
      expiresAt: expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt).toISOString(),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function registerPasswordReset(
  app: FastifyInstance,
  pool: Pool,
  baseURL: string,
  options: PasswordResetOptions = {},
) {
  const allowedOrigin = new URL(baseURL).origin;
  const rateLimitMax = options.rateLimitMax ?? DEFAULT_RATE_MAX;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const attemptsByIp = new Map<string, number[]>();

  function allowAttempt(ip: string): boolean {
    const now = Date.now();
    for (const [key, timestamps] of attemptsByIp) {
      const alive = timestamps.filter(time => now - time < rateLimitWindowMs);
      if (alive.length === 0) attemptsByIp.delete(key);
      else attemptsByIp.set(key, alive);
    }
    const recent = attemptsByIp.get(ip) ?? [];
    if (recent.length >= rateLimitMax) return false;
    if (!attemptsByIp.has(ip) && attemptsByIp.size >= MAX_RATE_LIMIT_BUCKETS) {
      const oldestKey = attemptsByIp.keys().next().value;
      if (oldestKey !== undefined) attemptsByIp.delete(oldestKey);
    }
    recent.push(now);
    attemptsByIp.set(ip, recent);
    return true;
  }

  app.post('/api/auth/reset-password', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('referrer-policy', 'no-referrer');
    if (request.headers.origin && request.headers.origin !== allowedOrigin) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }
    if (!allowAttempt(request.ip)) {
      return reply.code(429).send({ error: 'Too many password reset attempts. Please try again later.' });
    }

    const body = passwordResetBodySchema.safeParse(request.body);
    if (!body.success) {
      const passwordIssue = body.error.issues.some(issue => issue.path[0] === 'newPassword');
      return reply.code(400).send({
        error: passwordIssue
          ? `Password must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters.`
          : INVALID_RESET_LINK_MESSAGE,
      });
    }

    const rawToken = body.data.token.trim();
    if (!PASSWORD_RESET_TOKEN_REGEX.test(rawToken)) {
      return reply.code(400).send({ error: INVALID_RESET_LINK_MESSAGE });
    }

    const tokenHash = hashPasswordResetToken(rawToken);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Discover userId without locking password_reset_tokens so we always lock
      // "user" before "password_reset_tokens" (matches createPasswordResetLink order).
      const lookup = await client.query<{ userId: string }>(
        `SELECT "userId"
         FROM "password_reset_tokens"
         WHERE "tokenHash" = $1
           AND "usedAt" IS NULL
           AND "expiresAt" > clock_timestamp()`,
        [tokenHash],
      );
      if (lookup.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: INVALID_RESET_LINK_MESSAGE });
      }
      const userId = lookup.rows[0].userId;

      const activeUser = await client.query(
        'SELECT id FROM "user" WHERE id = $1 AND "deletedAt" IS NULL FOR UPDATE',
        [userId],
      );
      if (activeUser.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: INVALID_RESET_LINK_MESSAGE });
      }

      // Re-check expiry against fresh clock_timestamp() after acquiring the user lock.
      const consumed = await client.query<{ userId: string }>(
        `UPDATE "password_reset_tokens"
         SET "usedAt" = clock_timestamp()
         WHERE "tokenHash" = $1
           AND "userId" = $2
           AND "usedAt" IS NULL
           AND "expiresAt" > clock_timestamp()
         RETURNING "userId"`,
        [tokenHash, userId],
      );
      if (consumed.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: INVALID_RESET_LINK_MESSAGE });
      }

      const passwordHash = await hashPassword(body.data.newPassword);
      const updated = await client.query(
        `UPDATE "account"
         SET password = $2, "updatedAt" = clock_timestamp()
         WHERE "userId" = $1 AND "providerId" = 'credential' AND password IS NOT NULL`,
        [userId, passwordHash],
      );
      if (updated.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: INVALID_RESET_LINK_MESSAGE });
      }

      await client.query('DELETE FROM "session" WHERE "userId" = $1', [userId]);
      await client.query(
        `UPDATE "password_reset_tokens"
         SET "usedAt" = clock_timestamp()
         WHERE "userId" = $1 AND "usedAt" IS NULL`,
        [userId],
      );
      await client.query('COMMIT');
      return reply.code(200).send({ ok: true });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  });
}
