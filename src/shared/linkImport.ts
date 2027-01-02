import { z } from 'zod';
import { manualOfferSchema, persistedCentsSchema, persistedFeeSchema } from './discovery.js';

export const bookingOfferSourceName = 'Reviewed booking total';

/** Checks public HTTPS link format without resolving the host or altering the destination. */
export function parsePublicHttpsUrl(input: string): URL | null {
  const value = input.trim();
  if (value.length > 2048 || !/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?#]|$)/i.test(value)
    || /[\s\\\p{Cc}]/u.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.port || url.username || url.password) return null;
  const host = url.hostname;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host)
    || /\.(?:localhost|local|internal|home|lan|onion|invalid|test|arpa)$/.test(host)) return null;
  return url;
}

export function cleanImportUrl(input: string): URL | null {
  const url = parsePublicHttpsUrl(input);
  if (!url) return null;
  url.hash = '';
  const tracking = [...url.searchParams.keys()].filter(key => /^(?:utm_.*|gclid|fbclid|msclkid|mc_cid|mc_eid)$/i.test(key));
  for (const key of tracking) url.searchParams.delete(key);
  return url.href.length <= 2048 ? url : null;
}

export function sameImportLocation(left: string, right: string): boolean {
  const a = cleanImportUrl(left);
  const b = cleanImportUrl(right);
  return !!a && !!b && a.origin === b.origin && a.pathname === b.pathname;
}

const merchantNames = new Map([
  ['amazon.com', 'Amazon'], ['www.amazon.com', 'Amazon'],
  ['amazon.ca', 'Amazon'], ['www.amazon.ca', 'Amazon'],
  ['amazon.co.uk', 'Amazon'], ['www.amazon.co.uk', 'Amazon'],
  ['bestbuy.com', 'Best Buy'], ['www.bestbuy.com', 'Best Buy'],
  ['walmart.com', 'Walmart'], ['www.walmart.com', 'Walmart'],
  ['ikea.com', 'IKEA'], ['www.ikea.com', 'IKEA'],
  ['target.com', 'Target'], ['www.target.com', 'Target'],
  ['costco.com', 'Costco'], ['www.costco.com', 'Costco'],
]);

const shortLinkHosts = new Set(['a.co', 'amzn.to', 'bit.ly', 'goo.gl', 'ow.ly', 'shorturl.at', 't.co', 'tinyurl.com']);
const productRoutes = new Set(['product', 'products', 'item', 'items', 'p']);
const nonProductToken = /^(?:account|auth|cart|checkout|collection|collections|forgot|login|logout|orders?|password|recovery|redirect|ref|referrer|register|reset|search|session|share|signin|signup|sku|token|track|tracking|utm)$/i;

function productSlug(url: URL, merchant: string | undefined): string | undefined {
  const path = url.pathname.replace(/^\/|\/$/g, '').split('/');
  if (merchant === 'Amazon') {
    const [slug, route, asin, ref] = path;
    const validTail = path.length === 3 || (path.length === 4 && /^ref=[A-Za-z0-9._-]+$/i.test(ref));
    return validTail && route === 'dp' && /^[A-Z0-9]{10}$/i.test(asin) ? slug : undefined;
  }
  if (merchant === 'Target') {
    const [route, slug, divider, id] = path;
    return path.length === 4 && route === 'p' && divider === '-' && /^A-\d{5,12}$/.test(id) ? slug : undefined;
  }
  if (merchant === 'Best Buy') {
    const [route, slug, id] = path;
    return path.length === 3 && route === 'product' && /^(?=[A-Z0-9]*\d)[A-Z0-9]{6,12}$/i.test(id) ? slug : undefined;
  }
  if (merchant === 'Walmart') {
    const [route, slug, id] = path;
    return path.length === 3 && route === 'ip' && /^\d{5,15}$/.test(id) ? slug : undefined;
  }
  if (merchant === 'Costco') {
    const [route, divider, slug, id] = path;
    return path.length === 4 && route === 'p' && divider === '-' && /^\d{5,15}$/.test(id) ? slug : undefined;
  }
  if (merchant === 'IKEA') {
    const [country, language, route, slug] = path;
    return path.length === 4 && /^[a-z]{2}$/.test(country) && /^[a-z]{2}$/.test(language) && route === 'p'
      ? slug.match(/^(.+)-s?\d{8}$/i)?.[1] : undefined;
  }
  return path.length === 2 && productRoutes.has(path[0]) ? path[1] : undefined;
}

function titleFromSlug(slug: string | undefined): string {
  if (!slug) return '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(slug).normalize('NFC');
  } catch {
    return '';
  }
  if (decoded.length > 200 || !/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._'-]*$/u.test(decoded)) return '';
  const words = decoded.split(/[ _-]+/);
  if (words.some(word => !word || nonProductToken.test(word) || /^[a-f\d]{8,}$/i.test(word) && /\d/.test(word))) return '';
  if (words.length < 2 || !words.some(word => /\p{L}{2,}/u.test(word) && !/\d/.test(word))) return '';
  // Preserve the separator in familiar model names such as WH-1000XM5.
  const title = decoded.replace(/\b([A-Z]{2,5})-(\d+[A-Z][A-Z0-9]*)\b/g, '$1\u2011$2')
    .split(/[ _-]+/).join(' ').replaceAll('\u2011', '-');
  return title.replace(/^\p{Ll}/u, letter => letter.toUpperCase());
}

export function suggestLinkDetails(input: string): { item: string; merchant: string } {
  const url = parsePublicHttpsUrl(input);
  const displayHost = url?.hostname.replace(/^www\./, '');
  if (!url || !displayHost || shortLinkHosts.has(displayHost)) return { item: '', merchant: '' };
  const knownMerchant = merchantNames.get(url.hostname);
  return {
    item: titleFromSlug(productSlug(url, knownMerchant)),
    merchant: (knownMerchant ?? displayHost).slice(0, 100),
  };
}

export const linkImportRequestSchema = z.object({ url: z.string().max(2048) }).strict();
export const linkImportObservationSchema = z.object({
  title: manualOfferSchema.shape.title.optional(),
  merchant: manualOfferSchema.shape.merchant,
  url: manualOfferSchema.shape.url,
  sourceUrl: manualOfferSchema.shape.url,
  observedAt: z.iso.datetime(),
  kind: z.enum(['product', 'booking']),
  priceCents: persistedCentsSchema.optional(),
  shipping: persistedFeeSchema,
  tax: persistedFeeSchema,
  description: z.string().trim().min(1).max(500).optional(),
  availability: z.enum(['in-stock', 'out-of-stock', 'limited', 'backorder', 'preorder']).optional(),
  warnings: z.array(z.enum(['manual_price', 'currency', 'ambiguous', 'booking_total', 'unknown_fees'])),
}).strict();
export type LinkImportObservation = z.infer<typeof linkImportObservationSchema>;
export type LinkImportResult =
  | { status: 'ok' | 'partial'; observation: LinkImportObservation; proof: string }
  | { status: 'invalid' | 'unsupported' | 'blocked' | 'unavailable' | 'timeout' | 'rate_limited'; kind?: LinkImportObservation['kind'] };
