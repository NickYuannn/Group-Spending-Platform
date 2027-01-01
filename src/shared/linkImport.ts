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
]);

export function suggestLinkMerchant(input: string): string {
  const host = parsePublicHttpsUrl(input)?.hostname;
  return host ? (merchantNames.get(host) ?? host.replace(/^www\./, '')).slice(0, 100) : '';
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
