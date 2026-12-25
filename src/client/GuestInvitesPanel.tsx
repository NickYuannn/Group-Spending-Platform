import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createLatestOnly } from './latest.js';

type GuestSlot = {
  participantId: string;
  displayName: string;
  status: string;
  hasActiveSession: boolean;
  invitation: {
    id: string;
    purpose: string;
    expiresAt: string | null;
    redeemedAt: string | null;
    revokedAt: string | null;
    expired: boolean;
  } | null;
};

type GuestsResponse = {
  canInvite: boolean;
  guests: GuestSlot[];
  previewLink: { id: string; expiresAt: string | null } | null;
};

type GeneratedLink = {
  label: string;
  url: string;
  kind: 'guest' | 'preview';
};

export function GuestInvitesPanel({ proposalId }: { proposalId: string }) {
  const [data, setData] = useState<GuestsResponse | null>(null);
  const [guestName, setGuestName] = useState('');
  const [generated, setGenerated] = useState<GeneratedLink | null>(null);
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef(createLatestOnly());

  const load = useCallback(async () => {
    try {
      const outcome = await latest.current(async () => {
        const res = await fetch(`/api/proposals/${proposalId}/guests`);
        if (!res.ok) return { ok: false as const };
        return { ok: true as const, data: await res.json() as GuestsResponse };
      });
      if (!outcome) return;
      if (!outcome.ok) {
        setError('Unable to load guest invitations.');
        return;
      }
      setData(outcome.data);
      setError('');
    } catch {
      setError('Unable to load guest invitations.');
    }
  }, [proposalId]);

  useEffect(() => {
    setGenerated(null);
    setCopied('idle');
    void load();
  }, [load]);

  async function copyUrl(url: string) {
    setCopied('idle');
    try {
      await navigator.clipboard.writeText(url);
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
  }

  async function createGuest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = guestName.trim();
    if (!trimmed) return;
    setBusy(true);
    setError('');
    setCopied('idle');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: trimmed }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof body.error === 'string' ? body.error : 'Could not create guest link.');
        return;
      }
      setGuestName('');
      setGenerated({ label: `Guest link for ${trimmed}`, url: String(body.invitation.link), kind: 'guest' });
      await load();
    } catch {
      setError('Could not create guest link.');
    } finally {
      setBusy(false);
    }
  }

  async function revokeInvite(participantId: string, inviteId: string) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests/${participantId}/invitations/${inviteId}`, { method: 'DELETE' });
      if (!res.ok) {
        setError('Could not revoke invitation.');
        return;
      }
      await load();
    } catch {
      setError('Could not revoke invitation.');
    } finally {
      setBusy(false);
    }
  }

  async function issueRecovery(participantId: string, displayName: string) {
    setBusy(true);
    setError('');
    setCopied('idle');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests/${participantId}/invitations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof body.error === 'string' ? body.error : 'Could not issue recovery link.');
        return;
      }
      setGenerated({ label: `Recovery link for ${displayName}`, url: String(body.link), kind: 'guest' });
      await load();
    } catch {
      setError('Could not issue recovery link.');
    } finally {
      setBusy(false);
    }
  }

  async function revokeSession(participantId: string) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests/${participantId}/sessions`, { method: 'DELETE' });
      if (!res.ok) {
        setError('Could not revoke guest session.');
        return;
      }
      await load();
    } catch {
      setError('Could not revoke guest session.');
    } finally {
      setBusy(false);
    }
  }

  async function createPreviewLink() {
    setBusy(true);
    setError('');
    setCopied('idle');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/preview-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof body.error === 'string' ? body.error : 'Could not create preview link.');
        return;
      }
      setGenerated({ label: 'Read-only preview link', url: String(body.link), kind: 'preview' });
      await load();
    } catch {
      setError('Could not create preview link.');
    } finally {
      setBusy(false);
    }
  }

  async function revokePreviewLink() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/preview-link`, { method: 'DELETE' });
      if (!res.ok) {
        setError('Could not revoke preview link.');
        return;
      }
      if (generated?.kind === 'preview') setGenerated(null);
      await load();
    } catch {
      setError('Could not revoke preview link.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="guest-invites-panel" aria-labelledby="guest-invites-heading">
      <div className="guest-panel-header">
        <h3 id="guest-invites-heading">Guest links</h3>
        <span className="guest-kind-tag">No account needed</span>
      </div>
      <p className="prompt-muted">
        Invite friends to this single purchase without adding them to the group.
      </p>

      {data?.canInvite && (
        <form className="inline-form guest-create-form" onSubmit={createGuest}>
          <label className="counter-label">
            Guest name
            <input
              value={guestName}
              onChange={e => setGuestName(e.target.value)}
              placeholder="e.g. Jordan"
              maxLength={80}
              required
            />
          </label>
          <button className="ink-button-small" disabled={busy}>Create guest link</button>
        </form>
      )}

      {generated && (
        <div className="generated-link-box" role="status">
          <p className="generated-link-label">
            {generated.label} — copy now; this secret link will not be shown again.
          </p>
          <div className="generated-link-row">
            <input
              type="text"
              readOnly
              value={generated.url}
              aria-label={generated.label}
              onFocus={e => e.currentTarget.select()}
            />
            <button type="button" className="ghost-button" onClick={() => void copyUrl(generated.url)}>
              {copied === 'copied' ? 'Copied' : 'Copy link'}
            </button>
          </div>
          {copied === 'failed' && <p className="prompt-muted" role="status">Could not copy automatically — select the link above and copy manually.</p>}
        </div>
      )}

      {data && data.guests.length > 0 && (
        <ul className="guest-slots-list" aria-label="Guest participants">
          {data.guests.map(g => {
            const canRevokeInvite = g.invitation && !g.invitation.redeemedAt && !g.invitation.revokedAt && !g.invitation.expired;
            const statusText = g.hasActiveSession
              ? 'Active session'
              : g.invitation?.revokedAt
                ? 'Revoked'
                : g.invitation?.expired && !g.invitation.redeemedAt
                  ? 'Expired'
                  : g.invitation?.redeemedAt
                    ? 'Redeemed'
                    : 'Invited';
            return (
              <li key={g.participantId} className="guest-slot-row">
                <div className="guest-slot-info">
                  <span className="guest-slot-name">{g.displayName}</span>
                  <span className="guest-kind-tag">{statusText}</span>
                </div>
                <div className="guest-slot-actions">
                  {canRevokeInvite && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => void revokeInvite(g.participantId, g.invitation!.id)}
                    >
                      Revoke invite
                    </button>
                  )}
                  {g.hasActiveSession && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => void revokeSession(g.participantId)}
                    >
                      Revoke session
                    </button>
                  )}
                  {data?.canInvite && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => void issueRecovery(g.participantId, g.displayName)}
                    >
                      Recovery link
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="guest-preview-controls">
        <span className="prompt-muted">
          {data?.previewLink ? 'Read-only preview link is active.' : 'No preview link active.'}
        </span>
        <div className="guest-slot-actions">
          <button type="button" className="ghost-button" disabled={busy} onClick={() => void createPreviewLink()}>
            {data?.previewLink ? 'Rotate preview link' : 'Create preview link'}
          </button>
          {data?.previewLink && (
            <button type="button" className="text-button" disabled={busy} onClick={() => void revokePreviewLink()}>
              Revoke preview
            </button>
          )}
        </div>
      </div>

      {error && <p className="error-text" role="alert">{error}</p>}
    </section>
  );
}
