import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { formatDollars } from './DiscoveryPanel.js';

export type PurchaseListItem = {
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
};

export type PurchaseTab = 'all' | 'drafts' | 'negotiating' | 'approved' | 'funding' | 'closed';

export const PURCHASE_TABS: readonly { id: PurchaseTab; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'drafts', label: 'Drafts' },
  { id: 'negotiating', label: 'Negotiating' },
  { id: 'approved', label: 'Approved' },
  { id: 'funding', label: 'In progress' },
  { id: 'closed', label: 'History' },
];

const SANDBOX_STATUSES = new Set([
  'AWAITING_FUNDING',
  'READY_FOR_CHECKOUT',
  'REFUND_PENDING',
  'REFUNDED',
]);

export function purchaseCategory(status: string): Exclude<PurchaseTab, 'all'> {
  switch (status) {
    case 'DRAFT':
      return 'drafts';
    case 'NEGOTIATING':
      return 'negotiating';
    case 'APPROVED':
      return 'approved';
    case 'AWAITING_FUNDING':
    case 'READY_FOR_CHECKOUT':
    case 'REFUND_PENDING':
    case 'PURCHASE_RECORDED':
    case 'CHECKOUT_OPENED':
    case 'PURCHASE_REPORTED':
      return 'funding';
    case 'CANCELLED':
    case 'EXPIRED':
    case 'REFUNDED':
    case 'SETTLED':
    case 'EXTERNAL_SETTLEMENT_REPORTED':
      return 'closed';
    default:
      return 'drafts';
  }
}

export function filterProposals(proposals: readonly PurchaseListItem[], tab: PurchaseTab): PurchaseListItem[] {
  if (tab === 'all') return [...proposals];
  return proposals.filter(proposal => purchaseCategory(proposal.status) === tab);
}

export function countByTab(proposals: readonly PurchaseListItem[]): Record<PurchaseTab, number> {
  const counts: Record<PurchaseTab, number> = {
    all: proposals.length,
    drafts: 0,
    negotiating: 0,
    approved: 0,
    funding: 0,
    closed: 0,
  };
  for (const proposal of proposals) {
    counts[purchaseCategory(proposal.status)] += 1;
  }
  return counts;
}

export function isSandboxStatus(status: string): boolean {
  return SANDBOX_STATUSES.has(status);
}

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

export function PurchaseList({
  proposals,
  busy,
  onOpen,
}: {
  proposals: readonly PurchaseListItem[];
  busy: boolean;
  onOpen: (id: string) => void;
}) {
  const [requestedTab, setActiveTab] = useState<PurchaseTab>('all');
  const idPrefix = useId();
  const tabRefs = useRef<Partial<Record<PurchaseTab, HTMLButtonElement | null>>>({});

  const counts = countByTab(proposals);
  const tabs = PURCHASE_TABS.filter(tab => tab.id === 'all' || counts[tab.id] > 0);
  const activeTab = counts[requestedTab] > 0 ? requestedTab : 'all';
  const visible = filterProposals(proposals, activeTab);
  const activeDef = PURCHASE_TABS.find(t => t.id === activeTab) ?? PURCHASE_TABS[0];
  const panelId = `${idPrefix}-panel`;

  function selectTab(next: PurchaseTab) {
    setActiveTab(next);
    tabRefs.current[next]?.focus();
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex(t => t.id === activeTab);
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      selectTab(tabs[(index + 1) % tabs.length].id);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      selectTab(tabs[(index - 1 + tabs.length) % tabs.length].id);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectTab(tabs[0].id);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectTab(tabs[tabs.length - 1].id);
    }
  }

  if (proposals.length === 0) {
    return <p className="prompt-muted">No proposals yet. Start one above or send a product from Discover.</p>;
  }

  return (
    <div className="purchase-list-shell space-y-3">
      <div
        className="purchase-tabs"
        role="tablist"
        aria-label="Purchase categories"
        onKeyDown={handleTabKeyDown}
      >
        {tabs.map(tab => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              ref={el => { tabRefs.current[tab.id] = el; }}
              id={`${idPrefix}-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              className={selected ? 'purchase-tab purchase-tab-active' : 'purchase-tab'}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
              <span className="purchase-tab-count">{counts[tab.id]}</span>
            </button>
          );
        })}
      </div>

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${idPrefix}-tab-${activeTab}`}
      >
        {visible.length === 0 ? (
          <p className="prompt-muted">
            {activeTab === 'all'
              ? 'No proposals yet. Start one above or send a product from Discover.'
              : `No proposals in ${activeDef.label} yet.`}
          </p>
        ) : (
          <ul className="proposal-card-grid">
            {visible.map(p => {
              const title = p.item ?? 'Untitled proposal';
              const simulated = p.isSimulated ?? isSandboxStatus(p.status);
              const titleId = idPrefix + '-' + p.id + '-title';
              return (
                <li key={p.id} className="proposal-card">
                  <div className="proposal-card-media" aria-hidden="true">
                    {p.imagePath ? (
                      <img src={p.imagePath} alt="" width={320} height={180} loading="lazy" />
                    ) : (
                      <svg className="proposal-card-placeholder" viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M6 8h12l-1 11a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L6 8Z" />
                        <path d="M9 8V6a3 3 0 0 1 6 0v2" />
                      </svg>
                    )}
                  </div>
                  <div className="proposal-card-body">
                    <h5 id={titleId} className="proposal-card-title">{title}</h5>
                    <div className="proposal-card-badges">
                      <ProposalStatus status={p.status} />
                      {simulated && <span className="sandbox-badge">Simulation</span>}
                    </div>
                    <dl className="proposal-card-meta">
                      <div>
                        <dt className={p.totalCents == null ? 'sr-only' : undefined}>Total</dt>
                        <dd>{p.totalCents == null ? 'Total pending' : '$' + formatDollars(p.totalCents)}</dd>
                      </div>
                      {p.yourShareCents != null && <div>
                        <dt>Your share</dt>
                        <dd>{'$' + formatDollars(p.yourShareCents)}</dd>
                      </div>}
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
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
