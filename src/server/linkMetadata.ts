import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { MAX_CENTS } from '../shared/allocation.js';
import { cleanImportUrl, linkImportObservationSchema, type LinkImportObservation } from '../shared/linkImport.js';

type JsonObject = Record<string, unknown>;
type Kind = LinkImportObservation['kind'];
type Node = DefaultTreeAdapterTypes.Node;
const unknownFee = { status: 'unknown' } as const;

function record(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function values(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function matchesType(value: unknown, type: string): boolean {
  return values(value).some(entry => entry === type || entry === 'https://schema.org/' + type || entry === 'http://schema.org/' + type);
}

function plainText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim();
  return text && !/[<>]/.test(text) ? text.slice(0, max) : undefined;
}

function usdCents(price: unknown): number | undefined {
  if (typeof price !== 'string' && typeof price !== 'number') return undefined;
  const parsed = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(String(price).trim());
  if (!parsed) return undefined;
  const cents = Number(parsed[1]) * 100 + Number((parsed[2] ?? '').padEnd(2, '0'));
  return cents <= MAX_CENTS ? cents : undefined;
}

function readDocument(html: string) {
  const nodes: Node[] = [parse(html, { scriptingEnabled: false })];
  const metadata = new Map<string, Set<string>>();
  const json: unknown[] = [];
  let title: string | undefined;
  let canonical: string | undefined;
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('tagName' in node && node.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      const attr = (name: string) => node.attrs.find(entry => entry.name === name)?.value;
      const text = () => node.childNodes.map(child => child.nodeName === '#text' && 'value' in child ? child.value : '').join('');
      if (node.tagName === 'script' && attr('type')?.trim().toLowerCase() === 'application/ld+json') {
        const content = text();
        if (content.length <= 128_000 && json.length < 20) {
          try { json.push(JSON.parse(content)); } catch { /* Fall back to other metadata. */ }
        }
      }
      if (node.tagName === 'title') title ??= plainText(text(), 200);
      if (node.tagName === 'link' && attr('rel')?.toLowerCase() === 'canonical') canonical ??= attr('href');
      if (node.tagName === 'meta') {
        const key = (attr('property') ?? attr('name'))?.toLowerCase();
        const content = attr('content')?.trim();
        if (key && content) {
          const found = metadata.get(key) ?? new Set<string>();
          found.add(content);
          metadata.set(key, found);
        }
      }
    }
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) nodes.push(node.childNodes[index]);
    }
  }
  return { metadata, json, title, canonical };
}

function productsFromJson(json: unknown[]): JsonObject[] {
  const pending = [...json];
  const products: JsonObject[] = [];
  let inspected = 0;
  while (pending.length && inspected++ < 1000) {
    const item = pending.pop();
    if (Array.isArray(item)) {
      for (const entry of item) pending.push(entry);
      continue;
    }
    const node = record(item);
    if (!node) continue;
    if (matchesType(node['@type'], 'Product') || matchesType(node['@type'], 'ProductGroup')) products.push(node);
    for (const key of ['@graph', 'mainEntity', 'itemReviewed', 'hasVariant']) {
      if (node[key] !== undefined) pending.push(node[key]);
    }
  }
  return inspected >= 1000 ? [{}, {}] : products;
}

export function extractLinkMetadata(html: string, source: URL, kind: Kind, merchant: string, observedAt: string, permits: (url: URL) => boolean): LinkImportObservation {
  const { metadata, json, title, canonical } = readDocument(html);
  const meta = (key: string) => {
    const found = metadata.get(key);
    return found?.size === 1 ? found.values().next().value : undefined;
  };
  const products = productsFromJson(json);
  const product = products.length === 1 ? products[0] : undefined;
  const offers = values(product?.offers);
  const offer = offers.length === 1 ? record(offers[0]) : undefined;
  const ambiguous = products.length > 1 || offers.length > 1 || !!product?.hasVariant
    || matchesType(product?.['@type'], 'ProductGroup') || (offer !== undefined &&
      (!matchesType(offer['@type'], 'Offer') || matchesType(offer['@type'], 'AggregateOffer')
        || ['lowPrice', 'highPrice', 'offerCount', 'offers'].some(field => offer[field] !== undefined)))
    || ['product:price:amount', 'product:price:currency', 'og:price:amount', 'og:price:currency'].some(key => (metadata.get(key)?.size ?? 0) > 1);
  const ogPrices = [
    { amount: meta('product:price:amount'), currency: meta('product:price:currency') },
    { amount: meta('og:price:amount'), currency: meta('og:price:currency') },
  ];
  const signals = [{ amount: offer?.price, currency: offer?.priceCurrency }, ...ogPrices]
    .filter(price => price.amount !== undefined);
  const primary = signals[0];
  const currencyConflict = signals.some(price => price.currency !== 'USD');
  const cents = usdCents(primary?.amount);
  const priceConflict = signals.some(price => usdCents(price.amount) !== cents);
  const priceCents = kind === 'product' && !ambiguous && !currencyConflict && !priceConflict ? cents : undefined;
  const warnings: LinkImportObservation['warnings'] = ['unknown_fees'];
  if (kind === 'booking') warnings.push('booking_total');
  else if (ambiguous || priceConflict) warnings.push('ambiguous');
  else if (currencyConflict) warnings.push('currency');
  else if (priceCents === undefined) warnings.push('manual_price');
  const canonicalUrl = [product?.url, canonical, meta('og:url')].flatMap(value => {
    if (typeof value !== 'string') return [];
    const resolved = URL.parse(value, source);
    const safe = resolved && cleanImportUrl(resolved.href);
    return safe && permits(safe) ? [safe.href] : [];
  })[0];
  const availabilityByName = new Map<string, LinkImportObservation['availability']>([
    ['InStock', 'in-stock'], ['OutOfStock', 'out-of-stock'], ['LimitedAvailability', 'limited'], ['BackOrder', 'backorder'], ['PreOrder', 'preorder'],
  ]);
  const availability = !ambiguous && typeof offer?.availability === 'string'
    ? availabilityByName.get(offer.availability.replace(/^https?:\/\/schema\.org\//, '')) : undefined;
  return linkImportObservationSchema.parse({
    title: plainText(product?.name, 200) ?? plainText(meta('og:title'), 200) ?? title,
    merchant,
    url: canonicalUrl ?? source.href,
    sourceUrl: source.href,
    observedAt,
    kind,
    priceCents,
    availability,
    description: plainText(product?.description, 500) ?? plainText(meta('og:description'), 500),
    shipping: unknownFee,
    tax: unknownFee,
    warnings,
  });
}
