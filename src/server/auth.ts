import { betterAuth } from 'better-auth';
import type { Pool } from 'pg';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../shared/groupInvites.js';

export function createAuth(pool: Pool, options: { baseURL: string; secret: string }) {
  return betterAuth({
    baseURL: options.baseURL,
    secret: options.secret,
    database: pool,
    emailAndPassword: { enabled: true, minPasswordLength: PASSWORD_MIN_LENGTH, maxPasswordLength: PASSWORD_MAX_LENGTH },
    session: { cookieCache: { enabled: false }, expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    rateLimit: { enabled: true, window: 60, max: 100 },
    advanced: { useSecureCookies: options.baseURL.startsWith('https:') },
  });
}
export type Auth = ReturnType<typeof createAuth>;
