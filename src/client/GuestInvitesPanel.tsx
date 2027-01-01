import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createLatestOnly } from './latest.js';

type GuestDecision = {
  version: number;
  type: string;
  amountCents: number | null;
  createdAt: string;
};

type GuestPaymentReport = {
  id: string;
  mode: string;
  status: string;
  amountCents: number;
  isSimulated: boolean;
  verified: boolean;
  createdAt: string;
};

type GuestSlot = {
  participantId: string;
  displayName: string;
  status: 'invited' | 'active' | 'removed' | 'converted' | string;
  createdAt: string | null;
  updatedAt: string | null;
  isConverted: boolean;
  usesGroupAccount?: boolean;
  hasActiveSession: boolean;
  activeSession: {
    id: string;
    createdAt: string | null;
    lastSeenAt: string | null;
    expiresAt: string | null;
  } | null;
  invitation: {
    id: string;
    purpose: string;
    createdAt: string | null;
    expiresAt: string | null;
    redeemedAt: string | null;
    revokedAt: string | null;
    expired: boolean;
  } | null;
  invitationStats: {
    total: number;
    redeemedCount: number;
    revokedCount: number;
    activeCount: number;
  };
  sessionStats: {
    total: number;
    activeCount: number;
    revokedCount: number;
  };
  currentVersionAllocation: {
    included: boolean;
    amountCents: number | null;
  };
  includedInAnyVersion: boolean;
  approvalState: 'not_included' | 'pending' | 'approved' | 'counteroffered' | 'declined';
  decisions: GuestDecision[];
  hasAnyDecision: boolean;
  paymentReports: GuestPaymentReport[];
  hasSettlement: boolean;
  hasPurchaseRecord: boolean;
  canEditDisplayName: boolean;
  removal: {
    canRemove: boolean;
    reason: string | null;
    createsRevision: boolean;
  };
};

type GuestsManageResponse = {
  proposal: {
    id: string;
    status: string;
    currentVersion: number;
    isLocked: boolean;
  };
  canInvite: boolean;
  groupGuests?: Array<{ id: string; displayName: string }>;
  groupArchived?: boolean;
  canManage: boolean;
  organizerActionNotice: string;
  guests: GuestSlot[];
  previewLink: { id: string; expiresAt: string | null } | null;
};

type GeneratedLink = {
  label: string;
  url: string;
  kind: 'guest' | 'preview';
  participantId?: string;
};

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function inviteStateLabel(g: GuestSlot): string {
  if (g.status === 'removed') return 'Removed';
  if (g.status === 'converted' || g.isConverted) return 'Converted';
  if (g.usesGroupAccount) return 'Group guest account';
  if (g.hasActiveSession) return 'Active session';
  if (g.invitation?.revokedAt) return 'Revoked';
  if (g.invitation?.expired && !g.invitation.redeemedAt) return 'Expired';
  if (g.invitation?.redeemedAt) return 'Redeemed';
  return 'Invited';
}

function approvalStateLabel(g: GuestSlot): string {
  if (g.approvalState === 'approved') return 'Approved';
  if (g.approvalState === 'counteroffered') return 'Counteroffered';
  if (g.approvalState === 'declined') return 'Declined';
  if (g.approvalState === 'pending') return 'Approval pending';
  return g.includedInAnyVersion ? 'Previous version only' : 'Invited only';
}

function paymentStateLabel(g: GuestSlot): string | null {
  if (g.paymentReports.length > 0) {
    const hasSimulated = g.paymentReports.some(r => r.isSimulated);
    return hasSimulated ? 'Simulated settlement recorded' : 'Payment self-reported';
  }
  if (g.hasSettlement) return 'Proposal settlement recorded';
  return null;
}

export function GuestInvitesPanel({
  proposalId,
  onProposalUpdated,
}: {
  proposalId: string;
  onProposalUpdated?: () => void;
}) {
  const [data, setData] = useState<GuestsManageResponse | null>(null);
  const [guestName, setGuestName] = useState('');
  const [groupGuestId, setGroupGuestId] = useState('');
  const [generated, setGenerated] = useState<GeneratedLink | null>(null);
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef(createLatestOnly());

  const load = useCallback(async () => {
    try {
      const outcome = await latest.current(async () => {
        const res = await fetch(`/api/proposals/${proposalId}/guests/manage`);
        if (!res.ok) return { ok: false as const };
        return { ok: true as const, data: await res.json() as GuestsManageResponse };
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
    setData(null);
    setGenerated(null);
    setCopied('idle');
    setEditingId(null);
    setGroupGuestId('');
    setEditName('');
    setConfirmRemoveId(null);
    setStatusMessage('');
    setError('');
    void load();
  }, [load, proposalId]);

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
    setStatusMessage('');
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

  async function addGroupGuest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ groupGuestMemberId: groupGuestId }),
      });
      if (!res.ok) {
        const result = await res.json() as { error?: string };
        throw new Error(result.error ?? 'Could not add this group guest.');
      }
      setGroupGuestId('');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not add this group guest.');
    } finally {
      setBusy(false);
    }
  }

  async function saveDisplayName(event: FormEvent<HTMLFormElement>, participantId: string) {
    event.preventDefault();
    const trimmed = editName.trim();
    if (!trimmed) return;
    setBusy(true);
    setError('');
    setStatusMessage('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests/${participantId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: trimmed }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof body.error === 'string' ? body.error : 'Could not update guest name.');
        return;
      }
      setEditingId(null);
      setEditName('');
      setStatusMessage(
        body.unchanged
          ? `Guest name remained ${trimmed}.`
          : `Updated guest display name to ${trimmed} (attributed to organizer).`,
      );
      await load();
    } catch {
      setError('Could not update guest name.');
    } finally {
      setBusy(false);
    }
  }

  async function includeInSplit(guest: GuestSlot) {
    if (!data) return;
    setBusy(true);
    setError('');
    setStatusMessage('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests/${guest.participantId}/assign`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion: data.proposal.currentVersion }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof body.error === 'string' ? body.error : 'Could not include guest in split.');
        await load();
        return;
      }
      setStatusMessage(`Included ${guest.displayName} in version ${body.version} (equal split).`);
      await load();
      if (onProposalUpdated) {
        onProposalUpdated();
      }
    } catch {
      setError('Could not include guest in split.');
    } finally {
      setBusy(false);
    }
  }

  async function confirmRemoveGuest(guest: GuestSlot) {
    if (!data) return;
    setBusy(true);
    setError('');
    setStatusMessage('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests/${guest.participantId}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion: data.proposal.currentVersion }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof body.error === 'string' ? body.error : 'Could not remove guest.');
        await load();
        return;
      }
      setConfirmRemoveId(null);
      if (editingId === guest.participantId) {
        setEditingId(null);
        setEditName('');
      }
      if (generated?.participantId === guest.participantId) {
        setGenerated(null);
        setCopied('idle');
      }
      setStatusMessage(
        body.createdRevision
          ? `Removed ${guest.displayName}. Created version ${body.version}; remaining participants must re-consent.`
          : `Removed ${guest.displayName} and revoked all invites and sessions.`,
      );
      await load();
      if (body.createdRevision && onProposalUpdated) {
        onProposalUpdated();
      }
    } catch {
      setError('Could not remove guest.');
    } finally {
      setBusy(false);
    }
  }

  async function revokeInvite(participantId: string, inviteId: string) {
    setBusy(true);
    setError('');
    setStatusMessage('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests/${participantId}/invitations/${inviteId}`, { method: 'DELETE' });
      if (!res.ok) {
        setError('Could not revoke invitation.');
        return;
      }
      setStatusMessage('Invitation revoked.');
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
    setStatusMessage('');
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
      setGenerated({ label: `Recovery link for ${displayName}`, url: String(body.link), kind: 'guest', participantId });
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
    setStatusMessage('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/guests/${participantId}/sessions`, { method: 'DELETE' });
      if (!res.ok) {
        setError('Could not revoke guest session.');
        return;
      }
      setStatusMessage('Guest session revoked.');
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
    setStatusMessage('');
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
    setStatusMessage('');
    try {
      const res = await fetch(`/api/proposals/${proposalId}/preview-link`, { method: 'DELETE' });
      if (!res.ok) {
        setError('Could not revoke preview link.');
        return;
      }
      if (generated?.kind === 'preview') setGenerated(null);
      setStatusMessage('Preview link revoked.');
      await load();
    } catch {
      setError('Could not revoke preview link.');
    } finally {
      setBusy(false);
    }
  }

  function renderGeneratedLinkBox(link: GeneratedLink) {
    return (
      <div className="generated-link-box" role="status">
        <p className="generated-link-label">
          {link.label} — copy now; this secret link will not be shown again.
        </p>
        <div className="generated-link-row">
          <input
            type="text"
            readOnly
            value={link.url}
            aria-label={link.label}
            onFocus={e => e.currentTarget.select()}
          />
          <button type="button" className="ghost-button" onClick={() => void copyUrl(link.url)}>
            {copied === 'copied' ? 'Copied' : 'Copy link'}
          </button>
          <button
            type="button"
            className="text-button"
            onClick={() => { setGenerated(null); setCopied('idle'); }}
          >
            Dismiss
          </button>
        </div>
        {copied === 'failed' && (
          <p className="prompt-muted" role="status">
            Could not copy automatically — select the link above and copy manually.
          </p>
        )}
      </div>
    );
  }

  return (
    <section className="guest-invites-panel" aria-labelledby="guest-invites-heading">
      <div className="guest-panel-header">
        <h3 id="guest-invites-heading">Guest links</h3>
        <span className="guest-kind-tag">No account needed</span>
      </div>
      <p className="prompt-muted">
        {data?.organizerActionNotice ?? 'Invite friends to this single purchase without adding them to the group.'}
      </p>

      {data?.canInvite && !data.proposal.isLocked && !!data.groupGuests?.length && (
        <form className="cp-form" onSubmit={addGroupGuest}>
          <label>Group guest<select value={groupGuestId} onChange={event => setGroupGuestId(event.target.value)} required>
            <option value="">Choose a guest</option>
            {data.groupGuests.map(guest => <option key={guest.id} value={guest.id}>{guest.displayName}</option>)}
          </select></label>
          <button className="ink-button-small" disabled={busy}>Add group guest</button>
        </form>
      )}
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

      {generated && !generated.participantId && renderGeneratedLinkBox(generated)}

      {statusMessage && (
        <p className="prompt-muted" role="status">{statusMessage}</p>
      )}

      {data && (() => {
        const visibleGuests = data.guests.filter(g => g.status !== 'removed');
        return visibleGuests.length > 0 && (
        <ul className="guest-slots-list" aria-label="Guest participants">
          {visibleGuests.map(g => {
            const isActiveGuest = g.status === 'invited' || g.status === 'active';
            const canRevokeInvite = isActiveGuest && g.invitation && !g.invitation.redeemedAt && !g.invitation.revokedAt && !g.invitation.expired;
            const paymentLabel = paymentStateLabel(g);
            const isEditing = editingId === g.participantId;
            const isConfirmingRemove = confirmRemoveId === g.participantId;
            return (
              <li key={g.participantId} className="guest-slot-row">
                <div className="guest-slot-info">
                  <span className="guest-slot-name">{g.displayName}</span>
                  <span className="guest-kind-tag">{inviteStateLabel(g)}</span>
                  <span className="guest-kind-tag">{approvalStateLabel(g)}</span>
                  {g.currentVersionAllocation.included && g.currentVersionAllocation.amountCents !== null && (
                    <span className="guest-kind-tag">{formatCents(g.currentVersionAllocation.amountCents)}</span>
                  )}
                  {paymentLabel && <span className="guest-kind-tag">{paymentLabel}</span>}
                </div>

                {generated?.participantId === g.participantId && renderGeneratedLinkBox(generated)}

                {g.hasAnyDecision && (
                  <p className="prompt-muted">
                    Recorded decisions: {g.decisions.map(d => `v${d.version} ${d.type}${d.amountCents !== null ? ` (${formatCents(d.amountCents)})` : ''}`).join(', ')}
                  </p>
                )}

                {isEditing && (
                  <form className="inline-form guest-create-form" onSubmit={e => void saveDisplayName(e, g.participantId)}>
                    <label className="counter-label">
                      Display name
                      <input
                        value={editName}
                        onChange={e => setEditName(e.target.value)}
                        maxLength={80}
                        required
                      />
                    </label>
                    <button className="ink-button-small" disabled={busy}>Save</button>
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => { setEditingId(null); setEditName(''); }}
                    >
                      Cancel
                    </button>
                  </form>
                )}

                {isConfirmingRemove && (
                  <div
                    className="generated-link-box"
                    role="group"
                    aria-label={`Confirm removing ${g.displayName}`}
                  >
                    <p className="prompt-muted">
                      {g.removal.createsRevision
                        ? `Removing ${g.displayName} revokes all invites and sessions, creates a new proposal version, re-splits equally if a total is set, and requires remaining participants to re-consent.`
                        : `Removing ${g.displayName} revokes all invites and sessions immediately. Existing proposal approvals are unchanged.`}
                    </p>
                    <div className="guest-slot-actions">
                      <button
                        type="button"
                        className="ink-button-small"
                        disabled={busy}
                        onClick={() => void confirmRemoveGuest(g)}
                      >
                        Confirm remove
                      </button>
                      <button
                        type="button"
                        className="text-button"
                        disabled={busy}
                        onClick={() => setConfirmRemoveId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                <div className="guest-slot-actions">
                  {isActiveGuest && !g.currentVersionAllocation.included && data.canInvite && !data.proposal.isLocked && (
                    <button
                      type="button"
                      className="ink-button-small"
                      disabled={busy}
                      onClick={() => void includeInSplit(g)}
                    >
                      Include in split
                    </button>
                  )}
                  {g.canEditDisplayName && !isEditing && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => {
                        setConfirmRemoveId(null);
                        setEditingId(g.participantId);
                        setEditName(g.displayName);
                        setError('');
                      }}
                    >
                      Edit name
                    </button>
                  )}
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
                  {isActiveGuest && g.hasActiveSession && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => void revokeSession(g.participantId)}
                    >
                      Revoke session
                    </button>
                  )}
                  {isActiveGuest && !g.usesGroupAccount && (data.canInvite ||
                    (data.groupArchived && g.status === 'active' && g.currentVersionAllocation.included && g.sessionStats.total > 0)) && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => void issueRecovery(g.participantId, g.displayName)}
                    >
                      Recovery link
                    </button>
                  )}
                  {isActiveGuest && !isConfirmingRemove && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy || !g.removal.canRemove}
                      aria-label={`Remove ${g.displayName}`}
                      onClick={() => {
                        setEditingId(null);
                        setEditName('');
                        setConfirmRemoveId(g.participantId);
                        setError('');
                      }}
                    >
                      Remove guest
                    </button>
                  )}
                </div>

                {isActiveGuest && !g.removal.canRemove && g.removal.reason && (
                  <p className="prompt-muted">{g.removal.reason}</p>
                )}
              </li>
            );
          })}
        </ul>
        );
      })()}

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
