import { useEffect, useRef, useState } from 'react';
import type { MemberBalanceResponse } from '../shared/memberBalance.js';
import { createLatestOnly } from './latest.js';
import { formatDollars } from './OfferSummary.js';

const usd = (cents: number) => '$' + formatDollars(Math.max(0, cents));

/**
 * Concise viewer-perspective net phrase for a member row, e.g. "Alex owes you $15 net".
 * Equal nonzero gross is "Net $0 · gross outstanding"; both-zero gross is "Settled".
 */
export function memberNetSummary(balance: Pick<MemberBalanceResponse,
  'netCents' | 'netDirection' | 'settled' | 'viewerOwesOutstandingCents' | 'memberOwesOutstandingCents'>,
  memberName: string,
): string {
  if (balance.settled) return 'Settled';
  if (balance.netDirection === 'even') return 'Net $0 · gross outstanding both ways';
  if (balance.netDirection === 'member_owes_viewer') return `${memberName} owes you ${usd(balance.netCents)} net`;
  return `You owe ${memberName} ${usd(Math.abs(balance.netCents))} net`;
}

export function MemberBalanceDetail({
  groupId,
  memberId,
  memberName,
  mode,
  onClose,
}: {
  groupId: string;
  memberId: string;
  memberName: string;
  mode: 'reported' | 'sandbox';
  onClose: () => void;
}) {
  const [data, setData] = useState<MemberBalanceResponse | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const latest = useRef(createLatestOnly());
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const requests = latest.current;
    setData(null);
    setStatus('loading');
    void (async () => {
      const result = await requests(async () => {
        const response = await fetch(`/api/groups/${groupId}/members/${memberId}/balance?mode=${mode}`, {
          credentials: 'same-origin', cache: 'no-store',
        });
        if (!response.ok) return { ok: false as const };
        return { ok: true as const, body: await response.json() as MemberBalanceResponse };
      });
      if (!result) return;
      if (!result.ok) { setStatus('error'); return; }
      setData(result.body);
      setStatus('ready');
    })();
    return () => requests.invalidate();
  }, [groupId, memberId, mode]);

  // Move focus to the detail heading when it opens for keyboard and screen-reader users.
  useEffect(() => {
    if (status === 'ready') headingRef.current?.focus();
  }, [status]);

  const visible = data && data.memberId === memberId ? data : null;

  return (
    <div className="member-balance-detail" role="group" aria-label={`Balance with ${memberName}`}>
      <div className="member-balance-detail-header">
        <h4 ref={headingRef} tabIndex={-1} className="stats-subheading">Balance with {memberName}</h4>
        <button type="button" className="text-button" onClick={onClose}>Close</button>
      </div>

      {status === 'loading' && !visible && <p className="context-empty" role="status">Loading balance…</p>}
      {status === 'error' && !visible && (
        <p className="error-text" role="alert">Could not load this balance right now.</p>
      )}

      {visible && (
        <div className="space-y-2">
          <p className="member-balance-net">{memberNetSummary(visible, memberName)}</p>
          <dl className="member-balance-grid">
            <div>
              <dt>They owe you</dt>
              <dd>{usd(visible.memberOwesOutstandingCents)}</dd>
            </div>
            <div>
              <dt>You owe them</dt>
              <dd>{usd(visible.viewerOwesOutstandingCents)}</dd>
            </div>
          </dl>

          <h5 className="context-subtle">Historical confirmed payments</h5>
          <dl className="member-balance-grid">
            <div>
              <dt>Received from {memberName}</dt>
              <dd>{usd(visible.confirmedReceivedCents)}</dd>
            </div>
            <div>
              <dt>Sent to {memberName}</dt>
              <dd>{usd(visible.confirmedSentCents)}</dd>
            </div>
          </dl>
          {(visible.viewerOwesPendingCents > 0 || visible.memberOwesPendingCents > 0
            || visible.viewerOwesDisputedCents > 0 || visible.memberOwesDisputedCents > 0) && (
            <p className="prompt-muted">
              {visible.viewerOwesPendingCents + visible.memberOwesPendingCents > 0
                && `Self-reported pending ${usd(visible.viewerOwesPendingCents + visible.memberOwesPendingCents)}. `}
              {visible.viewerOwesDisputedCents + visible.memberOwesDisputedCents > 0
                && `Disputed ${usd(visible.viewerOwesDisputedCents + visible.memberOwesDisputedCents)}.`}
            </p>
          )}
          <p className="prompt-muted member-balance-disclaimer">{visible.disclaimer}</p>
        </div>
      )}
    </div>
  );
}
