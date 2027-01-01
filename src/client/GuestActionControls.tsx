import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { type GuestRecipientSnapshotView } from '../shared/payout.js';
import {
  REIMBURSEMENT_METHODS,
  REIMBURSEMENT_METHOD_LABELS,
  obligationStatusLabel,
  type GuestObligationView,
  type ReimbursementMethod,
  type OverallReimbursementStatus,
} from '../shared/settlement.js';
import { formatDollars, parseDollarCents } from './DiscoveryPanel.js';
import { PaymentLinksPanel } from './PaymentLinksPanel.js';
import type { PurchaseSummaryView } from '../shared/checkout.js';
import { PurchaseSummary, purchaseContributionLabel } from './PurchaseSummary.js';
import { PurchaseActivity } from './PurchaseActivity.js';
import { createLatestOnly } from './latest.js';

type GuestProposalView = {
  subjectType: 'proposal';
  subjectId: string;
  purchaseSummary?: PurchaseSummaryView;
  status: string;
  mode: 'sandbox' | 'pilot' | null;
  currentVersion: number;
  joinRequests: { id: string; requesterName: string; revisedShares: { name: string; amountCents: number }[] }[];
  joinAllocationMode: 'equal' | 'custom' | null;
  customJoinShares?: { participantId: string; displayName: string; amountCents: number | null }[];
  item: string;
  requirements: string;
  productUrl: string | null;
  totalCents: number | null;
  currency: string;
  hasBuyer: boolean;
  unallocatedCents: number | null;
  approvedCount: number;
  participantCount: number;
  yourParticipant: {
    participantId: string;
    displayName: string;
    includedInCurrentVersion: boolean;
    amountCents: number | null;
    decision: { type: string; amountCents: number | null; createdAt: string | null } | null;
  };
  participants: { participantId: string; displayName: string; kind: string; approved: boolean }[];
  permissions: {
    canApprove: boolean;
    canRespond: boolean;
    canClaimRemaining: boolean;
    canReportExternal: boolean;
  };
  settlement: {
    mode: 'sandbox' | 'pilot' | null;
    statusLabel: string;
    overallConfirmationLabel?: string;
    overallStatus?: OverallReimbursementStatus;
    warning: string | null;
    bankVerified?: false;
    nonBuyerRequiredCents: number;
    yourReportedCents: number;
    yourRemainingCents: number;
    yourReports: {
      id: string;
      amountCents: number;
      status: string;
      isSimulated: boolean;
      verified: boolean;
      reference: string | null;
      createdAt: string | null;
    }[];
    yourObligation?: GuestObligationView | null;
    recipientSnapshot?: GuestRecipientSnapshotView | null;
  };
};

export function GuestActionControls({
  groupProposalId,
  onSessionLost,
  onProposalChanged,
  onViewUpdated,
  onActionState,
}: {
  groupProposalId?: string;
  onSessionLost: () => void;
  onProposalChanged?: () => void;
  onViewUpdated?: () => void;
  onActionState?: (hasAction: boolean) => void;
}) {
  const actionsRoot = groupProposalId ? '/api/group-guest/proposals/' + groupProposalId : '/api/guest';
  const proposalPath = groupProposalId ? actionsRoot : actionsRoot + '/proposal';
  const [view, setView] = useState<GuestProposalView | null>(null);
  const [counterInput, setCounterInput] = useState('');
  const [reportAmount, setReportAmount] = useState('');
  const [reportMethod, setReportMethod] = useState<ReimbursementMethod>('venmo');
  const [reportRef, setReportRef] = useState('');
  const [reportNote, setReportNote] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [refundNote, setRefundNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const latest = useRef(createLatestOnly());
  const observedSnapshot = useRef<string | null>(null);
  const onSessionLostRef = useRef(onSessionLost);
  const onActionStateRef = useRef(onActionState);
  const onViewUpdatedRef = useRef(onViewUpdated);
  onSessionLostRef.current = onSessionLost;
  onActionStateRef.current = onActionState;
  onViewUpdatedRef.current = onViewUpdated;
  const reportDraftKey = useRef<{ signature: string; key: string } | null>(null);
  const refundDraftKey = useRef<{ signature: string; key: string } | null>(null);
  const prefilledAmountRef = useRef(false);
  const reportAmountInputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    const outcome = await latest.current(async () => {
      const res = await fetch(proposalPath);
      if (res.status === 401) return { kind: 'unauth' as const };
      if (!res.ok) return { kind: 'error' as const };
      return { kind: 'ok' as const, data: await res.json() as GuestProposalView };
    });
    if (!outcome) return;
    if (outcome.kind === 'unauth') {
      onSessionLostRef.current();
      return;
    }
    if (outcome.kind === 'error') {
      setLoadError('Unable to load proposal actions.');
      return;
    }
    setLoadError('');
    setView(outcome.data);
    const snapshotKey = `${outcome.data.currentVersion}|${outcome.data.status}|${outcome.data.yourParticipant.displayName}`;
    const previousSnapshot = observedSnapshot.current;
    observedSnapshot.current = snapshotKey;
    if (previousSnapshot !== null && previousSnapshot !== snapshotKey) {
      onViewUpdatedRef.current?.();
    }
    if (outcome.data.yourParticipant.decision !== null || outcome.data.settlement.yourReports.length > 0 || (outcome.data.settlement.yourObligation?.events.length ?? 0) > 0) {
      onActionStateRef.current?.(true);
    }
    if (!prefilledAmountRef.current && outcome.data.settlement.yourRemainingCents > 0) {
      prefilledAmountRef.current = true;
      setReportAmount(formatDollars(outcome.data.settlement.yourRemainingCents));
    }
  }, [proposalPath]);

  useEffect(() => {
    const runner = latest.current;
    void load().catch(() => setLoadError('Unable to connect. Please try again.'));
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') {
        void load().catch(() => setLoadError('Unable to connect. Please try again.'));
      }
    };
    const timer = window.setInterval(refreshWhenVisible, 2_000);
    window.addEventListener('focus', refreshWhenVisible);
    return () => {
      runner.invalidate();
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshWhenVisible);
    };
  }, [load]);

  async function postAction(url: string, body: unknown, successMessage: string): Promise<boolean> {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.status === 401) {
        onSessionLost();
        return false;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Action failed. Please refresh and try again.');
        return false;
      }
      setFeedback(successMessage);
      await load();
      onProposalChanged?.();
      return true;
    } catch {
      setError('Unable to connect. Please try again.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleCounteroffer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view) return;
    try {
      const amountCents = parseDollarCents(counterInput);
      if (amountCents === null) {
        setError('Enter a valid dollar amount.');
        return;
      }
      if (view.totalCents !== null) {
        const ownShare = view.yourParticipant.amountCents ?? 0;
        const maxAllowed = view.unallocatedCents !== null
          ? Math.max(0, ownShare + view.unallocatedCents)
          : view.totalCents;
        if (amountCents > maxAllowed) {
          setError(`Counteroffer cannot exceed $${formatDollars(maxAllowed)} with the other current shares.`);
          return;
        }
      }
      const ok = await postAction(
        actionsRoot + '/respond',
        { expectedVersion: view.currentVersion, type: 'counteroffer', amountCents },
        `Counteroffer of $${formatDollars(amountCents)} submitted.`,
      );
      if (ok) setCounterInput('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Enter a valid dollar amount.');
    }
  }

  async function handleExternalReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view) return;
    try {
      const amountCents = parseDollarCents(reportAmount);
      if (amountCents === null || amountCents <= 0) {
        setError('Reported amount must be greater than $0.00.');
        return;
      }
      const ref = reportRef.trim() || undefined;
      const note = reportNote.trim() || undefined;
      const signature = `${view.currentVersion}|${amountCents}|${reportMethod}|${ref ?? ''}|${note ?? ''}`;
      if (!reportDraftKey.current || reportDraftKey.current.signature !== signature) {
        reportDraftKey.current = { signature, key: crypto.randomUUID() };
      }
      const ok = await postAction(
        actionsRoot + '/settlement/report',
        {
          expectedVersion: view.currentVersion,
          amountCents,
          method: reportMethod,
          reference: ref,
          note,
          idempotencyKey: reportDraftKey.current.key,
        },
        `Reported $${formatDollars(amountCents)} as self-reported (unverified).`,
      );
      if (ok) {
        reportDraftKey.current = null;
        prefilledAmountRef.current = false;
        setReportRef('');
        setReportNote('');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Enter a valid dollar amount.');
    }
  }

  async function handleRefundRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view) return;
    try {
      const amountCents = parseDollarCents(refundAmount);
      if (amountCents === null || amountCents <= 0) {
        setError('Refund amount must be greater than $0.00.');
        return;
      }
      const note = refundNote.trim();
      if (!note) {
        setError('Enter a reason for your refund request.');
        return;
      }
      const signature = `${view.currentVersion}|${amountCents}|${note}`;
      if (!refundDraftKey.current || refundDraftKey.current.signature !== signature) {
        refundDraftKey.current = { signature, key: crypto.randomUUID() };
      }
      const ok = await postAction(
        actionsRoot + '/settlement/refund-request',
        {
          expectedVersion: view.currentVersion,
          amountCents,
          note,
          idempotencyKey: refundDraftKey.current.key,
        },
        `Requested manual refund of $${formatDollars(amountCents)}.`,
      );
      if (ok) {
        refundDraftKey.current = null;
        setRefundAmount('');
        setRefundNote('');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Enter a valid dollar amount.');
    }
  }

  if (!view) return (loadError || error) ? <p className="error-text" role="alert">{loadError || error}</p> : null;

  const obligation = view.settlement.yourObligation ?? null;

  return (
    <div className="guest-actions-panel">
      {view.purchaseSummary && <PurchaseSummary
        key={`summary-${view.subjectId}-${view.currentVersion}`}
        summary={view.purchaseSummary}
        settlementLabel={purchaseContributionLabel(view.settlement.overallStatus)}
        evidenceUrl={proposalPath + '/purchase-evidence'}
      />}
      {view.yourParticipant.includedInCurrentVersion && view.status !== 'DRAFT' && <PurchaseActivity
        key={`activity-${view.subjectId}-${view.currentVersion}`}
        url={proposalPath + '/purchase-activity'}
      />}
      <div className="guest-meta-row">
        <span className="prompt-muted">
          {view.approvedCount} of {view.participantCount} approved · Version {view.currentVersion}
        </span>
        {view.unallocatedCents !== null && view.unallocatedCents > 0 && (
          <span className="guest-kind-tag">${formatDollars(view.unallocatedCents)} unallocated</span>
        )}
        {view.unallocatedCents !== null && view.unallocatedCents < 0 && (
          <span className="guest-kind-tag guest-kind-tag-danger">${formatDollars(-view.unallocatedCents)} overallocated</span>
        )}
      </div>

      {view.yourParticipant.decision && (
        <p className="guest-notice" role="status">
          Your current response: <strong>{view.yourParticipant.decision.type}</strong>
          {view.yourParticipant.decision.amountCents !== null
            ? ` ($${formatDollars(view.yourParticipant.decision.amountCents)})`
            : ''}
          .
        </p>
      )}

      {!view.yourParticipant.includedInCurrentVersion && (
        <p className="prompt-muted">
          You have not been assigned a share on version {view.currentVersion} yet. Ask the organizer to include you in the split.
        </p>
      )}

      {(view.joinRequests ?? []).map(entry => {
        const custom = view.joinAllocationMode === 'custom';
        const path = '/api/guest/proposal/join-requests/' + entry.id + '/decision';
        const people = [...(custom ? view.customJoinShares ?? [] : view.participants.map(person => ({ ...person, amountCents: null }))), { participantId: entry.id, displayName: entry.requesterName, amountCents: null }];
        return (
          <form key={entry.id + ':' + view.currentVersion} className="space-y-2" onSubmit={event => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            try {
              const shares = custom ? people.map(person => ({
                participantKey: person.participantId,
                amountCents: parseDollarCents(fields.get(person.participantId)),
              })) : undefined;
              if (shares && (shares.some(share => share.amountCents === null) ||
                shares.reduce((sum, share) => sum + (share.amountCents ?? 0), 0) !== view.totalCents)) {
                setError('Enter every revised share and make sure they add up to the proposal total.');
                return;
              }
              void postAction(path, { action: 'accept', expectedVersion: view.currentVersion, customShares: shares },
                'Join request accepted. Review and approve the revised split.');
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : 'Enter valid dollar amounts for the revised shares.');
            }
          }}>
            <p><strong>{entry.requesterName}</strong> requested to join.</p>
            <p>Accepting creates a new version that everyone must approve again.</p>
            {entry.revisedShares.length > 0 && <ul aria-label="Revised equal shares">
              {entry.revisedShares.map((share, index) =>
                <li key={index}>{share.name} {'$' + formatDollars(share.amountCents)}</li>
              )}
            </ul>}
            {custom && <fieldset className="space-y-2" disabled={busy}>
              <legend>Revised shares in dollars (total {'$' + formatDollars(view.totalCents)})</legend>
              {people.map(person => (
                <label key={person.participantId} className="block">
                  {person.displayName}
                  <input name={person.participantId} inputMode="decimal" required
                    defaultValue={person.amountCents === null ? '' : (person.amountCents / 100).toFixed(2)} />
                </label>
              ))}
            </fieldset>}
            <div className="row-actions">
              <button type="submit" className="ink-button-small"
                disabled={busy || view.totalCents === null || !view.joinAllocationMode || (custom && !view.customJoinShares) || people.length > 100}>
                Accept join request
              </button>
              <button type="button" className="ghost-button" disabled={busy} onClick={() => void postAction(
                path, { action: 'reject', expectedVersion: view.currentVersion }, 'Join request declined.',
              )}>
                Decline join request
              </button>
            </div>
          </form>
        );
      })}

      {view.permissions.canRespond && (
        <div className="guest-action-group">
          <div className="guest-actions">
            <button
              type="button"
              className="primary-button"
              disabled={busy || !view.permissions.canApprove}
              onClick={() => void postAction(actionsRoot + '/approve', { expectedVersion: view.currentVersion }, `Approved version ${view.currentVersion}.`)}
            >
              Approve version {view.currentVersion}
            </button>
            <button
              type="button"
              className="ghost-button"
              disabled={busy}
              onClick={() => void postAction(actionsRoot + '/respond', { expectedVersion: view.currentVersion, type: 'decline' }, 'Declined this version.')}
            >
              Decline
            </button>
            {view.permissions.canClaimRemaining && view.unallocatedCents !== null && (
              <button
                type="button"
                className="ghost-button"
                disabled={busy}
                onClick={() => void postAction(actionsRoot + '/claim', { expectedVersion: view.currentVersion }, `Claimed remaining $${formatDollars(view.unallocatedCents!)}.`)}
              >
                Claim remaining (${formatDollars(view.unallocatedCents)})
              </button>
            )}
          </div>
          <form className="inline-form guest-create-form" onSubmit={e => void handleCounteroffer(e)}>
            <label className="counter-label">
              Counteroffer ($)
              <input
                value={counterInput}
                onChange={e => setCounterInput(e.target.value)}
                inputMode="decimal"
                placeholder="25.00"
                required
              />
            </label>
            <button className="ink-button-small" disabled={busy}>Offer my share</button>
          </form>
        </div>
      )}

      {(view.settlement.recipientSnapshot || (view.settlement.mode === 'pilot' && obligation)) && (
        <PaymentLinksPanel
          proposalStatus={view.status}
          obligationStatus={obligation?.status ?? null}
          outstandingCents={obligation?.outstandingCents ?? 0}
          snapshot={view.settlement.recipientSnapshot ?? null}
          disabledReason={
            !view.permissions.canReportExternal
              ? 'Payment links are unavailable because external reporting is not active for this guest session or proposal state.'
              : null
          }
          onFocusReportForm={
            view.permissions.canReportExternal
              ? () => {
                if (!reportAmount.trim() && obligation && obligation.outstandingCents > 0) {
                  setReportAmount(formatDollars(obligation.outstandingCents));
                }
                reportAmountInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                reportAmountInputRef.current?.focus();
              }
              : undefined
          }
        />
      )}

      {obligation && (
        <div className="guest-participants">
          <div className="guest-meta-row">
            <h2>Your reimbursement status</h2>
            <span className="guest-kind-tag">{obligationStatusLabel(obligation.status)}</span>
          </div>
          <p className="prompt-muted">
            {`Owed $${formatDollars(obligation.owedCents)} · Reported $${formatDollars(obligation.reportedCents)} · Confirmed $${formatDollars(obligation.netConfirmedCents)} · Outstanding $${formatDollars(obligation.outstandingCents)}`}
            {obligation.refundedCents > 0 ? ` · Refunded $${formatDollars(obligation.refundedCents)}` : ''}
            {obligation.overpaidCents > 0 ? ` · Overpaid $${formatDollars(obligation.overpaidCents)}` : ''}
          </p>
          {obligation.disputeNote && <p className="error-text" role="status">Dispute note: {obligation.disputeNote}</p>}
          {obligation.refundRequestNote && <p className="prompt-muted" role="status">Refund request: {obligation.refundRequestNote}</p>}
        </div>
      )}

      {view.permissions.canReportExternal && (
        <form className="guest-settlement-form" onSubmit={e => void handleExternalReport(e)}>
          <div className="guest-meta-row">
            <h2>Report external payment</h2>
            <span className="guest-kind-tag">Unverified · Self-reported</span>
          </div>
          <p className="prompt-muted">
            External payments are self-reported only and are not bank-verified. Opening a payment link never completes a transfer automatically.
          </p>
          <label>
            Amount paid ($)
            <input ref={reportAmountInputRef} value={reportAmount} onChange={e => setReportAmount(e.target.value)} inputMode="decimal" required />
          </label>
          <label>
            Payment method
            <select value={reportMethod} onChange={e => setReportMethod(e.target.value as ReimbursementMethod)}>
              {REIMBURSEMENT_METHODS.map(method => (
                <option key={method} value={method}>{REIMBURSEMENT_METHOD_LABELS[method]}</option>
              ))}
            </select>
          </label>
          <label>
            Payment reference (optional)
            <input value={reportRef} onChange={e => setReportRef(e.target.value)} maxLength={200} placeholder="e.g. Venmo memo #123" />
          </label>
          <label>
            Note (optional)
            <input value={reportNote} onChange={e => setReportNote(e.target.value)} maxLength={500} placeholder="Optional note" />
          </label>
          <button className="primary-button" disabled={busy}>Report payment sent</button>
        </form>
      )}

      {obligation && obligation.netConfirmedCents > 0 && (
        <form className="guest-settlement-form" onSubmit={e => void handleRefundRequest(e)}>
          <h2>Request manual refund</h2>
          <label>
            Amount ($)
            <input value={refundAmount} onChange={e => setRefundAmount(e.target.value)} inputMode="decimal" placeholder={formatDollars(obligation.netConfirmedCents)} required />
          </label>
          <label>
            Reason
            <input value={refundNote} onChange={e => setRefundNote(e.target.value)} maxLength={500} placeholder="Overpaid or cancelled" required />
          </label>
          <button className="ghost-button" disabled={busy}>Request refund</button>
        </form>
      )}

      {(obligation?.events.length ?? 0) > 0 && (
        <div className="guest-participants">
          <h2>Your payment timeline</h2>
          <p className="prompt-muted">{view.settlement.overallConfirmationLabel ?? view.settlement.statusLabel}</p>
          <ul>
            {obligation!.events.map(ev => (
              <li key={ev.id}>
                <span>
                  ${formatDollars(ev.amountCents)} · {ev.eventType}{ev.method ? ` (${REIMBURSEMENT_METHOD_LABELS[ev.method]})` : ''}{ev.reference ? ` · ${ev.reference}` : ''}{ev.note ? ` · ${ev.note}` : ''}
                </span>
                <span className="guest-kind-tag">{ev.attribution === 'participant_reported' ? 'Self-reported' : 'Not bank-verified'}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {feedback && <p className="status-approved" role="status">{feedback}</p>}
      {loadError && <p className="error-text" role="alert">{loadError}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}
