import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createLatestOnly } from './latest.js';
import { useRevalidate } from './revalidate.js';

export type FriendEntry = { id: string; userId: string; name: string };
export type PendingRequest = { id: string; userId: string; name: string; createdAt: string };
export type IncomingGroupInvite = { id: string; groupId: string; groupName: string; inviterName: string; expiresAt: string };
export type SelectedPerson = { kind: 'friend' | 'incoming'; id: string; userId: string; name: string };
export type SocialSnapshot = {
  friends: FriendEntry[];
  incoming: PendingRequest[];
  groupInvites: IncomingGroupInvite[];
  loading: boolean;
  loadError: string;
  selectedPerson: SelectedPerson | null;
};

export function SocialPanel({
  active,
  onJoinedGroup,
  onInviteCountChange,
  onStateChange,
  refreshNonce = 0,
  clearPersonNonce = 0,
}: {
  active: boolean;
  onJoinedGroup: (groupId: string, groupName: string) => void;
  onInviteCountChange?: (count: number) => void;
  onStateChange?: (snapshot: SocialSnapshot) => void;
  refreshNonce?: number;
  clearPersonNonce?: number;
}) {
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [incoming, setIncoming] = useState<PendingRequest[]>([]);
  const [groupInvites, setGroupInvites] = useState<IncomingGroupInvite[]>([]);
  const [selectedPerson, setSelectedPerson] = useState<SelectedPerson | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [inviteFilter, setInviteFilter] = useState<'all' | 'groups' | 'friends'>('all');
  const [notice, setNotice] = useState('');
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const latest = useRef(createLatestOnly());

  useEffect(() => {
    if (clearPersonNonce > 0) setSelectedPerson(null);
  }, [clearPersonNonce]);

  useEffect(() => {
    onStateChange?.({ friends, incoming, groupInvites, loading, loadError, selectedPerson });
  }, [friends, incoming, groupInvites, loading, loadError, selectedPerson, onStateChange]);

  const load = useCallback(async () => {
    const data = await latest.current(async () => {
      const [friendsRes, invitesRes] = await Promise.all([
        fetch('/api/friends'),
        fetch('/api/group-invites'),
      ]);
      if (!friendsRes.ok || !invitesRes.ok) throw new Error('Could not load people and invites.');
      const f = await friendsRes.json() as { friends: FriendEntry[]; incoming: PendingRequest[] };
      const g = await invitesRes.json() as { invites: IncomingGroupInvite[] };
      return { ...f, groupInvites: g.invites };
    });
    if (!data) return;
    setLoadError('');
    setFriends(data.friends);
    setIncoming(data.incoming);
    setGroupInvites(data.groupInvites);
    setSelectedPerson(current => {
      if (!current) return null;
      if (current.kind === 'friend' && !data.friends.some(item => item.id === current.id)) return null;
      if (current.kind === 'incoming' && !data.incoming.some(item => item.id === current.id)) return null;
      return current;
    });
    onInviteCountChange?.(data.incoming.length + data.groupInvites.length);
  }, [onInviteCountChange]);

  const reload = useCallback(async () => {
    try { await load(); }
    catch { setLoadError('Could not load people and invites.'); }
    finally { setLoading(false); }
  }, [load]);

  useEffect(() => { if (active) void reload(); }, [active, reload, refreshNonce]);
  useRevalidate(active, reload, busy);

  async function runAction(task: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await task(); } catch (e) { setError(e instanceof Error ? e.message : 'Request failed.'); } finally { setBusy(false); }
  }

  async function sendRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const email = String(new FormData(form).get('email') ?? '').trim();
    await runAction(async () => {
      const response = await fetch('/api/friends/requests', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
      if (!response.ok) throw new Error(body?.error ?? 'Could not send friend request.');
      form.reset();
      setNotice(body?.message ?? 'If an account matches that email, a friend request has been sent.');
      await load();
    });
  }

  async function acceptFriend(id: string) {
    await runAction(async () => {
      const response = await fetch(`/api/friends/requests/${id}/accept`, { method: 'POST' });
      if (!response.ok) throw new Error('Could not accept this friend request.');
      setNotice('Friend request accepted.');
      await load();
    });
  }

  async function removeFriend(id: string, message: string) {
    await runAction(async () => {
      const response = await fetch(`/api/friends/${id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('Could not update friendship.');
      setNotice(message);
      await load();
    });
  }

  async function respondGroupInvite(invite: IncomingGroupInvite, action: 'accept' | 'decline') {
    await runAction(async () => {
      const response = await fetch(`/api/group-invites/${invite.id}/respond`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) throw new Error('This invitation is no longer available.');
      const data = await response.json() as { groupId: string; groupName: string };
      await load();
      if (action === 'accept') {
        onJoinedGroup(data.groupId, data.groupName);
      } else {
        setNotice(`Declined invite to ${invite.groupName}.`);
      }
    });
  }

  return <section className="tab-view people-view" aria-label="People">
    <div className="prompt-card space-y-3">
      <p className="prompt-label">Add someone you know</p>
      <form className="inline-form" onSubmit={sendRequest}>
        <label className="sr-only" htmlFor="friend-email">Friend&apos;s email</label>
        <input id="friend-email" name="email" type="email" required maxLength={254} placeholder="name@example.com" />
        <button type="submit" className="ink-button" disabled={busy}>Send request</button>
      </form>
      <p className="prompt-muted">For privacy, we never show whether an email has an account. Friends only join groups they accept.</p>
    </div>

    {notice && <p className="status-banner" role="status">{notice}</p>}
    {loadError && <p className="error-text" role="alert">{loadError} <button type="button" className="ghost-button" onClick={() => void reload()}>Try again</button></p>}
    {error && <p className="error-text" role="alert">{error}</p>}

    {loading ? <p className="prompt-muted">Loading people…</p> : <>
      {(() => {
        const totalInvites = groupInvites.length + incoming.length;
        const showGroups = inviteFilter === 'all' || inviteFilter === 'groups';
        const showFriends = inviteFilter === 'all' || inviteFilter === 'friends';
        return <section className="prompt-card network-invitations-card" aria-labelledby="invitations-heading">
          <div className="network-card-header">
            <div className="network-card-title">
              <h3 id="invitations-heading" className="prompt-label">Invitations</h3>
              {totalInvites > 0 && <span className="network-count-pill">{totalInvites}</span>}
            </div>
            <div className="discovery-mode-switch" role="group" aria-label="Invitation filter">
              <button type="button" aria-pressed={inviteFilter === 'all'} className={inviteFilter === 'all' ? 'mode-tab is-active' : 'mode-tab'} onClick={() => setInviteFilter('all')}>All</button>
              <button type="button" aria-pressed={inviteFilter === 'groups'} className={inviteFilter === 'groups' ? 'mode-tab is-active' : 'mode-tab'} onClick={() => setInviteFilter('groups')}>Groups ({groupInvites.length})</button>
              <button type="button" aria-pressed={inviteFilter === 'friends'} className={inviteFilter === 'friends' ? 'mode-tab is-active' : 'mode-tab'} onClick={() => setInviteFilter('friends')}>Friends ({incoming.length})</button>
            </div>
          </div>

          {showGroups && (
            <section className="network-section" aria-labelledby="group-invitations-heading">
              <h4 id="group-invitations-heading" className="network-section-heading">Group invitations{groupInvites.length > 0 ? ` (${groupInvites.length})` : ''}</h4>
              {groupInvites.length === 0 ? (
                <p className="network-empty">No pending group invitations.</p>
              ) : (
                <ul className="network-invite-list">
                  {groupInvites.map(invite => (
                    <li key={invite.id} className="network-invite-row">
                      <div className="person-identity">
                        <span className="member-avatar network-avatar" aria-hidden="true">{Array.from(invite.groupName.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                        <div className="network-invite-meta">
                          <p className="person-name">{invite.groupName}</p>
                          <p className="network-invite-sub">Invited by {invite.inviterName} · expires {new Date(invite.expiresAt).toLocaleDateString()}</p>
                        </div>
                      </div>
                      <div className="row-actions">
                        <button type="button" className="ghost-button network-decline-button" disabled={busy} onClick={() => respondGroupInvite(invite, 'decline')}>Decline</button>
                        <button type="button" className="ink-button-small" disabled={busy} onClick={() => respondGroupInvite(invite, 'accept')}>Accept</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {showFriends && (
            <section className="network-section" aria-labelledby="friend-requests-heading">
              <h4 id="friend-requests-heading" className="network-section-heading">Friend requests{incoming.length > 0 ? ` (${incoming.length})` : ''}</h4>
              {incoming.length === 0 ? (
                <p className="network-empty">No pending friend requests.</p>
              ) : (
                <ul className="network-invite-list">
                  {incoming.map(request => (
                    <li key={request.id} className="network-invite-row">
                      <div className="person-identity">
                        <span className="member-avatar network-avatar" aria-hidden="true">{Array.from(request.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                        <div className="network-invite-meta">
                          <button
                            type="button"
                            className="person-select-button"
                            aria-pressed={selectedPerson?.kind === 'incoming' && selectedPerson.id === request.id}
                            onClick={() => setSelectedPerson(current => (
                              current?.kind === 'incoming' && current.id === request.id
                                ? null
                                : { kind: 'incoming', id: request.id, userId: request.userId, name: request.name }
                            ))}
                          >
                            {request.name}
                          </button>
                          <p className="network-invite-sub">Wants to connect</p>
                        </div>
                      </div>
                      <div className="row-actions">
                        <button type="button" className="ghost-button network-decline-button" disabled={busy} onClick={() => removeFriend(request.id, 'Friend request declined.')}>Decline</button>
                        <button type="button" className="ink-button-small" disabled={busy} onClick={() => acceptFriend(request.id)}>Accept</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </section>;
      })()}

      <div className="prompt-card space-y-3">
        <p className="prompt-label">Friends ({friends.length})</p>
        {friends.length === 0 ? <p className="prompt-muted">No friends connected yet. Send a request above, or share an expiring link from any group.</p> : (
          <ul className="person-list">
            {friends.map(friend => (
              <li key={friend.id} className="person-row">
                <div className="person-identity">
                  <span className="member-avatar" aria-hidden="true">{Array.from(friend.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                  <button
                    type="button"
                    className="person-select-button"
                    aria-pressed={selectedPerson?.kind === 'friend' && selectedPerson.id === friend.id}
                    onClick={() => setSelectedPerson(current => (
                      current?.kind === 'friend' && current.id === friend.id
                        ? null
                        : { kind: 'friend', id: friend.id, userId: friend.userId, name: friend.name }
                    ))}
                  >
                    {friend.name}
                  </button>
                </div>
                <button type="button" className="text-button" disabled={busy} onClick={() => removeFriend(friend.id, `Removed ${friend.name}.`)}>Remove</button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>}
  </section>;
}
