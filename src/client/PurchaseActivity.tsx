import { useEffect, useRef, useState } from 'react';
import type { PurchaseActivityEntry } from '../shared/checkout.js';

const labels: Record<string, string> = {
  'proposal.submitted': 'Proposal submitted',
  'proposal.revised': 'Proposal revised',
  'proposal.approval_status': 'Approval status changed',
  'proposal.cancelled': 'Proposal cancelled',
  'proposal.status_changed': 'Purchase status changed',
  'funding.started': 'Simulated funding started',
  'funding.ready_for_checkout': 'Simulated funding ready for checkout',
  'decision.approve': 'Share approved',
  'decision.decline': 'Share declined',
  'decision.counteroffer': 'Counteroffer made',
  'checkout.opened': 'Checkout opened',
  'checkout.purchase_recorded': 'Simulated purchase recorded',
  'checkout.purchase_reported': 'Purchase reported',
  'readiness.early_purchase_acknowledged': 'Early checkout acknowledged',
  'funding.cancelled': 'Simulated funding cancelled',
  'funding.expired': 'Simulated funding expired',
  'funding.refunds_all_completed': 'Simulated refunds complete',
  'settlement.sandbox_settled': 'Simulated settlement complete',
  'payment.reported': 'Payment reported',
  'payment.confirmed': 'Payment confirmed by recipient',
  'payment.disputed': 'Payment disputed',
  'payment.recipient_recorded': 'Payment recorded by recipient',
  'payment.corrected': 'Payment record corrected',
  'payment.refund_requested': 'Refund requested',
  'payment.refunded': 'Refund reported by recipient',
};

type Page = { entries: PurchaseActivityEntry[]; before: string | null };

export function PurchaseActivity({ url }: { url: string }) {
  const [page, setPage] = useState<Page | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  async function load(before?: string) {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(before ? `${url}?before=${before}` : url, { cache: 'no-store', signal: request.signal });
      if (!response.ok) throw new Error('Could not load purchase activity.');
      const next = await response.json() as Page;
      if (!request.signal.aborted) {
        setPage(current => ({ ...next, entries: before ? [...(current?.entries ?? []), ...next.entries] : next.entries }));
      }
    } catch {
      if (!request.signal.aborted) setError('Could not load purchase activity. Try refreshing.');
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  return (
    <details className="proposal-section" onToggle={event => {
      if (event.currentTarget.open) void load();
      else controller.current?.abort();
    }}>
      <summary>Purchase activity</summary>
      {busy && <p role="status">Loading activity…</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {page && page.entries.length === 0 && <p className="prompt-muted">No recorded activity yet.</p>}
      {!!page?.entries.length && (
        <ol className="cp-list" aria-label="Purchase activity, newest first">
          {page.entries.map(entry => (
            <li key={entry.id} className="cp-list-item">
              <span>{labels[entry.action] ?? 'Activity recorded'}
                {entry.nextStatus && entry.previousStatus && entry.previousStatus !== entry.nextStatus && ` · ${entry.previousStatus.toLowerCase().replaceAll('_', ' ')} → ${entry.nextStatus.toLowerCase().replaceAll('_', ' ')}`}
              </span>
              <small>{entry.byViewer ? 'You' : entry.actorRole} · Version {entry.version} · {new Date(entry.createdAt).toLocaleString()}</small>
            </li>
          ))}
        </ol>
      )}
      <div className="cp-actions">
        <button type="button" className="ghost-button" disabled={busy} onClick={() => void load()}>Refresh activity</button>
        {page?.before && <button type="button" className="ghost-button" disabled={busy} onClick={() => void load(page.before ?? undefined)}>Load older activity</button>}
      </div>
    </details>
  );
}
