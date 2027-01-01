import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  hasAnyPersonalStatsActivity,
  type PersonalStatsMode,
  type PersonalStatsPeriod,
  type PersonalStatsResponse,
} from '../shared/personalStats.js';
import { createLatestOnly } from './latest.js';
import { formatDollars } from './OfferSummary.js';

const PERIOD_OPTIONS: { value: PersonalStatsPeriod; label: string }[] = [
  { value: 'all', label: 'All time' },
  { value: 'last_30_days', label: 'Last 30 days' },
  { value: 'this_year', label: 'This year' },
  { value: 'custom', label: 'Custom dates' },
];

function money(cents: number): string {
  return '$' + formatDollars(cents);
}

function BarList({
  label,
  rows,
  sandbox,
}: {
  label: string;
  rows: { key: string; name: string; meta: string; cents: number }[];
  sandbox: boolean;
}) {
  if (rows.length === 0) return null;
  const maxCents = Math.max(1, ...rows.map(r => r.cents));
  return (
    <ul className="stats-bar-list" aria-label={label}>
      {rows.map(row => {
        const widthPct = Math.max(0, Math.min(100, Math.round((row.cents / maxCents) * 100)));
        return (
          <li key={row.key} className="stats-bar-row">
            <div className="stats-bar-header">
              <span className="stats-bar-name">{row.name}</span>
              <span className="stats-bar-value">
                {money(row.cents)} · <span className="prompt-muted">{row.meta}</span>
              </span>
            </div>
            <div className="stats-bar-track" aria-hidden="true">
              <div
                className={sandbox ? 'stats-bar-fill stats-bar-fill-sandbox' : 'stats-bar-fill'}
                style={{ width: `${row.cents > 0 ? Math.max(2, widthPct) : 0}%` }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function PersonalStats({ userId }: { userId: string }) {
  const [mode, setMode] = useState<PersonalStatsMode>('reported');
  const [period, setPeriod] = useState<PersonalStatsPeriod>('all');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [appliedFrom, setAppliedFrom] = useState('');
  const [appliedTo, setAppliedTo] = useState('');
  const [dateError, setDateError] = useState('');

  const [stats, setStats] = useState<PersonalStatsResponse | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('loading');
  const latest = useRef(createLatestOnly());
  const abortRef = useRef<AbortController | null>(null);

  const loadStats = useCallback(async (
    targetMode: PersonalStatsMode,
    targetPeriod: PersonalStatsPeriod,
    from: string,
    to: string,
  ) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const run = latest.current;
    setStatus('loading');

    const params = new URLSearchParams({ mode: targetMode });
    if (targetPeriod === 'custom') {
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      params.set('period', 'custom');
    } else {
      params.set('period', targetPeriod);
    }

    try {
      const result = await run(async () => {
        const response = await fetch('/api/account/personal-stats?' + params.toString(), {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) return { ok: false as const };
        const body = await response.json() as PersonalStatsResponse;
        return { ok: true as const, body };
      });
      if (!result || controller.signal.aborted) return;
      if (!result.ok) {
        setStatus('error');
        return;
      }
      setStats(result.body);
      setStatus('ready');
    } catch {
      if (!controller.signal.aborted) setStatus('error');
    }
  }, []);

  useEffect(() => {
    if (period === 'custom' && !appliedFrom && !appliedTo) return;
    void loadStats(mode, period, appliedFrom, appliedTo);
    const currentLatest = latest.current;
    return () => {
      abortRef.current?.abort();
      currentLatest.invalidate();
    };
  }, [userId, mode, period, appliedFrom, appliedTo, loadStats]);

  function selectMode(nextMode: PersonalStatsMode) {
    if (nextMode === mode) return;
    setStats(null);
    setMode(nextMode);
  }

  function selectPeriod(nextPeriod: PersonalStatsPeriod) {
    setDateError('');
    setPeriod(nextPeriod);
    if (nextPeriod === 'custom') {
      if (!appliedFrom && !appliedTo) {
        abortRef.current?.abort();
        latest.current.invalidate();
        setStatus(prev => (prev === 'loading' ? (stats !== null && stats.mode === mode ? 'ready' : 'idle') : prev));
      }
      return;
    }
    setAppliedFrom('');
    setAppliedTo('');
  }

  function applyCustomDates(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!customFrom && !customTo) {
      setDateError('Choose at least a start or end date.');
      return;
    }
    if (customFrom && customTo && customFrom > customTo) {
      setDateError('Start date must be on or before end date.');
      return;
    }
    setDateError('');
    setAppliedFrom(customFrom);
    setAppliedTo(customTo);
  }

  const sandboxEnabled = import.meta.env.VITE_ENABLE_SANDBOX === 'true';
  const sandbox = sandboxEnabled && mode === 'sandbox';
  const visibleStats = stats !== null && stats.mode === mode ? stats : null;
  const hasActivity = visibleStats !== null && hasAnyPersonalStatsActivity(visibleStats);
  const completedCount = visibleStats ? visibleStats.purchaseCount + visibleStats.receiptCount : 0;

  return (
    <section className="account-section space-y-4 stats-section" aria-labelledby="personal-stats-heading">
      <div className="stats-header">
        <div className="min-w-0">
          <h4 id="personal-stats-heading" className="prompt-label">Spending &amp; reimbursements</h4>
          <p className="prompt-muted stats-mode-caption">
            {sandbox
              ? 'Simulated sandbox — no real funds or purchases. Kept separate from reported totals.'
              : 'User-reported, not bank-verified. Sandbox activity is excluded.'}
          </p>
        </div>
        {sandboxEnabled && <div className="discovery-mode-switch stats-mode-switch" role="group" aria-label="Statistics mode">
          <button
            type="button"
            className={mode === 'reported' ? 'mode-tab is-active' : 'mode-tab'}
            aria-pressed={mode === 'reported'}
            onClick={() => selectMode('reported')}
          >
            Reported (unverified)
          </button>
          <button
            type="button"
            className={mode === 'sandbox' ? 'mode-tab is-active' : 'mode-tab'}
            aria-pressed={mode === 'sandbox'}
            onClick={() => selectMode('sandbox')}
          >
            Sandbox (simulated)
          </button>
        </div>}
      </div>

      <div className="stats-controls">
        <div className="stats-period-row" role="group" aria-label="Spending period">
          {PERIOD_OPTIONS.map(option => (
            <button
              key={option.value}
              type="button"
              className={period === option.value ? 'ghost-button ghost-button-active' : 'ghost-button'}
              aria-pressed={period === option.value}
              onClick={() => selectPeriod(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        {period === 'custom' && (
          <form className="stats-date-form" aria-label="Custom spending dates" onSubmit={applyCustomDates}>
            <label className="min-w-0">
              From
              <input
                className="w-full"
                type="date"
                value={customFrom}
                onChange={event => setCustomFrom(event.target.value)}
              />
            </label>
            <label className="min-w-0">
              Through
              <input
                className="w-full"
                type="date"
                value={customTo}
                onChange={event => setCustomTo(event.target.value)}
              />
            </label>
            <button className="ghost-button" type="submit">Apply dates</button>
            {dateError && <p className="error-text stats-date-error" role="alert">{dateError}</p>}
          </form>
        )}
      </div>

      {status === 'idle' && (
        <p className="prompt-muted" role="status">Choose a start or end date and select Apply dates.</p>
      )}
      {status === 'loading' && (
        <p className="prompt-muted" role="status">Loading spending summary…</p>
      )}
      {status === 'error' && (
        <div className="row-actions">
          <p className="error-text" role="alert">Could not load spending summary right now.</p>
          <button
            type="button"
            className="ghost-button"
            onClick={() => void loadStats(mode, period, appliedFrom, appliedTo)}
          >
            Try again
          </button>
        </div>
      )}

      {status === 'ready' && visibleStats && !hasActivity && (
        <div className="stats-empty">
          <p className="prompt-muted">
            {sandbox
              ? 'No simulated sandbox purchases or funding commitments yet.'
              : 'No recorded purchases or confirmed receipt splits yet.'}
          </p>
          <p className="prompt-muted">
            {sandbox
              ? 'Sandbox totals stay separate from real-world reported spending.'
              : 'No open reimbursements or approved commitments yet.'}
          </p>
        </div>
      )}

      {status === 'ready' && visibleStats && hasActivity && (
        <div className="space-y-4">
          <div className="stats-block" aria-labelledby="stats-spending-heading">
            <div className="stats-block-header">
              <h5 id="stats-spending-heading" className="stats-subheading">Personal spending</h5>
              <span className="sandbox-badge">
                {sandbox ? 'Simulated' : 'Unverified'}
              </span>
            </div>
            <p className="prompt-muted">
              Your own share of {sandbox ? 'recorded sandbox purchases' : 'reported purchases and confirmed receipt splits'} only. Pending, draft, cancelled, expired, and refunded items are excluded.
            </p>
            <dl className="stats-metric-grid" aria-label="Personal spending metrics">
              <div className="stats-metric stats-metric-primary">
                <dt>Your spending</dt>
                <dd>{money(visibleStats.personalSpendingCents)}</dd>
              </div>
              <div className="stats-metric">
                <dt>Purchases</dt>
                <dd>{visibleStats.purchaseCount}</dd>
              </div>
              <div className="stats-metric">
                <dt>Receipts</dt>
                <dd>{visibleStats.receiptCount}</dd>
              </div>
              <div className="stats-metric">
                <dt>Average share</dt>
                <dd>{visibleStats.averageContributionCents === null ? '—' : money(visibleStats.averageContributionCents)}</dd>
              </div>
              <div className="stats-metric">
                <dt>Buyer / payer roles</dt>
                <dd>{visibleStats.buyerOrPayerCount}</dd>
              </div>
            </dl>

            {completedCount > 0 && (
              <div className="stats-charts">
                <div className="stats-chart-card">
                  <h6 className="stats-chart-title">Monthly spending</h6>
                  <BarList
                    label="Monthly spending trend"
                    sandbox={sandbox}
                    rows={visibleStats.monthlyTrends.map(row => ({
                      key: row.month,
                      name: row.month,
                      meta: `${row.count} ${row.count === 1 ? 'item' : 'items'}`,
                      cents: row.spendingCents,
                    }))}
                  />
                </div>
                <div className="stats-chart-card">
                  <h6 className="stats-chart-title">Spending by group</h6>
                  <BarList
                    label="Spending by group"
                    sandbox={sandbox}
                    rows={visibleStats.byGroup.map((row, index) => ({
                      key: row.groupId ?? `former-${index}`,
                      name: row.groupName,
                      meta: `${row.count} ${row.count === 1 ? 'item' : 'items'}`,
                      cents: row.spendingCents,
                    }))}
                  />
                </div>
                <div className="stats-chart-card">
                  <h6 className="stats-chart-title">Spending by category</h6>
                  <BarList
                    label="Spending by category"
                    sandbox={sandbox}
                    rows={visibleStats.byCategory.map(row => ({
                      key: row.category,
                      name: row.category,
                      meta: `${row.count} ${row.count === 1 ? 'item' : 'items'}`,
                      cents: row.spendingCents,
                    }))}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="stats-block" aria-labelledby="stats-reimbursements-heading">
            <div className="stats-block-header">
              <h5 id="stats-reimbursements-heading" className="stats-subheading">Reimbursements &amp; commitments</h5>
              <span className="sandbox-badge">
                {sandbox ? 'Simulated' : 'User-reported · not bank-verified'}
              </span>
            </div>
            <p className="prompt-muted">
              Current open balances — separate from personal spending and not limited by the selected date range.
            </p>
            <div className="stats-reimbursement-grid">
              <div className="stats-reimbursement-card">
                <h6 className="stats-chart-title">You owe</h6>
                <dl className="stats-ledger-list">
                  <div>
                    <dt>{sandbox ? 'Awaiting simulated settlement' : 'Remaining (unconfirmed)'}</dt>
                    <dd>{money(visibleStats.reimbursements.youOwe.confirmedRemainingCents)}</dd>
                  </div>
                  <div>
                    <dt>Self-reported pending</dt>
                    <dd>{money(visibleStats.reimbursements.youOwe.selfReportedPendingCents)}</dd>
                  </div>
                  <div>
                    <dt>Disputed</dt>
                    <dd>{money(visibleStats.reimbursements.youOwe.disputedCents)}</dd>
                  </div>
                  <div>
                    <dt>Pending commitments</dt>
                    <dd>{money(visibleStats.reimbursements.youOwe.pendingCommitmentsCents)}</dd>
                  </div>
                </dl>
              </div>
              <div className="stats-reimbursement-card">
                <h6 className="stats-chart-title">Owed to you</h6>
                <dl className="stats-ledger-list">
                  <div>
                    <dt>{sandbox ? 'Awaiting simulated settlement' : 'Remaining (unconfirmed)'}</dt>
                    <dd>{money(visibleStats.reimbursements.owedToYou.confirmedRemainingCents)}</dd>
                  </div>
                  <div>
                    <dt>Self-reported pending</dt>
                    <dd>{money(visibleStats.reimbursements.owedToYou.selfReportedPendingCents)}</dd>
                  </div>
                  <div>
                    <dt>Disputed</dt>
                    <dd>{money(visibleStats.reimbursements.owedToYou.disputedCents)}</dd>
                  </div>
                </dl>
              </div>
            </div>
          </div>

          <div className="stats-block" aria-labelledby="stats-group-totals-heading">
            <h5 id="stats-group-totals-heading" className="stats-subheading">Group value &amp; fronted totals</h5>
            <p className="prompt-muted">
              Shown separately from personal spending — reimbursements never double-count your own share.
            </p>
            <dl className="stats-metric-grid">
              <div className="stats-metric">
                <dt>Full group purchase value</dt>
                <dd>{money(visibleStats.fullGroupValueCents)}</dd>
              </div>
              <div className="stats-metric">
                <dt>Fronted as buyer / payer</dt>
                <dd>{money(visibleStats.frontedTotalCents)}</dd>
              </div>
            </dl>
          </div>
        </div>
      )}
    </section>
  );
}
