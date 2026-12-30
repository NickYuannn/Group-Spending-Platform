import 'dotenv/config';
import pg from 'pg';
import { authEnvSchema } from '../src/shared/env.js';
import { generateDueRecurringInstances } from '../src/server/recurringGeneration.js';

const { DATABASE_URL } = authEnvSchema.parse(process.env);
const pool = new pg.Pool({ connectionString: DATABASE_URL });

try {
  const result = await generateDueRecurringInstances(pool);
  console.log(JSON.stringify(result));
} finally {
  await pool.end();
}
