import { describe, expect, it } from 'vitest';
import { authEnvSchema, serverEnvSchema } from './env.js';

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

describe('server sandbox configuration', () => {
  it('defaults ENABLE_SANDBOX to false and accepts explicit true/false strings only', () => {
    expect(serverEnvSchema.parse({}).ENABLE_SANDBOX).toBe(false);
    expect(serverEnvSchema.parse({ ENABLE_SANDBOX: 'false' }).ENABLE_SANDBOX).toBe(false);
    expect(serverEnvSchema.parse({ ENABLE_SANDBOX: 'true' }).ENABLE_SANDBOX).toBe(true);
    expect(serverEnvSchema.safeParse({ ENABLE_SANDBOX: 'yes' }).success).toBe(false);
  });
});
