import { z } from 'zod';
import { receiptDraftSchema } from './receiptExpenses.js';

const draft = receiptDraftSchema.shape;
const line = draft.items.element.shape;
const privateLine = /\b(?:card|visa|mastercard|amex|debit|credit|last four|authorization|account|loyalty|member id|customer|server|cashier|receipt no|phone|email)\b|@[^\s]+\.[^\s]+|\d(?:[ -]*\d){8,}|[*x]{3,}\s*\d|[€£¥]|\b(?:EUR|GBP|CAD|AUD|JPY)\b/iu;
export const isReceiptOcrText = (value: string) => !privateLine.test(value);

export const ocrAmountKeys = ['subtotalCents', 'discountCents', 'taxCents', 'feeCents', 'tipCents', 'totalCents'] as const;
const amountFields = {
  subtotalCents: draft.totalCents.nullable(),
  discountCents: draft.discountCents.nullable(),
  taxCents: draft.taxCents.nullable(),
  feeCents: draft.feeCents.nullable(),
  tipCents: draft.tipCents.nullable(),
  totalCents: draft.totalCents.nullable(),
};

export const ocrLineSchema = z.strictObject({
  description: line.description.refine(isReceiptOcrText, 'Remove private receipt text'),
  quantity: line.quantity.nullable(),
  unitCents: line.unitCents.nullable(),
  lineCents: line.lineCents.nullable(),
  discountCents: line.discountCents.nullable(),
  uncertain: z.boolean(),
});

export const receiptOcrSchema = z.strictObject({
  merchant: draft.merchant.refine(isReceiptOcrText, 'Remove private receipt text').nullable(),
  purchasedOn: draft.purchasedOn.nullable(),
  items: z.array(ocrLineSchema).max(200),
  ...amountFields,
  unsupportedCurrency: z.literal(true).optional(),
  uncertainFields: z.array(z.enum(['merchant', 'purchasedOn', ...ocrAmountKeys])).max(8),
}).refine(receipt => !receipt.unsupportedCurrency || (
  receipt.items.length === 0 && ocrAmountKeys.every(key => receipt[key] === null)
), 'Unsupported currency cannot include amount suggestions');

export type OcrReceipt = z.infer<typeof receiptOcrSchema>;
export type OcrLine = z.infer<typeof ocrLineSchema>;
export type OcrAmountKey = typeof ocrAmountKeys[number];

export function receiptOcrWarnings(receipt: OcrReceipt) {
  const missingFields = (['merchant', 'purchasedOn', ...ocrAmountKeys] as const).filter(field => receipt[field] === null);
  const missingRows = receipt.items.flatMap((item, row) =>
    item.quantity === null || item.unitCents === null || item.lineCents === null || item.discountCents === null ? [row] : []);
  const uncertainRows = receipt.items.flatMap((item, row) => item.uncertain ? [row] : []);
  const duplicateRows: number[] = [];
  const counts = new Map<string, number>();
  const rowKeys = receipt.items.map(item => JSON.stringify([
    item.description.toLowerCase().replace(/\s+/g, ' '), item.quantity, item.unitCents, item.lineCents, item.discountCents,
  ]));
  for (const key of rowKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
  rowKeys.forEach((key, row) => { if ((counts.get(key) ?? 0) > 1) duplicateRows.push(row); });

  const reconciliationErrors: string[] = [];
  let knownSubtotal = 0;
  receipt.items.forEach((item, row) => {
    if (item.lineCents !== null) knownSubtotal += item.lineCents;
    if (item.quantity !== null && item.unitCents !== null && item.discountCents !== null && item.lineCents !== null &&
        item.quantity * item.unitCents - item.discountCents !== item.lineCents) {
      reconciliationErrors.push(`Line ${row + 1} does not reconcile`);
    }
  });
  const { subtotalCents, discountCents, taxCents, feeCents, tipCents, totalCents } = receipt;
  const completeLines = receipt.items.length > 0 && receipt.items.every(item => item.lineCents !== null);
  if (subtotalCents !== null && knownSubtotal > subtotalCents) {
    reconciliationErrors.push('Detected lines exceed the printed subtotal');
  } else if (completeLines && subtotalCents !== null && knownSubtotal !== subtotalCents) {
    reconciliationErrors.push('Detected lines do not match the printed subtotal');
  }
  const subtotal = subtotalCents ?? (completeLines ? knownSubtotal : null);
  if (subtotal !== null && discountCents !== null && discountCents > subtotal) {
    reconciliationErrors.push('Detected discount exceeds the subtotal');
  }
  if (subtotal !== null && discountCents !== null && taxCents !== null && feeCents !== null &&
      tipCents !== null && totalCents !== null && subtotal - discountCents + taxCents + feeCents + tipCents !== totalCents) {
    reconciliationErrors.push('Detected amounts do not match the printed total');
  }
  return {
    missingFields,
    missingRows,
    noItems: receipt.items.length === 0,
    uncertainRows,
    duplicateRows,
    reconciliationErrors,
    unsupportedCurrency: receipt.unsupportedCurrency === true,
  };
}
