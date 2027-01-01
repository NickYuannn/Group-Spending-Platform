import Fastify, { LogController } from 'fastify';
import { fromNodeHeaders } from 'better-auth/node';
import { healthResponseSchema } from '../shared/contracts.js';
import type { Auth } from './auth.js';
import type { Pool } from 'pg';
import { registerGroups } from './groups.js';
import { registerGroupInvites } from './groupInvites.js';
import { registerGroupGuestProposals } from './groupGuestProposals.js';
import { registerProposalJoinRequests } from './proposalJoinRequests.js';
import { registerProposals } from './proposals.js';
import { registerReceiptExpenses } from './receiptExpenses.js';
import { registerRecurringTemplates } from './recurringTemplates.js';
import { registerRecurringGeneration } from './recurringGeneration.js';
import type { ReceiptOcrProvider } from './receiptOcr.js';
import { registerFunding, type FundingOptions } from './funding.js';
import { registerCheckout } from './checkout.js';
import { registerPurchaseEvidence } from './purchaseEvidence.js';
import { registerPurchaseActivity } from './purchaseActivity.js';
import { registerPersonalHistory } from './personalHistory.js';
import { registerPersonalStats } from './personalStats.js';
import { registerNetBalances } from './netBalances.js';
import { registerGroupStats } from './groupStats.js';
import { registerPins } from './pins.js';
import { registerSettlement } from './settlement.js';
import { registerReadiness } from './readiness.js';
import { registerAnalytics } from './analytics.js';
import { registerAffiliate, type AffiliateOptions } from './affiliate.js';
import { registerSocial } from './social.js';
import { registerPayouts } from './payouts.js';
import { registerAccountSettings } from './accountSettings.js';
import { registerAccountData } from './accountData.js';
import { registerPasswordReset } from './passwordReset.js';
import { registerGuests } from './guests.js';
import { registerGuestActions } from './guestActions.js';
import { registerGuestManagement } from './guestManagement.js';
import { registerGuestConversion } from './guestConversion.js';
import { DiscoveryService, registerDiscovery } from './discovery.js';
export function buildApp(auth?: Auth, baseURL = 'http://localhost:5173', pool?: Pool, discovery = new DiscoveryService(), fundingOptions?: FundingOptions, affiliateOptions?: AffiliateOptions, receiptOcr?: ReceiptOcrProvider, trustedProxyAddresses: string[] = []) {
  // Authentication URLs can contain tokens; do not log request URLs or headers.
  const app = Fastify({
    logger: true,
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: trustedProxyAddresses.length ? trustedProxyAddresses : false,
  });
  app.get('/api/health', async () => healthResponseSchema.parse({ status: 'ok' }));
  if (auth) {
    registerDiscovery(app, auth, baseURL, discovery);
    if (pool) { registerPasswordReset(app, pool, baseURL); }
    app.route({
      method: ['GET', 'POST'], url: '/api/auth/*',
      async handler(request, reply) {
        if (request.method === 'POST' && request.headers.origin && request.headers.origin !== new URL(baseURL).origin) {
          return reply.code(403).send({ error: 'Forbidden origin' });
        }
        const headers = fromNodeHeaders(request.headers);
        // Use the resolved client IP for auth rate limits.
        headers.set('x-forwarded-for', request.ip);
        const url = new URL(request.url, baseURL);
        const body = request.method === 'POST' && request.body !== undefined ? JSON.stringify(request.body) : undefined;
        const response = await auth.handler(new Request(url, { method: request.method, headers, body }));
        reply.status(response.status);
        response.headers.forEach((value, key) => { if (key !== 'set-cookie') reply.header(key, value); });
        const cookies = response.headers.getSetCookie();
        if (cookies.length) reply.header('set-cookie', cookies);
        return reply.send(response.body ? await response.text() : null);
      },
    });
    app.get('/api/me', async (request, reply) => {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
      if (!session) return reply.code(401).send({ error: 'Unauthorized' });
      if (pool) {
        const active = await pool.query('SELECT 1 FROM "user" WHERE id = $1 AND "deletedAt" IS NULL', [session.user.id]);
        if (!active.rowCount) return reply.code(401).send({ error: 'Unauthorized' });
      }
      return { id: session.user.id, name: session.user.name, email: session.user.email };
    });
    if (pool) { const sandboxEnabled = fundingOptions?.enabled ?? true; registerGroups(app, auth, pool, baseURL); registerGroupInvites(app, auth, pool, baseURL); registerGroupGuestProposals(app, pool, discovery); registerProposals(app, auth, pool, baseURL, discovery); registerProposalJoinRequests(app, auth, pool, baseURL); registerReceiptExpenses(app, auth, pool, baseURL, receiptOcr); registerRecurringTemplates(app, auth, pool, baseURL); registerRecurringGeneration(app, auth, pool, baseURL); registerGuests(app, auth, pool, baseURL); registerGuestActions(app, auth, pool, baseURL); registerGuestManagement(app, auth, pool, baseURL); registerGuestConversion(app, auth, pool, baseURL); registerFunding(app, auth, pool, baseURL, fundingOptions); registerCheckout(app, auth, pool, baseURL, affiliateOptions?.programs, sandboxEnabled); registerPurchaseEvidence(app, auth, pool, baseURL); registerPurchaseActivity(app, auth, pool); registerAffiliate(app, auth, pool, baseURL, affiliateOptions); registerSettlement(app, auth, pool, baseURL, sandboxEnabled); registerReadiness(app, auth, pool, baseURL); registerAnalytics(app, auth, pool); registerPersonalHistory(app, auth, pool); registerPersonalStats(app, auth, pool); registerNetBalances(app, auth, pool); registerGroupStats(app, auth, pool); registerPins(app, auth, pool, baseURL); registerSocial(app, auth, pool, baseURL); registerPayouts(app, auth, pool, baseURL); registerAccountSettings(app, auth, pool, baseURL); registerAccountData(app, auth, pool, baseURL); }
  }
  return app;
}
