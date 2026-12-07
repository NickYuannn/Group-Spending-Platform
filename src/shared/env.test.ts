import { describe, expect, it } from 'vitest';
import { authEnvSchema } from './env.js';

const valid = {
  DATABASE_URL: 'postgresql://local:local@localhost:5432/test',
  AUTH_SECRET: 'test-secret-123456789012345678901234567890',
  AUTH_BASE_URL: 'http://localhost:5173',
};

describe('authentication configuration', () => {
  it('requires a secret of at least 32 characters and a PostgreSQL URL', () => {
    expect(authEnvSchema.safeParse({ ...valid, AUTH_SECRET: 'short' }).success).toBe(false);
    expect(authEnvSchema.safeParse({ ...valid, DATABASE_URL: 'https://example.test' }).success).toBe(false);
    expect(authEnvSchema.safeParse(valid).success).toBe(true);
  });
  it('requires HTTPS in production', () => {
    expect(authEnvSchema.safeParse({ ...valid, NODE_ENV: 'production' }).success).toBe(false);
    expect(authEnvSchema.safeParse({ ...valid, NODE_ENV: 'production', AUTH_BASE_URL: 'https://example.test' }).success).toBe(true);
  });
});
