import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { expect, it } from 'vitest';
import { allocate, MAX_CENTS } from '../shared/allocation.js';

it('backfills existing version splits without resolving unknown totals', async () => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const schema = `allocation_migration_${randomUUID().replaceAll('-', '')}`;
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET LOCAL search_path TO "${schema}"`);
    await client.query('CREATE TABLE "proposal_version" (id text PRIMARY KEY, "totalCents" integer); CREATE TABLE "proposal_participant" ("versionId" text, "userId" text)');
    const ids = ['a', '𐀀', '\uE000'];
    for (const [version, total] of [['odd', 100], ['zero', 0], ['limit', MAX_CENTS], ['unknown', null]] as const) {
      await client.query('INSERT INTO "proposal_version" VALUES ($1, $2)', [version, total]);
      await client.query('INSERT INTO "proposal_participant" SELECT $1, unnest($2::text[])', [version, ids]);
    }
    await client.query(await readFile(new URL('../../drizzle/0004_new_victor_mancha.sql', import.meta.url), 'utf8'));
    for (const [version, total] of [['odd', 100], ['zero', 0], ['limit', MAX_CENTS]] as const) {
      const actual = await client.query('SELECT "userId", "amountCents" FROM "proposal_participant" WHERE "versionId" = $1 ORDER BY "userId" COLLATE "C"', [version]);
      expect(actual.rows).toEqual(allocate(total, ids));
      expect((await client.query('SELECT "allocationMode" FROM "proposal_version" WHERE id = $1', [version])).rows[0].allocationMode).toBe('equal');
    }
    expect((await client.query('SELECT "amountCents" FROM "proposal_participant" WHERE "versionId" = $1', ['unknown'])).rows.map(row => row.amountCents)).toEqual([null, null, null]);
    expect((await client.query('SELECT "allocationMode" FROM "proposal_version" WHERE id = $1', ['unknown'])).rows[0].allocationMode).toBeNull();
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});
