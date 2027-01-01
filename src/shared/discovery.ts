import { z } from 'zod';
import { MAX_CENTS } from './allocation.js';

// Offer links are display-only. Link import has a separate, narrower source policy.
export const merchantUrlSchema = z.url().max(2048).refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}, 'Expected an HTTPS merchant URL without credentials');
export const centsSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const persistedCentsSchema = z.number().int().min(0).max(MAX_CENTS);
export const feeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('known'), cents: centsSchema }).strict(),
  z.object({ status: z.literal('unknown') }).strict(),
]);
export const persistedFeeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('known'), cents: persistedCentsSchema }).strict(),
  z.object({ status: z.literal('unknown') }).strict(),
]);
export const manualEstimateSourceName = 'User-entered estimate';

export const manualOfferSchema = z.object({
  title: z.string().trim().min(1).max(200), merchant: z.string().trim().min(1).max(100),
  url: merchantUrlSchema, priceCents: centsSchema, currency: z.literal('USD'),
  shipping: feeSchema, tax: feeSchema,
}).strict();
export const persistedManualOfferSchema = z.object({
  title: z.string().trim().min(1).max(200), merchant: z.string().trim().min(1).max(100),
  url: merchantUrlSchema, priceCents: persistedCentsSchema, currency: z.literal('USD'),
  shipping: persistedFeeSchema, tax: persistedFeeSchema,
}).strict();
export const catalogProductSchema = z.object({
  id: z.string().trim().min(1).max(100).regex(/^[a-z0-9-]+$/),
  category: z.enum(['electronics', 'kitchen-appliances', 'furniture', 'household-essentials', 'gaming', 'outdoor-equipment']),
  brand: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500),
  specifications: z.record(z.string().trim().min(1).max(40), z.string().trim().min(1).max(100)).refine(value => Object.keys(value).length <= 12),
  imagePath: z.string().regex(/^\/catalog\/synthetic\/products\/[a-z0-9-]+\.svg$/),
}).strict();
export const catalogAvailabilitySchema = z.enum(['in-stock', 'limited', 'backorder']);
export const offerSelectionSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('catalog'), offerId: z.string().trim().min(1).max(100) }).strict(),
  z.object({
    source: z.literal('manual'), offer: persistedManualOfferSchema,
    importProof: z.string().min(1).max(7000).optional(),
    bookingTotalConfirmed: z.literal(true).optional(),
  }).strict(),
  z.object({ source: z.literal('existing'), id: z.uuid() }).strict(),
]);
export const catalogEntrySchema = manualOfferSchema.extend({
  id: z.string().trim().min(1).max(100), observedAt: z.iso.datetime(),
  sourceUrl: merchantUrlSchema,
  product: catalogProductSchema.optional(),
  listPriceCents: centsSchema.optional(),
  discountPercent: z.number().int().min(0).max(100).optional(),
  availability: catalogAvailabilitySchema.optional(),
}).strict().superRefine((offer, ctx) => {
  if (offer.listPriceCents !== undefined && offer.listPriceCents < offer.priceCents) {
    ctx.addIssue({ code: 'custom', path: ['listPriceCents'], message: 'List price must be at least the offer price' });
  }
  if (offer.discountPercent !== undefined) {
    if (offer.listPriceCents === undefined) {
      ctx.addIssue({ code: 'custom', path: ['discountPercent'], message: 'A discount requires a list price' });
    } else if (Math.round(offer.listPriceCents * (100 - offer.discountPercent) / 100) !== offer.priceCents) {
      ctx.addIssue({ code: 'custom', path: ['discountPercent'], message: 'Discount must match the list and offer prices' });
    }
  }
});
export const catalogSchema = z.object({
  sourceName: z.string().trim().min(1).max(200),
  permission: z.object({
    basis: z.enum(['owned', 'licensed', 'permission-granted']),
    reference: z.string().trim().min(1).max(1000),
  }).strict(),
  offers: z.array(catalogEntrySchema).max(10000),
}).strict().superRefine((catalog, ctx) => {
  if (new Set(catalog.offers.map(offer => offer.id)).size !== catalog.offers.length) {
    ctx.addIssue({ code: 'custom', path: ['offers'], message: 'Catalog offer IDs must be unique' });
  }
});
export const searchSchema = z.object({ q: z.string().trim().min(1).max(200) }).strict();
export const catalogBrowseSchema = z.object({
  q: z.string().trim().max(200).default(''),
  category: catalogProductSchema.shape.category.optional(),
  availability: catalogAvailabilitySchema.optional(),
  sort: z.enum(['name', 'price-low', 'price-high']).default('name'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict();
export type CatalogBrowseQuery = z.infer<typeof catalogBrowseSchema>;
export type Fee = z.infer<typeof feeSchema>;
export type ManualOffer = z.infer<typeof manualOfferSchema>;
export type OfferSelection = z.infer<typeof offerSelectionSchema>;
export type Catalog = z.infer<typeof catalogSchema>;
export type CatalogEntry = z.infer<typeof catalogEntrySchema>;
export type CatalogProduct = z.infer<typeof catalogProductSchema>;
export type ProductOffer = z.infer<typeof manualOfferSchema> & {
  id: string; observedAt: string; retrievedAt: string;
  provenance: { kind: 'catalog' | 'manual'; sourceName: string; sourceUrl: string; verified: false };
  product?: CatalogProduct; listPriceCents?: number; discountPercent?: number; availability?: z.infer<typeof catalogAvailabilitySchema>;
};
export type ProductOfferSnapshot = ProductOffer & { externalId?: string | null };

export type CatalogBrowseResult = {
  products: { product: CatalogProduct; title: string; fromPriceCents: number; offers: ProductOffer[] }[];
  page: number;
  pageCount: number;
  total: number;
};

export const SYNTHETIC_RETAILERS = [
  { id: 'northstar', name: 'Northstar Market' },
  { id: 'juniper', name: 'Juniper Supply' },
  { id: 'fieldnote', name: 'Fieldnote Goods' },
  { id: 'hearth', name: 'Hearth & Hike' },
  { id: 'pixel', name: 'Pixel Harbor Shop' },
  { id: 'common', name: 'Common Room Store' },
] as const;

export function isDemoMerchantUrl(value: string | null, kind?: string | null): boolean {
  const domain = value ? URL.parse(value)?.hostname.replace(/\.$/, '') : undefined;
  if (!domain) return false;
  if (SYNTHETIC_RETAILERS.some(retailer => domain === retailer.id + '.example')) return true;
  return kind === 'catalog' && (domain === 'example' || domain.endsWith('.example'));
}

export function isDemoOffer(offer: ProductOffer): boolean {
  return isDemoMerchantUrl(offer.url, offer.provenance.kind);
}

const SYNTHETIC_OFFER_IMAGE_RE = /^(synth-(?:electronics|kitchen-appliances|furniture|household-essentials|gaming|outdoor-equipment)-\d{3})-[a-z0-9-]+$/;

/** Returns a safe local product image path for synthetic catalog offers, or null otherwise. */
export function resolveLocalOfferImagePath(externalId: string | null | undefined): string | null {
  if (typeof externalId !== 'string') return null;
  const match = SYNTHETIC_OFFER_IMAGE_RE.exec(externalId);
  return match ? `/catalog/synthetic/products/${match[1]}.svg` : null;
}

/** Computes the known subtotal without ever treating unknown fees as zero. */
export function knownOfferSubtotalCents(offer: Pick<ManualOffer, 'priceCents' | 'shipping' | 'tax'>): {
  knownCents: number; hasUnknownFees: boolean; allInCents: number | null;
} {
  let knownCents = offer.priceCents;
  let hasUnknownFees = false;
  for (const fee of [offer.shipping, offer.tax]) {
    if (fee.status === 'known') knownCents += fee.cents;
    else hasUnknownFees = true;
  }
  const allInCents = !hasUnknownFees && Number.isSafeInteger(knownCents) && knownCents <= MAX_CENTS ? knownCents : null;
  return { knownCents, hasUnknownFees, allInCents };
}
