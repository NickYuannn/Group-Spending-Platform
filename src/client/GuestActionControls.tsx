import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatDollars, parseDollarCents } from './DiscoveryPanel.js';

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

export function GuestActionControls({ onSessionLost }: { onSessionLost: () => void }) {
  const [view, setView] = useState<GuestProposalView | null>(null);
  const [counterInput, setCounterInput] = useState('');
  const [reportAmount, setReportAmount] = useState('');
  const [reportRef, setReportRef] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await fetch('/api/guest/proposal');
    if (res.status === 401) {
      onSessionLost();
      return;
    }
    if (!res.ok) {
      setError('Unable to load proposal actions.');
      return;
    }
    const next = await res.json() as GuestProposalView;
    setView(next);
    if (next.settlement.yourRemainingCents > 0) {
      setReportAmount(formatDollars(next.settlement.yourRemainingCents));
    }
  }, [onSessionLost]);

  useEffect(() => {
    void load().catch(() => setError('Unable to connect. Please try again.'));
  }, [load]);

  async function postAction(url: string, body: unknown, successMessage: string) {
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
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Action failed. Please refresh and try again.');
        return;
      }
      setFeedback(successMessage);
      await load();
    } catch {
      setError('Unable to connect. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  function handleCounteroffer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view) return;
    try {
      const amountCents = parseDollarCents(counterInput);
      if (amountCents === null) {
        setError('Enter a valid dollar amount.');
        return;
      }
      void postAction(
        '/api/guest/respond',
        { expectedVersion: view.currentVersion, type: 'counteroffer', amountCents },
        `Counteroffer of $${formatDollars(amountCents)} submitted.`,
      );
      setCounterInput('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Enter a valid dollar amount.');
    }
  }

  function handleExternalReport(event: FormEvent<HTMLFormElement>) {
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
      const idempotencyKey = crypto.randomUUID();
      void postAction(
        '/api/guest/settlement/external',
        { expectedVersion: view.currentVersion, amountCents, reference: ref, idempotencyKey },
        `Reported $${formatDollars(amountCents)} as self-reported (unverified).`,
      );
      setReportRef('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Enter a valid dollar amount.');
    }
  }

  if (!view) return error ? <p className="error-text" role="alert">{error}</p> : null;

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
          <form className="inline-form guest-create-form" onSubmit={handleCounteroffer}>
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
        <form className="guest-settlement-form" onSubmit={handleExternalReport}>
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
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}
