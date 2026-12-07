import { betterAuth } from 'better-auth';
import type { Pool } from 'pg';

export function createAuth(pool: Pool, options: { baseURL: string; secret: string }) {
  return betterAuth({
    baseURL: options.baseURL,
    secret: options.secret,
    database: pool,
    emailAndPassword: { enabled: true, minPasswordLength: 12 },
    session: { cookieCache: { enabled: false }, expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    rateLimit: { enabled: true, window: 60, max: 100 },
    advanced: { useSecureCookies: options.baseURL.startsWith('https:') },
  });
}
export type Auth = ReturnType<typeof createAuth>;
