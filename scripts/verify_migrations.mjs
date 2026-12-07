// Exercise generation and migration against a disposable fixture on PostgreSQL.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ESLint } from 'eslint';
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required for the PostgreSQL migration check');
const id = randomBytes(8).toString('hex');
const table = `migration_probe_${id}`;
const journal = `migration_journal_${id}`;
// Keep fixtures under the ignored dependency directory, so concurrent lint and
// builds do not scan transient files while module resolution still finds Drizzle.
const dir = await mkdtemp(resolve('node_modules/.migration-check-'));
const client = new pg.Client({ connectionString: url });
const cli = resolve('node_modules/drizzle-kit/bin.cjs');
let connected = false;
try {
  await writeFile(join(dir, 'schema.ts'), `import { pgTable, serial, text } from 'drizzle-orm/pg-core';\nexport const probe = pgTable('${table}', { id: serial('id').primaryKey(), value: text('value').notNull() });\n`);
  if (!await new ESLint().isPathIgnored(join(dir, 'schema.ts'))) throw new Error('Migration fixture must be ignored by lint');
  const schemaPath = join(dir, 'schema.ts').replaceAll('\\', '/');
  await writeFile(join(dir, 'config.cjs'), `module.exports = { dialect: 'postgresql', schema: ${JSON.stringify(schemaPath)}, out: ${JSON.stringify(join(dir, 'out'))}, dbCredentials: { url: process.env.DATABASE_URL }, migrations: { schema: ${JSON.stringify(journal)} } };\n`);
  for (const command of ['generate', 'migrate', 'migrate']) {
    const result = spawnSync(process.execPath, [cli, command, '--config', join(dir, 'config.cjs')], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`drizzle-kit ${command} failed:\n${result.stdout}\n${result.stderr}`);
  }
  await client.connect();
  connected = true;
  await client.query(`INSERT INTO "${table}" (value) VALUES ($1)`, ['migration check']);
  const rows = await client.query(`SELECT value FROM "${table}"`);
  if (rows.rows.length !== 1 || rows.rows[0].value !== 'migration check') throw new Error('Fixture table did not behave as expected');
  const migrations = await client.query(`SELECT count(*)::int AS count FROM "${journal}"."__drizzle_migrations"`);
  if (migrations.rows[0].count !== 1) throw new Error('Migration was not applied exactly once');
  console.log('PostgreSQL fixture migration generated, applied, and reapplied successfully.');
} finally {
  try {
    if (!connected) { await client.connect(); connected = true; }
    await client.query(`DROP TABLE IF EXISTS "${table}"`);
    await client.query(`DROP SCHEMA IF EXISTS "${journal}" CASCADE`);
  } finally {
    if (connected) await client.end();
    await rm(dir, { recursive: true, force: true });
  }
}
