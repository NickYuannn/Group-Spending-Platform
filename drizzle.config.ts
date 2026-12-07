import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';
import { databaseEnvSchema } from './src/shared/env.js';
export default defineConfig({ schema: './src/server/db/schema.ts', out: './drizzle', dialect: 'postgresql', dbCredentials: { url: databaseEnvSchema.parse(process.env).DATABASE_URL } });
