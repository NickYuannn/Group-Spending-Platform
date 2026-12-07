import { z } from 'zod';
export const databaseEnvSchema = z.object({ DATABASE_URL: z.string().refine(value => { try { return ['postgres:', 'postgresql:'].includes(new URL(value).protocol); } catch { return false; } }, 'Expected a PostgreSQL URL') });
export const serverEnvSchema = z.object({ HOST: z.string().min(1).default('127.0.0.1'), PORT: z.coerce.number().int().min(1).max(65535).default(3000) });
