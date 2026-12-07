import Fastify from 'fastify';
import { healthResponseSchema } from '../shared/contracts.js';
export function buildApp() {
  const app = Fastify({ logger: true });
  app.get('/api/health', async () => healthResponseSchema.parse({ status: 'ok' }));
  return app;
}
