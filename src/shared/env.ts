import { z } from 'zod';
export const databaseEnvSchema = z.object({ DATABASE_URL: z.string().refine(value => { try { return ['postgres:', 'postgresql:'].includes(new URL(value).protocol); } catch { return false; } }, 'Expected a PostgreSQL URL') });
export const serverEnvSchema = z.object({
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  ENABLE_SANDBOX: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  TRUST_PROXY_ADDRESSES: z.string().default('')
    .transform(value => value.trim() ? value.split(',').map(address => address.trim()) : [])
    .pipe(z.array(z.union([z.ipv4(), z.ipv6()]))),
});
export const authEnvSchema = databaseEnvSchema.extend({
  AUTH_SECRET: z.string().min(32),
  AUTH_BASE_URL: z.url().refine(value => ['http:', 'https:'].includes(new URL(value).protocol), 'Expected an HTTP(S) URL'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
}).superRefine((value, ctx) => {
  if (value.NODE_ENV === 'production' && new URL(value.AUTH_BASE_URL).protocol !== 'https:') {
    ctx.addIssue({ code: 'custom', path: ['AUTH_BASE_URL'], message: 'Production authentication requires HTTPS' });
  }
});
