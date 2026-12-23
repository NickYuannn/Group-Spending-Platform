import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { expect, it } from 'vitest';

it('migrates legacy auth dates without retaining ambiguous credentials', async () => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for migration integration tests');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const schema = `auth_migration_${randomUUID().replaceAll('-', '')}`;
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET LOCAL search_path TO "${schema}"`);
    await client.query("SET LOCAL TIME ZONE 'Pacific/Honolulu'");
    const initial = await readFile(new URL('../../drizzle/0000_harsh_roughhouse.sql', import.meta.url), 'utf8');
    await client.query(initial.replaceAll('"public"', `"${schema}"`));
    await client.query(`INSERT INTO "user" (id, name, email, "createdAt", "updatedAt")
      VALUES ('legacy-user', 'Legacy', 'legacy@example.test', '2026-01-02 03:04:05', '2026-01-02 03:04:05')`);
    await client.query(`INSERT INTO "account" (id, "accountId", "providerId", "userId", password, "accessToken", "refreshToken", "idToken", "accessTokenExpiresAt", "refreshTokenExpiresAt")
      VALUES ('legacy-account', 'legacy-user', 'credential', 'legacy-user', 'preserved-password-hash', 'old-access', 'old-refresh', 'old-id', '2099-01-01', '2099-01-01')`);
    await client.query(`INSERT INTO "session" (id, "expiresAt", token, "userId") VALUES ('legacy-session', '2099-01-01', 'old-session', 'legacy-user')`);
    await client.query(`INSERT INTO "verification" (id, identifier, value, "expiresAt") VALUES ('legacy-verification', 'legacy', 'old-verification', '2099-01-01')`);
    const migration = await readFile(new URL('../../drizzle/0003_auth_timestamp_instants.sql', import.meta.url), 'utf8');
    await client.query(migration);
    expect((await client.query('SELECT * FROM "session"')).rowCount).toBe(0);
    expect((await client.query('SELECT * FROM "verification"')).rowCount).toBe(0);
    expect((await client.query('SELECT password, "accessToken", "refreshToken", "idToken", "accessTokenExpiresAt", "refreshTokenExpiresAt" FROM "account"')).rows[0]).toEqual({
      password: 'preserved-password-hash', accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null,
    });
    expect((await client.query('SELECT "createdAt" FROM "user"')).rows[0].createdAt.toISOString()).toBe('2026-01-02T03:04:05.000Z');
    const dates = await client.query(`SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND column_name IN ('createdAt', 'updatedAt', 'expiresAt', 'accessTokenExpiresAt', 'refreshTokenExpiresAt')`, [schema]);
    expect(dates.rows).toHaveLength(12);
    expect(dates.rows.every(row => row.data_type === 'timestamp with time zone')).toBe(true);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}, 30_000);

