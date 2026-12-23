import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for authentication integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const baseURL = 'http://localhost:5173';
const auth = createAuth(pool, { baseURL, secret: 'test-only-secret-123456789012345678901234567890' });
const app = buildApp(auth, baseURL);
const email = `test-${randomUUID()}@example.test`;
const password = 'correct-horse-battery-staple';
let userId = '';

function sessionCookie(headers: Record<string, string | string[] | number | undefined>) {
  const value = headers['set-cookie'];
  const cookies = Array.isArray(value) ? value : [String(value ?? '')];
  const cookie = cookies.find(item => item.includes('session_token='));
  if (!cookie) throw new Error('Missing session cookie');
  expect(cookie.toLowerCase()).toContain('httponly');
  return cookie.split(';')[0];
}

describe('authentication against PostgreSQL', () => {
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => {
    if (userId) await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
    await app.close();
    await pool.end();
  });
  it('signs up, rejects invalid credentials and origins, signs in, signs out and rejects expired sessions', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/me' })).statusCode).toBe(401);
    const signup = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers: { origin: baseURL }, payload: { email, password, name: 'Test User' } });
    expect(signup.statusCode).toBe(200);
    userId = signup.json().user.id;
    const cookie = sessionCookie(signup.headers);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json()).toMatchObject({ id: userId, email });
    expect((await app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: { origin: 'https://attacker.invalid', cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: { origin: baseURL, cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: baseURL }, payload: { email, password: 'wrong-password-value' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: 'https://attacker.invalid' }, payload: { email, password } })).statusCode).toBe(403);
    const beforeSignin = Date.now();
    const signin = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: baseURL }, payload: { email, password } });
    expect(signin.statusCode).toBe(200);
    const newCookie = sessionCookie(signin.headers);
    const expires = await pool.query('SELECT EXTRACT(EPOCH FROM "expiresAt") * 1000 AS milliseconds FROM "session" WHERE "userId" = $1', [userId]);
    const expiresAt = Number(expires.rows[0].milliseconds);
    const lifetime = 7 * 24 * 60 * 60 * 1000;
    expect(expiresAt).toBeGreaterThanOrEqual(beforeSignin + lifetime - 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + lifetime);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: newCookie } })).statusCode).toBe(200);
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      // A database session can use a different zone than the API process.
      await connection.query("SET LOCAL TIME ZONE 'Pacific/Kiritimati'");
      await connection.query('UPDATE "session" SET "expiresAt" = NOW() - INTERVAL \'1 minute\' WHERE "userId" = $1', [userId]);
      await connection.query('COMMIT');
    } finally {
      await connection.query('ROLLBACK');
      connection.release();
    }
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: newCookie } })).statusCode).toBe(401);
  });
  it('rate limits repeated sign-in attempts', async () => {
    const statuses = [];
    for (let i = 0; i < 5; i++) {
      const result = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', remoteAddress: '192.0.2.40', headers: { origin: baseURL }, payload: { email: 'unknown@example.test', password } });
      statuses.push(result.statusCode);
    }
    expect(statuses).toContain(429);
  });
});
