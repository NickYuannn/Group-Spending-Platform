import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { GroupGuestStatus, PrivateGroupInviteMode } from '../shared/groupInvites.js';
import { createLatestOnly } from './latest.js';

type Invite = {
  id: string;
  useCount: number;
  maxUses: number | null;
  expiresAt: string;
  expired: boolean;
  revokedAt: string | null;
};
type Member = { id: string; displayName: string; status: GroupGuestStatus };
type SharedInvite = { id: string; link: string; joinCode?: string };

export function GroupGuestAccessPanel({ groupId, archived }: { groupId: string; archived: boolean }) {
  const root = `/api/groups/${groupId}`;
  const [invites, setInvites] = useState<Invite[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [accountRequests, setAccountRequests] = useState<Array<{ id: string; displayName: string }>>([]);
  const [shared, setShared] = useState<SharedInvite | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef(createLatestOnly());

  useEffect(() => {
    const request = latest.current;
    return () => request.invalidate();
  }, []);

  async function load() {
    const data = await latest.current(async () => {
      const [inviteResponse, memberResponse] = await Promise.all([
        fetch(root + '/private-invites'),
        fetch(root + '/guest-members'),
      ]);
      if (!inviteResponse.ok || !memberResponse.ok) throw new Error('Could not load private guest access.');
      const admissions = await memberResponse.json() as { guestMembers: Member[]; accountRequests: Array<{ id: string; displayName: string }> };
      return {
        invites: (await inviteResponse.json() as { invites: Invite[] }).invites,
        members: admissions.guestMembers,
        accountRequests: admissions.accountRequests,
      };
    });
    if (data) {
      setInvites(data.invites);
      setMembers(data.members);
      setAccountRequests(data.accountRequests);
      setLoaded(true);
    }
  }

  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Guest access could not be updated.'); }
    finally { setBusy(false); }
  }

  function createInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const code = fields.has('requireCode');
    const approval = fields.has('requireApproval');
    const mode: PrivateGroupInviteMode = code
      ? (approval ? 'code_and_approval' : 'code_required')
      : (approval ? 'approval_required' : 'link_only');
    const useLimit = fields.get('useLimit');
    void act(async () => {
      const response = await fetch(root + '/private-invites', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode, maxUses: useLimit ? Number(useLimit) : null }),
      });
      if (!response.ok) throw new Error('Could not create a private guest link.');
      setShared(await response.json() as SharedInvite);
      await load();
    });
  }

  function change(path: string, method: 'POST' | 'DELETE', message: string, revokedId?: string) {
    void act(async () => {
      const response = await fetch(root + path, { method });
      if (!response.ok) throw new Error(message);
      if (revokedId) setShared(previous => previous?.id === revokedId ? null : previous);
      await load();
    });
  }

  const openInvites = invites.filter(invite => !invite.revokedAt && !invite.expired
    && (invite.maxUses === null || invite.useCount < invite.maxUses));
  return <details onToggle={event => {
    if (event.currentTarget.open && !loaded && !busy) void act(load);
  }}>
    <summary>Private guest access</summary>
    {error && <p className="error-text" role="alert">{error}</p>}
    <button type="button" className="text-button" disabled={busy} onClick={() => void act(load)}>Refresh guest access</button>
    {!archived && <form className="cp-form" onSubmit={createInvite}>
      <label><input name="requireCode" type="checkbox" /> Require a joining code</label>
      <label><input name="requireApproval" type="checkbox" /> Approve each guest</label>
      <label>Maximum joins (optional)<input name="useLimit" type="number" min={1} max={10_000} step={1} /></label>
      <button className="primary-button" disabled={busy}>Create private guest link</button>
    </form>}
    {shared && <div className="cp-form">
      <label>Private guest link<input readOnly value={shared.link} /></label>
      {shared.joinCode && <label>Joining code<input readOnly value={shared.joinCode} /></label>}
      <p>Copy these details now and share them only with the people you want to invite.</p>
      <button type="button" className="text-button" onClick={() => setShared(null)}>Hide link details</button>
    </div>}
    {openInvites.length > 0 && <ul>
      {openInvites.map(invite => <li key={invite.id}>
        {invite.useCount} {invite.useCount === 1 ? 'join' : 'joins'}{invite.maxUses === null ? '' : ` of ${invite.maxUses}`}
        {' · Expires '}
        <time dateTime={invite.expiresAt}>{new Date(invite.expiresAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</time>
        {' '}
        <button type="button" className="text-button" disabled={busy} onClick={() => {
          if (window.confirm('Revoke this link for future joins? Admitted guests can still sign in.')) {
            change('/private-invites/' + invite.id, 'DELETE', 'Could not revoke this link.', invite.id);
          }
        }}>Revoke link</button>
      </li>)}
    </ul>}
    {accountRequests.length > 0 && <ul>
      {accountRequests.map(request => <li key={request.id}>
        {request.displayName} · Account awaiting approval
        {!archived && <button type="button" className="text-button" disabled={busy} onClick={() =>
          change('/guest-members/account-requests/' + request.id + '/approve', 'POST', 'Could not approve this account.')}>Approve</button>}
        <button type="button" className="text-button" disabled={busy} onClick={() =>
          change('/guest-members/account-requests/' + request.id + '/reject', 'POST', 'Could not reject this account.')}>Reject</button>
      </li>)}
    </ul>}
    {members.length > 0 && <ul>
      {members.map(member => <li key={member.id}>
        {member.displayName} · {member.status === 'pending_approval' ? 'Awaiting approval' : member.status}
        {member.status === 'pending_approval' && <>
          {!archived && <button type="button" className="text-button" disabled={busy} onClick={() =>
            change('/guest-members/' + member.id + '/approve', 'POST', 'Could not approve this guest.')}>Approve</button>}
          <button type="button" className="text-button" disabled={busy} onClick={() =>
            change('/guest-members/' + member.id + '/reject', 'POST', 'Could not reject this guest.')}>Reject</button>
        </>}
        {member.status === 'active' && <button type="button" className="text-button" disabled={busy} onClick={() => {
          if (window.confirm(`Remove ${member.displayName} from the group? Their prior obligations will be kept.`)) {
            change('/guest-members/' + member.id, 'DELETE', 'Could not remove this guest.');
          }
        }}>Remove guest</button>}
      </li>)}
    </ul>}
  </details>;
}
