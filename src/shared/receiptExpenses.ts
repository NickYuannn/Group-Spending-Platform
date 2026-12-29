import { z } from 'zod';

const cents = z.number().int().min(0).max(2_147_483_647);
export const isDatabaseText = (value: string) => !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value);
const receiptUserId = z.string().min(1).max(128).refine(isDatabaseText, 'Invalid participant ID');
// Receipt descriptions only. Reject apparent card numbers even when spaced or hyphenated.
export const receiptText = z.string().trim().min(1).max(160)
  .refine(isDatabaseText, 'Invalid receipt text')
  .refine(value => !/\d(?:[ -]*\d){12,}/u.test(value), 'Remove payment card details');
export const receiptDateSchema = z.iso.date().refine(value => !value.startsWith('0000-'));
const receiptLineSchema = z.strictObject({
  description: receiptText,
  quantity: z.number().int().min(1).max(10_000),
  unitCents: cents,
  lineCents: cents,
  discountCents: cents,
});

export const receiptDraftSchema = z.strictObject({
  merchant: receiptText,
  purchasedOn: receiptDateSchema,
  currency: z.literal('USD'),
  payerId: receiptUserId,
  participantIds: z.array(receiptUserId).min(1).max(100),
  items: z.array(receiptLineSchema).min(1).max(200),
  discountCents: cents,
  taxCents: cents,
  feeCents: cents,
  tipCents: cents,
  totalCents: cents,
}).superRefine((draft, ctx) => {
  if (new Set(draft.participantIds).size !== draft.participantIds.length) {
    ctx.addIssue({ code: 'custom', path: ['participantIds'], message: 'Participants must be unique' });
  }
  if (!draft.participantIds.includes(draft.payerId)) {
    ctx.addIssue({ code: 'custom', path: ['payerId'], message: 'Include the original payer among participants' });
  }
});

export type ReceiptDraft = z.infer<typeof receiptDraftSchema>;
export const receiptEditSchema = z.strictObject({
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  receipt: receiptDraftSchema,
});

export function reconcileReceipt(receipt: ReceiptDraft) {
  const errors: string[] = [];
  let subtotalCents = 0;
  receipt.items.forEach((item, index) => {
    const lineCents = item.unitCents * item.quantity - item.discountCents;
    if (lineCents !== item.lineCents) {
      errors.push(`Line ${index + 1} does not match quantity × unit price minus line discount`);
    }
    subtotalCents += item.lineCents;
  });
  if (receipt.discountCents > subtotalCents) errors.push('Receipt discount exceeds the line subtotal');
  const calculatedTotalCents = subtotalCents - receipt.discountCents + receipt.taxCents + receipt.feeCents + receipt.tipCents;
  if (calculatedTotalCents !== receipt.totalCents) errors.push('Calculated total does not match the receipt total');
  return { subtotalCents, calculatedTotalCents, errors };
}
