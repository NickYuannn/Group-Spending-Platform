import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { authEnvSchema, serverEnvSchema } from '../src/shared/env.js';
import { loadAffiliatePrograms } from '../src/server/affiliate.js';
import { buildApp } from '../src/server/app.js';
import { createAuth } from '../src/server/auth.js';
import { DiscoveryService, loadCatalog } from '../src/server/discovery.js';
import { loadLinkImport } from '../src/server/linkImport.js';
import { localReceiptOcr } from '../src/server/receiptOcr.js';

let appPromise: Promise<FastifyInstance> | undefined;

async function createApp(): Promise<FastifyInstance> {
  const env = serverEnvSchema.parse(process.env);
  const authEnv = authEnvSchema.parse(process.env);
  const pool = new pg.Pool({ connectionString: authEnv.DATABASE_URL });
  try {
    const auth = createAuth(pool, { baseURL: authEnv.AUTH_BASE_URL, secret: authEnv.AUTH_SECRET });
    const [catalog, links, programs] = await Promise.all([
      loadCatalog(process.env.DISCOVERY_CATALOG_PATH),
      loadLinkImport(process.env.LINK_IMPORT_SOURCES_PATH, authEnv.AUTH_SECRET),
      loadAffiliatePrograms(process.env.AFFILIATE_PROGRAMS_PATH),
    ]);
    const discovery = new DiscoveryService(catalog, undefined, undefined, links);
    const app = buildApp(
      auth,
      authEnv.AUTH_BASE_URL,
      pool,
      discovery,
      { enabled: env.ENABLE_SANDBOX },
      { programs },
      localReceiptOcr(process.env.RECEIPT_OCR_TESSERACT_PATH),
      env.TRUST_PROXY_ADDRESSES,
    );
    pool.on('error', (error) => { app.log.error({ err: error }, 'Unexpected database pool error'); });
    app.addHook('onClose', async () => { await pool.end(); });
    await app.ready();
    return app;
  } catch (error) {
    await pool.end().catch(() => {});
    throw error;
  }
}

function getApp(): Promise<FastifyInstance> {
  if (!appPromise) {
    appPromise = createApp().catch((error) => {
      appPromise = undefined;
      throw error;
    });
  }
  return appPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const app = await getApp();
  app.server.emit('request', req, res);
}
