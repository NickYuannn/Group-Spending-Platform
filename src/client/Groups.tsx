import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { DiscoveryPanel, type SelectedOfferDraft } from './DiscoveryPanel.js';
import { createLatestOnly } from './latest.js';
import { Purchases, type PendingOffer } from './Purchases.js';

type Group = { id: string; name: string; ownerId: string };
type Member = { id: string; name: string };
type Invite = { id: string; expiresAt: string; revokedAt: string | null; acceptedAt: string | null };
type InvitePreview = { state: 'loading' } | { state: 'valid'; groupName: string; ownerName: string; alreadyMember: boolean } | { state: 'unavailable' };

export function Groups({ userId }: { userId: string }) {
  const [groups, setGroups] = useState<Group[]>([]);
  const [selected, setSelected] = useState<Group | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [inviteLink, setInviteLink] = useState('');
  const [token, setToken] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('invite') ?? '');
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [targetGroupId, setTargetGroupId] = useState('');
  const [pendingOffer, setPendingOffer] = useState<PendingOffer | null>(null);
  const latest = useRef(createLatestOnly());
  const latestPreview = useRef(createLatestOnly());
  const selectedId = useRef<string | null>(null);

  const listGroups = useCallback(async (): Promise<Group[]> => {
    const response = await fetch('/api/groups');
    if (!response.ok) throw new Error('Could not load your groups.');
    const loaded = (await response.json()).groups as Group[];
    setGroups(loaded);
    setTargetGroupId(current => loaded.some(group => group.id === current) ? current : (loaded[0]?.id ?? ''));
    return loaded;
  }, []);

  useEffect(() => { listGroups().catch(() => setError('Could not load your groups.')); }, [listGroups]);
  useEffect(() => {
    function readInvitation() { setToken(new URLSearchParams(window.location.hash.slice(1)).get('invite') ?? ''); }
    window.addEventListener('hashchange', readInvitation);
    return () => window.removeEventListener('hashchange', readInvitation);
  }, []);

  useEffect(() => {
    if (!token) { setPreview(null); return; }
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
      if (result) setPreview(result);
    }).catch(() => setPreview({ state: 'unavailable' }));
  }, [token]);

  const select = useCallback(async (group: Group, clearMessages = true) => {
    selectedId.current = group.id;
    setTargetGroupId(group.id);
    if (clearMessages) { setError(''); setNotice(''); }
    setInviteLink(''); setSelected(group); setMembers([]); setInvites([]);
    try {
      const data = await latest.current(async () => {
        const response = await fetch(`/api/groups/${group.id}`);
        if (!response.ok) throw new Error();
        const loadedMembers = (await response.json()).members as Member[];
        let invitations: Invite[] = [];
        if (group.ownerId === userId) {
          const result = await fetch(`/api/groups/${group.id}/invitations`);
          if (!result.ok) throw new Error();
          invitations = (await result.json()).invitations as Invite[];
        }
        return { members: loadedMembers, invitations };
      });
      if (data) { setMembers(data.members); setInvites(data.invitations); }
    } catch { setMembers([]); setInvites([]); setError('Could not load this group.'); }
  }, [userId]);

  async function refreshSelected() {
    if (!selected) return;
    setBusy(true); setError('');
    try {
      const loaded = await listGroups();
      const current = loaded.find(group => group.id === selected.id) ?? selected;
      await select(current, false);
    } catch { setError('Could not refresh this group.'); }
    finally { setBusy(false); }
  }

  function dismissInvite() {
    setToken('');
    setPreview(null);
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    const form = event.currentTarget;
    try {
      const result = await fetch('/api/groups', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: new FormData(form).get('name') }) });
      if (!result.ok) throw new Error();
      const group = await result.json() as Group;
      form.reset(); await listGroups(); await select(group);
    } catch { setError('Could not create the group. Please try again.'); }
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

  function handleSendOffer(chosen: SelectedOfferDraft) {
    const staged: PendingOffer = { ...chosen, nonce: `${Date.now()}-${Math.random()}` };
    const target = groups.find(group => group.id === targetGroupId) ?? groups[0];
    setError('');
    if (!target) {
      setPendingOffer(staged);
      setNotice(`Saved "${chosen.preview.title}". Create or join a group below to send it for bargaining and splitting.`);
      return;
    }
    setPendingOffer(staged);
    setNotice(`Sent "${chosen.preview.title}" to ${target.name}. Review and save the proposal below.`);
    if (selected?.id !== target.id || members.length === 0) void select(target, false);
  }

  const consumePendingOffer = useCallback((nonce: string) => {
    setPendingOffer(current => current?.nonce === nonce ? null : current);
  }, []);

  return <section className="mt-10 space-y-6" aria-labelledby="groups-heading">
    <div className="discovery-section">
      <DiscoveryPanel
        heading="Discover products"
        actionLabel="Send to group"
        groups={groups}
        selectedGroupId={targetGroupId}
        onSelectedGroupChange={setTargetGroupId}
        onSelectOffer={handleSendOffer}
      />
    </div>

    <h2 id="groups-heading" className="text-2xl font-semibold">Your groups</h2>
    {token && (
      <div className="invite-banner rounded border p-4 space-y-2">
        {preview?.state === 'loading' && <p>Checking invitation…</p>}
        {preview?.state === 'valid' && !preview.alreadyMember && (
          <>
            <p>You have an invitation to join <strong>{preview.groupName}</strong> (created by {preview.ownerName}).</p>
            <div className="flex flex-wrap gap-4">
              <button className="underline" disabled={busy} onClick={accept}>Accept invitation</button>
              <button className="underline" type="button" disabled={busy} onClick={dismissInvite}>Dismiss</button>
            </div>
          </>
        )}
        {preview?.state === 'valid' && preview.alreadyMember && (
          <>
            <p>You are already a member of <strong>{preview.groupName}</strong> (created by {preview.ownerName}).</p>
            <button className="underline" type="button" disabled={busy} onClick={dismissInvite}>Dismiss</button>
          </>
        )}
        {preview?.state === 'unavailable' && (
          <>
            <p>This invitation is unavailable, expired, or already used.</p>
            <button className="underline" type="button" disabled={busy} onClick={dismissInvite}>Dismiss</button>
          </>
        )}
        {!preview && (
          <button className="underline" disabled={busy} onClick={accept}>Accept invitation</button>
        )}
      </div>
    )}

    {notice && <p className="status-note" role="status">{notice}</p>}

    <form className="group-create-form flex flex-wrap gap-2" onSubmit={create}><label className="sr-only" htmlFor="group-name">Group name</label><input id="group-name" className="min-w-0 flex-1 rounded border p-2" name="name" placeholder="Group name" maxLength={80} required /><button className="rounded bg-slate-900 px-4 py-2 text-white disabled:opacity-50" disabled={busy}>Create group</button></form>
    {groups.length === 0 ? <p>No groups yet.</p> : <ul className="space-y-2">{groups.map(group => (
      <li key={group.id} className="group-list-item">
        <button className="group-list-button underline" aria-current={selected?.id === group.id ? 'true' : undefined} onClick={() => select(group)}>
          {group.name}
        </button>
        <span className="group-role-badge">{group.ownerId === userId ? 'Owner' : 'Member'}</span>
      </li>
    ))}</ul>}

    {selected && <div className="group-detail space-y-4 rounded border p-4">
      <div className="group-detail-header">
        <h3 className="text-lg font-semibold">{selected.name}</h3>
        <button className="underline" type="button" disabled={busy} onClick={refreshSelected}>Refresh group</button>
      </div>
      <div><h4 className="font-medium">Members ({members.length})</h4><ul className="member-list">{members.map(member => <li key={member.id}><span className="member-avatar" aria-hidden="true">{Array.from(member.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span><span>{member.name}</span></li>)}</ul></div>
      {members.length > 0 && <Purchases key={selected.id} groupId={selected.id} members={members} userId={userId} pendingOffer={pendingOffer} onPendingOfferConsumed={consumePendingOffer} />}
      {selected.ownerId === userId && <div className="section-divider space-y-3 pt-4"><h4 className="font-medium">Invitations</h4><p>Each link can be used once and expires after seven days.</p><button className="underline" disabled={busy} onClick={createInvite}>Create invitation link</button>
        {inviteLink && <label className="block">Share this link<input className="mt-1 block w-full rounded border p-2" readOnly value={inviteLink} onFocus={event => event.currentTarget.select()} /></label>}
        <ul className="space-y-2">{invites.map(invite => { const expired = Date.parse(invite.expiresAt) <= Date.now(); const state = invite.acceptedAt ? 'Used' : invite.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Active'; return <li key={invite.id}>{state} · expires {new Date(invite.expiresAt).toLocaleString()} {state === 'Active' && <button className="ml-2 underline" disabled={busy} onClick={() => revoke(invite.id)}>Revoke</button>}</li>; })}</ul>
      </div>}
    </div>}
    {error && <p className="text-red-700" role="alert">{error}</p>}
  </section>;
}
