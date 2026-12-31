export type DashboardItemKind = 'proposal' | 'receipt' | 'recurring';

export type DashboardSectionId =
  | 'looking_to_buy'
  | 'needs_attention'
  | 'in_progress'
  | 'ready_to_purchase'
  | 'purchased_unsettled'
  | 'completed'
  | 'cancelled';

export type DashboardFilter =
  | 'all'
  | 'looking_to_buy'
  | 'needs_attention'
  | 'awaiting_payment'
  | 'ready_to_purchase'
  | 'purchased_unsettled'
  | 'completed'
  | 'cancelled'
  | 'archived';

export type DashboardSort =
  | 'action_recent'
  | 'oldest'
  | 'price_desc'
  | 'price_asc'
  | 'outstanding_desc';

export type SettlementBadgeStatus =
  | 'none'
  | 'unpaid'
  | 'self_reported_unverified'
  | 'simulated_settled';

export type PurchaseDashboardItem = {
  id: string;
  item?: string;
  status: string;
  currentVersion: number;
  budgetCents?: number;
  totalCents?: number | null;
  currency?: string;
  yourShareCents?: number | null;
  isSimulated?: boolean;
  imagePath?: string | null;
  createdAt?: string | null;
  dueAt?: string | null;
  kind?: DashboardItemKind;
  mode?: 'sandbox' | 'pilot' | null;
  buyerId?: string | null;
  isBuyer?: boolean;
  isParticipant?: boolean;
  yourDecisionType?: string | null;
  approvedCount?: number;
  participantCount?: number;
  nonBuyerRequiredCents?: number | null;
  externalReportedCents?: number;
  yourExternalReportedCents?: number;
  sandboxSettledCents?: number;
  archivedAt?: string | null;
  archivedBy?: string | null;
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  cancellationReason?: string | null;
  createdBy?: string | null;
  claimedBy?: string | null;
  requirements?: string;
};

export type DashboardSectionDef = {
  id: DashboardSectionId;
  label: string;
  description: string;
};

export const DASHBOARD_SECTIONS: readonly DashboardSectionDef[] = [
  {
    id: 'looking_to_buy',
    label: 'Looking to buy',
    description: 'Things the group wants before choosing a product, price, or buyer.',
  },
  {
    id: 'needs_attention',
    label: 'Needs your attention',
    description: 'Items waiting for an action from you.',
  },
  {
    id: 'in_progress',
    label: 'In progress',
    description: 'Waiting for other participants or simulated funding.',
  },
  {
    id: 'ready_to_purchase',
    label: 'Ready to purchase',
    description: 'Approved or funded in simulation and ready for checkout.',
  },
  {
    id: 'purchased_unsettled',
    label: 'Purchased · unsettled',
    description: 'Purchased items with outstanding or unverified reimbursements.',
  },
  {
    id: 'completed',
    label: 'Completed',
    description: 'Obligations settled under shared rules.',
  },
  {
    id: 'cancelled',
    label: 'Cancelled & closed',
    description: 'Cancelled, expired, or refunded items.',
  },
];

export const DASHBOARD_SECTION_RANK: Readonly<Record<DashboardSectionId, number>> = {
  looking_to_buy: 0,
  needs_attention: 1,
  in_progress: 2,
  ready_to_purchase: 3,
  purchased_unsettled: 4,
  completed: 5,
  cancelled: 6,
};

export const DASHBOARD_FILTERS: readonly { id: DashboardFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'looking_to_buy', label: 'Looking to buy' },
  { id: 'needs_attention', label: 'Needs attention' },
  { id: 'awaiting_payment', label: 'Awaiting payment' },
  { id: 'ready_to_purchase', label: 'Ready to purchase' },
  { id: 'purchased_unsettled', label: 'Unsettled' },
  { id: 'completed', label: 'Completed' },
  { id: 'cancelled', label: 'Cancelled' },
  { id: 'archived', label: 'Archived' },
];

export const DASHBOARD_SORTS: readonly { id: DashboardSort; label: string }[] = [
  { id: 'action_recent', label: 'Action needed & newest' },
  { id: 'oldest', label: 'Oldest first' },
  { id: 'price_desc', label: 'Price: high to low' },
  { id: 'price_asc', label: 'Price: low to high' },
  { id: 'outstanding_desc', label: 'Outstanding: high to low' },
];

export const SETTLEMENT_BADGE_LABELS: Readonly<Record<Exclude<SettlementBadgeStatus, 'none'>, string>> = {
  unpaid: 'Unpaid',
  self_reported_unverified: 'Self-reported (unverified)',
  simulated_settled: 'Simulated settled',
};

export type ClassifiedDashboardItem<T extends PurchaseDashboardItem = PurchaseDashboardItem> = {
  item: T;
  kind: DashboardItemKind;
  section: DashboardSectionId;
  actionLabel: string | null;
  contextLabel: string | null;
  settlementStatus: SettlementBadgeStatus;
  settlementLabel: string | null;
  isSimulated: boolean;
  outstandingCents: number | null;
  yourRemainingToReportCents: number | null;
  awaitingPayment: boolean;
  hasOutstandingObligation: boolean;
};

export type DashboardSectionGroup<T extends PurchaseDashboardItem = PurchaseDashboardItem> = {
  id: DashboardSectionId;
  label: string;
  description: string;
  items: ClassifiedDashboardItem<T>[];
};

const SANDBOX_STATUSES = new Set([
  'AWAITING_FUNDING',
  'READY_FOR_CHECKOUT',
  'REFUND_PENDING',
  'REFUNDED',
]);

export function isSandboxStatus(status: string): boolean {
  return SANDBOX_STATUSES.has(status);
}

function compareCodepoints(a: string, b: string): number {
  const left = Array.from(a, char => char.codePointAt(0)!);
  const right = Array.from(b, char => char.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function compareNullableNumber(a: number | null, b: number | null, direction: 'asc' | 'desc'): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return direction === 'asc' ? a - b : b - a;
}

function resolveIsBuyer(item: PurchaseDashboardItem, currentUserId?: string | null): boolean {
  if (typeof item.isBuyer === 'boolean') return item.isBuyer;
  if (currentUserId && item.buyerId) return item.buyerId === currentUserId;
  return false;
}

function resolveIsParticipant(item: PurchaseDashboardItem, isBuyer: boolean): boolean {
  if (typeof item.isParticipant === 'boolean') return item.isParticipant;
  return isBuyer || item.yourShareCents != null;
}

function resolveIsSimulated(item: PurchaseDashboardItem): boolean {
  if (typeof item.isSimulated === 'boolean') return item.isSimulated;
  if (item.mode === 'sandbox') return true;
  if (item.mode === 'pilot') return false;
  return isSandboxStatus(item.status);
}

function deriveOutstandingCents(item: PurchaseDashboardItem, isSimulated: boolean): number | null {
  const required = item.nonBuyerRequiredCents;
  switch (item.status) {
    case 'PURCHASE_REPORTED':
    case 'EXTERNAL_SETTLEMENT_REPORTED':
      if (required == null) return null;
      return Math.max(0, required - (item.externalReportedCents ?? 0));
    case 'PURCHASE_RECORDED':
      if (!isSimulated || required == null) return null;
      return Math.max(0, required - (item.sandboxSettledCents ?? 0));
    case 'AWAITING_FUNDING':
      // Without server-derived sandbox availableCents, avoid fabricating a remaining funding balance.
      return null;
    case 'SETTLED':
      return isSimulated ? 0 : null;
    default:
      return null;
  }
}

function deriveSettlementStatus(item: PurchaseDashboardItem, isSimulated: boolean): SettlementBadgeStatus {
  switch (item.status) {
    case 'SETTLED':
      return isSimulated || item.mode !== 'pilot' ? 'simulated_settled' : 'unpaid';
    case 'EXTERNAL_SETTLEMENT_REPORTED':
      return 'self_reported_unverified';
    case 'PURCHASE_REPORTED':
      if ((item.externalReportedCents ?? 0) > 0) return 'self_reported_unverified';
      if (item.nonBuyerRequiredCents === 0) return 'none';
      return 'unpaid';
    case 'PURCHASE_RECORDED':
      if (item.nonBuyerRequiredCents === 0) return 'none';
      return 'unpaid';
    default:
      return 'none';
  }
}

/**
 * Classifies a single dashboard item into exactly one non-overlapping section
 * using strict deterministic precedence (caller action required takes priority).
 */
export function classifyDashboardItem<T extends PurchaseDashboardItem>(
  item: T,
  currentUserId?: string | null,
): ClassifiedDashboardItem<T> {
  const kind: DashboardItemKind = item.kind ?? 'proposal';
  const isBuyer = resolveIsBuyer(item, currentUserId);
  const isParticipant = resolveIsParticipant(item, isBuyer);
  const isSimulated = resolveIsSimulated(item);
  const settlementStatus = deriveSettlementStatus(item, isSimulated);
  const settlementLabel = settlementStatus === 'none' ? null : SETTLEMENT_BADGE_LABELS[settlementStatus];
  const outstandingCents = deriveOutstandingCents(item, isSimulated);

  let section: DashboardSectionId;
  let actionLabel: string | null = null;
  let contextLabel: string | null = null;
  let yourRemainingToReportCents: number | null = null;

  switch (item.status) {
    case 'NEEDED':
      section = 'looking_to_buy';
      contextLabel = 'Looking to buy';
      if (isParticipant) {
        actionLabel = 'Claim or propose this purchase';
      }
      break;

    case 'CANCELLED':
    case 'EXPIRED':
    case 'REFUNDED':
      section = 'cancelled';
      break;

    case 'SETTLED':
      // Only mark completed when settled under simulated sandbox rules; pilot stays unsettled until recipient confirmation exists.
      if (item.mode === 'pilot') {
        section = 'purchased_unsettled';
      } else {
        section = 'completed';
      }
      break;

    case 'PURCHASE_RECORDED':
      if (isBuyer && isSimulated) {
        section = 'needs_attention';
        actionLabel = 'Action: Trigger simulated settlement';
      } else {
        section = 'purchased_unsettled';
      }
      break;

    case 'PURCHASE_REPORTED':
    case 'EXTERNAL_SETTLEMENT_REPORTED': {
      const share = item.yourShareCents;
      const reported = item.yourExternalReportedCents ?? 0;
      if (isParticipant && !isBuyer && share != null && share > reported) {
        yourRemainingToReportCents = share - reported;
        section = 'needs_attention';
        actionLabel = reported > 0
          ? 'Action: Report remaining reimbursement'
          : 'Action: Report your reimbursement';
      } else {
        section = 'purchased_unsettled';
      }
      break;
    }

    case 'CHECKOUT_OPENED':
      if (isBuyer) {
        section = 'needs_attention';
        actionLabel = 'Action: Confirm purchase';
      } else {
        section = 'in_progress';
      }
      break;

    case 'READY_FOR_CHECKOUT':
      section = 'ready_to_purchase';
      contextLabel = 'Ready to purchase';
      break;

    case 'APPROVED':
      contextLabel = 'Approved (not funded)';
      if (isBuyer) {
        section = 'needs_attention';
        actionLabel = 'Action: Open checkout';
      } else {
        section = 'ready_to_purchase';
      }
      break;

    case 'AWAITING_FUNDING':
    case 'REFUND_PENDING':
      section = 'in_progress';
      break;

    case 'NEGOTIATING':
      if (isParticipant && item.yourDecisionType !== 'approve') {
        section = 'needs_attention';
        actionLabel = 'Action: Review and approve';
      } else {
        section = 'in_progress';
      }
      break;

    case 'DRAFT':
      if (isParticipant) {
        section = 'needs_attention';
        actionLabel = 'Action: Edit or submit draft';
      } else {
        section = 'in_progress';
      }
      break;

    default:
      section = 'in_progress';
      break;
  }

  const awaitingPayment =
    item.status === 'AWAITING_FUNDING'
    || (
      (item.status === 'PURCHASE_RECORDED'
        || item.status === 'PURCHASE_REPORTED'
        || item.status === 'EXTERNAL_SETTLEMENT_REPORTED')
      && (outstandingCents === null || outstandingCents > 0)
    );

  const hasOutstandingObligation =
    awaitingPayment
    || section === 'purchased_unsettled'
    || section === 'needs_attention';

  return {
    item,
    kind,
    section,
    actionLabel,
    contextLabel,
    settlementStatus,
    settlementLabel,
    isSimulated,
    outstandingCents,
    yourRemainingToReportCents,
    awaitingPayment,
    hasOutstandingObligation,
  };
}

export function matchesDashboardFilter<T extends PurchaseDashboardItem>(
  entry: ClassifiedDashboardItem<T>,
  filter: DashboardFilter,
): boolean {
  if (filter === 'archived') {
    return Boolean(entry.item.archivedAt);
  }
  if (entry.item.archivedAt && !entry.hasOutstandingObligation) {
    return false;
  }
  switch (filter) {
    case 'all':
      return true;
    case 'awaiting_payment':
      return entry.awaitingPayment;
    default:
      return entry.section === filter;
  }
}

export function countDashboardFilters<T extends PurchaseDashboardItem>(
  entries: readonly ClassifiedDashboardItem<T>[],
): Record<DashboardFilter, number> {
  const counts: Record<DashboardFilter, number> = {
    all: 0,
    looking_to_buy: 0,
    needs_attention: 0,
    awaiting_payment: 0,
    ready_to_purchase: 0,
    purchased_unsettled: 0,
    completed: 0,
    cancelled: 0,
    archived: 0,
  };
  for (const entry of entries) {
    if (entry.item.archivedAt) {
      counts.archived += 1;
      if (!entry.hasOutstandingObligation) continue;
    }
    counts.all += 1;
    if (entry.section !== 'in_progress') {
      counts[entry.section] += 1;
    }
    if (entry.awaitingPayment) counts.awaiting_payment += 1;
  }
  return counts;
}

export function compareDashboardEntries<T extends PurchaseDashboardItem>(
  a: ClassifiedDashboardItem<T>,
  b: ClassifiedDashboardItem<T>,
  sort: DashboardSort,
): number {
  let diff = 0;
  switch (sort) {
    case 'action_recent':
      diff = DASHBOARD_SECTION_RANK[a.section] - DASHBOARD_SECTION_RANK[b.section];
      if (diff === 0) {
        diff = compareNullableNumber(
          parseTimestampMs(a.item.createdAt),
          parseTimestampMs(b.item.createdAt),
          'desc',
        );
      }
      break;
    case 'oldest':
      diff = compareNullableNumber(
        parseTimestampMs(a.item.createdAt),
        parseTimestampMs(b.item.createdAt),
        'asc',
      );
      break;
    case 'price_desc':
      diff = compareNullableNumber(a.item.totalCents ?? null, b.item.totalCents ?? null, 'desc');
      break;
    case 'price_asc':
      diff = compareNullableNumber(a.item.totalCents ?? null, b.item.totalCents ?? null, 'asc');
      break;
    case 'outstanding_desc':
      diff = compareNullableNumber(a.outstandingCents, b.outstandingCents, 'desc');
      break;
  }
  if (diff !== 0) return diff;
  return compareCodepoints(a.item.id, b.item.id);
}

export function groupDashboardItems<T extends PurchaseDashboardItem>(
  items: readonly T[],
  options: {
    filter?: DashboardFilter;
    sort?: DashboardSort;
    currentUserId?: string | null;
  } = {},
): {
  classified: ClassifiedDashboardItem<T>[];
  counts: Record<DashboardFilter, number>;
  sections: DashboardSectionGroup<T>[];
  visibleCount: number;
} {
  const filter = options.filter ?? 'all';
  const sort = options.sort ?? 'action_recent';
  const classified = items.map(item => classifyDashboardItem(item, options.currentUserId));
  const counts = countDashboardFilters(classified);
  const filtered = classified.filter(entry => matchesDashboardFilter(entry, filter));

  const buckets = new Map<DashboardSectionId, ClassifiedDashboardItem<T>[]>();
  for (const def of DASHBOARD_SECTIONS) {
    buckets.set(def.id, []);
  }
  for (const entry of filtered) {
    buckets.get(entry.section)!.push(entry);
  }

  const sections: DashboardSectionGroup<T>[] = [];
  for (const def of DASHBOARD_SECTIONS) {
    const bucket = buckets.get(def.id)!;
    if (bucket.length === 0) continue;
    bucket.sort((a, b) => compareDashboardEntries(a, b, sort));
    sections.push({
      id: def.id,
      label: def.label,
      description: def.description,
      items: bucket,
    });
  }

  return {
    classified,
    counts,
    sections,
    visibleCount: filtered.length,
  };
}
