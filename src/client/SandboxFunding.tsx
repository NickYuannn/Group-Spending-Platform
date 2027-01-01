import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isFundingLockedStatus,
  type FundingSummary,
  type MemberFundingState,
  type SimulatedOutcome,
} from '../shared/sandbox.js';
import { formatDollars } from './DiscoveryPanel.js';
import { createLatestOnly } from './latest.js';
import { useRevalidate } from './revalidate.js';
import './sandboxFunding.css';

type Member = { id: string; name: string };

export function fundingProgressPercent(availableCents: number, requiredCents: number): number {
  if (requiredCents <= 0) return 100;
  if (availableCents <= 0) return 0;
  return Math.min(100, Math.round((availableCents / requiredCents) * 100));
}

export function memberFundingLabel(state: MemberFundingState): string {
  switch (state) {
    case 'buyer_exempt':
      return 'Buyer exempt — pays share at checkout';
    case 'not_started':
      return 'Not started';
    case 'pending':
      return 'Pending (not counted)';
    case 'failed':
      return 'Failed (retryable)';
    case 'succeeded':
      return 'Simulated deposit succeeded';
    case 'refund_pending':
      return 'Refund pending';
    case 'refunded':
      return 'Refunded';
  }
}

export function memberFundingTone(state: MemberFundingState): string {
  switch (state) {
    case 'buyer_exempt':
      return 'sf-pill sf-pill-buyer';
    case 'not_started':
      return 'sf-pill sf-pill-neutral';
    case 'pending':
      return 'sf-pill sf-pill-pending';
    case 'failed':
      return 'sf-pill sf-pill-failed';
    case 'succeeded':
      return 'sf-pill sf-pill-succeeded';
    case 'refund_pending':
      return 'sf-pill sf-pill-refund-pending';
    case 'refunded':
      return 'sf-pill sf-pill-refunded';
  }
}

export function canStartFunding(status: string, isParticipant: boolean): boolean {
  return status === 'APPROVED' && isParticipant;
}

export function canSimulateDeposit(summary: FundingSummary, userId: string): boolean {
  if (summary.status !== 'AWAITING_FUNDING') return false;
  const member = summary.members.find(m => m.userId === userId);
  if (!member || member.isBuyer || member.requiredCents <= 0) return false;
  if (member.availableCents >= member.requiredCents) return false;
  if (member.activeContributionId !== null) return false;
  return true;
}

export function canSettlePending(summary: FundingSummary, userId: string): boolean {
  if (summary.status !== 'AWAITING_FUNDING') return false;
  const member = summary.members.find(m => m.userId === userId);
  return !!member && !member.isBuyer && member.activeContributionId !== null;
}

export function canCancelFunding(summary: FundingSummary, userId: string): boolean {
  if (!['AWAITING_FUNDING', 'READY_FOR_CHECKOUT'].includes(summary.status)) return false;
  return summary.members.some(m => m.userId === userId);
}

export function canCompleteRefunds(summary: FundingSummary, userId: string): boolean {
  if (summary.status !== 'REFUND_PENDING') return false;
  return summary.members.some(m => m.userId === userId);
}

function makeKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `sbx-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options ?? { cache: 'no-store' });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw Object.assign(new Error(body?.error ?? 'Sandbox funding request failed.'), { status: response.status });
  }
  return response.json() as Promise<T>;
}

function formatEventType(eventType: string): string {
  switch (eventType) {
    case 'pending': return 'Simulated deposit pending';
    case 'succeeded': return 'Simulated deposit succeeded';
    case 'failed': return 'Simulated deposit failed';
    case 'refund_pending': return 'Simulated refund pending';
    case 'refunded': return 'Simulated refund completed';
    default: return `Simulated event (${eventType})`;
  }
}

export function shouldLoadSandboxFunding(
  proposalStatus: string,
  sandboxEnabled = true,
  hasFundingHistory = true,
): boolean {
  const purchaseRecorded = proposalStatus === 'PURCHASE_RECORDED' || proposalStatus === 'SETTLED';
  if (proposalStatus === 'APPROVED') return sandboxEnabled;
  if (['CANCELLED', 'EXPIRED', 'REFUNDED'].includes(proposalStatus)) {
    return hasFundingHistory;
  }
  return purchaseRecorded || isFundingLockedStatus(proposalStatus);
}

export function SandboxFunding({
  proposalId,
  proposalStatus,
  proposalVersion,
  members,
  userId,
  isParticipant,
  active,
  sandboxEnabled = import.meta.env.VITE_ENABLE_SANDBOX === 'true',
  hasFundingHistory = true,
  onStatusChange,
}: {
  proposalId: string;
  proposalStatus: string;
  proposalVersion: number;
  members: Member[];
  userId: string;
  isParticipant: boolean;
  active: boolean;
  sandboxEnabled?: boolean;
  hasFundingHistory?: boolean;
  onStatusChange?: () => Promise<void> | void;
}) {
  const purchaseRecorded = proposalStatus === 'PURCHASE_RECORDED' || proposalStatus === 'SETTLED';
  const shouldLoad = shouldLoadSandboxFunding(proposalStatus, sandboxEnabled, hasFundingHistory);
  const [summary, setSummary] = useState<FundingSummary | null>(null);
  const [loading, setLoading] = useState(shouldLoad);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [outcome, setOutcome] = useState<SimulatedOutcome>('succeeded');
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [delayedRefund, setDelayedRefund] = useState(false);
  const [showLedger, setShowLedger] = useState(false);
  const latest = useRef(createLatestOnly());
  const pendingKeys = useRef<Record<string, string>>({});

  function getOrCreateKey(slot: string): string {
    if (!pendingKeys.current[slot]) pendingKeys.current[slot] = makeKey();
    return pendingKeys.current[slot];
  }

  function clearKey(slot: string): void {
    delete pendingKeys.current[slot];
  }

  const loadFunding = useCallback(async () => {
    if (!shouldLoad) {
      setSummary(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const data = await latest.current(() =>
        fetchJson<FundingSummary>(`/api/proposals/${proposalId}/funding`),
      );
      if (data) {
        setSummary(data);
        setLoadError('');
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load sandbox funding status.');
    } finally {
      setLoading(false);
    }
  }, [proposalId, shouldLoad]);

  useEffect(() => { if (active) void loadFunding(); }, [active, loadFunding, proposalStatus, proposalVersion]);
  useRevalidate(active && shouldLoad, loadFunding, busy);

  if (!shouldLoad) return null;

  const memberName = (id: string) => members.find(m => m.id === id)?.name ?? id;

  async function mutateFunding(
    slot: string,
    path: string,
    payload: Record<string, unknown>,
    successMessage: string,
  ) {
    latest.current.invalidate();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const idempotencyKey = getOrCreateKey(slot);
      const updated = await fetchJson<FundingSummary>(`/api/proposals/${proposalId}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion: proposalVersion, idempotencyKey, ...payload }),
      });
      clearKey(slot);
      setSummary(updated);
      setConfirmCancelOpen(false);
      setNotice(successMessage);
      await onStatusChange?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sandbox funding action failed.');
      if ((e as { status?: number }).status === 409) {
        await Promise.resolve(onStatusChange?.()).catch(() => setLoadError('Could not load the latest proposal.'));
        await loadFunding();
      }
    } finally {
      setBusy(false);
    }
  }

  const ownStatus = summary?.members.find(m => m.userId === userId);
  const progress = summary ? fundingProgressPercent(summary.availableCents, summary.requiredCents) : 0;

  return (
    <section className="sf-root" aria-labelledby={`sf-heading-${proposalId}`}>
      <div className="sf-banner" role="note">
        <span className="sf-banner-badge">Sandbox</span>
        <p className="sf-banner-text">
          Sandbox simulation — no real money is collected, held, or guaranteed.
        </p>
      </div>

      <div className="sf-card">
        <div className="sf-header">
          <h6 id={`sf-heading-${proposalId}`} className="sf-heading">{purchaseRecorded ? 'Sandbox funding history' : 'Sandbox funding'}</h6>
        </div>

        {loading && !summary && <p className="sf-muted">Loading simulated funding status…</p>}

        {summary && (
          <>
            {!purchaseRecorded && (
              <>
                <div className="sf-metrics">
                  <div className="sf-metric">
                    <p className="sf-metric-label">Required (simulated)</p>
                    <p className="sf-metric-value">${formatDollars(summary.requiredCents)}</p>
                    <p className="sf-metric-sub">Total minus buyer&apos;s share</p>
                  </div>
                  <div className="sf-metric">
                    <p className="sf-metric-label">Available (simulated)</p>
                    <p className="sf-metric-value">${formatDollars(summary.availableCents)}</p>
                    <p className="sf-metric-sub">
                      {summary.pendingCents > 0
                        ? `$${formatDollars(summary.pendingCents)} pending (not counted)`
                        : `$${formatDollars(summary.remainingCents)} remaining`}
                    </p>
                  </div>
                  <div className="sf-metric">
                    <p className="sf-metric-label">Buyer share</p>
                    <p className="sf-metric-value">${formatDollars(summary.buyerShareCents)}</p>
                    <p className="sf-metric-sub">No duplicate deposit</p>
                  </div>
                </div>

                <div className="sf-progress-wrap">
                  <div className="sf-progress-caption">
                    <span>Simulated funding progress</span>
                    <span>{progress}%</span>
                  </div>
                  <div
                    className="sf-progress-track"
                    role="progressbar"
                    aria-label="Simulated funding progress"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progress}
                  >
                    <div
                      className={progress >= 100 ? 'sf-progress-fill sf-progress-fill-complete' : 'sf-progress-fill'}
                      style={{ width: `${progress}%` }}
                    />
                  </div>
                </div>

                <p className="sf-buyer-note">
                  Buyer <strong>{memberName(summary.buyerId)}</strong> covers their own ${formatDollars(summary.buyerShareCents)} share at checkout — no deposit required.
                </p>

                <div className={summary.checkoutEligible ? 'sf-gate sf-gate-eligible' : 'sf-gate sf-gate-locked'}>
                  <p className="sf-gate-title">
                    {summary.checkoutEligible
                      ? 'Sandbox checkout eligible (simulated — no real funds secured)'
                      : 'Checkout locked'}
                  </p>
                  <p className="sf-gate-detail">
                    {summary.checkoutEligible
                      ? 'All required simulated contributions have succeeded on the server.'
                      : summary.checkoutBlockReason ?? 'Server funding gate is locked.'}
                  </p>
                </div>

                {summary.fundingExpiresAt && (
                  <p className="sf-expiry">
                    Funding window expires: {new Date(summary.fundingExpiresAt).toLocaleString()}
                  </p>
                )}
              </>
            )}

            <div className="space-y-2">
              <p className="sf-label">Per-member simulated status</p>
              <ul className="sf-member-list">
                {summary.members.map(member => {
                  const name = memberName(member.userId);
                  return (
                    <li key={member.userId} className="sf-member-row">
                      <div className="sf-member-top">
                        <div className="sf-member-identity">
                          <span className="sf-avatar" aria-hidden="true">
                            {Array.from(name.trim())[0]?.toLocaleUpperCase() ?? ''}
                          </span>
                          <p className="sf-member-name">
                            {name}{' '}
                            {member.isBuyer && <span className="sf-member-tag">(Buyer)</span>}
                          </p>
                        </div>
                        <span className={memberFundingTone(member.state)}>
                          {memberFundingLabel(member.state)}
                        </span>
                      </div>
                      <p className="sf-member-amounts">
                        Share: ${formatDollars(member.shareCents)}
                        {!member.isBuyer && (
                          <>
                            {' · '}Available: ${formatDollars(member.availableCents)}
                            {member.pendingCents > 0 ? ` · Pending: $${formatDollars(member.pendingCents)} (not counted)` : ''}
                            {member.refundedCents > 0 ? ` · Refunded: $${formatDollars(member.refundedCents)}` : ''}
                          </>
                        )}
                      </p>
                      {member.lastReason && member.state === 'failed' && (
                        <p className="sf-member-reason">{member.lastReason}</p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="sf-controls">
              {!purchaseRecorded && sandboxEnabled && canStartFunding(summary.status, isParticipant) && (
                <div className="sf-action-row">
                  <button
                    type="button"
                    className="sf-btn-primary"
                    disabled={busy}
                    onClick={() =>
                      void mutateFunding(
                        `start-${proposalVersion}`,
                        'funding/start',
                        {},
                        'Sandbox funding started. No real money is collected.',
                      )
                    }
                  >
                    Start sandbox funding
                  </button>
                </div>
              )}

              {!purchaseRecorded && sandboxEnabled && canSimulateDeposit(summary, userId) && (
                <div className="sf-action-row">
                  <label className="sf-select-label">
                    Simulated outcome
                    <select
                      value={outcome}
                      disabled={busy}
                      onChange={event => setOutcome(event.target.value as SimulatedOutcome)}
                    >
                      <option value="succeeded">Succeeded</option>
                      <option value="pending">Pending</option>
                      <option value="failed">Failed</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="sf-btn-primary"
                    disabled={busy}
                    onClick={() =>
                      void mutateFunding(
                        `contribute-${userId}-${outcome}`,
                        'funding/contributions',
                        { outcome },
                        `Simulated ${outcome} deposit recorded (no real funds moved).`,
                      )
                    }
                  >
                    {ownStatus?.state === 'failed' ? 'Retry simulated deposit' : 'Simulate deposit'}
                  </button>
                </div>
              )}

              {!purchaseRecorded && sandboxEnabled && canSettlePending(summary, userId) && ownStatus?.activeContributionId && (
                <div className="sf-action-row">
                  <button
                    type="button"
                    className="sf-btn-primary"
                    disabled={busy}
                    onClick={() =>
                      void mutateFunding(
                        `settle-${ownStatus.activeContributionId}-succeeded`,
                        `funding/contributions/${ownStatus.activeContributionId}/settle-pending`,
                        { outcome: 'succeeded' },
                        'Pending simulated deposit confirmed.',
                      )
                    }
                  >
                    Confirm simulated deposit
                  </button>
                  <button
                    type="button"
                    className="sf-btn-secondary"
                    disabled={busy}
                    onClick={() =>
                      void mutateFunding(
                        `settle-${ownStatus.activeContributionId}-failed`,
                        `funding/contributions/${ownStatus.activeContributionId}/settle-pending`,
                        { outcome: 'failed' },
                        'Pending simulated deposit marked failed. You can retry.',
                      )
                    }
                  >
                    Mark failed
                  </button>
                </div>
              )}

              {canCompleteRefunds(summary, userId) && (
                <div className="sf-action-row">
                  <button
                    type="button"
                    className="sf-btn-primary"
                    disabled={busy}
                    onClick={() =>
                      void mutateFunding(
                        `complete-refunds-${proposalVersion}`,
                        'funding/refunds/complete',
                        {},
                        'Pending simulated refunds completed.',
                      )
                    }
                  >
                    Complete pending refunds
                  </button>
                </div>
              )}

              {!purchaseRecorded && canCancelFunding(summary, userId) && !confirmCancelOpen && (
                <div className="sf-action-row">
                  <button
                    type="button"
                    className="sf-btn-danger"
                    disabled={busy}
                    onClick={() => setConfirmCancelOpen(true)}
                  >
                    Cancel &amp; refund simulated funding
                  </button>
                </div>
              )}

              {!purchaseRecorded && canCancelFunding(summary, userId) && confirmCancelOpen && (
                <div className="sf-confirm-box" role="region" aria-label="Confirm simulated funding cancellation">
                  <p className="sf-confirm-text">
                    Cancel this simulation and refund its contributions. The available simulated balance returns to $0.00 once refunds finish.
                  </p>
                  <label className="sf-checkbox-label">
                    <input
                      type="checkbox"
                      checked={delayedRefund}
                      onChange={event => setDelayedRefund(event.target.checked)}
                    />
                    <span>Simulate delayed refund (REFUND_PENDING)</span>
                  </label>
                  <div className="sf-action-row">
                    <button
                      type="button"
                      className="sf-btn-danger"
                      disabled={busy}
                      onClick={() =>
                        void mutateFunding(
                          `cancel-${proposalVersion}-${delayedRefund}`,
                          'funding/cancel',
                          delayedRefund ? { simulateDelayedRefund: true } : {},
                          delayedRefund
                            ? 'Simulated refunds initiated (REFUND_PENDING).'
                            : 'Simulated funding cancelled and refunded.',
                        )
                      }
                    >
                      Confirm cancel &amp; refund
                    </button>
                    <button
                      type="button"
                      className="sf-btn-secondary"
                      disabled={busy}
                      onClick={() => setConfirmCancelOpen(false)}
                    >
                      Keep funding open
                    </button>
                  </div>
                </div>
              )}

              <button
                type="button"
                className="sf-btn-link"
                onClick={() => setShowLedger(open => !open)}
              >
                {showLedger
                  ? 'Hide simulated ledger history'
                  : `View simulated ledger history (${summary.events.length})`}
              </button>

              {showLedger && (
                summary.events.length === 0 ? (
                  <p className="sf-muted">No simulated ledger events recorded yet.</p>
                ) : (
                  <ul className="sf-ledger-list" aria-label="Simulated ledger history">
                    {summary.events.slice().reverse().map(event => (
                      <li key={event.id} className="sf-ledger-item">
                        <div className="sf-ledger-top">
                          <p className="sf-ledger-title">
                            {formatEventType(event.eventType)} · {memberName(event.userId)}
                          </p>
                          <span className="sf-ledger-amount">${formatDollars(event.amountCents)}</span>
                        </div>
                        <p className="sf-ledger-meta">
                          <span className="sf-sim-tag">Simulated</span>
                          <span>{new Date(event.createdAt).toLocaleString()}</span>
                          {event.reason && <span>· {event.reason}</span>}
                        </p>
                      </li>
                    ))}
                  </ul>
                )
              )}
            </div>
          </>
        )}

        {notice && <p className="sf-notice" role="status">{notice}</p>}
        {loadError && <p className="sf-error" role="status">{loadError} <button type="button" className="ghost-button" onClick={() => void loadFunding()}>Try again</button></p>}
        {error && <p className="sf-error" role="alert">{error}</p>}
      </div>
    </section>
  );
}
