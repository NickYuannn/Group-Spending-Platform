import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { formatDollars, parseDollarCents } from './DiscoveryPanel.js';
import { createLatestOnly } from './latest.js';

type GuestProposalView = {
  subjectType: 'proposal';
  subjectId: string;
  status: string;
  mode: 'sandbox' | 'pilot' | null;
  currentVersion: number;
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
    warning: string | null;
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
  };
};

export function GuestActionControls({
  onSessionLost,
  onProposalChanged,
  onViewUpdated,
  onActionState,
}: {
  onSessionLost: () => void;
  onProposalChanged?: () => void;
  onViewUpdated?: () => void;
  onActionState?: (hasAction: boolean) => void;
}) {
  const [view, setView] = useState<GuestProposalView | null>(null);
  const [counterInput, setCounterInput] = useState('');
  const [reportAmount, setReportAmount] = useState('');
  const [reportRef, setReportRef] = useState('');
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
  const prefilledAmountRef = useRef(false);

  const load = useCallback(async () => {
    const outcome = await latest.current(async () => {
      const res = await fetch('/api/guest/proposal');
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
    if (outcome.data.yourParticipant.decision !== null || outcome.data.settlement.yourReports.length > 0) {
      onActionStateRef.current?.(true);
    }
    if (!prefilledAmountRef.current && outcome.data.settlement.yourRemainingCents > 0) {
      prefilledAmountRef.current = true;
      setReportAmount(formatDollars(outcome.data.settlement.yourRemainingCents));
    }
  }, []);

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
      const ok = await postAction(
        '/api/guest/respond',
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
      const ref = reportRef.trim();
      if (!ref) {
        setError('Enter a payment reference or note.');
        return;
      }
      const signature = `${view.currentVersion}|${amountCents}|${ref}`;
      if (!reportDraftKey.current || reportDraftKey.current.signature !== signature) {
        reportDraftKey.current = { signature, key: crypto.randomUUID() };
      }
      const ok = await postAction(
        '/api/guest/settlement/external',
        { expectedVersion: view.currentVersion, amountCents, reference: ref, idempotencyKey: reportDraftKey.current.key },
        `Reported $${formatDollars(amountCents)} as self-reported (unverified).`,
      );
      if (ok) {
        reportDraftKey.current = null;
        prefilledAmountRef.current = false;
        setReportRef('');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Enter a valid dollar amount.');
    }
  }

  if (!view) return (loadError || error) ? <p className="error-text" role="alert">{loadError || error}</p> : null;

  return (
    <div className="guest-actions-panel">
      <div className="guest-meta-row">
        <span className="prompt-muted">
          {view.approvedCount} of {view.participantCount} approved · Version {view.currentVersion}
        </span>
        {view.unallocatedCents !== null && view.unallocatedCents > 0 && (
          <span className="guest-kind-tag">${formatDollars(view.unallocatedCents)} unallocated</span>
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

      {view.permissions.canRespond && (
        <div className="guest-action-group">
          <div className="guest-actions">
            <button
              type="button"
              className="primary-button"
              disabled={busy || !view.permissions.canApprove}
              onClick={() => void postAction('/api/guest/approve', { expectedVersion: view.currentVersion }, `Approved version ${view.currentVersion}.`)}
            >
              Approve version {view.currentVersion}
            </button>
            <button
              type="button"
              className="ghost-button"
              disabled={busy}
              onClick={() => void postAction('/api/guest/respond', { expectedVersion: view.currentVersion, type: 'decline' }, 'Declined this version.')}
            >
              Decline
            </button>
            {view.permissions.canClaimRemaining && view.unallocatedCents !== null && (
              <button
                type="button"
                className="ghost-button"
                disabled={busy}
                onClick={() => void postAction('/api/guest/claim', { expectedVersion: view.currentVersion }, `Claimed remaining $${formatDollars(view.unallocatedCents!)}.`)}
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
            <input value={reportAmount} onChange={e => setReportAmount(e.target.value)} inputMode="decimal" required />
          </label>
          <label>
            Payment reference
            <input value={reportRef} onChange={e => setReportRef(e.target.value)} maxLength={120} placeholder="e.g. Venmo memo #123" required />
          </label>
          <button className="primary-button" disabled={busy}>Report payment sent</button>
        </form>
      )}

      {view.settlement.yourReports.length > 0 && (
        <div className="guest-participants">
          <h2>Your payment reports</h2>
          <p className="prompt-muted">{view.settlement.statusLabel}</p>
          <ul>
            {view.settlement.yourReports.map(r => (
              <li key={r.id}>
                <span>${formatDollars(r.amountCents)}{r.reference ? ` · ${r.reference}` : ''}</span>
                <span className="guest-kind-tag">Self-reported (unverified)</span>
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
