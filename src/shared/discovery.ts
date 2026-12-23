import { z } from 'zod';

// Merchant links are displayed only; the server never fetches user-supplied URLs.
export const merchantUrlSchema = z.url().max(2048).refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}, 'Expected an HTTPS merchant URL without credentials');
export const centsSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const feeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('known'), cents: centsSchema }).strict(),
  z.object({ status: z.literal('unknown') }).strict(),
]);
export const manualOfferSchema = z.object({
  title: z.string().trim().min(1).max(200), merchant: z.string().trim().min(1).max(100),
  url: merchantUrlSchema, priceCents: centsSchema, currency: z.literal('USD'),
  shipping: feeSchema, tax: feeSchema,
}).strict();
export const catalogEntrySchema = manualOfferSchema.extend({
  id: z.string().trim().min(1).max(100), observedAt: z.iso.datetime(),
  sourceUrl: merchantUrlSchema,
}).strict();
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
export type Catalog = z.infer<typeof catalogSchema>;
export type CatalogEntry = z.infer<typeof catalogEntrySchema>;
export type ProductOffer = z.infer<typeof manualOfferSchema> & {
  id: string; observedAt: string; retrievedAt: string;
  provenance: { kind: 'catalog' | 'manual'; sourceName: string; sourceUrl: string; verified: false };
};
