import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { catalogSchema } from '../shared/discovery.js';
import { catalogProvider, DiscoveryService, loadCatalog } from './discovery.js';
import { assertSyntheticSeedAllowed, buildSyntheticCatalog, writeSyntheticCatalog } from './syntheticCatalog.js';

describe('deterministic synthetic catalog seed', () => {
  it('loads the generated local file through the existing discovery provider', async () => {
    const provider = await loadCatalog('public/catalog/synthetic/catalog.json');
    expect(provider).toBeDefined();
    const result = await new DiscoveryService(provider, 3000, () => new Date('2026-12-24T12:00:00.000Z')).search('Luma compact headphones');
    expect(result.status).toBe('ok');
    expect(result.offers.length).toBeGreaterThanOrEqual(2);
    expect(result.offers.every(offer => offer.product?.category === 'electronics' && offer.product.imagePath.startsWith('/catalog/synthetic/products/'))).toBe(true);
    expect(result.offers.every(offer => offer.provenance.verified === false && offer.provenance.sourceName.includes('Synthetic demo'))).toBe(true);
  });

  it('generates 300 stable fictional products and 2–4 valid offers per product', async () => {
    const first = buildSyntheticCatalog();
    const second = buildSyntheticCatalog();
    expect(first.catalog).toEqual(second.catalog);
    expect([...first.images]).toEqual([...second.images]);
    expect(catalogSchema.safeParse(first.catalog).success).toBe(true);
    expect(first.products).toHaveLength(300);
    expect(first.products[0]?.description).toBe('Luma Circuit compact headphones for everyday electronics use. Fictional product and illustrative specifications for local demonstrations only.');
    expect(new Set(first.products.map(product => product.id)).size).toBe(300);
    expect(first.images.size).toBe(300);
    expect(new Set(first.catalog.offers.map(offer => offer.id)).size).toBe(first.catalog.offers.length);
    expect(first.catalog.offers.every(offer => new URL(offer.url).hostname.endsWith('.example'))).toBe(true);
    expect(first.catalog.offers.every(offer => offer.product && first.products.some(product => product.id === offer.product?.id))).toBe(true);

    const categoryCounts = new Map<string, number>();
    const offersPerProduct = new Map<string, number>();
    for (const offer of first.catalog.offers) {
      const product = offer.product!;
      categoryCounts.set(product.category, (categoryCounts.get(product.category) ?? 0) + (offersPerProduct.has(product.id) ? 0 : 1));
      offersPerProduct.set(product.id, (offersPerProduct.get(product.id) ?? 0) + 1);
      expect(Number.isSafeInteger(offer.priceCents) && offer.priceCents > 0).toBe(true);
      expect(Number.isSafeInteger(offer.listPriceCents) && offer.listPriceCents! >= offer.priceCents).toBe(true);
      expect(offer.discountPercent).toBeGreaterThanOrEqual(5);
      expect(offer.discountPercent).toBeLessThanOrEqual(28);
      expect(Math.round(offer.listPriceCents! * (100 - offer.discountPercent!) / 100)).toBe(offer.priceCents);
      expect(offer.availability).toMatch(/^(in-stock|limited|backorder)$/);
      expect(offer.shipping.status === 'unknown' || (Number.isSafeInteger(offer.shipping.cents) && offer.shipping.cents >= 0)).toBe(true);
      expect(offer.tax.status === 'unknown' || (Number.isSafeInteger(offer.tax.cents) && offer.tax.cents >= 0)).toBe(true);
      expect(first.images.has(`products/${product.id}.svg`)).toBe(true);
    }
    expect([...categoryCounts.values()]).toEqual([50, 50, 50, 50, 50, 50]);
    expect([...offersPerProduct.values()].every(count => count >= 2 && count <= 4)).toBe(true);

    const firstOffer = first.catalog.offers[0]!;
    expect(catalogSchema.safeParse({ ...first.catalog, offers: [{ ...firstOffer, listPriceCents: firstOffer.priceCents - 1 }] }).success).toBe(false);
    expect(catalogSchema.safeParse({ ...first.catalog, offers: [{ ...firstOffer, discountPercent: 50 }] }).success).toBe(false);
    const service = new DiscoveryService(catalogProvider(first.catalog), 3000, () => new Date('2026-12-24T12:00:00.000Z'));
    const search = await service.search(first.products[0]!.brand);
    expect(search.status).toBe('ok');
    expect(search.offers[0]?.product?.imagePath).toBe(first.products[0]!.imagePath);
    const resolved = await service.resolveCatalogOffer(firstOffer.id);
    expect(resolved).toMatchObject({ status: 'ok', offer: { product: firstOffer.product, listPriceCents: firstOffer.listPriceCents, discountPercent: firstOffer.discountPercent, availability: firstOffer.availability } });
  });

  it('requires an explicit local target and always rejects production', () => {
    expect(() => assertSyntheticSeedAllowed(undefined, 'development')).toThrow(/Pass --target/);
    expect(() => assertSyntheticSeedAllowed('production', 'development')).toThrow(/Pass --target/);
    expect(() => assertSyntheticSeedAllowed('development', 'production')).toThrow(/disabled in production/);
    expect(() => assertSyntheticSeedAllowed('test', 'test')).not.toThrow();
  });

  it('is idempotent, records owned output, and refuses to replace unowned or edited files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'synthetic-catalog-test-'));
    try {
      const first = await writeSyntheticCatalog(directory);
      const catalogBefore = await readFile(join(directory, 'catalog.json'), 'utf8');
      const manifest = JSON.parse(await readFile(join(directory, '.synthetic-catalog-manifest.json'), 'utf8')) as { files: Record<string, string> };
      const manifestPaths = Object.keys(manifest.files);
      expect(manifestPaths).toEqual([...manifestPaths].sort((a, b) => a < b ? -1 : a > b ? 1 : 0));
      await writeFile(join(directory, 'catalog.json'), catalogBefore.replace(/\n/g, '\r\n'));
      const second = await writeSyntheticCatalog(directory);
      expect(second).toEqual(first);
      expect(await readFile(join(directory, 'catalog.json'), 'utf8')).toBe(catalogBefore);
      expect(JSON.parse(catalogBefore).offers).toHaveLength(first.offerCount);

      const edited = `${catalogBefore} `;
      await writeFile(join(directory, 'catalog.json'), edited);
      await expect(writeSyntheticCatalog(directory)).rejects.toThrow(/modified or missing generated catalog file/);
      expect(await readFile(join(directory, 'catalog.json'), 'utf8')).toBe(edited);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const collisionDirectory = await mkdtemp(join(tmpdir(), 'synthetic-catalog-collision-'));
    try {
      const unrelated = '{"unrelated":true}\n';
      await writeFile(join(collisionDirectory, 'catalog.json'), unrelated);
      await expect(writeSyntheticCatalog(collisionDirectory)).rejects.toThrow(/unowned catalog file/);
      expect(await readFile(join(collisionDirectory, 'catalog.json'), 'utf8')).toBe(unrelated);
    } finally {
      await rm(collisionDirectory, { recursive: true, force: true });
    }
  }, 30_000);
});
