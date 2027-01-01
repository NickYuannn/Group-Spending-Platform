import { useId, useRef, useState } from 'react';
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

/** Six-dot grab handle for drag reordering. */
function GripGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor">
      <circle cx="5.5" cy="4" r="1.3" /><circle cx="10.5" cy="4" r="1.3" />
      <circle cx="5.5" cy="8" r="1.3" /><circle cx="10.5" cy="8" r="1.3" />
      <circle cx="5.5" cy="12" r="1.3" /><circle cx="10.5" cy="12" r="1.3" />
    </svg>
  );
}

export type PinnedRow = { id: string; title: string; status: string };

/** Moves the item at `from` to `to` in a new array, clamping the target index. */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = items.slice();
  if (from < 0 || from >= next.length) return next;
  const clamped = Math.max(0, Math.min(to, next.length - 1));
  const [moved] = next.splice(from, 1);
  next.splice(clamped, 0, moved);
  return next;
}

/**
 * One reorderable pinned list for a single scope. Order is drag-and-drop with a keyboard fallback
 * (Move up / Move down), applied optimistically to local state and persisted via `onReorder`. A
 * parent order change (from the server or a pin toggle) resyncs local state through `rowsKey`.
 */
function PinnedScopeList({
  heading, scope, rows, busy, onOpen, onUnpin, onReorder,
}: {
  heading: string;
  scope: 'personal' | 'group';
  rows: readonly PinnedRow[];
  busy: boolean;
  onOpen: (id: string) => void;
  onUnpin?: (id: string) => void;
  onReorder?: (orderedIds: string[]) => void;
}) {
  const [order, setOrder] = useState<readonly string[]>(() => rows.map(row => row.id));
  const dragIndex = useRef<number | null>(null);
  const rowsKey = rows.map(row => row.id).join('|');
  // Resync when the pin set/order changes upstream (toggle, reload, or another device).
  const lastKey = useRef(rowsKey);
  if (lastKey.current !== rowsKey) {
    lastKey.current = rowsKey;
    setOrder(rows.map(row => row.id));
  }

  const byId = new Map(rows.map(row => [row.id, row]));
  const ordered = order.map(id => byId.get(id)).filter((row): row is PinnedRow => row !== undefined);
  const canReorder = !!onReorder && ordered.length > 1;
  const Glyph = scope === 'group' ? StarGlyph : PinGlyph;

  function commit(nextIds: string[]) {
    setOrder(nextIds);
    onReorder?.(nextIds);
  }

  function move(from: number, to: number) {
    if (from === to) return;
    commit(moveItem(order.slice(), from, to).slice());
  }

  function onDrop(targetIndex: number) {
    const from = dragIndex.current;
    dragIndex.current = null;
    if (from === null || from === targetIndex) return;
    move(from, targetIndex);
  }

  return (
    <section className="dashboard-pinned-scope space-y-2" aria-label={heading}>
      <h5 className="dashboard-section-title">{heading}</h5>
      <ul className="dashboard-pinned-list space-y-2">
        {ordered.map((row, index) => (
          <li
            key={row.id}
            className="dashboard-pinned-item"
            draggable={canReorder && !busy}
            onDragStart={() => { dragIndex.current = index; }}
            onDragOver={event => { if (canReorder) event.preventDefault(); }}
            onDrop={() => onDrop(index)}
            onDragEnd={() => { dragIndex.current = null; }}
          >
            {canReorder && (
              <span className="dashboard-pin-grip" aria-hidden="true" title="Drag to reorder"><GripGlyph /></span>
            )}
            <button type="button" className="dashboard-pinned-open" disabled={busy} onClick={() => onOpen(row.id)}>
              <span className="dashboard-pinned-title">{row.title}</span>
              <ProposalStatus status={row.status} />
            </button>
            {canReorder && (
              <span className="dashboard-pin-move">
                <button type="button" className="pin-icon-button" disabled={busy || index === 0}
                  title={`Move ${row.title} up`} aria-label={`Move ${row.title} up`}
                  onClick={() => move(index, index - 1)}>
                  <span aria-hidden="true">↑</span>
                </button>
                <button type="button" className="pin-icon-button" disabled={busy || index === ordered.length - 1}
                  title={`Move ${row.title} down`} aria-label={`Move ${row.title} down`}
                  onClick={() => move(index, index + 1)}>
                  <span aria-hidden="true">↓</span>
                </button>
              </span>
            )}
            {onUnpin && (
              <button type="button" className={scope === 'group' ? 'pin-icon-button is-group' : 'pin-icon-button'} disabled={busy}
                onClick={() => onUnpin(row.id)}
                title={scope === 'group' ? `Unpin ${row.title} for everyone` : `Unpin ${row.title} from your dashboard`}
                aria-label={scope === 'group' ? `Unpin ${row.title} for everyone` : `Unpin ${row.title} from your dashboard`}>
                <Glyph filled />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}


export type PinState = {
  /** subjectIds the viewer has pinned personally. */
  personal: ReadonlySet<string>;
  /** subjectIds pinned for the whole group. */
  group: ReadonlySet<string>;
  /** Personal pins in the viewer's saved display order (subjectIds). */
  personalOrder: readonly string[];
  /** Group pins in the group's saved display order (subjectIds). */
  groupOrder: readonly string[];
};

export function PurchaseList({
  proposals,
  busy,
  onOpen,
  currentUserId,
  pins,
  isGroupOwner = false,
  onTogglePin,
  onReorderPins,
}: {
  proposals: readonly PurchaseListItem[];
  busy: boolean;
  onOpen: (id: string) => void;
  currentUserId?: string | null;
  pins?: PinState;
  isGroupOwner?: boolean;
  onTogglePin?: (subjectId: string, scope: 'personal' | 'group', pinned: boolean) => void;
  onReorderPins?: (scope: 'personal' | 'group', orderedSubjectIds: string[]) => void;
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

  // Pinned items render in a compact area above the sections, split into the viewer's personal pins
  // and the group's shared pins. Each list is reorderable; an item still appears once in its normal
  // lifecycle section below (the pinned area is a shortcut, not a duplicate financial card). Order
  // follows the saved per-scope order from the server; suppressed items (cancelled/archived) are
  // absent from `classified` and so drop out of both lists.
  const classifiedById = new Map(
    (pins ? groupDashboardItems(proposals, { filter: 'all', sort: 'action_recent', currentUserId }).classified : [])
      .map(entry => [entry.item.id, entry.item]),
  );
  const toRows = (ids: readonly string[]): PinnedRow[] => ids.flatMap(id => {
    const item = classifiedById.get(id);
    return item ? [{ id, title: item.item ?? 'Untitled', status: item.status }] : [];
  });
  const personalRows = pins ? toRows(pins.personalOrder) : [];
  // Group pins only ever show the owner the group-scope controls; everyone sees the group list.
  const groupRows = pins ? toRows(pins.groupOrder) : [];
  const hasPinned = personalRows.length > 0 || groupRows.length > 0;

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

      {pins && hasPinned && (
        <div className="dashboard-pinned" aria-label="Pinned items">
          {personalRows.length > 0 && (
            <PinnedScopeList
              heading="Your pins"
              scope="personal"
              rows={personalRows}
              busy={busy}
              onOpen={onOpen}
              onUnpin={onTogglePin ? id => onTogglePin(id, 'personal', false) : undefined}
              onReorder={onReorderPins ? ids => onReorderPins('personal', ids) : undefined}
            />
          )}
          {groupRows.length > 0 && (
            <PinnedScopeList
              heading="Group pins"
              scope="group"
              rows={groupRows}
              busy={busy}
              onOpen={onOpen}
              // Only the owner may unpin or reorder group items; members see the list read-only.
              onUnpin={onTogglePin && isGroupOwner ? id => onTogglePin(id, 'group', false) : undefined}
              onReorder={onReorderPins && isGroupOwner ? ids => onReorderPins('group', ids) : undefined}
            />
          )}
        </div>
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
