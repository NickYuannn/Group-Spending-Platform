import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { databaseEnvSchema } from '../shared/env.js';
import { loadAffiliatePrograms, readAffiliateSummary, recordConfirmedAffiliateCommission } from './affiliate.js';

const [, , command, filename] = process.argv;
if ((command !== 'summary' || filename) && (command !== 'record' || !filename)) {
  throw new Error('Usage: tsx src/server/affiliateOperator.ts summary | record <statement-entry.json>');
}

const pool = new pg.Pool({ connectionString: databaseEnvSchema.parse(process.env).DATABASE_URL });
try {
  if (command === 'summary') {
    console.log(JSON.stringify(await readAffiliateSummary(pool), null, 2));
  } else {
    const programs = await loadAffiliatePrograms(process.env.AFFILIATE_PROGRAMS_PATH);
    const entry: unknown = JSON.parse(await readFile(filename, 'utf8'));
    console.log(JSON.stringify(await recordConfirmedAffiliateCommission(pool, programs, entry)));
  }
} finally {
  await pool.end();
}
