import 'dotenv/config';
import pg from 'pg';
import { authEnvSchema, serverEnvSchema } from '../shared/env.js';
import { loadAffiliatePrograms } from './affiliate.js';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { localReceiptOcr } from './receiptOcr.js';
import { DiscoveryService, loadCatalog } from './discovery.js';
import { loadLinkImport } from './linkImport.js';
const env = serverEnvSchema.parse(process.env);
const authEnv = authEnvSchema.parse(process.env);
const pool = new pg.Pool({ connectionString: authEnv.DATABASE_URL });
const auth = createAuth(pool, { baseURL: authEnv.AUTH_BASE_URL, secret: authEnv.AUTH_SECRET });
const [catalog, links] = await Promise.all([
  loadCatalog(process.env.DISCOVERY_CATALOG_PATH),
  loadLinkImport(process.env.LINK_IMPORT_SOURCES_PATH, authEnv.AUTH_SECRET),
]);
const discovery = new DiscoveryService(catalog, undefined, undefined, links);
const programs = await loadAffiliatePrograms(process.env.AFFILIATE_PROGRAMS_PATH);
const app = buildApp(auth, authEnv.AUTH_BASE_URL, pool, discovery, { enabled: env.ENABLE_SANDBOX }, { programs }, localReceiptOcr(process.env.RECEIPT_OCR_TESSERACT_PATH), env.TRUST_PROXY_ADDRESSES);
app.addHook('onClose', async () => { await pool.end(); });
try { await app.listen({ host: env.HOST, port: env.PORT }); } catch (error) { app.log.error(error); process.exitCode = 1; }
