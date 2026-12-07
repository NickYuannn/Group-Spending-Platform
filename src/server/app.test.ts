import { describe, expect, it } from 'vitest';
import { healthResponseSchema } from '../shared/contracts.js';
import { buildApp } from './app.js';
describe('health', () => {
  it('returns the shared health contract', async () => {
    const app = buildApp();
    try {
      const response = await app.inject({ method: 'GET', url: '/api/health' });
      expect(response.statusCode).toBe(200);
      expect(healthResponseSchema.parse(response.json())).toEqual({ status: 'ok' });
    } finally { await app.close(); }
  });
});
