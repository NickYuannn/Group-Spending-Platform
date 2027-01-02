import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  NetBalanceMode,
  NetBalancesResponse,
} from '../shared/netBalances.js';
import { obligationStatusLabel } from '../shared/settlement.js';
import { bilateralBalancesByMember } from './ContextSidebar.js';
import { createLatestOnly } from './latest.js';
import { MemberBalanceDetail, memberNetSummary } from './MemberBalanceDetail.js';
import { formatDollars } from './OfferSummary.js';
import { useRevalidate } from './revalidate.js';
import { UnverifiedBadge } from './UnverifiedBadge.js';

function money(cents: number): string {
  return '$' + formatDollars(Math.abs(cents));
}

function signedMoney(cents: number): string {
  if (cents > 0) return '+' + money(cents);
  if (cents < 0) return '−' + money(cents);
  return '$0.00';
}

export function NetBalancesPanel({
  groupId,
  userId,
  active,
  refreshKey = '',
}: {
  groupId: string;
  userId?: string;
  active: boolean;
  refreshKey?: string;
}) {
  const [mode, setMode] = useState<NetBalanceMode>('reported');
  const [data, setData] = useState<NetBalancesResponse | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [openMemberId, setOpenMemberId] = useState<string | null>(null);
  const latest = useRef(createLatestOnly());
  const abortRef = useRef<AbortController | null>(null);

  const loadBalances = useCallback(async (targetGroupId: string, targetMode: NetBalanceMode) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const run = latest.current;
    setStatus('loading');

    try {
      const result = await run(async () => {
        const params = new URLSearchParams({ mode: targetMode });
        const response = await fetch(`/api/groups/${targetGroupId}/net-balances?${params.toString()}`, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) return { ok: false as const };
        const body = await response.json() as NetBalancesResponse;
        return { ok: true as const, body };
      });
      if (!result || controller.signal.aborted) return;
      if (!result.ok) {
        setStatus('error');
        return;
      }
      setData(result.body);
      setStatus('ready');
    } catch {
      if (!controller.signal.aborted) setStatus('error');
    }
  }, []);

  // Immediately clear stale state when switching groups or modes so no cross-group or cross-mode data flashes.
  useEffect(() => {
    setData(null);
    setOpenMemberId(null);
    if (!active) return;
    void loadBalances(groupId, mode);
    const currentLatest = latest.current;
    return () => {
      abortRef.current?.abort();
      currentLatest.invalidate();
    };
  }, [active, groupId, mode, refreshKey, loadBalances]);

  useRevalidate(active, () => loadBalances(groupId, mode));

  function selectMode(nextMode: NetBalanceMode) {
    if (nextMode === mode) return;
    setData(null);
    setOpenMemberId(null);
    setMode(nextMode);
  }

  const sandboxEnabled = import.meta.env.VITE_ENABLE_SANDBOX === 'true';
  const sandbox = sandboxEnabled && mode === 'sandbox';
  const visible = data && data.groupId === groupId && data.mode === mode ? data : null;
  const memberBalances = userId ? bilateralBalancesByMember(visible, userId) : new Map();
  const memberName = (memberId: string) =>
    visible?.members.find(m => m.userId === memberId)?.displayName ?? 'Former member';

  const hasContent = visible !== null && (
    visible.obligations.length > 0
    || visible.bilateralSuggestions.length > 0
    || visible.pendingCommitments.count > 0
    || visible.guestObligations.count > 0
  );

  return (
    <section
      className="net-balances-panel space-y-4"
      aria-labelledby="net-balances-heading"
    >
      <div className="net-balances-header">
        <div className="stats-block-header min-w-0">
          <h4 id="net-balances-heading" className="prompt-label">Net balances</h4>
          <UnverifiedBadge
            tooltipAlign="right"
            label={sandbox ? 'Simulated' : 'Unverified'}
            note={sandbox
              ? 'Simulated sandbox — suggestions are not settled debts or automatic transfers. Separate from reported balances.'
              : 'Read-only summary — suggestions are not settled debts or automatic transfers. User-reported, not bank-verified.'}
            variant={sandbox ? 'sandbox' : 'neutral'}
          />
        </div>
        <div className="net-balances-controls">
          {sandboxEnabled && <div className="discovery-mode-switch stats-mode-switch" role="group" aria-label="Net balance mode">
            <button
              type="button"
              className={mode === 'reported' ? 'mode-tab is-active' : 'mode-tab'}
              aria-pressed={mode === 'reported'}
              onClick={() => selectMode('reported')}
            >
              Reported
            </button>
            <button
              type="button"
              className={mode === 'sandbox' ? 'mode-tab is-active' : 'mode-tab'}
              aria-pressed={mode === 'sandbox'}
              onClick={() => selectMode('sandbox')}
            >
              Sandbox
            </button>
          </div>}
          <button
            type="button"
            className="ghost-button net-balances-refresh"
            disabled={status === 'loading'}
            onClick={() => void loadBalances(groupId, mode)}
          >
            Refresh balances
          </button>
        </div>
      </div>

      {status === 'loading' && !visible && (
        <p className="prompt-muted" role="status">Loading net balances…</p>
      )}

      {status === 'error' && !visible && (
        <div className="row-actions">
          <p className="error-text" role="alert">Could not load net balances right now.</p>
          <button
            type="button"
            className="ghost-button"
            onClick={() => void loadBalances(groupId, mode)}
          >
            Try again
          </button>
        </div>
      )}

      {visible && !hasContent && (
        <div className="stats-empty">
          <p className="prompt-muted">
            {sandbox
              ? 'No open simulated sandbox balances in this group yet.'
              : 'No open confirmed obligations in this group yet.'}
          </p>
          <p className="prompt-muted">
            {sandbox
              ? 'Sandbox balances stay separate from real-world reported obligations.'
              : 'Only reported purchases and unanimously confirmed receipts appear here.'}
          </p>
        </div>
      )}

      {visible && hasContent && (
        <div className="space-y-4">
          {visible.obligations.length > 0 && (
            <div className="stats-block space-y-3" aria-labelledby="net-members-heading">
              <div className="stats-block-header">
                <h5 id="net-members-heading" className="stats-subheading">Member positions</h5>
                <UnverifiedBadge
                  tooltipAlign="right"
                  label={sandbox ? 'Simulated' : 'Unverified'}
                  note={sandbox
                    ? 'Simulated sandbox positions only.'
                    : 'User-reported positions, not bank-verified.'}
                  variant={sandbox ? 'sandbox' : 'neutral'}
                />
              </div>
              <p className="prompt-muted">
                Positive net means others owe this member · Negative net means this member owes others.
              </p>
              <ul className="net-member-list" aria-label="Member net balance positions">
                {visible.members.map(member => {
                  const netClass = member.netCents > 0
                    ? 'net-amount-positive'
                    : member.netCents < 0
                      ? 'net-amount-negative'
                      : 'net-amount-zero';
                  return (
                    <li key={member.userId} className="net-member-card">
                      <div className="net-member-top">
                        <span className="person-name">{member.displayName}</span>
                        <span className={`net-member-net ${netClass}`}>
                          {signedMoney(member.netCents)}
                        </span>
                      </div>
                      <dl className="net-member-metrics">
                        <div>
                          <dt>Owes</dt>
                          <dd>{money(member.grossOwedCents)}</dd>
                        </div>
                        <div>
                          <dt>Receivable</dt>
                          <dd>{money(member.grossReceivableCents)}</dd>
                        </div>
                        {member.selfReportedPendingCents > 0 && (
                          <div>
                            <dt>Self-reported pending</dt>
                            <dd>{money(member.selfReportedPendingCents)}</dd>
                          </div>
                        )}
                        {member.disputedCents > 0 && (
                          <div>
                            <dt>Disputed</dt>
                            <dd>{money(member.disputedCents)}</dd>
                          </div>
                        )}
                      </dl>
                      {userId && member.userId !== userId && (() => {
                        const balance = memberBalances.get(member.userId);
                        const netLabel = balance
                          ? memberNetSummary({
                            netCents: balance.netCents,
                            netDirection: balance.netDirection,
                            settled: balance.settled,
                            viewerOwesOutstandingCents: balance.viewerOwesMemberCents,
                            memberOwesOutstandingCents: balance.memberOwesViewerCents,
                          }, member.displayName)
                          : 'No outstanding balance';
                        const isOpen = openMemberId === member.userId;
                        return (
                          <>
                            <div className="context-member-balance net-member-bilateral">
                              <span className={`context-member-net${balance && !balance.settled && balance.netDirection !== 'even' ? ` context-net-${balance.netDirection}` : ''}`}>
                                {netLabel}
                              </span>
                              <button
                                type="button"
                                className="ghost-button net-balance-detail-toggle"
                                aria-expanded={isOpen}
                                aria-label={`Balance with ${member.displayName}: ${netLabel}`}
                                onClick={() => setOpenMemberId(isOpen ? null : member.userId)}
                              >
                                {isOpen ? 'Hide' : 'Details'}
                              </button>
                            </div>
                            {isOpen && (
                              <MemberBalanceDetail
                                groupId={groupId}
                                memberId={member.userId}
                                memberName={member.displayName}
                                mode={mode}
                                onClose={() => setOpenMemberId(null)}
                              />
                            )}
                          </>
                        );
                      })()}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <div className="stats-block space-y-3" aria-labelledby="net-suggestions-heading">
            <div className="stats-block-header">
              <h5 id="net-suggestions-heading" className="stats-subheading">
                Bilateral offset suggestions
              </h5>
              <span className="sandbox-badge">Suggestion only</span>
            </div>
            <p className="prompt-muted">
              Same-two-party pairs only; settle individual items manually. Self-reported pending and disputed amounts are excluded.
            </p>
            {visible.bilateralSuggestions.length === 0 ? (
              <p className="prompt-muted">
                No direct two-person overlapping balances to offset right now.
              </p>
            ) : (
              <ul className="net-suggestion-list" aria-label="Bilateral net suggestions">
                {visible.bilateralSuggestions.map(suggestion => {
                  const key = `${suggestion.userAId}:${suggestion.userBId}`;
                  const fromName = suggestion.netFromUserId ? memberName(suggestion.netFromUserId) : null;
                  const toName = suggestion.netToUserId ? memberName(suggestion.netToUserId) : null;
                  return (
                    <li
                      key={key}
                      className="net-suggestion-card"
                      data-fingerprint={suggestion.snapshotFingerprint}
                    >
                      <div className="net-suggestion-head">
                        <span className="person-name">
                          {suggestion.userADisplayName} · {suggestion.userBDisplayName}
                        </span>
                        <span className="sandbox-badge">Suggestion only</span>
                      </div>
                      <dl className="net-suggestion-breakdown">
                        <div>
                          <dt>{suggestion.userADisplayName} → {suggestion.userBDisplayName}</dt>
                          <dd>{money(suggestion.grossAToBCents)}</dd>
                        </div>
                        <div>
                          <dt>{suggestion.userBDisplayName} → {suggestion.userADisplayName}</dt>
                          <dd>{money(suggestion.grossBToACents)}</dd>
                        </div>
                        <div>
                          <dt>Possible bilateral offset</dt>
                          <dd>{money(suggestion.offsetCents)}</dd>
                        </div>
                        <div className="net-suggestion-residual">
                          <dt>Remaining net</dt>
                          <dd>
                            {fromName && toName && suggestion.netAmountCents > 0
                              ? `${money(suggestion.netAmountCents)} from ${fromName} to ${toName}`
                              : 'Fully offset ($0.00 remaining)'}
                          </dd>
                        </div>
                      </dl>
                      <p className="prompt-muted net-suggestion-meta">
                        Based on {suggestion.obligationIds.length}{' '}
                        {suggestion.obligationIds.length === 1 ? 'obligation' : 'obligations'} ·{' '}
                        <span title={suggestion.snapshotFingerprint}>
                          Snapshot #{suggestion.snapshotFingerprint.slice(0, 8)}
                        </span>
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {(visible.pendingCommitments.count > 0 || visible.guestObligations.count > 0) && (
            <div className="stats-block space-y-2" aria-labelledby="net-separate-heading">
              <h5 id="net-separate-heading" className="stats-subheading">Kept separate from netting</h5>
              {visible.pendingCommitments.count > 0 && (
                <p className="prompt-muted">
                  Pending commitments: {visible.pendingCommitments.count}{' '}
                  {visible.pendingCommitments.count === 1 ? 'item' : 'items'} ·{' '}
                  {money(visible.pendingCommitments.totalCents)} (not yet reported as purchased).
                </p>
              )}
              {visible.guestObligations.count > 0 && (
                <p className="prompt-muted">
                  Guest obligations: {visible.guestObligations.count}{' '}
                  {visible.guestObligations.count === 1 ? 'item' : 'items'} ·{' '}
                  {money(visible.guestObligations.confirmedRemainingCents)} remaining
                  {visible.guestObligations.selfReportedPendingCents > 0
                    ? ` · ${money(visible.guestObligations.selfReportedPendingCents)} self-reported pending`
                    : ''}
                  {visible.guestObligations.disputedCents > 0
                    ? ` · ${money(visible.guestObligations.disputedCents)} disputed`
                    : ''} (excluded from registered bilateral netting).
                </p>
              )}
            </div>
          )}

          {visible.obligations.length > 0 && (
            <details className="stats-block net-obligations-details">
              <summary className="net-obligations-summary">
                Eligible obligations ({visible.obligations.length})
              </summary>
              <ul className="net-obligation-list" aria-label="Eligible obligations">
                {visible.obligations.map(item => (
                  <li
                    key={`${item.kind}:${item.id}:${item.fromUserId}`}
                    className="net-obligation-row"
                  >
                    <div className="net-obligation-top">
                      <span className="sandbox-badge">
                        {item.kind === 'purchase' ? 'Purchase' : 'Receipt'}
                      </span>
                      <span className="person-name">{item.title}</span>
                      <span className="prompt-muted net-obligation-date">{item.date}</span>
                    </div>
                    <p className="net-obligation-flow">
                      {memberName(item.fromUserId)} → {memberName(item.toUserId)} ·{' '}
                      <strong>{money(item.confirmedRemainingCents)}</strong> remaining of {money(item.owedCents)}
                    </p>
                    <p className="prompt-muted net-suggestion-meta">
                      {obligationStatusLabel(item.status)} · v{item.version}
                      {item.selfReportedPendingCents > 0
                        ? ` · ${money(item.selfReportedPendingCents)} self-reported pending`
                        : ''}
                      {item.disputedCents > 0
                        ? ` · ${money(item.disputedCents)} disputed`
                        : ''}
                    </p>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
