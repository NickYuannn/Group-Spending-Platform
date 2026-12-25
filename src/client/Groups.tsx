import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { DiscoveryPanel, type SelectedOfferDraft } from './DiscoveryPanel.js';
import { createLatestOnly } from './latest.js';
import { useRevalidate } from './revalidate.js';
import { Purchases, type PendingOffer } from './Purchases.js';
import { SocialPanel, type FriendEntry } from './SocialPanel.js';

type Group = { id: string; name: string; ownerId: string };
type Member = { id: string; name: string };
type Invite = { id: string; expiresAt: string; revokedAt: string | null; acceptedAt: string | null };
type DirectInvite = { id: string; inviteeId: string; inviteeName: string; expiresAt: string };
type InvitePreview = { state: 'loading' } | { state: 'valid'; groupName: string; ownerName: string; alreadyMember: boolean } | { state: 'unavailable' };
type Tab = 'groups' | 'discover' | 'people';

function IconGroups() {
  return <svg className="tab-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <rect x="3" y="4" width="14" height="12" rx="2.5" />
    <path d="M3 8.5h14M8.5 8.5V16" />
  </svg>;
}
function IconDiscover() {
  return <svg className="tab-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <circle cx="9" cy="9" r="5.5" />
    <path d="M13.2 13.2 17 17" strokeLinecap="round" />
  </svg>;
}
function IconPeople() {
  return <svg className="tab-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <circle cx="7.5" cy="7" r="2.7" />
    <path d="M2.8 15.6c.6-2.5 2.4-3.8 4.7-3.8s4.1 1.3 4.7 3.8" strokeLinecap="round" />
    <circle cx="13.8" cy="7.8" r="2" />
    <path d="M13.8 12.1c1.6 0 2.9.9 3.4 2.8" strokeLinecap="round" />
  </svg>;
}

export function Groups({ userId }: { userId: string }) {
  const [tab, setTab] = useState<Tab>('groups');
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupVisit, setGroupVisit] = useState(0);
  const [selected, setSelected] = useState<Group | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [directInvites, setDirectInvites] = useState<DirectInvite[]>([]);
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [peopleBadge, setPeopleBadge] = useState(0);
  const [inviteLink, setInviteLink] = useState('');
  const [token, setToken] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('invite') ?? '');
  const [preview, setPreview] = useState<InvitePreview | null>(() => (
    new URLSearchParams(window.location.hash.slice(1)).get('invite') ? { state: 'loading' } : null
  ));
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [createError, setCreateError] = useState('');
  const [busy, setBusy] = useState(false);
  const [targetGroupId, setTargetGroupId] = useState('');
  const [pendingOffer, setPendingOffer] = useState<PendingOffer | null>(null);
  const latest = useRef(createLatestOnly());
  const latestGroups = useRef(createLatestOnly());
  const latestPreview = useRef(createLatestOnly());
  const selectedId = useRef<string | null>(null);

  const listGroups = useCallback(async (): Promise<Group[]> => {
    let responseGroups: Group[] = [];
    const loaded = await latestGroups.current(async () => {
      const response = await fetch('/api/groups');
      if (!response.ok) throw new Error('Could not load your groups.');
      responseGroups = (await response.json()).groups as Group[];
      return responseGroups;
    });
    if (loaded) {
      setGroups(loaded);
      setTargetGroupId(current => loaded.some(group => group.id === current) ? current : (loaded[0]?.id ?? ''));
    }
    return responseGroups;
  }, []);

  const refreshBadge = useCallback(async () => {
    const [friendsRes, invitesRes] = await Promise.all([fetch('/api/friends'), fetch('/api/group-invites')]);
    if (!friendsRes.ok || !invitesRes.ok) return;
    const f = await friendsRes.json() as { friends: FriendEntry[]; incoming: unknown[] };
    const g = await invitesRes.json() as { invites: unknown[] };
    setFriends(f.friends);
    setPeopleBadge(f.incoming.length + g.invites.length);
  }, []);

  useEffect(() => {
    listGroups().catch(() => setLoadError('Could not load your groups.'));
    refreshBadge().catch(() => {});
  }, [listGroups, refreshBadge]);

  useEffect(() => {
    function readInvitation() {
      const next = new URLSearchParams(window.location.hash.slice(1)).get('invite') ?? '';
      setToken(next);
      if (next) setTab('groups');
    }
    window.addEventListener('hashchange', readInvitation);
    return () => window.removeEventListener('hashchange', readInvitation);
  }, []);

  useEffect(() => {
    if (!token) { setPreview(null); return; }
    let active = true;
    setPreview({ state: 'loading' });
    latestPreview.current(async () => {
      const response = await fetch('/api/invitations/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (!response.ok) return { state: 'unavailable' as const };
      const data = await response.json() as { groupName: string; ownerName: string; alreadyMember: boolean };
      return { state: 'valid' as const, ...data };
    }).then(result => {
      if (active && result) setPreview(result);
    }).catch(() => { if (active) setPreview({ state: 'unavailable' }); });
    return () => { active = false; };
  }, [token]);

  const select = useCallback(async (group: Group, clearMessages = true) => {
    const changed = selectedId.current !== group.id;
    selectedId.current = group.id;
    if (changed || clearMessages) setTargetGroupId(group.id);
    if (clearMessages) { setError(''); setNotice(''); }
    setSelected(group);
    if (changed) {
      setInviteLink(''); setMembers([]); setInvites([]); setDirectInvites([]);
    }
    try {
      const data = await latest.current(async () => {
        const response = await fetch(`/api/groups/${group.id}`);
        if (!response.ok) throw new Error();
        const loadedMembers = (await response.json()).members as Member[];
        let invitations: Invite[] = [];
        let pendingDirect: DirectInvite[] = [];
        let currentFriends: FriendEntry[] = [];
        if (group.ownerId === userId) {
          const [result, directRes, friendsRes] = await Promise.all([
            fetch(`/api/groups/${group.id}/invitations`),
            fetch(`/api/groups/${group.id}/direct-invites`),
            fetch('/api/friends'),
          ]);
          if (!result.ok) throw new Error();
          invitations = (await result.json()).invitations as Invite[];
          if (directRes.ok) pendingDirect = (await directRes.json()).invites as DirectInvite[];
          if (friendsRes.ok) currentFriends = (await friendsRes.json()).friends as FriendEntry[];
        }
        return { members: loadedMembers, invitations, pendingDirect, currentFriends };
      });
      if (data && selectedId.current === group.id) {
        setLoadError('');
        setMembers(data.members);
        setInvites(data.invitations);
        setDirectInvites(data.pendingDirect);
        if (group.ownerId === userId) setFriends(data.currentFriends);
      }
    } catch {
      if (selectedId.current === group.id) setLoadError('Could not load this group.');
    }
  }, [userId]);

  async function reloadGroups() {
    const id = selectedId.current;
    try {
      const loaded = await listGroups();
      if (busy || selectedId.current !== id) return;
      const current = loaded.find(group => group.id === id);
      if (current) await select(current, false);
      else if (!id) setLoadError('');
    } catch {
      setLoadError('Could not load your groups.');
    }
  }

  useRevalidate(tab === 'groups', reloadGroups, busy);
  useRevalidate(tab !== 'people', async () => { await refreshBadge().catch(() => {}); });

  function dismissInvite() {
    setToken('');
    setPreview(null);
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    const form = event.currentTarget;
    setCreateError('');
    try {
      const result = await fetch('/api/groups', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: new FormData(form).get('name') }) });
      if (!result.ok) throw new Error();
      const group = await result.json() as Group;
      form.reset();
      form.closest<HTMLElement>('[popover]')?.hidePopover();
      latestGroups.current.invalidate();
      setGroups(current => current.some(entry => entry.id === group.id) ? current : [...current, group]);
      await select(group);
      try { await listGroups(); }
      catch { setLoadError('Group created. Could not reload your groups.'); }
    } catch { setCreateError('Could not create the group. Please try again.'); }
    finally { setBusy(false); }
  }

  async function accept() {
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch('/api/invitations/accept', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
      if (!result.ok) {
        const body = await result.json().catch(() => null) as { code?: string } | null;
        if (body?.code === 'already_member') {
          setError('You are already a member of this group.');
          return;
        }
        throw new Error();
      }
      const joined = await result.json() as { groupId: string; groupName?: string };
      dismissInvite();
      const loaded = await listGroups();
      const target = loaded.find(group => group.id === joined.groupId);
      if (target) {
        setNotice(`Joined ${joined.groupName ?? target.name}.`);
        await select(target, false);
      } else {
        setNotice('Invitation accepted.');
      }
    } catch { setError('This invitation is unavailable, expired, or already used.'); }
    finally { setBusy(false); }
  }

  async function createInvite() {
    if (!selected) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch(`/api/groups/${selected.id}/invitations`, { method: 'POST' });
      if (!result.ok) throw new Error();
      const invitation = await result.json() as { link: string };
      if (selectedId.current === selected.id) {
        await select(selected, false);
        if (selectedId.current === selected.id) setInviteLink(invitation.link);
      }
    } catch { setError('Could not create the invitation.'); }
    finally { setBusy(false); }
  }

  async function revoke(id: string) {
    if (!selected) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch(`/api/groups/${selected.id}/invitations/${id}`, { method: 'DELETE' });
      if (!result.ok) throw new Error();
      if (selectedId.current === selected.id) await select(selected, false);
    } catch { setError('Could not revoke the invitation.'); }
    finally { setBusy(false); }
  }

  async function sendDirectInvite(friend: FriendEntry) {
    if (!selected) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch(`/api/groups/${selected.id}/direct-invites`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inviteeId: friend.userId }),
      });
      if (!result.ok) {
        const body = await result.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? 'Could not invite this friend.');
      }
      setNotice(`Sent an in-app invite to ${friend.name}.`);
      if (selectedId.current === selected.id) await select(selected, false);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not invite this friend.'); }
    finally { setBusy(false); }
  }

  async function cancelDirectInvite(inviteId: string) {
    if (!selected) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch(`/api/groups/${selected.id}/direct-invites/${inviteId}`, { method: 'DELETE' });
      if (!result.ok) throw new Error();
      if (selectedId.current === selected.id) await select(selected, false);
    } catch { setError('Could not cancel this invite.'); }
    finally { setBusy(false); }
  }

  function handleSendOffer(chosen: SelectedOfferDraft) {
    const staged: PendingOffer = { ...chosen, nonce: `${Date.now()}-${Math.random()}` };
    const target = groups.find(group => group.id === targetGroupId) ?? groups[0];
    setError('');
    if (!target) {
      setPendingOffer(staged);
      setNotice(`Saved "${chosen.preview.title}". Create or join a group below to send it for splitting.`);
      setTab('groups');
      return;
    }
    setPendingOffer(staged);
    setNotice(`Sent "${chosen.preview.title}" to ${target.name}. Review and save the proposal below.`);
    setTab('groups');
    if (selected?.id !== target.id || members.length === 0) void select(target, false);
  }

  const consumePendingOffer = useCallback((nonce: string) => {
    setPendingOffer(current => current?.nonce === nonce ? null : current);
  }, []);

  const handleJoinedFromSocial = useCallback(async (groupId: string, groupName: string) => {
    setTab('groups');
    setError('');
    setNotice(`Joined ${groupName}.`);
    const loaded = await listGroups();
    const target = loaded.find(group => group.id === groupId);
    if (target) await select(target, false);
  }, [listGroups, select]);

  const invitableFriends = friends.filter(friend =>
    !members.some(member => member.id === friend.userId) &&
    !directInvites.some(invite => invite.inviteeId === friend.userId),
  );

  const tabOrder: Tab[] = ['groups', 'discover', 'people'];
  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = tabOrder.indexOf(tab);
    if (event.key === 'ArrowRight') {
      const next = tabOrder[(index + 1) % tabOrder.length];
      setTab(next);
      document.getElementById(`tab-${next}`)?.focus();
    } else if (event.key === 'ArrowLeft') {
      const prev = tabOrder[(index - 1 + tabOrder.length) % tabOrder.length];
      setTab(prev);
      document.getElementById(`tab-${prev}`)?.focus();
    }
  }

  return <div className="tabs-shell">
    <nav className="app-tabs" role="tablist" aria-label="Workspace navigation" onKeyDown={handleTabKeyDown}>
      <button
        id="tab-groups"
        type="button"
        role="tab"
        aria-controls="panel-groups"
        aria-selected={tab === 'groups'}
        tabIndex={tab === 'groups' ? 0 : -1}
        className={tab === 'groups' ? 'tab-button tab-active' : 'tab-button'}
        onClick={() => setTab('groups')}
      >
        <IconGroups /><span>Groups</span>
      </button>
      <button
        id="tab-discover"
        type="button"
        role="tab"
        aria-controls="panel-discover"
        aria-selected={tab === 'discover'}
        tabIndex={tab === 'discover' ? 0 : -1}
        className={tab === 'discover' ? 'tab-button tab-active' : 'tab-button'}
        onClick={() => setTab('discover')}
      >
        <IconDiscover /><span>Discover</span>
      </button>
      <button
        id="tab-people"
        type="button"
        role="tab"
        aria-controls="panel-people"
        aria-selected={tab === 'people'}
        tabIndex={tab === 'people' ? 0 : -1}
        className={tab === 'people' ? 'tab-button tab-active' : 'tab-button'}
        onClick={() => { setTab('people'); refreshBadge().catch(() => {}); }}
      >
        <IconPeople /><span>People</span>
        {peopleBadge > 0 && <span className="tab-badge" aria-label={`${peopleBadge} pending`}>{peopleBadge}</span>}
      </button>
    </nav>

    <div id="panel-discover" role="tabpanel" aria-labelledby="tab-discover" hidden={tab !== 'discover'} className="tab-panel">
      <div className="tab-view space-y-5">
        <div>
          <p className="eyebrow">DISCOVER</p>
          <h2 className="editorial-heading">Find something to split</h2>
          <p className="prompt-muted mt-1">Search the catalog or paste a link, then send it to any group to negotiate the cut.</p>
        </div>
        <div className="prompt-card">
          <DiscoveryPanel
            heading="Find products"
            browseCatalog
            headingLevel={3}
            actionLabel="Send to group"
            groups={groups}
            selectedGroupId={targetGroupId}
            onSelectedGroupChange={setTargetGroupId}
            onSelectOffer={handleSendOffer}
          />
        </div>
      </div>
    </div>

    <div id="panel-people" role="tabpanel" aria-labelledby="tab-people" hidden={tab !== 'people'} className="tab-panel">
      <SocialPanel active={tab === 'people'} onJoinedGroup={handleJoinedFromSocial} onInviteCountChange={setPeopleBadge} />
    </div>

    <div id="panel-groups" role="tabpanel" aria-labelledby="tab-groups" hidden={tab !== 'groups'} className="tab-panel">
      <section className="tab-view space-y-5" aria-labelledby="groups-heading">
        {token && (
          <div className="prompt-card invite-card space-y-2">
            {preview?.state === 'loading' && <p>Checking invitation…</p>}
            {preview?.state === 'valid' && !preview.alreadyMember && (
              <>
                <p className="prompt-label">Group invitation</p>
                <p>You have an invitation to join <strong>{preview.groupName}</strong> (created by {preview.ownerName}).</p>
                <div className="row-actions">
                  <button className="ink-button-small" disabled={busy} onClick={accept}>Accept invitation</button>
                  <button className="text-button" type="button" disabled={busy} onClick={dismissInvite}>Dismiss</button>
                </div>
              </>
            )}
            {preview?.state === 'valid' && preview.alreadyMember && (
              <>
                <p>You are already a member of <strong>{preview.groupName}</strong> (created by {preview.ownerName}).</p>
                <button className="text-button" type="button" disabled={busy} onClick={dismissInvite}>Dismiss</button>
              </>
            )}
            {preview?.state === 'unavailable' && (
              <>
                <p>This invitation is unavailable, expired, or already used.</p>
                <button className="text-button" type="button" disabled={busy} onClick={dismissInvite}>Dismiss</button>
              </>
            )}
            {!preview && (
              <button className="ink-button-small" disabled={busy} onClick={accept}>Accept invitation</button>
            )}
          </div>
        )}

        {notice && <p className="status-banner" role="status">{notice}</p>}
        {error && <p className="error-text" role="alert">{error}</p>}

        {loadError && <p className="error-text" role="alert">{loadError} <button type="button" className="ghost-button" onClick={() => void reloadGroups()}>Try again</button></p>}

        <div className="groups-workspace">
          <aside className="groups-sidebar space-y-3" aria-labelledby="groups-heading">
            <div className="groups-sidebar-heading">
              <h2 id="groups-heading">Your groups</h2>
              <button
                type="button"
                className="group-create-trigger"
                aria-label="New group"
                aria-haspopup="dialog"
                popoverTarget="create-group-menu"
                onClick={() => setCreateError('')}
              >
                <span aria-hidden="true">+</span>
              </button>
            </div>
            {groups.length === 0 ? <p className="prompt-muted">No groups yet.</p> : (
              <ul className="group-list">
                {groups.map(group => (
                  <li key={group.id} className="group-list-item">
                    <button
                      className="group-list-button"
                      aria-current={selected?.id === group.id ? 'true' : undefined}
                      onClick={() => {
                      if (selectedId.current === group.id) setGroupVisit(visit => visit + 1);
                      void select(group);
                    }}
                    >
                      {group.name}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div
              id="create-group-menu"
              className="group-create-popover"
              popover="auto"
              role="dialog"
              aria-labelledby="create-group-heading"
              onToggle={event => {
                if (event.newState === 'open') event.currentTarget.querySelector('input')?.focus();
              }}
            >
              <h3 id="create-group-heading">Create a group</h3>
              <form className="group-create" onSubmit={create}>
                <label className="sr-only" htmlFor="group-name">Group name</label>
                <input id="group-name" name="name" placeholder="Group name" maxLength={80} required />
                <button className="ink-button" disabled={busy}>Create group</button>
                {createError && <p className="error-text" role="alert">{createError}</p>}
              </form>
            </div>
          </aside>

          {selected && <div className="group-detail space-y-5">
            <header className="group-overview space-y-3">
              <h3 className="group-title">{selected.name}</h3>
              <div>
                <p className="prompt-label">Members ({members.length})</p>
                <ul className="member-list">{members.map(member => (
                  <li key={member.id}>
                    <span className="member-avatar" aria-hidden="true">{Array.from(member.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                    <span>{member.name}</span>
                  </li>
                ))}</ul>
              </div>
            </header>

            {members.length > 0 && (
              <Purchases
                key={selected.id + ':' + groupVisit}
                groupId={selected.id}
                active={tab === 'groups'}
                members={members}
                userId={userId}
                pendingOffer={pendingOffer}
                onPendingOfferConsumed={consumePendingOffer}
              />
            )}

            {selected.ownerId === userId && (
              <details className="group-invitations">
                <summary>Invitations</summary>
                <div className="space-y-4">

                  {invitableFriends.length > 0 && (
                    <div className="space-y-2">
                      <p className="prompt-muted">Invite a friend directly in-app:</p>
                      <ul className="person-list">
                        {invitableFriends.map(friend => (
                          <li key={friend.id} className="person-row">
                            <div className="person-identity">
                              <span className="member-avatar" aria-hidden="true">{Array.from(friend.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                              <span className="person-name">{friend.name}</span>
                            </div>
                            <button type="button" className="ink-button-small" disabled={busy} onClick={() => sendDirectInvite(friend)}>Invite</button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {directInvites.length > 0 && (
                    <div className="space-y-2">
                      <p className="prompt-muted">Pending friend invites:</p>
                      <ul className="person-list">
                        {directInvites.map(invite => (
                          <li key={invite.id} className="person-row">
                            <span className="person-name">{invite.inviteeName} · Pending</span>
                            <button type="button" className="text-button" disabled={busy} onClick={() => cancelDirectInvite(invite.id)}>Cancel</button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="invite-link-block space-y-3">
                    <p className="prompt-muted">Share a one-time link (expires in 7 days) for someone without an account yet.</p>
                    <button className="ghost-button" disabled={busy} onClick={createInvite}>Create invitation link</button>
                    {inviteLink && (
                      <label className="block">
                        Share this link
                        <input className="mt-1 block w-full" readOnly value={inviteLink} onFocus={event => event.currentTarget.select()} />
                      </label>
                    )}
                    {invites.length > 0 && (
                      <ul className="invite-history">
                        {invites.map(invite => {
                          const expired = Date.parse(invite.expiresAt) <= Date.now();
                          const state = invite.acceptedAt ? 'Used' : invite.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Active';
                          return <li key={invite.id} className="invite-history-row">
                            <span>{state} · expires {new Date(invite.expiresAt).toLocaleString()}</span>
                            {state === 'Active' && <button className="text-button" disabled={busy} onClick={() => revoke(invite.id)}>Revoke</button>}
                          </li>;
                        })}
                      </ul>
                    )}
                  </div>
                </div>
              </details>
            )}
          </div>}
          {!selected && groups.length > 0 && <p className="prompt-muted">Choose a group to see its purchases.</p>}
        </div>
      </section>
    </div>
  </div>;
}
