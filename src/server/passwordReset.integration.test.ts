import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import {
  INVALID_RESET_LINK_MESSAGE,
  createPasswordResetLink,
  hashPasswordResetToken,
  registerPasswordReset,
} from './passwordReset.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for password reset integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const app = buildApp(
  createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' }),
  baseURL,
  pool,
);

async function signup(index: number) {
  const email = `reset-${randomUUID()}@example.test`;
  const password = 'old-correct-horse-battery';
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `198.51.100.${(index % 200) + 1}`,
    headers: { origin: baseURL },
    payload: { email, name: `Reset User ${index}`, password },
  });
  expect(response.statusCode).toBe(200);
  const id = response.json().user.id as string;
  const values = response.headers['set-cookie'];
  const cookies = Array.isArray(values) ? values : [String(values ?? '')];
  const cookie = cookies.find(value => value.includes('session_token='))?.split(';')[0];
  if (!cookie) throw new Error('Missing session cookie');
  return { id, email, password, cookie };
}

function tokenFromUrl(resetUrl: string): string {
  const token = new URL(resetUrl).searchParams.get('token');
  if (!token) throw new Error('Missing token in reset URL');
  return token;
}

describe('manual beta password reset flow', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('mints hashed tokens, resets password, rejects old password, and revokes active sessions', async () => {
    const user = await signup(1);
    const minted = await createPasswordResetLink(pool, `  ${user.email.toUpperCase()}  `, 'https://user:pass@app.example.test/subpath?foo=bar#hash');
    expect(minted.resetUrl.startsWith('https://app.example.test/reset-password?token=')).toBe(true);
    expect(minted.resetUrl).not.toContain('user:pass');
    expect(minted.resetUrl).not.toContain('subpath');
    expect(minted.resetUrl).not.toContain('foo=bar');
    const rawToken = tokenFromUrl(minted.resetUrl);
    expect(rawToken).toMatch(/^[a-f0-9]{64}$/);

    // Only SHA-256 hash is stored, never the raw token.
    const stored = await pool.query<{ tokenHash: string; usedAt: Date | null }>(
      'SELECT "tokenHash", "usedAt" FROM "password_reset_tokens" WHERE "userId" = $1',
      [user.id],
    );
    expect(stored.rowCount).toBe(1);
    expect(stored.rows[0].tokenHash).toBe(hashPasswordResetToken(rawToken));
    expect(stored.rows[0].tokenHash).not.toBe(rawToken);
    expect(stored.rows[0].usedAt).toBeNull();

    // Active session works before reset.
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: user.cookie } })).statusCode).toBe(200);

    const newPassword = 'brand-new-secure-password-123';
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '203.0.113.10',
      headers: { origin: baseURL },
      payload: { token: rawToken, newPassword },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.headers['cache-control']).toBe('no-store');
    expect(resetRes.headers['referrer-policy']).toBe('no-referrer');
    expect(resetRes.json()).toEqual({ ok: true });

    // Reusing the token fails with a generic 400.
    const reused = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '203.0.113.10',
      headers: { origin: baseURL },
      payload: { token: rawToken, newPassword: 'another-valid-password-456' },
    });
    expect(reused.statusCode).toBe(400);
    expect(reused.json()).toEqual({ error: INVALID_RESET_LINK_MESSAGE });

    // Existing session is revoked.
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: user.cookie } })).statusCode).toBe(401);

    // Old password fails; new password logs in.
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      remoteAddress: '203.0.113.11',
      headers: { origin: baseURL },
      payload: { email: user.email, password: user.password },
    });
    expect(oldLogin.statusCode).toBe(401);

    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      remoteAddress: '203.0.113.12',
      headers: { origin: baseURL },
      payload: { email: user.email, password: newPassword },
    });
    expect(newLogin.statusCode).toBe(200);
  });

  it('rejects expired tokens, invalidated prior tokens, unknown users, bad origin, and short passwords', async () => {
    const user = await signup(2);
    await expect(createPasswordResetLink(pool, 'nobody@example.test', baseURL)).rejects.toThrow(/No active user found/);

    // Second minted token invalidates the first unused token.
    const first = await createPasswordResetLink(pool, user.email, baseURL);
    const second = await createPasswordResetLink(pool, user.email, baseURL);
    const firstToken = tokenFromUrl(first.resetUrl);
    const secondToken = tokenFromUrl(second.resetUrl);

    const firstAttempt = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '203.0.113.20',
      headers: { origin: baseURL },
      payload: { token: firstToken, newPassword: 'valid-replacement-password-1' },
    });
    expect(firstAttempt.statusCode).toBe(400);
    expect(firstAttempt.json()).toEqual({ error: INVALID_RESET_LINK_MESSAGE });

    // Expire second token past clock_timestamp() and verify under a non-UTC session time zone.
    const tzClient = await pool.connect();
    try {
      await tzClient.query("SET TIME ZONE 'America/New_York'");
      await tzClient.query(
        `UPDATE "password_reset_tokens"
         SET "expiresAt" = clock_timestamp() - INTERVAL '5 seconds'
         WHERE "tokenHash" = $1`,
        [hashPasswordResetToken(secondToken)],
      );
      const checkExpired = await tzClient.query<{ expired: boolean }>(
        `SELECT ("expiresAt" <= clock_timestamp()) AS expired FROM "password_reset_tokens" WHERE "tokenHash" = $1`,
        [hashPasswordResetToken(secondToken)],
      );
      expect(checkExpired.rows[0].expired).toBe(true);
    } finally {
      await tzClient.query('RESET TIME ZONE').catch(() => {});
      tzClient.release();
    }
    const expired = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '203.0.113.21',
      headers: { origin: baseURL },
      payload: { token: secondToken, newPassword: 'valid-replacement-password-2' },
    });
    expect(expired.statusCode).toBe(400);
    expect(expired.json()).toEqual({ error: INVALID_RESET_LINK_MESSAGE });

    // Deleted users cannot mint reset links.
    const deletedUser = await signup(3);
    await pool.query('UPDATE "user" SET "deletedAt" = clock_timestamp() WHERE id = $1', [deletedUser.id]);
    await expect(createPasswordResetLink(pool, deletedUser.email, baseURL)).rejects.toThrow(/No active user found/);

    // Origin mismatch returns 403.
    const badOrigin = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '203.0.113.22',
      headers: { origin: 'https://evil.invalid' },
      payload: { token: secondToken, newPassword: 'valid-replacement-password-2' },
    });
    expect(badOrigin.statusCode).toBe(403);

    // Password validation enforces minimum length (12).
    const shortPassword = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '203.0.113.23',
      headers: { origin: baseURL },
      payload: { token: secondToken, newPassword: 'short' },
    });
    expect(shortPassword.statusCode).toBe(400);

    // Malformed token returns the same generic error (anti-enumeration).
    const malformed = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '203.0.113.24',
      headers: { origin: baseURL },
      payload: { token: 'not-a-hex-token', newPassword: 'valid-replacement-password-2' },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({ error: INVALID_RESET_LINK_MESSAGE });
  });

  it('allows only one concurrent redemption of the same reset token', async () => {
    const user = await signup(4);
    const minted = await createPasswordResetLink(pool, user.email, baseURL);
    const rawToken = tokenFromUrl(minted.resetUrl);
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/auth/reset-password', remoteAddress: '203.0.113.30', headers: { origin: baseURL }, payload: { token: rawToken, newPassword: 'concurrent-password-one-123' } }),
      app.inject({ method: 'POST', url: '/api/auth/reset-password', remoteAddress: '203.0.113.31', headers: { origin: baseURL }, payload: { token: rawToken, newPassword: 'concurrent-password-two-456' } }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
  });

  it('serializes concurrent mint and redemption without deadlocking', async () => {
    const user = await signup(5);
    const initial = await createPasswordResetLink(pool, user.email, baseURL);
    const oldToken = tokenFromUrl(initial.resetUrl);
    const [mintResult, resetRes] = await Promise.all([
      createPasswordResetLink(pool, user.email, baseURL),
      app.inject({ method: 'POST', url: '/api/auth/reset-password', remoteAddress: '203.0.113.40', headers: { origin: baseURL }, payload: { token: oldToken, newPassword: 'serialized-password-one-789' } }),
    ]);
    expect(mintResult.resetUrl).toContain('/reset-password?token=');
    // Whichever acquired the user lock first succeeds cleanly; no 500/40P01 deadlock.
    expect([200, 400]).toContain(resetRes.statusCode);
  });

  it('rate limits repeated reset-password requests per client IP', async () => {
    const Fastify = (await import('fastify')).default;
    const limitedApp = Fastify();
    registerPasswordReset(limitedApp, pool, baseURL, { rateLimitMax: 2, rateLimitWindowMs: 60_000 });
    await limitedApp.ready();
    try {
      const payload = { token: 'a'.repeat(64), newPassword: 'valid-replacement-password-3' };
      const ip = '198.51.100.250';
      expect((await limitedApp.inject({ method: 'POST', url: '/api/auth/reset-password', remoteAddress: ip, headers: { origin: baseURL }, payload })).statusCode).toBe(400);
      expect((await limitedApp.inject({ method: 'POST', url: '/api/auth/reset-password', remoteAddress: ip, headers: { origin: baseURL }, payload })).statusCode).toBe(400);
      const third = await limitedApp.inject({ method: 'POST', url: '/api/auth/reset-password', remoteAddress: ip, headers: { origin: baseURL }, payload });
      expect(third.statusCode).toBe(429);
    } finally {
      await limitedApp.close();
    }
  });
});
