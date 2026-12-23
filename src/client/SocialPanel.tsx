import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createLatestOnly } from './latest.js';

export type FriendEntry = { id: string; userId: string; name: string };
type PendingRequest = { id: string; userId: string; name: string; createdAt: string };
export type IncomingGroupInvite = { id: string; groupId: string; groupName: string; inviterName: string; expiresAt: string };

export function SocialPanel({
  onJoinedGroup,
  onInviteCountChange,
}: {
  onJoinedGroup: (groupId: string, groupName: string) => void;
  onInviteCountChange?: (count: number) => void;
}) {
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [incoming, setIncoming] = useState<PendingRequest[]>([]);
  const [outgoing, setOutgoing] = useState<PendingRequest[]>([]);
  const [groupInvites, setGroupInvites] = useState<IncomingGroupInvite[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const latest = useRef(createLatestOnly());

  const load = useCallback(async () => {
    const data = await latest.current(async () => {
      const [friendsRes, invitesRes] = await Promise.all([
        fetch('/api/friends'),
        fetch('/api/group-invites'),
      ]);
      if (!friendsRes.ok || !invitesRes.ok) throw new Error('Could not load people and invites.');
      const f = await friendsRes.json() as { friends: FriendEntry[]; incoming: PendingRequest[]; outgoing: PendingRequest[] };
      const g = await invitesRes.json() as { invites: IncomingGroupInvite[] };
      return { ...f, groupInvites: g.invites };
    });
    if (!data) return;
    setFriends(data.friends);
    setIncoming(data.incoming);
    setOutgoing(data.outgoing);
    setGroupInvites(data.groupInvites);
    onInviteCountChange?.(data.incoming.length + data.groupInvites.length);
  }, [onInviteCountChange]);

  useEffect(() => {
    load().catch(() => setError('Could not load people and invites.')).finally(() => setLoading(false));
  }, [load]);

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

  return <section className="tab-view space-y-5" aria-labelledby="people-heading">
    <div className="page-heading-row">
      <div>
        <p className="eyebrow">PEOPLE</p>
        <h2 id="people-heading" className="editorial-heading">Your circle</h2>
      </div>
      <button type="button" className="ghost-button" disabled={busy} onClick={() => runAction(load)}>Refresh</button>
    </div>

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
    {error && <p className="error-text" role="alert">{error}</p>}

    {loading ? <p className="prompt-muted">Loading people…</p> : <>
      {groupInvites.length > 0 && (
        <div className="prompt-card space-y-3">
          <p className="prompt-label">Group invitations</p>
          <ul className="person-list">
            {groupInvites.map(invite => (
              <li key={invite.id} className="person-row">
                <div className="person-identity">
                  <span className="member-avatar" aria-hidden="true">{Array.from(invite.inviterName.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                  <div>
                    <p className="person-name">{invite.groupName}</p>
                    <p className="prompt-muted">Invited by {invite.inviterName}</p>
                  </div>
                </div>
                <div className="row-actions">
                  <button type="button" className="ink-button-small" disabled={busy} onClick={() => respondGroupInvite(invite, 'accept')}>Accept</button>
                  <button type="button" className="text-button" disabled={busy} onClick={() => respondGroupInvite(invite, 'decline')}>Decline</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {incoming.length > 0 && (
        <div className="prompt-card space-y-3">
          <p className="prompt-label">Friend requests</p>
          <ul className="person-list">
            {incoming.map(request => (
              <li key={request.id} className="person-row">
                <div className="person-identity">
                  <span className="member-avatar" aria-hidden="true">{Array.from(request.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                  <span className="person-name">{request.name}</span>
                </div>
                <div className="row-actions">
                  <button type="button" className="ink-button-small" disabled={busy} onClick={() => acceptFriend(request.id)}>Accept</button>
                  <button type="button" className="text-button" disabled={busy} onClick={() => removeFriend(request.id, 'Friend request declined.')}>Decline</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="prompt-card space-y-3">
        <p className="prompt-label">Friends ({friends.length})</p>
        {friends.length === 0 ? <p className="prompt-muted">No friends connected yet. Send a request above, or share an expiring link from any group.</p> : (
          <ul className="person-list">
            {friends.map(friend => (
              <li key={friend.id} className="person-row">
                <div className="person-identity">
                  <span className="member-avatar" aria-hidden="true">{Array.from(friend.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                  <span className="person-name">{friend.name}</span>
                </div>
                <button type="button" className="text-button" disabled={busy} onClick={() => removeFriend(friend.id, `Removed ${friend.name}.`)}>Remove</button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {outgoing.length > 0 && (
        <div className="prompt-card space-y-3">
          <p className="prompt-label">Sent requests</p>
          <ul className="person-list">
            {outgoing.map(request => (
              <li key={request.id} className="person-row">
                <div className="person-identity">
                  <span className="member-avatar" aria-hidden="true">{Array.from(request.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                  <span className="person-name">{request.name}</span>
                </div>
                <button type="button" className="text-button" disabled={busy} onClick={() => removeFriend(request.id, 'Friend request cancelled.')}>Cancel</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>}
  </section>;
}
