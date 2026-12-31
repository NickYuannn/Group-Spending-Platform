import { useId, useState } from 'react';
import {
  DASHBOARD_FILTERS,
  DASHBOARD_SORTS,
  groupDashboardItems,
  isSandboxStatus,
  type DashboardFilter,
  type DashboardSort,
  type PurchaseDashboardItem,
  type SettlementBadgeStatus,
} from '../shared/purchaseDashboard.js';
import { formatDollars } from './DiscoveryPanel.js';

export type PurchaseListItem = PurchaseDashboardItem;

export { isSandboxStatus };

export function proposalStatusTone(status: string): string {
  switch (status) {
    case 'DRAFT':
      return 'pill pill-draft';
    case 'NEGOTIATING':
      return 'pill pill-negotiating';
    case 'APPROVED':
      return 'pill pill-approved';
    case 'AWAITING_FUNDING':
    case 'PURCHASE_RECORDED':
    case 'CHECKOUT_OPENED':
    case 'PURCHASE_REPORTED':
      return 'pill pill-funding';
    case 'READY_FOR_CHECKOUT':
      return 'pill pill-ready';
    case 'REFUND_PENDING':
      return 'pill pill-refund-pending';
    case 'CANCELLED':
    case 'EXPIRED':
    case 'REFUNDED':
      return 'pill pill-danger';
    case 'SETTLED':
    case 'EXTERNAL_SETTLEMENT_REPORTED':
      return 'pill pill-closed';
    default:
      return 'pill';
  }
}

export function settlementBadgeTone(status: Exclude<SettlementBadgeStatus, 'none'>): string {
  switch (status) {
    case 'unpaid':
      return 'settlement-badge settlement-unpaid';
    case 'self_reported_unverified':
      return 'settlement-badge settlement-unverified';
    case 'simulated_settled':
      return 'settlement-badge settlement-simulated';
  }
}

const statusLabels: Readonly<Record<string, string>> = {
  DRAFT: 'Draft',
  NEGOTIATING: 'Negotiating',
  APPROVED: 'Approved',
  AWAITING_FUNDING: 'Awaiting contributions',
  READY_FOR_CHECKOUT: 'Ready to buy',
  PURCHASE_RECORDED: 'Simulated purchase recorded',
  CHECKOUT_OPENED: 'Checkout opened',
  PURCHASE_REPORTED: 'Purchase reported',
  CANCELLED: 'Canceled',
  EXPIRED: 'Expired',
  REFUND_PENDING: 'Refund pending',
  REFUNDED: 'Refunded',
  SETTLED: 'Settled in simulation',
  EXTERNAL_SETTLEMENT_REPORTED: 'Reimbursement reported',
};

export function ProposalStatus({ status }: { status: string }) {
  const label = Object.hasOwn(statusLabels, status) ? statusLabels[status] : 'Status unavailable';
  return <span className={proposalStatusTone(status)} data-proposal-status>{label}</span>;
}

/** Pin glyph for the personal-scope control (filled when pinned). */
function PinGlyph({ filled }: { filled: boolean }) {
  return (
    <svg className="pin-icon" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"
      fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9.5 1.5 14.5 6.5l-2 .5-3 3-.5 3.5-2-2-3.5 3.5 3.5-3.5-2-2 3.5-.5 3-3 .5-2Z" />
    </svg>
  );
}

/** Star glyph for the group-scope control (filled when pinned). */
function StarGlyph({ filled }: { filled: boolean }) {
  return (
    <svg className="pin-icon" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"
      fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 1.6l1.9 3.95 4.35.6-3.15 3.03.77 4.32L8 11.47 4.13 13.5l.77-4.32L1.75 6.15l4.35-.6z" />
    </svg>
  );
}


export type PinState = {
  /** subjectIds the viewer has pinned personally. */
  personal: ReadonlySet<string>;
  /** subjectIds pinned for the whole group. */
  group: ReadonlySet<string>;
};

export function PurchaseList({
  proposals,
  busy,
  onOpen,
  currentUserId,
  pins,
  isGroupOwner = false,
  onTogglePin,
}: {
  proposals: readonly PurchaseListItem[];
  busy: boolean;
  onOpen: (id: string) => void;
  currentUserId?: string | null;
  pins?: PinState;
  isGroupOwner?: boolean;
  onTogglePin?: (subjectId: string, scope: 'personal' | 'group', pinned: boolean) => void;
}) {
  const [filter, setFilter] = useState<DashboardFilter>('all');
  const [sort, setSort] = useState<DashboardSort>('action_recent');
  const idPrefix = useId();
  const sortSelectId = `${idPrefix}-sort`;

  const hasCustomControls = filter !== 'all' || sort !== 'action_recent';

  const { counts, sections, visibleCount } = groupDashboardItems(proposals, {
    filter,
    sort,
    currentUserId,
  });

  // Pinned items render in a compact area above the sections. A single logical item is pinned if
  // the viewer pinned it personally or the group pinned it; it still appears once in its normal
  // lifecycle section below (the pinned area is a shortcut, not a duplicate financial card).
  const isPinned = (id: string) => Boolean(pins && (pins.personal.has(id) || pins.group.has(id)));
  const pinnedEntries = pins
    ? groupDashboardItems(proposals, { filter: 'all', sort: 'action_recent', currentUserId }).classified
      .filter(entry => isPinned(entry.item.id))
    : [];

  if (proposals.length === 0) {
    return <p className="prompt-muted">No proposals yet. Start one above or send a product from Discover.</p>;
  }

  function resetControls() {
    setFilter('all');
    setSort('action_recent');
  }

  return (
    <div className="purchase-list-shell space-y-4">
      <div className="dashboard-toolbar">
        <div
          className="dashboard-filters"
          role="group"
          aria-label="Filter purchases"
        >
          {DASHBOARD_FILTERS.map(option => {
            const count = counts[option.id];
            const active = filter === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                data-filter-id={option.id}
                className={active ? 'dashboard-filter-pill is-active' : 'dashboard-filter-pill'}
                onClick={() => setFilter(option.id)}
              >
                <span>{option.label}</span>
                <span className="dashboard-filter-count">{count}</span>
              </button>
            );
          })}
        </div>

        <div className="dashboard-sort-controls">
          <label className="dashboard-sort-label" htmlFor={sortSelectId}>
            Sort
          </label>
          <select
            id={sortSelectId}
            className="dashboard-sort-select"
            value={sort}
            onChange={event => setSort(event.target.value as DashboardSort)}
          >
            {DASHBOARD_SORTS.map(option => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
          </select>
          {hasCustomControls && (
            <button
              type="button"
              className="ghost-button dashboard-reset-button"
              onClick={resetControls}
            >
              Reset
            </button>
          )}
        </div>
      </div>

      {pins && pinnedEntries.length > 0 && (
        <section className="dashboard-pinned space-y-2" aria-label="Pinned items">
          <h5 className="dashboard-section-title">Pinned</h5>
          <ul className="dashboard-pinned-list space-y-2">
            {pinnedEntries.map(entry => {
              const p = entry.item;
              const groupPinned = pins.group.has(p.id);
              const personalPinned = pins.personal.has(p.id);
              return (
                <li key={p.id} className="dashboard-pinned-item">
                  <button type="button" className="dashboard-pinned-open" disabled={busy} onClick={() => onOpen(p.id)}>
                    <span className="dashboard-pinned-title">{p.item ?? 'Untitled'}</span>
                    <ProposalStatus status={p.status} />
                  </button>
                  {onTogglePin && (personalPinned || !groupPinned) && (
                    <button type="button" className="pin-icon-button" disabled={busy}
                      onClick={() => onTogglePin(p.id, 'personal', false)}
                      title={`Unpin ${p.item ?? 'item'} from your dashboard`}
                      aria-label={`Unpin ${p.item ?? 'item'} from your dashboard`}>
                      <PinGlyph filled />
                    </button>
                  )}
                  {onTogglePin && isGroupOwner && groupPinned && (
                    <button type="button" className="pin-icon-button is-group" disabled={busy}
                      onClick={() => onTogglePin(p.id, 'group', false)}
                      title={`Unpin ${p.item ?? 'item'} for everyone`}
                      aria-label={`Unpin ${p.item ?? 'item'} for everyone`}>
                      <StarGlyph filled />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {visibleCount === 0 ? (
        <div className="dashboard-empty-filter" role="status">
          <p className="prompt-muted">No purchases match the selected filter.</p>
          <button type="button" className="ghost-button" onClick={resetControls}>
            Clear filters
          </button>
        </div>
      ) : (
        <div className="dashboard-sections space-y-5">
          {sections.map(section => {
            const headingId = `${idPrefix}-section-${section.id}`;
            return (
              <section
                key={section.id}
                className="dashboard-section space-y-3"
                aria-labelledby={headingId}
                data-dashboard-section={section.id}
              >
                <div className="dashboard-section-header">
                  <div className="dashboard-section-title-row">
                    <h5 id={headingId} className="dashboard-section-title">{section.label}</h5>
                    <span className="dashboard-section-count" aria-label={`${section.items.length} items`}>
                      {section.items.length}
                    </span>
                  </div>
                  <p className="dashboard-section-desc">{section.description}</p>
                </div>

                <ul className="proposal-card-grid">
                  {section.items.map(entry => {
                    const p = entry.item;
                    const title = p.item ?? 'Untitled proposal';
                    const titleId = `${idPrefix}-${p.id}-title`;
                    const showApprovalProgress =
                      p.status === 'NEGOTIATING'
                      && typeof p.participantCount === 'number'
                      && p.participantCount > 0
                      && typeof p.approvedCount === 'number';
                    return (
                      <li key={p.id} className="proposal-card">
                        {p.imagePath && import.meta.env.VITE_ENABLE_DISCOVERY === 'true' && (
                          <div className="proposal-card-media" aria-hidden="true">
                            <img src={p.imagePath} alt="" width={320} height={180} loading="lazy" />
                          </div>
                        )}
                        <div className="proposal-card-body">
                          <h6 id={titleId} className="proposal-card-title">{title}</h6>
                          <div className="proposal-card-badges">
                            <ProposalStatus status={p.status} />
                            {p.archivedAt && <span className="pill pill-draft">Archived</span>}
                            {entry.contextLabel && (
                              <span
                                className={
                                  p.status === 'READY_FOR_CHECKOUT'
                                    ? 'dashboard-context-badge dashboard-context-ready'
                                    : 'dashboard-context-badge'
                                }
                              >
                                {entry.contextLabel}
                              </span>
                            )}
                            {entry.settlementStatus !== 'none' && entry.settlementLabel && (
                              <span
                                className={settlementBadgeTone(entry.settlementStatus)}
                                data-settlement-status={entry.settlementStatus}
                              >
                                {entry.settlementLabel}
                              </span>
                            )}
                            {entry.isSimulated && <span className="sandbox-badge">Simulation</span>}
                          </div>
                          {entry.actionLabel && (
                            <p className="proposal-card-action">{entry.actionLabel}</p>
                          )}
                          {showApprovalProgress && (
                            <p className="proposal-card-progress">
                              {p.approvedCount}/{p.participantCount} approved
                            </p>
                          )}
                          <dl className="proposal-card-meta">
                            <div>
                              <dt className={p.totalCents == null ? 'sr-only' : undefined}>Total</dt>
                              <dd>{p.totalCents == null ? 'Total pending' : '$' + formatDollars(p.totalCents)}</dd>
                            </div>
                            {p.yourShareCents != null && (
                              <div>
                                <dt>Your share</dt>
                                <dd>{'$' + formatDollars(p.yourShareCents)}</dd>
                              </div>
                            )}
                            {entry.outstandingCents != null && entry.outstandingCents > 0 && (
                              <div>
                                <dt>{entry.settlementStatus === 'self_reported_unverified' ? 'Unreported' : 'Outstanding'}</dt>
                                <dd>{'$' + formatDollars(entry.outstandingCents)}</dd>
                              </div>
                            )}
                          </dl>
                        </div>
                        <button
                          type="button"
                          className="proposal-card-open"
                          aria-labelledby={titleId}
                          data-proposal-id={p.id}
                          disabled={busy}
                          onClick={() => onOpen(p.id)}
                        />
                        {onTogglePin && p.status !== 'NEEDED' && (() => {
                          const personalPinned = pins?.personal.has(p.id) ?? false;
                          const groupPinned = pins?.group.has(p.id) ?? false;
                          return (
                            <div className="proposal-card-pin">
                              <button type="button" className="pin-icon-button" disabled={busy}
                                aria-pressed={personalPinned}
                                title={personalPinned ? 'Unpin from your dashboard' : 'Pin to your dashboard'}
                                aria-label={personalPinned ? `Unpin ${title} from your dashboard` : `Pin ${title} to your dashboard`}
                                onClick={() => onTogglePin(p.id, 'personal', !personalPinned)}>
                                <PinGlyph filled={personalPinned} />
                              </button>
                              {isGroupOwner && (
                                <button type="button" className={groupPinned ? 'pin-icon-button is-group is-active' : 'pin-icon-button is-group'} disabled={busy}
                                  aria-pressed={groupPinned}
                                  title={groupPinned ? 'Unpin for the whole group' : 'Pin for the whole group'}
                                  aria-label={groupPinned ? `Unpin ${title} for the whole group` : `Pin ${title} for the whole group`}
                                  onClick={() => onTogglePin(p.id, 'group', !groupPinned)}>
                                  <StarGlyph filled={groupPinned} />
                                </button>
                              )}
                            </div>
                          );
                        })()}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
