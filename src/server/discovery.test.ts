import { buildSyntheticCatalog } from './syntheticCatalog.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogSchema, knownOfferSubtotalCents, manualOfferSchema } from '../shared/discovery.js';
import { catalogProvider, DiscoveryService, loadCatalog, ProviderRateLimitError, type ShoppingProvider } from './discovery.js';
import { buildApp } from './app.js';
import type { Auth } from './auth.js';

// These are explicit test fixtures, never shipped as actual offers.
const entry = { id: 'fixture', title: 'Fixture microwave', merchant: 'Fixture merchant', url: 'https://merchant.example/item', priceCents: 10001, currency: 'USD' as const, shipping: { status: 'known' as const, cents: 500 }, tax: { status: 'unknown' as const }, observedAt: '2026-12-01T10:00:00.000Z', sourceUrl: 'https://merchant.example/catalog' };
const catalog = { sourceName: 'Test-only permitted catalog', permission: { basis: 'owned', reference: 'Test fixture created for this suite' }, offers: [entry] };
const now = () => new Date('2026-12-02T10:00:00.000Z');
const manual = { title: entry.title, merchant: entry.merchant, url: entry.url, priceCents: entry.priceCents, currency: entry.currency, shipping: entry.shipping, tax: entry.tax };

afterEach(() => { vi.useRealTimers(); });
describe('permitted catalog discovery', () => {
  it('loads only an explicit valid catalog file and returns real source observations unchanged', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'catalog-test-'));
    try {
      const path = join(directory, 'catalog.json');
      await writeFile(path, JSON.stringify(catalog));
      const service = new DiscoveryService(await loadCatalog(path), 3000, now);
      const result = await service.search('microwave fixture');
      expect(result.status).toBe('ok');
      expect(result.offers).toEqual([{ ...manual, id: entry.id, observedAt: entry.observedAt, retrievedAt: now().toISOString(), provenance: { kind: 'catalog', sourceName: catalog.sourceName, sourceUrl: entry.sourceUrl, verified: false } }]);
      expect((await service.search('unrelated')).offers).toEqual([]);
      await writeFile(path, '{}');
      await expect(loadCatalog(path)).rejects.toThrow();
    } finally { await rm(directory, { recursive: true, force: true }); }
    expect(await loadCatalog()).toBeUndefined();
  });
  it('requires rights provenance, unique IDs, safe cents, fee labels and display-safe links', () => {
    expect(catalogSchema.safeParse({ ...catalog, permission: undefined }).success).toBe(false);
    expect(catalogSchema.safeParse({ ...catalog, offers: [entry, entry] }).success).toBe(false);
    for (const priceCents of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(manualOfferSchema.safeParse({ ...manual, priceCents }).success).toBe(false);
    for (const url of ['javascript:alert(1)', 'http://merchant.example', 'https://user:secret@merchant.example']) expect(manualOfferSchema.safeParse({ ...manual, url }).success).toBe(false);
    expect(manualOfferSchema.safeParse({ ...manual, tax: { status: 'known' } }).success).toBe(false);
    expect(manualOfferSchema.safeParse({ ...manual, shipping: { status: 'unknown', cents: 0 } }).success).toBe(false);
  });
  it('returns an honest empty state and an unverified manual estimate without network fetches', async () => {
    expect(await new DiscoveryService().search('microwave')).toEqual({ status: 'unconfigured', offers: [], manualFallback: true });
    const result = new DiscoveryService(undefined, 3000, now).manual(manual);
    expect(result).toMatchObject({ ...manual, observedAt: now().toISOString(), provenance: { kind: 'manual', sourceName: 'User-entered estimate', verified: false } });
  });
  it('bounds a stalled provider, aborts its work and preserves manual fallback', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const provider: ShoppingProvider = { sourceName: 'Stalled fixture', search: async (_, input) => { signal = input; return new Promise(() => {}); } };
    const pending = new DiscoveryService(provider, 50, now).search('microwave');
    await vi.advanceTimersByTimeAsync(50);
    expect(await pending).toEqual({ status: 'timeout', offers: [], manualFallback: true });
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('handles rate limits and invalid/future provider output without exposing errors or inventing offers', async () => {
    const provider: ShoppingProvider = { sourceName: 'Failure fixture', search: async () => { throw new ProviderRateLimitError(30); } };
    const service = new DiscoveryService(provider, 3000, now);
    expect(await service.search('microwave')).toEqual({ status: 'rate_limited', offers: [], manualFallback: true, retryAfterSeconds: 30 });
    provider.search = async () => { throw new Error('private provider detail'); };
    expect(await service.search('microwave')).toEqual({ status: 'unavailable', offers: [], manualFallback: true });
    provider.search = async () => [{ ...entry, priceCents: -1 }];
    expect((await service.search('microwave')).status).toBe('unavailable');
    provider.search = async () => [{ ...entry, observedAt: '2030-01-01T00:00:00.000Z' }];
    expect((await service.search('microwave')).status).toBe('unavailable');
  });
  it('resolves catalog offers by ID, guards integer overflow, and never turns unknown fees into zero', async () => {
    const service = new DiscoveryService(catalogProvider(catalog), 3000, now);
    const resolved = await service.resolveCatalogOffer(entry.id);
    expect(resolved).toEqual({
      status: 'ok',
      offer: { ...manual, id: entry.id, externalId: entry.id, observedAt: entry.observedAt, retrievedAt: now().toISOString(), provenance: { kind: 'catalog', sourceName: catalog.sourceName, sourceUrl: entry.sourceUrl, verified: false } },
    });
    expect(await service.resolveCatalogOffer('missing-id')).toEqual({ status: 'not_found' });
    expect(await new DiscoveryService().resolveCatalogOffer(entry.id)).toEqual({ status: 'unconfigured' });
    const hugeService = new DiscoveryService(catalogProvider({ ...catalog, offers: [{ ...entry, id: 'huge', priceCents: 2147483648 }] }), 3000, now);
    expect(await hugeService.resolveCatalogOffer('huge')).toEqual({ status: 'invalid_amount' });
    expect(knownOfferSubtotalCents({ priceCents: 10000, shipping: { status: 'known', cents: 500 }, tax: { status: 'unknown' } })).toEqual({
      knownCents: 10500, hasUnknownFees: true, allInCents: null,
    });
    expect(knownOfferSubtotalCents({ priceCents: 2147483647, shipping: { status: 'known', cents: 1 }, tax: { status: 'known', cents: 0 } })).toEqual({
      knownCents: 2147483648, hasUnknownFees: false, allInCents: null,
    });
  });
  it('validates the opt-in synthetic demo catalog file', async () => {
    const provider = await loadCatalog('docs/examples/demo-catalog.example.json');
    expect(provider).toBeDefined();
    expect(provider?.sourceName).toContain('synthetic test data');
    const results = await new DiscoveryService(provider, 3000, () => new Date('2026-12-23T12:00:00.000Z')).search('microwave');
    expect(results.status).toBe('ok');
    expect(results.offers.length).toBeGreaterThanOrEqual(2);
    expect(results.offers.every(offer => new URL(offer.url).hostname.endsWith('.example'))).toBe(true);
    expect(results.offers.every(offer => offer.provenance.verified === false)).toBe(true);
  });
});
describe('discovery API', () => {
  it('requires a session, validates requests, blocks untrusted POST origins and supports manual fallback during rate limits', async () => {
    const getSession = vi.fn().mockResolvedValue(null);
    const auth = { api: { getSession } } as unknown as Auth;
    const provider: ShoppingProvider = { sourceName: 'Rate limit fixture', search: async () => { throw new ProviderRateLimitError(12); } };
    const app = buildApp(auth, 'http://localhost:5173', undefined, new DiscoveryService(provider, 3000, now));
    try {
      expect((await app.inject('/api/discovery?q=microwave')).statusCode).toBe(401);
      expect((await app.inject('/api/discovery/catalog')).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url: '/api/discovery/manual', payload: manual })).statusCode).toBe(401);
      getSession.mockResolvedValue({ user: { id: 'fixture-user' } });
      expect((await app.inject('/api/discovery?q=')).statusCode).toBe(400);
      expect((await app.inject('/api/discovery/catalog?page=0')).statusCode).toBe(400);
      expect((await app.inject('/api/discovery/catalog')).json()).toEqual({ catalog: null });
      const limited = await app.inject('/api/discovery?q=microwave');
      expect(limited.json()).toMatchObject({ status: 'rate_limited', offers: [], manualFallback: true });
      expect(limited.headers['retry-after']).toBe('12');
      expect(limited.headers['cache-control']).toBe('no-store');
      expect((await app.inject({ method: 'POST', url: '/api/discovery/manual', headers: { origin: 'https://attacker.invalid' }, payload: manual })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: '/api/discovery/manual', payload: { ...manual, priceCents: 1.5 } })).statusCode).toBe(400);
      const result = await app.inject({ method: 'POST', url: '/api/discovery/manual', headers: { origin: 'http://localhost:5173' }, payload: manual });
      expect(result.statusCode).toBe(201);
      expect(result.json().offer).toMatchObject({ ...manual, provenance: { kind: 'manual', verified: false } });
    } finally { await app.close(); }
  });
  it('browses products without a query and filters before sorting and pagination', async () => {
    const auth = { api: { getSession: async () => ({ user: { id: 'fixture-user' } }) } } as unknown as Auth;
    const clock = () => new Date('2026-12-24T12:00:00.000Z');
    const service = new DiscoveryService(catalogProvider(buildSyntheticCatalog().catalog), 3000, clock);
    const app = buildApp(auth, undefined, undefined, service);
    try {
      const browse = async (query = '') => {
        const response = await app.inject('/api/discovery/catalog' + query);
        expect(response.statusCode).toBe(200);
        return response.json<{ catalog: import('../shared/discovery.js').CatalogBrowseResult }>().catalog;
      };
      const first = await browse();
      const next = await browse('?page=2');
      expect(first).toMatchObject({ total: 300, page: 1, pageCount: 25 });
      expect(first.products).toHaveLength(12);
      expect(next.products.every(item => !first.products.some(other => other.product.id === item.product.id))).toBe(true);
      const filtered = await browse('?category=electronics&availability=limited&sort=price-high');
      expect(filtered.total).toBeGreaterThan(0);
      expect(filtered.total).toBeLessThanOrEqual(50);
      const prices = filtered.products.map(item => {
        expect(item.product.category).toBe('electronics');
        expect(item.offers.length).toBeGreaterThanOrEqual(2);
        expect(item.fromPriceCents).toBe(Math.min(...item.offers.filter(offer => offer.availability === 'limited').map(offer => offer.priceCents)));
        return item.fromPriceCents;
      });
      expect(prices).toEqual([...prices].sort((a, b) => b - a));
      const search = await browse('?q=Luma%20compact%20headphones');
      expect(search.total).toBeGreaterThan(0);
      expect(search.products.every(item => item.title.toLowerCase().includes('headphones'))).toBe(true);
      const selected = search.products[0].offers[0];
      expect(await service.resolveCatalogOffer(selected.id)).toMatchObject({ status: 'ok', offer: { id: selected.id, priceCents: selected.priceCents } });
      expect(await browse('?q=no-such-product&page=5')).toEqual({ total: 0, page: 1, pageCount: 0, products: [] });
    } finally { await app.close(); }
  });

  it('serves sourced offers through the registered application route', async () => {
    const auth = { api: { getSession: async () => ({ user: { id: 'fixture-user' } }) } } as unknown as Auth;
    const app = buildApp(auth, undefined, undefined, new DiscoveryService(catalogProvider(catalog), 3000, now));
    try {
      const response = await app.inject('/api/discovery?q=microwave');
      expect(response.statusCode).toBe(200);
      expect(response.json().offers[0]).toMatchObject({ priceCents: 10001, shipping: { status: 'known', cents: 500 }, tax: { status: 'unknown' }, provenance: { sourceUrl: entry.sourceUrl, kind: 'catalog' } });
    } finally { await app.close(); }
  });
});
