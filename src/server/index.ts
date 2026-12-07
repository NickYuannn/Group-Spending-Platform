import 'dotenv/config';
import { serverEnvSchema } from '../shared/env.js';
import { buildApp } from './app.js';
const env = serverEnvSchema.parse(process.env);
const app = buildApp();
try { await app.listen({ host: env.HOST, port: env.PORT }); } catch (error) { app.log.error(error); process.exitCode = 1; }
