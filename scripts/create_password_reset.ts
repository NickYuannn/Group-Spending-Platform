import 'dotenv/config';
import pg from 'pg';
import { databaseEnvSchema } from '../src/shared/env.js';
import { createPasswordResetLink } from '../src/server/passwordReset.js';

async function main() {
  const email = process.argv[2];
  if (!email) {
    console.error('Usage: npx tsx scripts/create_password_reset.ts <user-email>');
    process.exitCode = 1;
    return;
  }

  const { DATABASE_URL } = databaseEnvSchema.parse(process.env);
  const appUrl = (process.env.APP_URL || process.env.AUTH_BASE_URL || 'http://localhost:5173').trim();
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  try {
    const result = await createPasswordResetLink(pool, email, appUrl);
    console.log(result.resetUrl);
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Failed to create password reset link.');
  process.exitCode = 1;
});
