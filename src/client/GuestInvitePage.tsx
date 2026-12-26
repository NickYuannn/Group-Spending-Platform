import { useEffect, useRef, useState, type FormEvent } from 'react';
import { formatDollars } from './DiscoveryPanel.js';
import { GuestActionControls } from './GuestActionControls.js';
import { GuestConversionCard } from './GuestConversionCard.js';
import { createLatestOnly } from './latest.js';

export type GuestPageMode =
  | { kind: 'guest-invite'; token: string }
  | { kind: 'preview'; token: string }
  | { kind: 'session' };

type InvitePreviewState =
  | { kind: 'loading' }
  | { kind: 'error'; state: string; message: string }
  | {
      kind: 'ready';
      state: 'valid' | 'resumable';
      subjectType: string;
      item: string;
      status: string;
      currentVersion: number;
      participantDisplayName: string;
      expiresAt: string;
      scopeNotice: string;
      conflictWithSignedInUser: boolean;
    };

type PreviewState =
  | { kind: 'loading' }
  | { kind: 'error'; state: string; message: string }
  | {
      kind: 'ready';
      subjectType: string;
      item: string;
      status: string;
      currentVersion: number;
      currency: string;
      totalCents: number | null;
      participantCount: number;
      expiresAt: string;
      notice: string;
    };

type ScopedTransaction = {
  subjectType: string;
  subjectId: string;
  status: string;
  currentVersion: number;
  item: string;
  requirements: string;
  productUrl: string | null;
  totalCents: number | null;
  currency: string;
  yourParticipant: {
    participantId: string;
    displayName: string;
    amountCents: number | null;
    includedInCurrentVersion: boolean;
  };
  participants: { participantId: string; displayName: string; kind: string }[];
};

function clearUrlHash() {
  if (typeof window !== 'undefined' && window.location.hash) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

export function GuestInvitePage({
  mode,
  onDone,
  onBackToAccount,
  onRequestSignIn,
  hasSignedInUser,
}: {
  mode: GuestPageMode;
  onDone: () => void;
  onBackToAccount?: () => void;
  onRequestSignIn?: () => void;
  hasSignedInUser: boolean;
}) {
  const [inviteState, setInviteState] = useState<InvitePreviewState>({ kind: 'loading' });
  const [previewState, setPreviewState] = useState<PreviewState>({ kind: 'loading' });
  const [displayName, setDisplayName] = useState('');
  const [transaction, setTransaction] = useState<ScopedTransaction | null>(null);
  const [conflictBanner, setConflictBanner] = useState(false);
  const [hasCompletedAction, setHasCompletedAction] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const latestTransaction = useRef(createLatestOnly());

  useEffect(() => {
    const runner = latestTransaction.current;
    return () => { runner.invalidate(); };
  }, []);

  useEffect(() => {
    let active = true;
    setError('');

    async function load() {
      if (mode.kind === 'guest-invite') {
        setInviteState({ kind: 'loading' });
        setTransaction(null);
        const res = await fetch('/api/guest/invite-preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: mode.token }),
        });
        if (!active) return;
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          clearUrlHash();
          setInviteState({
            kind: 'error',
            state: typeof body.state === 'string' ? body.state : 'invalid',
            message: typeof body.error === 'string' ? body.error : 'This guest link is unavailable.',
          });
          return;
        }
        setDisplayName(String(body.participantDisplayName ?? ''));
        setConflictBanner(Boolean(body.conflictWithSignedInUser));
        setInviteState({
          kind: 'ready',
          state: body.state === 'resumable' ? 'resumable' : 'valid',
          subjectType: String(body.subjectType),
          item: String(body.item),
          status: String(body.status),
          currentVersion: Number(body.currentVersion),
          participantDisplayName: String(body.participantDisplayName),
          expiresAt: String(body.expiresAt),
          scopeNotice: String(body.scopeNotice),
          conflictWithSignedInUser: Boolean(body.conflictWithSignedInUser),
        });
      } else if (mode.kind === 'preview') {
        setPreviewState({ kind: 'loading' });
        setTransaction(null);
        const res = await fetch('/api/guest/preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: mode.token }),
        });
        clearUrlHash();
        if (!active) return;
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          setPreviewState({
            kind: 'error',
            state: typeof body.state === 'string' ? body.state : 'invalid',
            message: typeof body.error === 'string' ? body.error : 'This preview link is unavailable.',
          });
          return;
        }
        setPreviewState({
          kind: 'ready',
          subjectType: String(body.subjectType),
          item: String(body.item),
          status: String(body.status),
          currentVersion: Number(body.currentVersion),
          currency: String(body.currency ?? 'USD'),
          totalCents: body.totalCents === null ? null : Number(body.totalCents),
          participantCount: Number(body.participantCount ?? 0),
          expiresAt: String(body.expiresAt),
          notice: String(body.notice),
        });
      } else {
        setBusy(true);
        try {
          const [sessRes, txRes] = await Promise.all([
            fetch('/api/guest/session'),
            fetch('/api/guest/transaction'),
          ]);
          if (!active) return;
          if (!sessRes.ok || !txRes.ok) {
            setError('Your guest session is no longer active. Ask the organizer for a recovery link.');
            return;
          }
          const sess = await sessRes.json();
          setConflictBanner(Boolean(sess.conflictWithSignedInUser));
          setTransaction(await txRes.json() as ScopedTransaction);
        } finally {
          if (active) setBusy(false);
        }
      }
    }

    load().catch(() => {
      if (!active) return;
      if (mode.kind === 'guest-invite') {
        setInviteState({ kind: 'error', state: 'network', message: 'Unable to load this guest invitation right now.' });
      } else if (mode.kind === 'preview') {
        setPreviewState({ kind: 'error', state: 'network', message: 'Unable to load this preview right now.' });
      } else {
        setError('Unable to load your guest session right now.');
      }
    });

    return () => { active = false; };
  }, [mode]);

  async function redeem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode.kind !== 'guest-invite') return;
    const trimmed = displayName.trim();
    if (!trimmed) {
      setError('Enter the display name you want to use.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/guest/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: mode.token, displayName: trimmed }),
      });
      // Always strip the invitation secret from the browser URL immediately after exchange.
      clearUrlHash();
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setInviteState({
          kind: 'error',
          state: 'unavailable',
          message: typeof body.error === 'string' ? body.error : 'This guest link could not be redeemed.',
        });
        return;
      }
      setConflictBanner(Boolean(body.conflictWithSignedInUser));
      const txRes = await fetch('/api/guest/transaction');
      if (!txRes.ok) {
        setError('Joined as guest, but could not load purchase details. Refresh to try again.');
        return;
      }
      setTransaction(await txRes.json() as ScopedTransaction);
    } catch {
      setError('Unable to connect. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function leaveGuestSession() {
    latestTransaction.current.invalidate();
    setBusy(true);
    setError('');
    try {
      await fetch('/api/guest/logout', { method: 'POST' });
      clearUrlHash();
      setTransaction(null);
      onDone();
    } catch {
      setError('Unable to leave the guest session. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function refreshTransaction() {
    try {
      const next = await latestTransaction.current(async () => {
        const res = await fetch('/api/guest/transaction');
        if (!res.ok) return null;
        return await res.json() as ScopedTransaction;
      });
      if (next) setTransaction(next);
    } catch {
      // GuestActionControls keeps its own retrying proposal view refresh.
    }
  }

  if (transaction) {
    return (
      <main className="guest-page">
        <section className="guest-card" aria-labelledby="guest-tx-heading">
          <div className="guest-meta-row">
            <p className="eyebrow">GUEST ACCESS</p>
            <span className="status-badge status-neutral">{transaction.status.replaceAll('_', ' ')}</span>
          </div>
          <h1 id="guest-tx-heading">{transaction.item}</h1>
          <p className="card-description">
            Signed in as <strong>{transaction.yourParticipant.displayName}</strong> (no account required · version {transaction.currentVersion}).
          </p>
          {hasSignedInUser && conflictBanner && (
            <p className="guest-notice" role="status">
              You are also signed in to an account in this browser. This view uses a separate guest session scoped only to this purchase and does not link or merge with your account.
            </p>
          )}
          <dl className="guest-summary-grid">
            <div>
              <dt>Estimated total</dt>
              <dd>{transaction.totalCents === null ? 'TBD' : `$${formatDollars(transaction.totalCents)}`}</dd>
            </div>
            <div>
              <dt>Your share</dt>
              <dd>{transaction.yourParticipant.amountCents === null ? 'Not assigned yet' : `$${formatDollars(transaction.yourParticipant.amountCents)}`}</dd>
            </div>
          </dl>
          {transaction.requirements && <p className="guest-requirements">{transaction.requirements}</p>}
          <div className="guest-participants">
            <h2>Participants</h2>
            <ul>
              {transaction.participants.map(p => (
                <li key={p.participantId}>
                  <span>{p.displayName}</span>
                  <span className="guest-kind-tag">{p.kind === 'guest' ? 'Guest' : 'Member'}</span>
                </li>
              ))}
            </ul>
          </div>
          <p className="prompt-muted">
            Guest access is scoped exclusively to this purchase. No group history or other purchases are visible.
          </p>
          <GuestActionControls
            onSessionLost={() => {
              latestTransaction.current.invalidate();
              setTransaction(null);
              onDone();
            }}
            onActionState={hasAction => { if (hasAction) setHasCompletedAction(true); }}
            onProposalChanged={() => { setHasCompletedAction(true); void refreshTransaction(); }}
            onViewUpdated={() => { void refreshTransaction(); }}
          />
          <GuestConversionCard
            hasCompletedAction={hasCompletedAction}
            hasSignedInUser={hasSignedInUser}
            onRequestSignIn={onRequestSignIn ?? onDone}
          />
          <div className="guest-actions">
            <button type="button" className="ghost-button" disabled={busy} onClick={() => void leaveGuestSession()}>
              Leave guest session
            </button>
            {hasSignedInUser && onBackToAccount && (
              <button type="button" className="text-button" onClick={onBackToAccount}>
                Back to my groups
              </button>
            )}
          </div>
          {error && <p className="error-text" role="alert">{error}</p>}
        </section>
      </main>
    );
  }

  if (mode.kind === 'preview') {
    return (
      <main className="guest-page">
        <section className="guest-card" aria-labelledby="guest-preview-heading">
          <p className="eyebrow">READ-ONLY PREVIEW</p>
          {previewState.kind === 'loading' && <p className="loading-message">Loading preview...</p>}
          {previewState.kind === 'error' && (
            <>
              <h1 id="guest-preview-heading">Preview unavailable</h1>
              <p className="error-text" role="alert">{previewState.message}</p>
              <div className="guest-actions">
                <button type="button" className="ghost-button" onClick={onDone}>Continue to app</button>
              </div>
            </>
          )}
          {previewState.kind === 'ready' && (
            <>
              <h1 id="guest-preview-heading">{previewState.item}</h1>
              <p className="card-description">{previewState.notice}</p>
              <dl className="guest-summary-grid">
                <div><dt>Status</dt><dd>{previewState.status.replaceAll('_', ' ')}</dd></div>
                <div><dt>Total</dt><dd>{previewState.totalCents === null ? 'TBD' : `$${formatDollars(previewState.totalCents)}`}</dd></div>
                <div><dt>Version</dt><dd>{previewState.currentVersion}</dd></div>
                <div><dt>Participants</dt><dd>{previewState.participantCount}</dd></div>
              </dl>
              <div className="guest-actions">
                <button type="button" className="ghost-button" onClick={onDone}>
                  {hasSignedInUser ? 'Back to my groups' : 'Go to sign in'}
                </button>
              </div>
            </>
          )}
        </section>
      </main>
    );
  }

  if (mode.kind === 'session') {
    return (
      <main className="guest-page">
        <section className="guest-card">
          <p className="eyebrow">GUEST ACCESS</p>
          {busy && <p className="loading-message">Loading your guest session...</p>}
          {error && (
            <>
              <h1>Guest session unavailable</h1>
              <p className="error-text" role="alert">{error}</p>
              <button type="button" className="ghost-button" onClick={onDone}>Go to sign in</button>
            </>
          )}
        </section>
      </main>
    );
  }

  return (
    <main className="guest-page">
      <section className="guest-card" aria-labelledby="guest-invite-heading">
        <p className="eyebrow">GUEST INVITATION</p>
        {inviteState.kind === 'loading' && <p className="loading-message">Checking your invitation...</p>}
        {inviteState.kind === 'error' && (
          <>
            <h1 id="guest-invite-heading">Invitation unavailable</h1>
            <p className="error-text" role="alert">{inviteState.message}</p>
            <div className="guest-actions">
              <button type="button" className="ghost-button" onClick={onDone}>
                {hasSignedInUser ? 'Back to my groups' : 'Go to sign in'}
              </button>
            </div>
          </>
        )}
        {inviteState.kind === 'ready' && (
          <form className="guest-invite-form" onSubmit={redeem}>
            <h1 id="guest-invite-heading">{inviteState.item}</h1>
            <p className="card-description">{inviteState.scopeNotice}</p>
            {hasSignedInUser && inviteState.conflictWithSignedInUser && (
              <p className="guest-notice" role="status">
                You are signed in to an account in this browser. Continuing creates a separate guest session scoped only to this purchase and will not merge with your account.
              </p>
            )}
            <label>
              Your display name
              <input
                name="displayName"
                value={displayName}
                onChange={e => setDisplayName(e.target.value)}
                required
                maxLength={80}
                autoComplete="name"
                placeholder="Your name"
              />
            </label>
            <p className="prompt-muted">
              No account or password required. Expires {new Date(inviteState.expiresAt).toLocaleString()}.
            </p>
            <div className="guest-actions">
              <button className="primary-button" disabled={busy}>
                {inviteState.state === 'resumable' ? 'Resume as guest' : 'Join as guest'}
              </button>
              {hasSignedInUser && onBackToAccount && (
                <button type="button" className="text-button" onClick={onBackToAccount}>
                  Back to my groups
                </button>
              )}
            </div>
            {error && <p className="error-text" role="alert">{error}</p>}
          </form>
        )}
      </section>
    </main>
  );
}
