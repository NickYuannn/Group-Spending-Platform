import { EventEmitter } from 'node:events';
import type { request } from 'node:https';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { cleanImportUrl } from '../shared/linkImport.js';
import { LinkImportService, isPublicImportAddress, readPinnedHtml } from './linkImport.js';
import { extractLinkMetadata } from './linkMetadata.js';

const source = {
  host: 'shop.example', pathPrefix: '/products/', kind: 'product' as const,
  merchant: 'Fixture shop', permissionReference: 'Local test fixture',
};
const url = new URL('https://shop.example/products/kettle');
const publicAddress = { address: '93.184.215.14', family: 4 };
const time = '2026-12-28T20:00:00.000Z';
const fixture = `
  <title>Document title</title>
  <meta property="og:title" content="Open Graph title">
  <meta property="og:site_name" content="Open Graph merchant">
  <script type="application/ld+json">
    {"@graph":[{"@type":"WebPage","mainEntity":{"@type":["Thing","Product"],"name":"Steel kettle",
    "description":"A plain description","offers":[{"@type":"Offer","price":"37.01","priceCurrency":"USD",
    "availability":"https://schema.org/InStock"}]}}]}
  </script>
  <link rel="canonical" href="/products/kettle-canonical">
`;

function parse(html: string, kind: 'product' | 'booking' = 'product') {
  return extractLinkMetadata(html, url, kind, source.merchant, time, candidate => candidate.origin === url.origin && candidate.pathname.startsWith(source.pathPrefix));
}

describe('permitted link metadata', () => {
  it('uses structured product data, records provenance, and keeps unavailable fees unknown', () => {
    expect(parse(fixture)).toMatchObject({
      title: 'Open Graph title', merchant: 'Open Graph merchant', priceCents: 3701, availability: 'in-stock',
      sourceUrl: url.href, url: url.href + '-canonical', observedAt: time,
      shipping: { status: 'unknown' }, tax: { status: 'unknown' }, warnings: ['unknown_fees'],
    });
  });

  it('uses HTML metadata after malformed JSON and ignores unsafe canonical URLs and content', () => {
    const result = parse(`<script type="application/ld+json">{bad}</script>
      <meta property="og:title" content="Bags &amp; straps">
      <meta property="og:description" content="&lt;img&gt;">
      <meta property="product:price:amount" content="0.01">
      <meta property="product:price:currency" content="USD">
      <link rel="canonical" href="https://other.example/products/kettle">`);
    expect(result).toMatchObject({ title: 'Bags & straps', priceCents: 1, url: url.href });
    expect(result).not.toHaveProperty('description');
  });

  it.each([
    ['competing products', fixture.replace('"@graph":[', '"@graph":[{"@type":"Product","name":"Other"},'), 'ambiguous'],
    ['aggregate price', fixture.replace('"Offer"', '"AggregateOffer"'), 'ambiguous'],
    ['multi-typed aggregate', fixture.replace('"Offer","price"', '["Offer","AggregateOffer"],"lowPrice":"37.01","highPrice":"39.99","offerCount":2,"price"'), 'ambiguous'],
    ['conflicting metadata', fixture + '<meta property="product:price:amount" content="33"><meta property="product:price:currency" content="USD">', 'ambiguous'],
    ['non-USD', fixture.replace('"USD"', '"CAD"'), 'currency'],
    ['fractional cents', fixture.replace('37.01', '37.001'), 'manual_price'],
    ['overflowing cents', fixture.replace('37.01', '21474836.48'), 'manual_price'],
  ])('requires a manual price for %s', (_label, html, warning) => {
    expect(parse(html).priceCents).toBeUndefined();
    expect(parse(html).warnings).toContain(warning);
  });

  it('never treats a booking rate as an all-in price', () => {
    expect(parse(fixture, 'booking').priceCents).toBeUndefined();
    expect(parse(fixture, 'booking').warnings).toContain('booking_total');
  });
});

describe('configured link import boundary', () => {
  it.each([
    'http://shop.example/products/kettle', 'https://name@shop.example/products/kettle',
    'https://shop.example:8443/products/kettle', 'https://localhost/products/kettle', 'https://127.0.0.1/',
  ])('rejects invalid input %s', input => {
    expect(cleanImportUrl(input)).toBeNull();
  });

  it.each([
    ['10.2.3.4', 4], ['169.254.1.1', 4], ['100.64.1.1', 4], ['::1', 6], ['::ffff:127.0.0.1', 6],
    ['fe80::1', 6], ['2001:db8::1', 6], ['192.0.2.1', 4], ['ff02::1', 6],
  ])('rejects nonpublic DNS address %s', (address, family) => {
    expect(isPublicImportAddress({ address, family })).toBe(false);
  });

  it('resolves and reads only configured paths, strips tracking, and signs actor-bound provenance', async () => {
    const resolve = vi.fn(async () => [publicAddress]);
    const read = vi.fn(async () => fixture);
    const service = new LinkImportService([source], 'fixture secret', resolve, read, 4000, () => Date.parse(time));
    for (const input of ['https://other.example/products/kettle', 'https://www.amazon.com/dp/B000000001', 'https://shop.example.attacker.example/products/kettle',
      'https://shop.example/search/q', url.href + '?sku=1']) {
      await expect(service.import(input, 'user', 'client')).resolves.toEqual({ status: 'unsupported' });
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const imported = await service.import(url.href + '?utm_source=lost#details', 'user', 'client');
    expect(read).toHaveBeenCalledWith(url, publicAddress, expect.any(AbortSignal));
    if (!('observation' in imported)) throw new Error('Expected an import observation');
    expect(service.verifyProof(imported.proof, 'user', imported.observation.url)?.sourceUrl).toBe(url.href);
    expect(service.verifyProof(imported.proof, 'other', imported.observation.url)).toBeNull();
    expect(imported.observation.url).toBe(url.href);
    expect(service.verifyProof(imported.proof, 'user', url.href + '-canonical')).toBeNull();
  });

  it('blocks a mixed DNS answer before connecting and times out unresolved names', async () => {
    const read = vi.fn(async () => fixture);
    const mixed = new LinkImportService([source], 'fixture secret', async () => [publicAddress, { address: '::1', family: 6 }], read);
    await expect(mixed.import(url.href, 'user', 'client')).resolves.toEqual({ status: 'blocked' });
    const delayed = new LinkImportService([source], 'fixture secret', () => new Promise(() => {}), read, 5);
    await expect(delayed.import(url.href, 'user', 'client')).resolves.toEqual({ status: 'timeout' });
    expect(read).not.toHaveBeenCalled();
  });

  it('uses the most specific approved scope and ignores canonicals pointing into a different scope', async () => {
    const product = { ...source, pathPrefix: '/listings/' };
    const booking = { ...source, pathPrefix: '/listings/hotels/', kind: 'booking' as const };
    const bookingUrl = 'https://shop.example/listings/hotels/cabin';
    const productUrl = 'https://shop.example/listings/kettle';
    const read = vi.fn(async () => fixture.replace('/products/kettle-canonical', bookingUrl));
    const service = new LinkImportService([product, booking], 'fixture secret', async () => [publicAddress], read);
    expect(service.isBooking(bookingUrl)).toBe(true);
    expect(service.isBooking(productUrl)).toBe(false);
    const result = await service.import(bookingUrl, 'user', 'client');
    expect(result).toMatchObject({ status: 'partial', observation: { kind: 'booking', url: bookingUrl } });
    if (!('observation' in result)) throw new Error('Expected a booking observation');
    expect(result.observation.priceCents).toBeUndefined();
    await expect(service.import(productUrl, 'user', 'client')).resolves.toMatchObject({
      status: 'ok', observation: { kind: 'product', url: productUrl, priceCents: 3701 },
    });
  });

  it('limits repeated user requests across IPs', async () => {
    const read = vi.fn(async () => fixture);
    const service = new LinkImportService([source], 'fixture secret', async () => [publicAddress], read);
    for (let i = 0; i < 6; i++) await service.import(url.href, 'user', String(i));
    await expect(service.import(url.href, 'user', 'new-ip')).resolves.toEqual({ status: 'rate_limited' });
    expect(read).toHaveBeenCalledTimes(6);
  });

  function mockTransport(statusCode: number, chunks: Buffer[], headers = { 'content-type': 'text/html' }) {
    return vi.fn((target, options, onResponse) => {
      expect(target).toEqual(url);
      expect(options).toMatchObject({ rejectUnauthorized: true, agent: false, autoSelectFamily: false, family: 4 });
      expect(Object.keys(options.headers)).toEqual(['accept', 'accept-encoding', 'user-agent']);
      const done = vi.fn();
      options.lookup(url.hostname, {}, done);
      expect(done).toHaveBeenCalledWith(null, publicAddress.address, publicAddress.family);
      const outbound = Object.assign(new EventEmitter(), { end() {
        onResponse(Object.assign(Readable.from(chunks), { statusCode, headers }));
      } });
      return outbound;
    });
  }

  it('pins the DNS lookup while retaining the HTTPS origin', async () => {
    const transport = mockTransport(200, [Buffer.from(fixture)]);
    await expect(readPinnedHtml(url, publicAddress, new AbortController().signal, transport as unknown as typeof request)).resolves.toBe(fixture);
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    [302, [], { 'content-type': 'text/html', location: 'https://other.example/products/kettle' }],
    [200, [], { 'content-type': 'application/json' }],
    [200, [], { 'content-type': 'text/html', 'content-encoding': 'gzip' }],
    [200, [Buffer.alloc(800_000), Buffer.alloc(800_000)], { 'content-type': 'text/html' }],
  ] as const)('rejects disallowed HTTP responses without additional requests', async (status, chunks, headers) => {
    const transport = mockTransport(status, [...chunks], headers);
    await expect(readPinnedHtml(url, publicAddress, new AbortController().signal, transport as unknown as typeof request)).rejects.toThrow();
    expect(transport).toHaveBeenCalledOnce();
  });
});
