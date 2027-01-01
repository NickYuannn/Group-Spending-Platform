import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { allocate, MAX_CENTS } from '../shared/allocation.js';
import { isDemoOffer, knownOfferSubtotalCents, type ProductOffer } from '../shared/discovery.js';
import type { NetBalancesResponse } from '../shared/netBalances.js';
import { groupDashboardItems, type PurchaseDashboardItem } from '../shared/purchaseDashboard.js';
import type { SelectedOfferDraft } from './DiscoveryPanel.js';
import { createLatestOnly } from './latest.js';
import { MemberBalanceDetail, memberNetSummary } from './MemberBalanceDetail.js';
import { formatDollars, formatFee } from './OfferSummary.js';
import type { FriendEntry, IncomingGroupInvite } from './SocialPanel.js';

export type ContextPerson = {
  kind: 'friend' | 'incoming';
  id: string;
  userId: string;
  name: string;
};

export type ContextPendingFriend = {
  id: string;
  userId: string;
  name: string;
  createdAt: string;
};

export type ContextOutgoingGroupInvite = {
  id: string;
  groupName: string;
  inviteeName: string;
  expiresAt: string;
};

export type EqualShareEstimate =
  | {
    ok: true;
    basisCents: number;
    basisLabel: string;
    hasUnknownFees: boolean;
    yourShareCents: number;
    minShareCents: number;
    maxShareCents: number;
    memberCount: number;
  }
  | {
    ok: false;
    reason: string;
  };

/** Computes an estimated equal split using the shared integer-cent allocator. */
export function computeEstimatedEqualShare(
  offer: Pick<ProductOffer, 'priceCents' | 'shipping' | 'tax'>,
  participantIds: readonly string[],
  userId: string,
): EqualShareEstimate {
  const uniqueIds = Array.from(new Set(participantIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return { ok: false, reason: 'Add a member to preview equal shares.' };
  }
  const { knownCents, hasUnknownFees, allInCents } = knownOfferSubtotalCents(offer);
  if (!Number.isSafeInteger(knownCents) || knownCents < 0 || knownCents > MAX_CENTS) {
    return { ok: false, reason: 'Total exceeds the supported USD limit.' };
  }
  const basisCents = allInCents ?? knownCents;
  const basisLabel = allInCents !== null ? 'Estimated all-in' : 'Known subtotal (excludes unknown fees)';
  const shares = allocate(basisCents, uniqueIds, { mode: 'equal' });
  const amounts = shares.map(share => share.amountCents);
  const yourEntry = shares.find(share => share.userId === userId) ?? shares[0];
  return {
    ok: true,
    basisCents,
    basisLabel,
    hasUnknownFees,
    yourShareCents: yourEntry.amountCents,
    minShareCents: Math.min(...amounts),
    maxShareCents: Math.max(...amounts),
    memberCount: uniqueIds.length,
  };
}

export type LifecycleSummaryRow = {
  id: string;
  label: string;
  count: number;
  tone: 'attention' | 'pending' | 'ready' | 'unsettled' | 'simulated';
};

export type GroupLifecycleSummary = {
  totalCount: number;
  rows: LifecycleSummaryRow[];
  simulatedRemainingCents: number | null;
  pilotRemainingCents: number | null;
  hasAnyActionable: boolean;
};

function sumCompleteOutstandingCents(
  entries: readonly { outstandingCents: number | null }[],
): number | null {
  if (entries.length === 0 || !entries.every(entry => entry.outstandingCents !== null)) {
    return null;
  }
  const sum = entries.reduce((acc, entry) => acc + (entry.outstandingCents ?? 0), 0);
  return Number.isSafeInteger(sum) && sum > 0 ? sum : null;
}

/** Derives real actionable group counts from shared dashboard classification logic. */
export function summarizeGroupLifecycle(
  proposals: readonly PurchaseDashboardItem[],
  userId: string,
): GroupLifecycleSummary {
  const { classified, counts } = groupDashboardItems(proposals, { currentUserId: userId });
  const pendingApprovalsCount = classified.filter(entry => entry.item.status === 'NEGOTIATING').length;
  const paymentReportsCount = classified.filter(
    entry => entry.settlementStatus === 'self_reported_unverified',
  ).length;
  const unsettledEntries = classified.filter(entry =>
    entry.settlementStatus === 'self_reported_unverified' ||
    (entry.awaitingPayment && entry.item.status !== 'AWAITING_FUNDING'));
  const simulatedRemainingCents = sumCompleteOutstandingCents(
    unsettledEntries.filter(entry => entry.isSimulated),
  );
  const pilotRemainingCents = sumCompleteOutstandingCents(
    unsettledEntries.filter(entry => !entry.isSimulated),
  );

  const candidates: LifecycleSummaryRow[] = [
    { id: 'needs_attention', label: 'Needs your action', count: counts.needs_attention, tone: 'attention' },
    { id: 'pending_approvals', label: 'Pending approvals', count: pendingApprovalsCount, tone: 'pending' },
    { id: 'payment_reports', label: 'Self-reported payments', count: paymentReportsCount, tone: 'unsettled' },
    { id: 'ready_to_purchase', label: 'Ready to purchase', count: counts.ready_to_purchase, tone: 'ready' },
    { id: 'purchased_unsettled', label: 'Unsettled purchases', count: unsettledEntries.length, tone: 'unsettled' },
    { id: 'awaiting_payment', label: 'Awaiting payment', count: counts.awaiting_payment, tone: 'pending' },
    { id: 'completed', label: 'Simulated settled', count: counts.completed, tone: 'simulated' },
  ];

  const rows = candidates.filter(row => row.count > 0);
  return {
    totalCount: classified.length,
    rows,
    simulatedRemainingCents,
    pilotRemainingCents,
    hasAnyActionable: rows.some(row => row.id !== 'completed'),
  };
}

const availabilityLabels: Readonly<Record<NonNullable<ProductOffer['availability']>, string>> = {
  'in-stock': 'In stock',
  limited: 'Limited stock',
  backorder: 'Backorder',
};

function useDesktopLayout(): boolean {
  const [isDesktop, setIsDesktop] = useState(() => (
    typeof window === 'undefined' || typeof window.matchMedia !== 'function'
      ? true
      : window.matchMedia('(min-width: 1001px)').matches
  ));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 1001px)');
    const sync = () => setIsDesktop(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  return isDesktop;
}

export function ContextSidebar({
  label,
  heading,
  badgeCount,
  hidden = false,
  testId,
  children,
}: {
  label: string;
  heading: string;
  badgeCount?: number;
  hidden?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  const bodyId = useId();
  const headingId = useId();
  const isDesktop = useDesktopLayout();
  const [narrowOpen, setNarrowOpen] = useState(false);
  const open = isDesktop || narrowOpen;

  return (
    <aside
      className="context-sidebar"
      aria-label={label}
      hidden={hidden}
      data-context-sidebar={testId}
    >
      <div className="context-sidebar-header">
        <div className="context-sidebar-heading-row">
          <h2 id={headingId} className="context-sidebar-heading">{heading}</h2>
          {typeof badgeCount === 'number' && badgeCount > 0 && (
            <span className="context-sidebar-badge" aria-label={`${badgeCount} items`}>
              {badgeCount}
            </span>
          )}
        </div>
        {!isDesktop && (
          <button
            type="button"
            className="context-sidebar-toggle"
            aria-expanded={open}
            aria-controls={bodyId}
            aria-label={`${open ? 'Hide' : 'Show'} ${heading}`}
            onClick={() => setNarrowOpen(prev => !prev)}
          >
            {open ? 'Hide' : 'Show'}
          </button>
        )}
      </div>
      {open && (
        <div id={bodyId} className="context-sidebar-body">
          {children}
        </div>
      )}
    </aside>
  );
}

export function DiscoverContextSidebar({
  demoDiscovery = true,
  selectedGroup,
  memberIds,
  memberCount,
  userId,
  selectedOffer,
  recentOffers,
  proposals = [],
  proposalsLoading = false,
  proposalsError = '',
  onSelectRecent,
  onClearSelection,
  onProposeOffer,
  onOpenGroup,
  onRetry,
}: {
  demoDiscovery?: boolean;
  selectedGroup: { id: string; name: string; archivedAt?: string | null } | null;
  memberIds: readonly string[];
  memberCount: number;
  userId: string;
  selectedOffer: SelectedOfferDraft | null;
  recentOffers: readonly SelectedOfferDraft[];
  proposals?: readonly PurchaseDashboardItem[];
  proposalsLoading?: boolean;
  proposalsError?: string;
  onSelectRecent: (offer: SelectedOfferDraft) => void;
  onClearSelection: () => void;
  onProposeOffer: (offer: SelectedOfferDraft) => void;
  onOpenGroup?: () => void;
  onRetry?: () => void;
}) {
  const offer = selectedOffer?.preview ?? null;
  const demo = offer ? isDemoOffer(offer) : false;
  const effectiveMemberIds = selectedGroup
    ? (memberIds.length > 0 ? memberIds : [userId])
    : [userId];
  const estimate = offer && !selectedGroup?.archivedAt
    ? computeEstimatedEqualShare(offer, effectiveMemberIds, userId)
    : null;
  const activePlans = proposals.filter(item =>
    !item.archivedAt && !['CANCELLED', 'EXPIRED', 'REFUNDED', 'SETTLED'].includes(item.status));
  const pendingSplitsCount = activePlans.filter(item => item.status === 'NEGOTIATING').length;
  const knownTotalPlans = activePlans.filter(
    (item): item is PurchaseDashboardItem & { totalCents: number } =>
      typeof item.totalCents === 'number' && Number.isSafeInteger(item.totalCents),
  );
  const rawSpendCents = knownTotalPlans.reduce((sum, item) => sum + item.totalCents, 0);
  const hasKnownSpend = knownTotalPlans.length > 0 && Number.isSafeInteger(rawSpendCents);
  const unknownSpendCount = activePlans.length - knownTotalPlans.length;

  return (
    <ContextSidebar
      label="Discover context"
      heading={offer ? 'Selected offer' : demoDiscovery ? 'Shopping context' : 'Group snapshot'}
      testId="discover"
    >
      {demoDiscovery && <p className="context-disclaimer">
        {offer?.provenance.kind === 'manual'
          ? 'User-entered estimate · unverified price and availability.'
          : 'Synthetic catalog · estimated prices only. Recheck before approving.'}
      </p>}

      {(demoDiscovery || offer || !selectedGroup) && (
        <section className="context-section" aria-label="Target group">
          <h3 className="context-section-title">Target group</h3>
          {selectedGroup ? (
            <div className="context-group-line">
              <span className="context-strong">{selectedGroup.name}</span>
              <span className="context-meta">
                {selectedGroup.archivedAt ? 'Archived'
                  : memberCount > 0 ? `${memberCount} ${memberCount === 1 ? 'member' : 'members'}` : 'Loading members…'}
              </span>
            </div>
          ) : (
            <div className="context-empty">
              <p>No group selected yet.</p>
              <button
                type="button"
                className="ghost-button context-compact-button"
                popoverTarget="create-group-menu"
              >
                Create a group
              </button>
            </div>
          )}
        </section>
      )}

      {!demoDiscovery && !offer && selectedGroup && (
        <section className="context-section" aria-label="Group snapshot">
          {proposalsError ? (
            <div className="context-error" role="alert">
              <p>{proposalsError}</p>
              {onRetry && (
                <button type="button" className="ghost-button context-compact-button" onClick={onRetry}>
                  Try again
                </button>
              )}
            </div>
          ) : proposalsLoading ? (
            <p className="context-empty" role="status">Loading snapshot…</p>
          ) : (
            <>
              <dl className="context-kv">
                <div>
                  <dt>Active plans</dt>
                  <dd className="context-num">{activePlans.length}</dd>
                </div>
                <div>
                  <dt>Pending splits</dt>
                  <dd className="context-num">{pendingSplitsCount}</dd>
                </div>
                <div>
                  <dt>Estimated spend</dt>
                  <dd className="context-num">{hasKnownSpend ? `$${formatDollars(rawSpendCents)}` : '—'}</dd>
                </div>
              </dl>
              {hasKnownSpend && unknownSpendCount > 0 && (
                <p className="context-note">
                  Excludes {unknownSpendCount} {unknownSpendCount === 1 ? 'plan' : 'plans'} without an estimate.
                </p>
              )}
              {onOpenGroup && (
                <div className="context-actions">
                  <button type="button" className="ghost-button context-compact-button" onClick={onOpenGroup}>
                    Open group
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {offer && selectedOffer ? (
        <section className="context-section" aria-label="Offer estimate">
          <div className="context-offer-head">
            <h3 className="context-offer-title">{offer.title}</h3>
            <span className="context-pill">
              {demo ? 'Demo' : offer.provenance.kind === 'manual' ? 'Estimate' : 'Catalog'}
            </span>
          </div>
          <p className="context-meta">
            {offer.merchant}
            {offer.availability ? ` · ${availabilityLabels[offer.availability]}` : ''}
          </p>

          <dl className="context-kv">
            <div>
              <dt>Item price</dt>
              <dd>${formatDollars(offer.priceCents)}</dd>
            </div>
            <div>
              <dt>Fees</dt>
              <dd>{formatFee('Shipping', offer.shipping)} · {formatFee('Tax', offer.tax)}</dd>
            </div>
          </dl>

          {estimate?.ok ? (
            <div className="context-share-box">
              <div className="context-share-row">
                <span className="context-meta">{estimate.basisLabel}</span>
                <span className="context-strong context-num">${formatDollars(estimate.basisCents)}</span>
              </div>
              <div className="context-share-row">
                <span className="context-meta">
                  {estimate.memberCount > 1
                    ? `Est. equal share (${estimate.memberCount})`
                    : 'Your est. share (1 member)'}
                </span>
                <span className="context-share-value context-num">
                  {estimate.minShareCents !== estimate.maxShareCents
                    ? `$${formatDollars(estimate.minShareCents)}–$${formatDollars(estimate.maxShareCents)}`
                    : `$${formatDollars(estimate.yourShareCents)}`}
                </span>
              </div>
              {estimate.memberCount > 1 && estimate.minShareCents !== estimate.maxShareCents && (
                <p className="context-note">
                  Your share: ${formatDollars(estimate.yourShareCents)} (1¢ rounding assigned deterministically).
                </p>
              )}
              {estimate.hasUnknownFees && (
                <p className="context-note">Unknown fees are excluded until confirmed.</p>
              )}
            </div>
          ) : estimate ? (
            <p className="context-note">{estimate.reason}</p>
          ) : null}

          <div className="context-actions">
            <button
              type="button"
              className="ink-button-small"
              onClick={() => onProposeOffer(selectedOffer)}
            >
              {selectedGroup?.archivedAt ? 'Choose an active group' : selectedGroup ? 'Start proposal' : 'Save & create group'}
            </button>
            <button
              type="button"
              className="text-button"
              onClick={onClearSelection}
            >
              Clear selection
            </button>
          </div>
        </section>
      ) : demoDiscovery ? (
        <section className="context-section" aria-label="Recently viewed products">
          <div className="context-section-header">
            <h3 className="context-section-title">Recently viewed</h3>
            <span className="context-subtle">Session only</span>
          </div>
          {recentOffers.length === 0 ? (
            <p className="context-empty">Select a catalog product or search offer to preview estimated shares.</p>
          ) : (
            <ul className="context-recent-list">
              {recentOffers.map(entry => (
                <li key={entry.preview.id} className="context-recent-item">
                  <button
                    type="button"
                    className="context-recent-button"
                    onClick={() => onSelectRecent(entry)}
                  >
                    {entry.preview.title}
                  </button>
                  <div className="context-recent-meta">
                    <span className="context-meta">{entry.preview.merchant}</span>
                    <span className="context-num context-strong">${formatDollars(entry.preview.priceCents)}</span>
                    {isDemoOffer(entry.preview) && <span className="context-pill">Demo</span>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </ContextSidebar>
  );
}

/**
 * Per-member outstanding bilateral balance from the viewer's perspective, derived from the
 * authoritative #113 net-balances obligations (confirmed-remaining only). Outstanding stock each
 * way comes straight from obligations between the two parties; net is memberOwes - viewerOwes.
 */
export type MemberBilateralBalance = {
  memberOwesViewerCents: number;
  viewerOwesMemberCents: number;
  netCents: number;
  netDirection: 'member_owes_viewer' | 'viewer_owes_member' | 'even';
  settled: boolean;
};

export function bilateralBalancesByMember(
  balances: NetBalancesResponse | null,
  viewerId: string,
): Map<string, MemberBilateralBalance> {
  const result = new Map<string, MemberBilateralBalance>();
  if (!balances) return result;
  const ensure = (memberId: string) => {
    let entry = result.get(memberId);
    if (!entry) {
      entry = { memberOwesViewerCents: 0, viewerOwesMemberCents: 0, netCents: 0, netDirection: 'even', settled: true };
      result.set(memberId, entry);
    }
    return entry;
  };
  for (const ob of balances.obligations) {
    const remaining = Math.max(0, ob.confirmedRemainingCents);
    if (remaining <= 0) continue;
    if (ob.fromUserId === viewerId && ob.toUserId !== viewerId) {
      ensure(ob.toUserId).viewerOwesMemberCents += remaining;
    } else if (ob.toUserId === viewerId && ob.fromUserId !== viewerId) {
      ensure(ob.fromUserId).memberOwesViewerCents += remaining;
    }
  }
  for (const entry of result.values()) {
    entry.netCents = entry.memberOwesViewerCents - entry.viewerOwesMemberCents;
    entry.netDirection = entry.netCents > 0 ? 'member_owes_viewer' : entry.netCents < 0 ? 'viewer_owes_member' : 'even';
    entry.settled = entry.memberOwesViewerCents === 0 && entry.viewerOwesMemberCents === 0;
  }
  return result;
}

export function GroupsContextSidebar({
  group,
  userId,
  members,
  proposals,
  joinNoticeCount = 0,
  onViewProposalNotifications,
  loading,
  error,
  onRetry,
  onOpenInvite,
  onJumpToProposals,
  onBrowseDiscover,
}: {
  group: { id: string; name: string; ownerId: string; archivedAt?: string | null } | null;
  userId: string;
  members: readonly { id: string; name: string }[];
  proposals: readonly PurchaseDashboardItem[];
  joinNoticeCount?: number;
  onViewProposalNotifications?: () => void;
  loading: boolean;
  error: string;
  onRetry: () => void;
  onOpenInvite: () => void;
  onJumpToProposals: () => void;
  onBrowseDiscover: () => void;
}) {
  const isOwner = group?.ownerId === userId;
  const isArchived = Boolean(group?.archivedAt);
  const summary = group && !loading && !error ? summarizeGroupLifecycle(proposals, userId) : null;
  const badge = summary ? summary.rows.filter(row => row.id === 'needs_attention')[0]?.count : undefined;

  // Bilateral balances for the member rows, loaded once per selected group from the #113
  // net-balances endpoint. Stale group responses are discarded via createLatestOnly.
  const [balances, setBalances] = useState<NetBalancesResponse | null>(null);
  const [openMemberId, setOpenMemberId] = useState<string | null>(null);
  const balanceLatest = useRef(createLatestOnly());
  const groupId = group?.id ?? null;
  useEffect(() => {
    const requests = balanceLatest.current;
    setBalances(null);
    setOpenMemberId(null);
    if (!groupId) return;
    void (async () => {
      const result = await requests(async () => {
        const response = await fetch(`/api/groups/${groupId}/net-balances?mode=reported`, {
          credentials: 'same-origin', cache: 'no-store',
        });
        if (!response.ok) return null;
        return await response.json() as NetBalancesResponse;
      });
      if (result && result.groupId === groupId) setBalances(result);
    })();
    return () => requests.invalidate();
  }, [groupId]);
  const memberBalances = bilateralBalancesByMember(
    balances && balances.groupId === groupId ? balances : null,
    userId,
  );

  return (
    <ContextSidebar
      label="Group summary"
      heading={group ? 'Group summary' : 'Groups'}
      badgeCount={badge}
      testId="groups"
    >
      {!group ? (
        <p className="context-empty">Select or create a group to see members and lifecycle activity.</p>
      ) : (
        <>
          <section className="context-section" aria-label="Selected group">
            <h3 className="context-section-title">Selected group</h3>
            <div className="group-title-row">
              <p className="context-strong context-group-name">{group.name}</p>
              {isArchived && <span className="group-archived-pill">Archived</span>}
            </div>
            <div className="context-actions">
              <button type="button" className="ghost-button context-compact-button" onClick={onJumpToProposals}>
                View proposals
              </button>
              {isOwner && !isArchived && (
                <button type="button" className="ghost-button context-compact-button" onClick={onOpenInvite}>
                  Invite member
                </button>
              )}
              <button type="button" className="text-button" onClick={onBrowseDiscover}>
                Browse offers
              </button>
            </div>
          </section>

          {joinNoticeCount > 0 && onViewProposalNotifications && (
            <section className="context-section" aria-label="Join request activity">
              <button type="button" className="ghost-button context-compact-button" onClick={onViewProposalNotifications}>
                View proposal notifications ({joinNoticeCount})
              </button>
            </section>
          )}

          <section className="context-section" aria-label="Lifecycle summary">
            <h3 className="context-section-title">Activity</h3>
            {loading ? (
              <p className="context-empty" role="status">Loading group activity…</p>
            ) : error ? (
              <div className="context-error" role="alert">
                <p>{error}</p>
                <button type="button" className="ghost-button context-compact-button" onClick={onRetry}>
                  Try again
                </button>
              </div>
            ) : !summary || summary.totalCount === 0 ? (
              <p className="context-empty">No proposals yet in this group.</p>
            ) : summary.rows.length === 0 ? (
              <p className="context-empty">No open action items right now.</p>
            ) : (
              <>
                <ul className="context-stat-list">
                  {summary.rows.map(row => (
                    <li key={row.id} className="context-stat-row">
                      <span className="context-stat-label">{row.label}</span>
                      <span className={`context-stat-count context-tone-${row.tone}`}>{row.count}</span>
                    </li>
                  ))}
                </ul>
                {(summary.simulatedRemainingCents !== null || summary.pilotRemainingCents !== null) && (
                  <div className="context-share-box">
                    {summary.simulatedRemainingCents !== null && (
                      <div className="context-share-row">
                        <span className="context-meta">Simulated remaining</span>
                        <span className="context-strong context-num">
                          ${formatDollars(summary.simulatedRemainingCents)}
                        </span>
                      </div>
                    )}
                    {summary.pilotRemainingCents !== null && (
                      <div className="context-share-row">
                        <span className="context-meta">Unreported remaining</span>
                        <span className="context-strong context-num">
                          ${formatDollars(summary.pilotRemainingCents)}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          {members.length > 0 && (
            <section className="context-section" aria-label="Group members">
              <div className="context-section-header">
                <h3 className="context-section-title">Members</h3>
                <span className="context-subtle">{members.length}</span>
              </div>
              <ul className="context-member-list">
                {members.map(member => {
                  const balance = member.id === userId ? undefined : memberBalances.get(member.id);
                  const netLabel = member.id === userId
                    ? null
                    : balance
                      ? memberNetSummary({
                        netCents: balance.netCents,
                        netDirection: balance.netDirection,
                        settled: balance.settled,
                        viewerOwesOutstandingCents: balance.viewerOwesMemberCents,
                        memberOwesOutstandingCents: balance.memberOwesViewerCents,
                      }, member.name)
                      : 'No outstanding balance';
                  const isOpen = openMemberId === member.id;
                  return (
                    <li key={member.id} className="context-member-row">
                      <div className="context-member-main">
                        <span className="member-avatar context-avatar" aria-hidden="true">
                          {Array.from(member.name.trim())[0]?.toLocaleUpperCase() ?? ''}
                        </span>
                        <span className="context-member-name">{member.name}</span>
                        {member.id === group.ownerId && (
                          <span className="context-pill">Owner</span>
                        )}
                      </div>
                      {member.id !== userId && (
                        <div className="context-member-balance">
                          <span
                            className={`context-member-net${balance && !balance.settled && balance.netDirection !== 'even' ? ` context-net-${balance.netDirection}` : ''}`}
                          >
                            {netLabel}
                          </span>
                          <button
                            type="button"
                            className="text-button context-member-balance-toggle"
                            aria-expanded={isOpen}
                            aria-label={`Balance with ${member.name}: ${netLabel}`}
                            onClick={() => setOpenMemberId(isOpen ? null : member.id)}
                          >
                            {isOpen ? 'Hide' : 'Details'}
                          </button>
                        </div>
                      )}
                      {isOpen && groupId && (
                        <MemberBalanceDetail
                          groupId={groupId}
                          memberId={member.id}
                          memberName={member.name}
                          mode="reported"
                          onClose={() => setOpenMemberId(null)}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </>
      )}
    </ContextSidebar>
  );
}

export function PeopleContextSidebar({
  incomingRequests,
  groupInvites,
  outgoingGroupInvites,
  selectedPerson,
  mutualGroups,
  loading,
  error,
  busy,
  onRetry,
  onAcceptFriend,
  onDeclineFriend,
  onRemoveFriend,
  onRespondGroupInvite,
  onClearPerson,
}: {
  friends: readonly FriendEntry[];
  incomingRequests: readonly ContextPendingFriend[];
  groupInvites: readonly IncomingGroupInvite[];
  outgoingGroupInvites: readonly ContextOutgoingGroupInvite[];
  selectedPerson: ContextPerson | null;
  mutualGroups: readonly { id: string; name: string }[];
  loading: boolean;
  error: string;
  busy: boolean;
  onRetry: () => void;
  onAcceptFriend: (id: string) => void;
  onDeclineFriend: (id: string) => void;
  onRemoveFriend: (id: string, name: string) => void;
  onRespondGroupInvite: (invite: IncomingGroupInvite, action: 'accept' | 'decline') => void;
  onClearPerson: () => void;
}) {
  const pendingCount = incomingRequests.length + groupInvites.length;
  const hasAnything = pendingCount > 0 || outgoingGroupInvites.length > 0 || selectedPerson !== null;

  return (
    <ContextSidebar
      label="People requests and details"
      heading={selectedPerson ? 'Person details' : 'Requests & invites'}
      badgeCount={pendingCount}
      testId="people"
    >
      {loading ? (
        <p className="context-empty" role="status">Loading requests…</p>
      ) : error ? (
        <div className="context-error" role="alert">
          <p>{error}</p>
          <button type="button" className="ghost-button context-compact-button" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : (
        <>
          {selectedPerson && (
            <section className="context-section" aria-label="Selected person">
              <div className="context-person-head">
                <span className="member-avatar" aria-hidden="true">
                  {Array.from(selectedPerson.name.trim())[0]?.toLocaleUpperCase() ?? ''}
                </span>
                <div className="context-person-meta">
                  <h3 className="context-offer-title">{selectedPerson.name}</h3>
                  <span className="context-meta">
                    {selectedPerson.kind === 'friend' ? 'Connected friend' : 'Incoming friend request'}
                  </span>
                </div>
              </div>

              {mutualGroups.length > 0 && (
                <div className="context-mutual">
                  <span className="context-section-title">Shared active group</span>
                  <ul className="context-mutual-list">
                    {mutualGroups.map(group => (
                      <li key={group.id}>{group.name}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="context-actions">
                {selectedPerson.kind === 'incoming' ? (
                  <>
                    <button
                      type="button"
                      className="ink-button-small"
                      disabled={busy}
                      onClick={() => onAcceptFriend(selectedPerson.id)}
                    >
                      Accept request from {selectedPerson.name}
                    </button>
                    <button
                      type="button"
                      className="ghost-button context-compact-button"
                      disabled={busy}
                      onClick={() => onDeclineFriend(selectedPerson.id)}
                    >
                      Decline request from {selectedPerson.name}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="ghost-button context-compact-button"
                    disabled={busy}
                    onClick={() => onRemoveFriend(selectedPerson.id, selectedPerson.name)}
                  >
                    Remove {selectedPerson.name}
                  </button>
                )}
                <button type="button" className="text-button" onClick={onClearPerson}>
                  Close details
                </button>
              </div>
            </section>
          )}

          {incomingRequests.length > 0 && (
            <section className="context-section" aria-label="Incoming friend requests">
              <div className="context-section-header">
                <h3 className="context-section-title">Incoming friend requests</h3>
                <span className="context-sidebar-badge" aria-label={`${incomingRequests.length} incoming`}>
                  {incomingRequests.length}
                </span>
              </div>
              <ul className="context-request-list">
                {incomingRequests.map(request => (
                  <li key={request.id} className="context-request-row">
                    <span className="context-strong">{request.name}</span>
                    <div className="context-actions">
                      <button
                        type="button"
                        className="ink-button-small"
                        disabled={busy}
                        onClick={() => onAcceptFriend(request.id)}
                      >
                        Accept {request.name}
                      </button>
                      <button
                        type="button"
                        className="ghost-button context-compact-button"
                        disabled={busy}
                        onClick={() => onDeclineFriend(request.id)}
                      >
                        Decline {request.name}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {groupInvites.length > 0 && (
            <section className="context-section" aria-label="Pending group invitations">
              <div className="context-section-header">
                <h3 className="context-section-title">Group invitations</h3>
                <span className="context-sidebar-badge" aria-label={`${groupInvites.length} group invites`}>
                  {groupInvites.length}
                </span>
              </div>
              <ul className="context-request-list">
                {groupInvites.map(invite => (
                  <li key={invite.id} className="context-request-row">
                    <div className="context-person-meta">
                      <span className="context-strong">{invite.groupName}</span>
                      <span className="context-meta">Invited by {invite.inviterName}</span>
                    </div>
                    <div className="context-actions">
                      <button
                        type="button"
                        className="ink-button-small"
                        disabled={busy}
                        onClick={() => onRespondGroupInvite(invite, 'accept')}
                      >
                        Accept {invite.groupName}
                      </button>
                      <button
                        type="button"
                        className="ghost-button context-compact-button"
                        disabled={busy}
                        onClick={() => onRespondGroupInvite(invite, 'decline')}
                      >
                        Decline {invite.groupName}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {outgoingGroupInvites.length > 0 && (
            <section className="context-section" aria-label="Sent group invites">
              <div className="context-section-header">
                <h3 className="context-section-title">Sent group invites</h3>
                <span className="context-subtle">{outgoingGroupInvites.length}</span>
              </div>
              <ul className="context-request-list">
                {outgoingGroupInvites.map(invite => (
                  <li key={invite.id} className="context-request-row">
                    <div className="context-person-meta">
                      <span className="context-strong">{invite.inviteeName}</span>
                      <span className="context-meta">{invite.groupName} · Pending</span>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {!hasAnything && (
            <p className="context-empty">No pending friend requests or group invitations.</p>
          )}

          <p className="context-note">
            Pending outgoing friend requests aren&apos;t listed here for privacy.
          </p>
        </>
      )}
    </ContextSidebar>
  );
}
