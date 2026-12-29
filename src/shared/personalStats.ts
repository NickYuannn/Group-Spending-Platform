import { z } from 'zod';

export const personalStatsModes = ['reported', 'sandbox'] as const;
export type PersonalStatsMode = (typeof personalStatsModes)[number];

export const personalStatsPeriods = ['all', 'last_30_days', 'this_year', 'custom'] as const;
export type PersonalStatsPeriod = (typeof personalStatsPeriods)[number];

const dateSchema = z.iso.date().refine(value => !value.startsWith('0000-'), 'Invalid date');

export const personalStatsQuerySchema = z.strictObject({
  mode: z.enum(personalStatsModes).default('reported'),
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

export type PersonalStatsQuery = z.infer<typeof personalStatsQuerySchema>;

export function resolveStatsDateRange(
  input: Pick<PersonalStatsQuery, 'period' | 'from' | 'to'>,
  todayUtc: string,
): { period: PersonalStatsPeriod; from: string | null; to: string | null } {
  if (input.from || input.to || input.period === 'custom') {
    return { period: 'custom', from: input.from ?? null, to: input.to ?? null };
  }
  if (input.period === 'last_30_days') {
    const end = new Date(`${todayUtc}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() - 29);
    return { period: 'last_30_days', from: end.toISOString().slice(0, 10), to: todayUtc };
  }
  if (input.period === 'this_year') {
    const year = todayUtc.slice(0, 4);
    return { period: 'this_year', from: `${year}-01-01`, to: `${year}-12-31` };
  }
  return { period: 'all', from: null, to: null };
}

export type MonthlySpendingTrend = {
  month: string;
  spendingCents: number;
  count: number;
};

export type GroupSpendingBreakdown = {
  groupId: string | null;
  groupName: string;
  spendingCents: number;
  count: number;
};

export type CategorySpendingBreakdown = {
  category: string;
  spendingCents: number;
  count: number;
};

export type PersonalReimbursementOwed = {
  confirmedRemainingCents: number;
  selfReportedPendingCents: number;
  disputedCents: number;
  pendingCommitmentsCents: number;
};

export type PersonalReimbursementOwedToYou = {
  confirmedRemainingCents: number;
  selfReportedPendingCents: number;
  disputedCents: number;
};

export type PersonalStatsResponse = {
  mode: PersonalStatsMode;
  period: PersonalStatsPeriod;
  range: { from: string | null; to: string | null };
  currency: 'USD';
  bankVerified: false;
  isSimulated: boolean;
  label: string;
  personalSpendingCents: number;
  purchaseCount: number;
  receiptCount: number;
  averageContributionCents: number | null;
  buyerOrPayerCount: number;
  fullGroupValueCents: number;
  frontedTotalCents: number;
  monthlyTrends: MonthlySpendingTrend[];
  byGroup: GroupSpendingBreakdown[];
  byCategory: CategorySpendingBreakdown[];
  reimbursements: {
    youOwe: PersonalReimbursementOwed;
    owedToYou: PersonalReimbursementOwedToYou;
  };
};

export function hasAnyPersonalStatsActivity(stats: PersonalStatsResponse): boolean {
  const { youOwe, owedToYou } = stats.reimbursements;
  return (
    stats.purchaseCount > 0
    || stats.receiptCount > 0
    || stats.personalSpendingCents > 0
    || stats.fullGroupValueCents > 0
    || stats.frontedTotalCents > 0
    || youOwe.confirmedRemainingCents > 0
    || youOwe.selfReportedPendingCents > 0
    || youOwe.disputedCents > 0
    || youOwe.pendingCommitmentsCents > 0
    || owedToYou.confirmedRemainingCents > 0
    || owedToYou.selfReportedPendingCents > 0
    || owedToYou.disputedCents > 0
  );
}
