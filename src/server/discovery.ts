import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance } from 'fastify';
import { manualEstimateSourceName, catalogSchema, catalogEntrySchema, manualOfferSchema, persistedManualOfferSchema, searchSchema, type CatalogEntry, type ProductOffer, type ProductOfferSnapshot } from '../shared/discovery.js';
import type { Auth } from './auth.js';
import { catalogBrowseSchema, isDemoMerchantUrl, type CatalogBrowseQuery, type CatalogBrowseResult } from '../shared/discovery.js';
import { linkImportRequestSchema } from '../shared/linkImport.js';
import { LinkImportService } from './linkImport.js';

export interface ShoppingProvider {
  sourceName: string;
  search(query: string, signal: AbortSignal): Promise<CatalogEntry[]>;
  findById?(id: string, signal: AbortSignal): Promise<CatalogEntry | undefined>;
  browse?(query: CatalogBrowseQuery, retrievedAt: string): CatalogBrowseResult | null;
}
export class ProviderRateLimitError extends Error {
  constructor(public retryAfterSeconds = 60) { super('Provider rate limited'); }
}
export function catalogProvider(input: unknown): ShoppingProvider {
  const catalog = catalogSchema.parse(input);
  const products = new Map<string, { product: NonNullable<CatalogEntry['product']>; offers: CatalogEntry[] }>();
  for (const offer of catalog.offers) {
    if (!offer.product || !isDemoMerchantUrl(offer.url, 'catalog')) continue;
    const existing = products.get(offer.product.id);
    if (existing) existing.offers.push(offer);
    else products.set(offer.product.id, { product: offer.product, offers: [offer] });
  }
  return {
    sourceName: catalog.sourceName,
    browse({ q, category, availability, sort, page }, retrievedAt) {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = [];
      for (const { product, offers } of products.values()) {
        if (category && product.category !== category) continue;
        const title = offers[0].title;
        const searchable = [title, product.category.replaceAll('-', ' '), product.brand, product.description,
          ...Object.entries(product.specifications).flat(), ...offers.map(offer => offer.merchant)].join(' ').toLowerCase();
        if (!words.every(word => searchable.includes(word))) continue;
        const visible = offers.filter(offer => Date.parse(offer.observedAt) <= Date.parse(retrievedAt));
        const eligible = visible.filter(offer => !availability || offer.availability === availability);
        if (!eligible.length) continue;
        const fromPriceCents = Math.min(...eligible.map(offer => offer.priceCents));
        matches.push({ product, title, fromPriceCents, offers: visible });
      }
      matches.sort((a, b) => {
        const price = a.fromPriceCents - b.fromPriceCents;
        return (sort === 'price-low' ? price : sort === 'price-high' ? -price : 0)
          || a.title.localeCompare(b.title, 'en') || a.product.id.localeCompare(b.product.id, 'en');
      });
      if (!products.size) return null;
      const pageSize = 12;
      const pageCount = Math.ceil(matches.length / pageSize);
      const currentPage = Math.min(page, pageCount || 1);
      return {
        total: matches.length, page: currentPage, pageCount,
        products: matches.slice((currentPage - 1) * pageSize, currentPage * pageSize).map(item => ({
          ...item,
          offers: [...item.offers].sort((a, b) => a.priceCents - b.priceCents).map(({ sourceUrl, ...offer }) => ({
            ...offer, retrievedAt, provenance: { kind: 'catalog', sourceName: catalog.sourceName, sourceUrl, verified: false },
          })),
        })),
      };
    },
    async search(query, signal) {
      signal.throwIfAborted();
      const words = query.toLocaleLowerCase().split(/\s+/);
      return catalog.offers.filter(offer => words.every(word => `${offer.title} ${offer.merchant}`.toLocaleLowerCase().includes(word))).slice(0, 20);
    },
    async findById(id, signal) {
      signal.throwIfAborted();
      return catalog.offers.find(offer => offer.id === id);
    },
  };
}
export async function loadCatalog(path?: string): Promise<ShoppingProvider | undefined> {
  // Explicit operator configuration only. Invalid catalogs fail startup rather than inventing data.
  if (!path) return undefined;
  return catalogProvider(JSON.parse(await readFile(path, 'utf8')));
}
type SearchResult = {
  status: 'ok' | 'unconfigured' | 'timeout' | 'rate_limited' | 'unavailable';
  offers: ProductOffer[]; manualFallback: true; retryAfterSeconds?: number;
};
type ResolveResult =
  | { status: 'ok'; offer: ProductOfferSnapshot }
  | { status: 'unconfigured' | 'not_found' | 'timeout' | 'rate_limited' | 'unavailable' | 'invalid_amount'; retryAfterSeconds?: number };
export class DiscoveryService {
  constructor(private provider?: ShoppingProvider, private timeoutMs = 3000, private now = () => new Date(), readonly links = new LinkImportService()) {}
  browse(query: CatalogBrowseQuery): CatalogBrowseResult | null {
    return this.provider?.browse?.(query, this.now().toISOString()) ?? null;
  }
  async search(query: string): Promise<SearchResult> {
    if (!this.provider) return { status: 'unconfigured', offers: [], manualFallback: true };
    const provider = this.provider;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const entries = await Promise.race([
        provider.search(query, controller.signal),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, this.timeoutMs); }),
      ]);
      // Provider output crosses a trust boundary, including future external adapters.
      const offersFromProvider = catalogEntrySchema.array().max(10000).parse(entries);
      const sourceName = catalogSchema.shape.sourceName.parse(provider.sourceName);
      const retrievedAt = this.now().toISOString();
      if (offersFromProvider.some(offer => Date.parse(offer.observedAt) > Date.parse(retrievedAt))) throw new Error('Future observation');
      const offers = offersFromProvider.slice(0, 20).map(({ sourceUrl, ...offer }) => ({
        ...offer, retrievedAt, provenance: { kind: 'catalog' as const, sourceName, sourceUrl, verified: false as const },
      }));
      return { status: 'ok', offers, manualFallback: true };
    } catch (error) {
      if (error instanceof ProviderRateLimitError) return { status: 'rate_limited', offers: [], manualFallback: true, retryAfterSeconds: Math.max(1, Math.min(3600, Math.ceil(error.retryAfterSeconds) || 60)) };
      return { status: controller.signal.aborted ? 'timeout' : 'unavailable', offers: [], manualFallback: true };
    } finally { if (timer) clearTimeout(timer); }
  }
  async resolveCatalogOffer(offerId: string): Promise<ResolveResult> {
    if (!this.provider) return { status: 'unconfigured' };
    const provider = this.provider;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const lookup = provider.findById
        ? provider.findById(offerId, controller.signal)
        : provider.search(offerId, controller.signal).then(entries => entries.find(entry => entry.id === offerId));
      const raw = await Promise.race([
        lookup,
        new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, this.timeoutMs); }),
      ]);
      if (!raw) return { status: 'not_found' };
      const parsed = catalogEntrySchema.parse(raw);
      const sourceName = catalogSchema.shape.sourceName.parse(provider.sourceName);
      const retrievedAt = this.now().toISOString();
      if (Date.parse(parsed.observedAt) > Date.parse(retrievedAt)) throw new Error('Future observation');
      const { sourceUrl, id: externalId, observedAt, product, listPriceCents, discountPercent, availability, ...offerFields } = parsed;
      const persisted = persistedManualOfferSchema.safeParse(offerFields);
      if (!persisted.success) return { status: 'invalid_amount' };
      return {
        status: 'ok',
        offer: {
          ...persisted.data, id: externalId, externalId, observedAt, retrievedAt,
          provenance: { kind: 'catalog', sourceName, sourceUrl, verified: false },
          ...(product ? { product } : {}),
          ...(listPriceCents !== undefined ? { listPriceCents } : {}),
          ...(discountPercent !== undefined ? { discountPercent } : {}),
          ...(availability ? { availability } : {}),
        },
      };
    } catch (error) {
      if (error instanceof ProviderRateLimitError) return { status: 'rate_limited', retryAfterSeconds: Math.max(1, Math.min(3600, Math.ceil(error.retryAfterSeconds) || 60)) };
      return { status: controller.signal.aborted ? 'timeout' : 'unavailable' };
    } finally { if (timer) clearTimeout(timer); }
  }
  manual(input: unknown): ProductOffer {
    const offer = manualOfferSchema.parse(input);
    const timestamp = this.now().toISOString();
    return { ...offer, id: randomUUID(), observedAt: timestamp, retrievedAt: timestamp, provenance: { kind: 'manual', sourceName: manualEstimateSourceName, sourceUrl: offer.url, verified: false } };
  }
}
export function registerDiscovery(app: FastifyInstance, auth: Auth, baseURL: string, service: DiscoveryService) {
  const importActors = new WeakMap<object, string>();
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/discovery')) return;
    reply.header('cache-control', 'no-store');
    if (request.method === 'POST' && request.headers.origin && request.headers.origin !== new URL(baseURL).origin) return reply.code(403).send({ error: 'Forbidden origin' });
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });
    if (request.routeOptions.url === '/api/discovery/import') importActors.set(request, session.user.id);
  });
  app.post('/api/discovery/import', { bodyLimit: 16_384 }, async (request, reply) => {
    const input = linkImportRequestSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ status: 'invalid' });
    const actor = importActors.get(request);
    if (!actor) return reply.code(401).send({ error: 'Unauthorized' });
    const result = await service.links.import(input.data.url, actor, request.ip);
    if (result.status === 'rate_limited') return reply.header('retry-after', '60').code(429).send(result);
    return result;
  });
  app.get('/api/discovery', async (request, reply) => {
    const input = searchSchema.safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: 'Enter a search query of 1–200 characters' });
    const result = await service.search(input.data.q);
    if (result.status === 'rate_limited') reply.header('retry-after', result.retryAfterSeconds!);
    return result;
  });
  app.get('/api/discovery/catalog', async (request, reply) => {
    const input = catalogBrowseSchema.safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: 'Invalid catalog filters' });
    return { catalog: service.browse(input.data) };
  });
  app.post('/api/discovery/manual', async (request, reply) => {
    const input = manualOfferSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid manual offer; enter USD integer cents and known or unknown fees' });
    return reply.code(201).send({ offer: service.manual(input.data) });
  });
}
