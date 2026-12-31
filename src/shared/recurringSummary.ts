import {
  recurringMaximumShares,
  type RecurringInstanceView,
  type RecurringTemplateView,
} from './recurring.js';

/**
 * Pure, view-model helpers for the dedicated group Recurring Costs section (#112).
 *
 * These functions never mutate their inputs and never perform I/O. They turn the
 * template and instance views the server already returns into a dashboard summary:
 * state buckets, the viewer's estimated share, upcoming vs. prior bills, and
 * outstanding balances. They deliberately keep known totals and estimated/unknown
 * variable amounts distinct, and never add template figures to instance figures so
 * the same logical cost is not counted twice.
 */

export type RecurringStateBucket = 'active' | 'pending' | 'paused' | 'ended';

export const RECURRING_STATE_ORDER: RecurringStateBucket[] = ['active', 'pending', 'paused', 'ended'];

export const RECURRING_STATE_LABELS: Record<RecurringStateBucket, string> = {
  active: 'Active',
  pending: 'Pending approval',
  paused: 'Paused',
  ended: 'Ended',
};

/** The viewer's share of a template: a known fixed amount, or an estimated cap, or unknown. */
export type ShareEstimate =
  | { kind: 'known'; cents: number }
  | { kind: 'estimate'; cents: number }
  | { kind: 'unknown' };

/** A participant key for a registered user, as used throughout recurring terms. */
function userKey(userId: string): string {
  return 'u:' + userId;
}

/**
 * The viewer's own share of a template.
 * - fixed amount: known exact cents.
 * - variable with a cap: an estimated upper bound (never presented as a settled amount).
 * - variable without a cap: unknown until the payer records the bill.
 * Returns null when the viewer does not participate in the template.
 */
export function viewerShareEstimate(
  template: RecurringTemplateView,
  userId: string,
): ShareEstimate | null {
  const key = userKey(userId);
  if (!template.terms.participantKeys.includes(key)) return null;
  if (template.terms.amount.kind === 'variable' && template.terms.amount.capCents === null) {
    return { kind: 'unknown' };
  }
  const shares = recurringMaximumShares(template.terms);
  if (shares === null) return { kind: 'unknown' };
  const share = shares.find(entry => entry.userId === key);
  if (!share) return { kind: 'unknown' };
  return template.terms.amount.kind === 'fixed'
    ? { kind: 'known', cents: share.amountCents }
    : { kind: 'estimate', cents: share.amountCents };
}

/** The scheduled date of the next not-yet-locked instance for a template, if any. */
export function nextOccurrence(
  templateId: string,
  instances: RecurringInstanceView[],
): string | null {
  const upcoming = instances
    .filter(instance =>
      instance.templateId === templateId
      && instance.status !== 'LOCKED'
      && instance.status !== 'SKIPPED'
      && instance.status !== 'DECLINED')
    .map(instance => instance.scheduledDate)
    .sort();
  return upcoming[0] ?? null;
}

export type RecurringTemplateSummary = {
  template: RecurringTemplateView;
  bucket: RecurringStateBucket;
  nextOccurrence: string | null;
  viewerShare: ShareEstimate | null;
  payerName: string;
  amountKind: 'fixed' | 'variable';
  needsRevision: boolean;
};

function templateBucket(state: RecurringTemplateView['state']): RecurringStateBucket {
  return state;
}

/** Stable comparison so equal-bucket templates keep a deterministic order by title then id. */
function compareTemplates(a: RecurringTemplateView, b: RecurringTemplateView): number {
  const byTitle = a.terms.title.localeCompare(b.terms.title);
  return byTitle !== 0 ? byTitle : a.id.localeCompare(b.id);
}

export function summarizeTemplates(
  templates: RecurringTemplateView[],
  instances: RecurringInstanceView[],
  userId: string,
): RecurringTemplateSummary[] {
  return [...templates]
    .sort((a, b) => {
      const byBucket = RECURRING_STATE_ORDER.indexOf(templateBucket(a.state))
        - RECURRING_STATE_ORDER.indexOf(templateBucket(b.state));
      return byBucket !== 0 ? byBucket : compareTemplates(a, b);
    })
    .map(template => {
      const payer = template.participants.find(person => person.key === template.terms.payerKey);
      return {
        template,
        bucket: templateBucket(template.state),
        nextOccurrence: nextOccurrence(template.id, instances),
        viewerShare: viewerShareEstimate(template, userId),
        payerName: payer?.name ?? 'Former member',
        amountKind: template.terms.amount.kind,
        needsRevision: template.needsRevision,
      };
    });
}

export type RecurringStateCounts = Record<RecurringStateBucket, number>;

export function countByState(templates: RecurringTemplateView[]): RecurringStateCounts {
  const counts: RecurringStateCounts = { active: 0, pending: 0, paused: 0, ended: 0 };
  for (const template of templates) counts[templateBucket(template.state)] += 1;
  return counts;
}

/**
 * Split instances into upcoming (not yet locked into an expense) and prior (locked, declined,
 * or skipped), each sorted so the most relevant period is first. A bill is only ever counted in
 * one list, never both.
 */
export function partitionInstances(instances: RecurringInstanceView[]): {
  upcoming: RecurringInstanceView[];
  prior: RecurringInstanceView[];
} {
  const upcoming: RecurringInstanceView[] = [];
  const prior: RecurringInstanceView[] = [];
  for (const instance of instances) {
    if (instance.status === 'LOCKED' || instance.status === 'DECLINED' || instance.status === 'SKIPPED') {
      prior.push(instance);
    } else {
      upcoming.push(instance);
    }
  }
  upcoming.sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate));
  prior.sort((a, b) => b.scheduledDate.localeCompare(a.scheduledDate));
  return { upcoming, prior };
}

export type OutstandingSummary = {
  /** Confirmed-but-unpaid cents the viewer owes across locked recurring bills. */
  viewerOwesCents: number;
  /** Confirmed-but-unpaid cents others owe the viewer as payer across locked recurring bills. */
  owedToViewerCents: number;
  /** Count of locked bills with any outstanding confirmed balance involving the viewer. */
  openBillCount: number;
};

/**
 * Outstanding confirmed balances for the viewer, derived only from locked instances' obligations.
 * Estimated or unknown variable amounts never contribute: an obligation exists only after a bill
 * is recorded, approved, and locked. This reads from the same obligation data the settlement UI
 * uses, so it does not introduce a second source of truth for debts.
 *
 * `userId` here is a bare user id (e.g. the value behind a `u:` participant key), matching the
 * `userId`/`recipientUserId` fields on {@link RecurringInstanceView}'s obligations — not the
 * `u:`-prefixed participant key used by {@link viewerShareEstimate}.
 */
export function outstandingForViewer(
  instances: RecurringInstanceView[],
  userId: string,
): OutstandingSummary {
  let viewerOwesCents = 0;
  let owedToViewerCents = 0;
  const openBills = new Set<string>();
  for (const instance of instances) {
    if (instance.status !== 'LOCKED') continue;
    for (const obligation of instance.obligations) {
      const outstanding = Math.max(0, obligation.outstandingCents - obligation.pendingReportCents);
      if (outstanding <= 0) continue;
      if (obligation.userId === userId) {
        viewerOwesCents += outstanding;
        openBills.add(instance.id);
      }
      if (obligation.recipientUserId === userId) {
        owedToViewerCents += outstanding;
        openBills.add(instance.id);
      }
    }
  }
  return { viewerOwesCents, owedToViewerCents, openBillCount: openBills.size };
}
