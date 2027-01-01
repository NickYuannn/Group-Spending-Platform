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

it('uses forwarded IP addresses only from configured proxy peers', async () => {
  const app = buildApp(undefined, undefined, undefined, undefined, undefined, undefined, undefined, ['127.0.0.1']);
  app.get('/client-ip', request => ({ ip: request.ip }));
  try {
    const headers = { 'x-forwarded-for': '198.51.100.10, 203.0.113.50' };
    const viaProxy = await app.inject({ url: '/client-ip', remoteAddress: '127.0.0.1', headers });
    expect(viaProxy.json()).toEqual({ ip: '203.0.113.50' });
    const direct = await app.inject({ url: '/client-ip', remoteAddress: '203.0.113.200', headers });
    expect(direct.json()).toEqual({ ip: '203.0.113.200' });
  } finally { await app.close(); }
});
