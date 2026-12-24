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
};

export type PurchaseTab = 'all' | 'drafts' | 'negotiating' | 'approved' | 'funding' | 'closed';

export const PURCHASE_TABS: readonly { id: PurchaseTab; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'drafts', label: 'Drafts' },
  { id: 'negotiating', label: 'Negotiating' },
  { id: 'approved', label: 'Approved' },
  { id: 'funding', label: 'Funding' },
  { id: 'closed', label: 'Closed' },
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

function formatMoney(cents: number | null | undefined): string {
  return cents == null ? 'Unknown' : `$${formatDollars(cents)}`;
}

export function PurchaseList({
  proposals,
  selectedId,
  busy,
  onOpen,
}: {
  proposals: readonly PurchaseListItem[];
  selectedId: string | null;
  busy: boolean;
  onOpen: (id: string) => void;
}) {
  const [activeTab, setActiveTab] = useState<PurchaseTab>('all');
  const idPrefix = useId();
  const tabRefs = useRef<Partial<Record<PurchaseTab, HTMLButtonElement | null>>>({});

  const counts = countByTab(proposals);
  const visible = filterProposals(proposals, activeTab);
  const activeDef = PURCHASE_TABS.find(t => t.id === activeTab) ?? PURCHASE_TABS[0];
  const panelId = `${idPrefix}-panel`;

  function selectTab(next: PurchaseTab) {
    setActiveTab(next);
    tabRefs.current[next]?.focus();
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = PURCHASE_TABS.findIndex(t => t.id === activeTab);
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      selectTab(PURCHASE_TABS[(index + 1) % PURCHASE_TABS.length].id);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      selectTab(PURCHASE_TABS[(index - 1 + PURCHASE_TABS.length) % PURCHASE_TABS.length].id);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectTab(PURCHASE_TABS[0].id);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectTab(PURCHASE_TABS[PURCHASE_TABS.length - 1].id);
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
        {PURCHASE_TABS.map(tab => {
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
              const isSelected = selectedId === p.id;
              const title = p.item ?? p.id.slice(0, 8);
              const sandbox = isSandboxStatus(p.status);
              return (
                <li
                  key={p.id}
                  className={isSelected ? 'proposal-card proposal-card-active' : 'proposal-card'}
                >
                  <div className="proposal-card-header">
                    <button
                      type="button"
                      className="proposal-open-button proposal-card-title"
                      disabled={busy}
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => onOpen(p.id)}
                    >
                      {title} · v{p.currentVersion}
                    </button>
                    <div className="proposal-card-badges">
                      <span className={proposalStatusTone(p.status)}>{p.status}</span>
                      {sandbox && (
                        <span className="sandbox-badge">Sandbox · Simulated</span>
                      )}
                    </div>
                  </div>
                  <dl className="proposal-card-meta">
                    <div>
                      <dt>Budget</dt>
                      <dd>{formatMoney(p.budgetCents)}</dd>
                    </div>
                    <div>
                      <dt>Total</dt>
                      <dd>{formatMoney(p.totalCents)}</dd>
                    </div>
                    <div>
                      <dt>Version</dt>
                      <dd>v{p.currentVersion}</dd>
                    </div>
                  </dl>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
