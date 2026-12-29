import { z } from 'zod';
import { idParamsSchema } from './contracts.js';
import { isDatabaseText } from './receiptExpenses.js';

export const personalHistoryKinds = ['purchase', 'receipt'] as const;
export const personalHistoryStatuses = ['pending', 'approved', 'checkout', 'completed', 'cancelled', 'failed', 'refunded', 'revised'] as const;
const date = z.iso.date().refine(value => !value.startsWith('0000-'));
const id = idParamsSchema.shape.id;

export const personalHistoryCursorSchema = z.strictObject({
  date,
  kind: z.enum(personalHistoryKinds),
  id,
});

export const personalHistoryQuery = z.strictObject({
  kind: z.enum(personalHistoryKinds).optional(),
  status: z.enum(personalHistoryStatuses).optional(),
  group: id.optional(),
  from: date.optional(),
  to: date.optional(),
  search: z.string().trim().max(100).refine(isDatabaseText).optional(),
  before: z.string().max(512).optional(),
}).refine(input => !input.from || !input.to || input.from <= input.to);

export type PersonalHistoryEntry = {
  id: string;
  kind: (typeof personalHistoryKinds)[number];
  status: (typeof personalHistoryStatuses)[number];
  date: string;
  groupId: string | null;
  groupName: string | null;
  item: string;
  merchant: string | null;
  role: 'buyer' | 'payer' | 'participant' | 'organizer';
  mode: 'sandbox' | 'demo' | 'reported' | 'planned';
  ownShareCents: number | null;
  groupTotalCents: number | null;
  agreed: boolean;
  version: number;
  paymentActivity: 'reported' | 'confirmed' | 'disputed' | 'recipient_recorded' | 'corrected' | 'refund_requested' | 'refunded' | null;
};

export type PersonalHistoryPage = { entries: PersonalHistoryEntry[]; before: string | null };
