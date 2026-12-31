import { z } from 'zod';
import {
  personalStatsModes,
  personalStatsPeriods,
  type CategorySpendingBreakdown,
} from './personalStats.js';

/**
 * Shared, pure spending aggregation for the group spending overview (#140) and the
 * existing personal statistics (#83). This is the single source of truth for "what
 * counts as spent": the server classifies each eligible proposal/receipt into a
 * {@link SpendingItem} once (cancelled/unapproved already excluded, revisions and
 * recurring-as-receipt deduplicated by the SQL that builds the rows), and these
 * functions accumulate integer cents without re-deriving eligibility.
 *
 * Nothing here performs I/O or mutates its inputs. A logical item contributes at most
 * once to each total, so template occurrences, reimbursements, payer advances and
 * proposal versions are never double-counted — the caller passes one item per logical
 * purchase/receipt at its current version.
 */

export const UNCATEGORIZED = 'Uncategorized';

export const groupSpendingModes = personalStatsModes;
export type GroupSpendingMode = (typeof groupSpendingModes)[number];

const dateSchema = z.iso.date().refine(value => !value.startsWith('0000-'), 'Invalid date');

export const groupSpendingQuerySchema = z.strictObject({
  mode: z.enum(groupSpendingModes).default('reported'),
  period: z.enum(personalStatsPeriods).optional(),
  from: dateSchema.optional(),
  to: dateSchema.optional(),
}).superRefine((input, ctx) => {
  if (input.from && input.to && input.from > input.to) {
    ctx.addIssue({ code: 'custom', message: 'Start date must be on or before end date', path: ['from'] });
  }
  if (input.period === 'custom' && !input.from && !input.to) {
    ctx.addIssue({ code: 'custom', message: 'Provide a start or end date for a custom period', path: ['period'] });
  }
  if (input.period && input.period !== 'custom' && (input.from || input.to)) {
    ctx.addIssue({ code: 'custom', message: 'Do not combine preset period with custom dates', path: ['period'] });
  }
});
export type GroupSpendingQuery = z.infer<typeof groupSpendingQuerySchema>;

/** One logical finalized purchase or receipt at its current version. */
export type SpendingItem = {
  kind: 'purchase' | 'receipt';
  /** `YYYY-MM-DD` spending date already resolved to UTC by the caller. */
  day: string;
  /** Full item total in integer cents (counted once toward the group total). */
  fullTotalCents: number;
  /** The viewer's own allocated share in integer cents (0 when the viewer does not participate). */
  ownShareCents: number;
  /** Optional category label; absent/blank is reported as {@link UNCATEGORIZED}. */
  category?: string | null;
};

/** Inclusive day-range filter shared with personal statistics. */
export function spendingInDateRange(day: string, from: string | null, to: string | null): boolean {
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}

function normalizeCategory(category: string | null | undefined): string {
  const trimmed = (category ?? '').trim();
  return trimmed.length > 0 ? trimmed : UNCATEGORIZED;
}

export type GroupSpendingTotals = {
  /** Sum of full item totals for items in range (actual group spending). */
  totalSpentCents: number;
  /** Sum of the viewer's own allocated shares for items in range. */
  viewerShareCents: number;
  purchaseCount: number;
  receiptCount: number;
  byCategory: CategorySpendingBreakdown[];
};

/**
 * Accumulate group spending from already-classified items. Every item is finalized
 * actual spending; planned/pending amounts are tracked separately by the caller and
 * are never mixed in here. Category rows sum full item totals and sort by amount
 * descending, then name, for a deterministic breakdown.
 */
export function aggregateGroupSpending(
  items: readonly SpendingItem[],
  range: { from: string | null; to: string | null },
): GroupSpendingTotals {
  let totalSpentCents = 0;
  let viewerShareCents = 0;
  let purchaseCount = 0;
  let receiptCount = 0;
  const categoryMap = new Map<string, CategorySpendingBreakdown>();

  for (const item of items) {
    if (!spendingInDateRange(item.day, range.from, range.to)) continue;
    const fullTotalCents = Math.max(0, Math.trunc(item.fullTotalCents));
    const ownShareCents = Math.max(0, Math.trunc(item.ownShareCents));
    totalSpentCents += fullTotalCents;
    viewerShareCents += ownShareCents;
    if (item.kind === 'purchase') purchaseCount += 1;
    else receiptCount += 1;

    const category = normalizeCategory(item.category);
    const existing = categoryMap.get(category);
    if (existing) {
      existing.spendingCents += fullTotalCents;
      existing.count += 1;
    } else {
      categoryMap.set(category, { category, spendingCents: fullTotalCents, count: 1 });
    }
  }

  const byCategory = [...categoryMap.values()].sort((a, b) =>
    b.spendingCents - a.spendingCents || a.category.localeCompare(b.category),
  );

  return { totalSpentCents, viewerShareCents, purchaseCount, receiptCount, byCategory };
}

/** Wire shape returned by `GET /api/groups/:id/spending`. */
export type GroupSpendingResponse = {
  groupId: string;
  groupName: string;
  archivedAt: string | null;
  mode: GroupSpendingMode;
  period: (typeof personalStatsPeriods)[number];
  range: { from: string | null; to: string | null };
  currency: 'USD';
  bankVerified: false;
  isSimulated: boolean;
  label: string;
  totalSpentCents: number;
  viewerShareCents: number;
  purchaseCount: number;
  receiptCount: number;
  byCategory: CategorySpendingBreakdown[];
  plannedTotalCents: number;
  plannedViewerShareCents: number;
  grossOwedByViewerCents: number;
  grossReceivableByViewerCents: number;
};
