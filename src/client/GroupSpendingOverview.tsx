import { useEffect, useRef, useState } from 'react';
import type { GroupSpendingResponse } from '../shared/groupSpending.js';
import type { PersonalStatsPeriod } from '../shared/personalStats.js';
import { createLatestOnly } from './latest.js';
import { formatDollars } from './OfferSummary.js';
import { useRevalidate } from './revalidate.js';
import { UnverifiedBadge } from './UnverifiedBadge.js';

const usd = (cents: number) => '$' + formatDollars(Math.max(0, cents));

type Mode = 'reported' | 'sandbox';

const PERIOD_OPTIONS: { value: PersonalStatsPeriod; label: string }[] = [
  { value: 'all', label: 'All time' },
  { value: 'last_30_days', label: 'Last 30 days' },
  { value: 'this_year', label: 'This year' },
];

export function GroupSpendingOverview({
  groupId,
  active,
  refreshKey = '',
  sandboxEnabled = import.meta.env.VITE_ENABLE_SANDBOX === 'true',
}: {
  groupId: string;
  active: boolean;
  refreshKey?: string;
  sandboxEnabled?: boolean;
}) {
  const [mode, setMode] = useState<Mode>('reported');
  const [period, setPeriod] = useState<PersonalStatsPeriod>('all');
  const [data, setData] = useState<GroupSpendingResponse | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const latest = useRef(createLatestOnly());

  async function load(targetGroupId: string, targetMode: Mode, targetPeriod: PersonalStatsPeriod) {
    setStatus('loading');
    const params = new URLSearchParams({ mode: targetMode });
    if (targetPeriod !== 'all') params.set('period', targetPeriod);
    const result = await latest.current(async () => {
      const response = await fetch(`/api/groups/${targetGroupId}/spending?${params.toString()}`, {
        credentials: 'same-origin', cache: 'no-store',
      });
      if (!response.ok) return { ok: false as const };
      return { ok: true as const, body: await response.json() as GroupSpendingResponse };
    });
    if (!result) return;
    if (!result.ok) { setStatus('error'); return; }
    setData(result.body);
    setStatus('ready');
  }

  // Clear stale data immediately on group/mode/period change so no cross-group figures flash.
  useEffect(() => {
    const requests = latest.current;
    setData(null);
    if (!active) return;
    void load(groupId, mode, period);
    return () => requests.invalidate();
  }, [groupId, mode, period, active, refreshKey]);

  useRevalidate(active, () => load(groupId, mode, period).catch(() => {}));

  const visible = data && data.groupId === groupId ? data : null;
  const sandbox = sandboxEnabled && mode === 'sandbox';

  return (
    <section className="group-spending-panel net-balances-panel space-y-4" aria-labelledby="group-spending-heading">
      <div className="net-balances-header">
        <div className="stats-block-header min-w-0">
          <h3 id="group-spending-heading" className="prompt-label">Spending overview</h3>
          <UnverifiedBadge
            tooltipAlign="right"
            label={sandbox ? 'Simulated' : 'Unverified'}
            note={sandbox
              ? 'Simulated sandbox — no real funds or purchases.'
              : 'Actual recorded spending, user-reported and not bank-verified. Planned costs are shown separately.'}
            variant={sandbox ? 'sandbox' : 'neutral'}
          />
        </div>
        <div className="net-balances-controls">
          {sandboxEnabled && <div className="discovery-mode-switch stats-mode-switch" role="group" aria-label="Spending mode">
            <button type="button" className={mode === 'reported' ? 'mode-tab is-active' : 'mode-tab'}
              aria-pressed={mode === 'reported'} onClick={() => setMode('reported')}>Reported</button>
            <button type="button" className={mode === 'sandbox' ? 'mode-tab is-active' : 'mode-tab'}
              aria-pressed={mode === 'sandbox'} onClick={() => setMode('sandbox')}>Sandbox</button>
          </div>}
          <label className="group-spending-period">
            <span className="context-subtle">Period</span>
            <select value={period} onChange={event => setPeriod(event.target.value as PersonalStatsPeriod)}>
              {PERIOD_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
        </div>
      </div>

      {status === 'loading' && !visible && (
        <p className="prompt-muted" role="status">Loading spending overview…</p>
      )}
      {status === 'error' && !visible && (
        <div className="row-actions">
          <p className="error-text" role="alert">Could not load the spending overview right now.</p>
          <button type="button" className="ghost-button" onClick={() => void load(groupId, mode, period)}>Try again</button>
        </div>
      )}

      {visible && (
        <div className="space-y-4">
          <dl className="stats-metric-grid">
            <div className="stats-metric">
              <dt>Total spent</dt>
              <dd>{usd(visible.totalSpentCents)}</dd>
            </div>
            <div className="stats-metric">
              <dt>Your share</dt>
              <dd>{usd(visible.viewerShareCents)}</dd>
            </div>
            <div className="stats-metric">
              <dt>Planned / pending</dt>
              <dd>{usd(visible.plannedTotalCents)}</dd>
            </div>
            <div className="stats-metric">
              <dt>You are owed</dt>
              <dd>{usd(visible.grossReceivableByViewerCents)}</dd>
            </div>
            <div className="stats-metric">
              <dt>You owe</dt>
              <dd>{usd(visible.grossOwedByViewerCents)}</dd>
            </div>
          </dl>
          <p className="prompt-muted">
            {visible.purchaseCount + visible.receiptCount === 0
              ? 'No recorded spending in this period yet.'
              : `${visible.purchaseCount + visible.receiptCount} recorded ${visible.purchaseCount + visible.receiptCount === 1 ? 'item' : 'items'}. Planned and estimated amounts are kept separate from total spent.`}
          </p>

          {visible.byCategory.length > 0 && (
            <div className="stats-block space-y-2" aria-labelledby="group-spending-category-heading">
              <h4 id="group-spending-category-heading" className="stats-subheading">By category</h4>
              <ul className="cp-list" aria-label="Spending by category">
                {visible.byCategory.map(row => (
                  <li className="cp-list-item" key={row.category}>
                    <span>{row.category}</span>
                    <span>{usd(row.spendingCents)} · {row.count} {row.count === 1 ? 'item' : 'items'}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
