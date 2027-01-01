import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { RecurringInstanceView, RecurringTemplateView } from '../shared/recurring.js';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../shared/groupInvites.js';
import { createLatestOnly } from './latest.js';
import { RecurringAgreement, RecurringInstanceCard } from './RecurringTemplates.js';
import { GuestActionControls } from './GuestActionControls.js';
import { parseDollarCents } from './DiscoveryPanel.js';

type GuestSession = {
  groupName: string;
  displayName: string;
  status: 'pending_approval' | 'active';
  groupLocator?: string;
  username?: string;
  linked?: boolean;
};
type RecoveryDetails = { groupLocator: string; username: string; recoveryKey: string };
type Invitation = { groupName: string; requiresCode: boolean; requiresApproval: boolean };
type ProposalItem = { id: string; item: string; status: string };
type DestinationAccount = { id: string; name: string; email: string };
const root = '/api/group-guest';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class GuestRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function guestRequest<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(root + path, {
    cache: 'no-store', referrerPolicy: 'no-referrer',
    ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const result = await response.json() as { error?: string };
    throw new GuestRequestError(result.error ?? 'Could not load group guest access.', response.status);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export function GroupGuestRecurringPage({ token, account, onJoined, onExit }: {
  token: string | null;
  account: DestinationAccount | null;
  onJoined: () => void;
  onExit: () => void;
}) {
  const linkedGroup = new URLSearchParams(window.location.search).get('linkedGroup');
  const query = linkedGroup ? '?linkedGroup=' + encodeURIComponent(linkedGroup) : '';
  const [session, setSession] = useState<GuestSession | null>(null);
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [templates, setTemplates] = useState<RecurringTemplateView[]>([]);
  const [instances, setInstances] = useState<RecurringInstanceView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(true);
  const [recovering, setRecovering] = useState(false);
  const [usingAccount, setUsingAccount] = useState(false);
  const [pendingAccountGroup, setPendingAccountGroup] = useState(() => {
    const value = new URLSearchParams(window.location.search).get('pendingAdmission');
    return value && UUID_PATTERN.test(value) ? value : null;
  });
  const [signedAccount, setSignedAccount] = useState<DestinationAccount | null | undefined>(undefined);
  const destination = signedAccount === undefined ? account : signedAccount;
  const [converting, setConverting] = useState(false);
  const [creatingAccount, setCreatingAccount] = useState(false);
  const [proposals, setProposals] = useState<ProposalItem[]>([]);
  const [selectedProposal, setSelectedProposal] = useState<string | null>(null);
  const [recoveryDetails, setRecoveryDetails] = useState<RecoveryDetails | null>(null);
  const latest = useRef(createLatestOnly());

  useEffect(() => {
    const req = latest.current;
    return () => req.invalidate();
  }, []);

  async function loadTemplates(includeProposals = !!session?.username) {
    const result = await latest.current(() => Promise.all([
      guestRequest<{ templates: RecurringTemplateView[] }>('/recurring-templates' + query),
      guestRequest<{ instances: RecurringInstanceView[] }>('/recurring-instances' + query),
      includeProposals ? guestRequest<{ proposals: ProposalItem[] }>('/proposals') : Promise.resolve({ proposals: [] }),
    ]));
    if (result) {
      setTemplates(result[0].templates);
      setInstances(result[1].instances);
      setProposals(result[2].proposals);
    }
  }

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Group guest request failed.'); }
    finally { setBusy(false); }
  }

  async function loadSession() {
    const result = await fetch(root + '/session' + query, { cache: 'no-store' });
    if (result.status === 401) return null;
    if (!result.ok) throw new Error('Could not check guest access.');
    return await result.json() as GuestSession;
  }

  useEffect(() => {
    let current = true;
    const load = async () => {
      if (token) {
        const preview = await guestRequest<Invitation>('/preview', { token });
        if (current) setInvitation(preview);
        return;
      }
      const guest = await loadSession();
      if (!current) return;
      setSession(guest);
      if (guest?.status === 'active') await loadTemplates(!!guest.username);
    };
    void load().catch(cause => {
      if (current) setError(cause instanceof Error ? cause.message : 'Group guest request failed.');
    }).finally(() => { if (current) setChecking(false); });
    return () => { current = false; };
  }, [token, query]);

  function join(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void act(async () => {
      const created = await guestRequest<RecoveryDetails>('/join', {
        token,
        displayName: fields.get('displayName'),
        code: fields.get('code') ?? undefined,
        username: fields.get('username'),
        password: fields.get('password'),
      });
      window.history.replaceState(null, '', '/group-guest');
      setRecoveryDetails(created);
    });
  }

  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const groupLocator = String(fields.get('groupLocator') ?? '').trim();
    const username = String(fields.get('username') ?? '').trim();
    const password = fields.get('password');
    void act(async () => {
      if (recovering) {
        const result = await guestRequest<{ recoveryKey: string }>('/recover', {
          groupLocator, username, password, recoveryKey: String(fields.get('recoveryKey') ?? '').trim(),
        });
        form.reset();
        setRecoveryDetails({ groupLocator, username, recoveryKey: result.recoveryKey });
        return;
      }
      await guestRequest('/sign-in', { groupLocator, username, password });
      form.reset();
      const guest = await loadSession();
      setSession(guest);
      if (guest?.status === 'active') await loadTemplates(!!guest.username);
    });
  }

  async function authenticateAccount(fields: FormData, create = false) {
    const response = await fetch(`/api/auth/${create ? 'sign-up' : 'sign-in'}/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: fields.get('email'), password: fields.get('accountPassword'),
        ...(create ? { name: fields.get('accountName') } : {}),
      }),
    });
    if (!response.ok) throw new Error('Could not sign in or create the account. Check your details and try again.');
    const sessionResponse = await fetch('/api/me', { cache: 'no-store' });
    if (!sessionResponse.ok) throw new Error('Could not confirm the signed-in account.');
    const current = await sessionResponse.json() as DestinationAccount;
    setSignedAccount(current);
    return current;
  }

  async function refreshAccount() {
    try {
      const sessionResponse = await fetch('/api/me', { cache: 'no-store' });
      if (sessionResponse.ok) setSignedAccount(await sessionResponse.json() as DestinationAccount);
      else if (sessionResponse.status === 401) setSignedAccount(null);
    } catch {
      // Keep the original conflict error visible if refreshing the session fails.
    }
  }

  function joinWithAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void act(async () => {
      const selectedAccount = destination ?? await authenticateAccount(fields);
      if (pendingAccountGroup) {
        const current = await guestRequest<{ status: string }>('/account-admission/' + encodeURIComponent(pendingAccountGroup));
        if (current.status === 'active') window.location.assign('/groups?joinedGroup=' + encodeURIComponent(pendingAccountGroup));
        return;
      }
      try {
        const admission = await guestRequest<{ status: 'active' | 'pending_approval'; groupLocator: string }>('/join', {
          token, useAccount: true, destinationAccountId: selectedAccount.id, code: fields.get('code') ?? undefined,
        });
        if (admission.status === 'active') window.location.assign('/groups?joinedGroup=' + encodeURIComponent(admission.groupLocator));
        else {
          window.history.replaceState(null, '', '/group-guest?pendingAdmission=' + encodeURIComponent(admission.groupLocator));
          setPendingAccountGroup(admission.groupLocator);
        }
      } catch (err) {
        if (err instanceof GuestRequestError && err.status === 409) await refreshAccount();
        throw err;
      }
    });
  }

  function convert(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void act(async () => {
      if (!destination) {
        await authenticateAccount(fields, creatingAccount);
        return;
      }
      try {
        await guestRequest('/convert', { confirm: fields.has('confirmConversion'), destinationAccountId: destination.id });
        window.location.assign('/account');
      } catch (err) {
        if (err instanceof GuestRequestError && err.status === 409) await refreshAccount();
        throw err;
      }
    });
  }

  function createProposal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void act(async () => {
      const estimate = fields.get('estimate');
      const draft = await guestRequest<{ id: string }>('/proposals', {
        item: fields.get('item'), requirements: fields.get('requirements'),
        budgetCents: parseDollarCents(fields.get('budget')),
        productUrl: fields.get('productUrl') || null,
        totalCents: estimate ? parseDollarCents(estimate) : null,
      });
      form.reset();
      await loadTemplates(true);
      setSelectedProposal(draft.id);
    });
  }

  return <main className="welcome"><section className="auth-card">
    <h1>{invitation?.groupName ?? session?.groupName ?? 'Group guest access'}</h1>
    {recoveryDetails && <div className="cp-form">
      <h2>Save your sign-in details</h2>
      <p>Save this group ID and recovery key in a safe place. The key appears once and lets you reset your password.</p>
      <label>Group ID<input readOnly value={recoveryDetails.groupLocator} /></label>
      <label>Guest username<input readOnly value={recoveryDetails.username} /></label>
      <label>Recovery key<input readOnly value={recoveryDetails.recoveryKey} /></label>
      <button type="button" className="primary-button" onClick={() => {
        setRecoveryDetails(null);
        setRecovering(false);
        if (token) onJoined();
      }}>Continue</button>
    </div>}
    {invitation && token && !recoveryDetails && !usingAccount && <form className="cp-form" onSubmit={join}>
      {invitation.requiresApproval && <p>The organizer approves new group guests.</p>}
      <label>Display name<input name="displayName" maxLength={80} required autoComplete="nickname" /></label>
      <label>Guest username<input name="username" minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_.\x2d]{2,31}" required autoComplete="username" autoCapitalize="none" /></label>
      <label>Password<input name="password" type="password" minLength={PASSWORD_MIN_LENGTH} maxLength={PASSWORD_MAX_LENGTH} required autoComplete="new-password" /></label>
      {invitation.requiresCode && <label>Group joining code<input name="code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required /></label>}
      <button className="primary-button" disabled={busy}>Join as a group guest</button>
      <button type="button" className="text-button" disabled={busy} onClick={() => { setUsingAccount(true); setError(''); }}>Use an existing account</button>
    </form>}
    {((invitation && token && usingAccount) || pendingAccountGroup) && <form className="cp-form" onSubmit={joinWithAccount}>
      {pendingAccountGroup && <p role="status">The organizer has yet to approve your group membership.</p>}
      {destination && !pendingAccountGroup && <p>Join as {destination.name} ({destination.email}).</p>}
      {!destination && <>
        <label>Email<input name="email" type="email" autoComplete="email" required /></label>
        <label>Password<input name="accountPassword" type="password" autoComplete="current-password" required /></label>
      </>}
      {invitation?.requiresCode && !pendingAccountGroup && <label>Group joining code<input name="code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required /></label>}
      <button className="primary-button" disabled={busy}>{pendingAccountGroup ? 'Check membership' : 'Join with your account'}</button>
      {!pendingAccountGroup && <button type="button" className="text-button" disabled={busy} onClick={() => { setUsingAccount(false); setError(''); }}>Join as a guest instead</button>}
    </form>}
    {!token && !linkedGroup && !pendingAccountGroup && !session && !checking && !recoveryDetails && <form className="cp-form" onSubmit={signIn}>
      <h2>{recovering ? 'Reset guest password' : 'Guest sign-in'}</h2>
      <label>Group ID<input name="groupLocator" required autoCapitalize="none" maxLength={36} /></label>
      <label>Guest username<input name="username" required autoComplete="username" autoCapitalize="none" maxLength={32} /></label>
      {recovering && <label>Recovery key<input name="recoveryKey" type="password" required maxLength={43} autoComplete="off" /></label>}
      <label>{recovering ? 'New password' : 'Password'}<input key={String(recovering)} name="password" type="password" minLength={recovering ? PASSWORD_MIN_LENGTH : undefined} maxLength={PASSWORD_MAX_LENGTH} required autoComplete={recovering ? 'new-password' : 'current-password'} /></label>
      <button className="primary-button" disabled={busy}>{recovering ? 'Reset password' : 'Sign in as guest'}</button>
      <button type="button" className="text-button" disabled={busy} onClick={() => {
        setRecovering(!recovering);
        setError('');
      }}>{recovering ? 'Back to guest sign-in' : 'Use a recovery key'}</button>
      {recovering && <p>If you lost your password and recovery key, ask the organizer for a new admission. It creates a separate guest identity.</p>}
    </form>}
    {session?.status === 'pending_approval' && <p role="status">The organizer has yet to approve your group membership.</p>}
    {session?.status === 'active' && <>
      <p className="prompt-muted">Review the agreements that include you. Accepting terms creates permission to generate a future expense.</p>
      {templates.length === 0 && <p>No recurring agreements assigned to you.</p>}
      {templates.map(template => <RecurringAgreement key={template.id} template={template} busy={busy}
        onDecision={decision => void act(async () => {
          await guestRequest('/recurring-templates/' + template.id + '/decision' + query, { decision, expectedVersion: template.version });
          await loadTemplates();
        })} />)}
      {instances.map(instance => <RecurringInstanceCard key={instance.id} instance={instance} busy={busy}
        onDecision={decision => void act(async () => {
          await guestRequest('/recurring-instances/' + instance.id + '/decision' + query, { decision });
          await loadTemplates();
        })} />)}
    </>}
    {session && <div className="cp-actions">
      {session.groupLocator && <label>Group ID<input readOnly value={session.groupLocator} /></label>}
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void act(async () => {
        const guest = await loadSession();
        setSession(guest);
        if (guest?.status === 'active') await loadTemplates(!!guest.username);
        else {
          setTemplates([]);
          setInstances([]);
          setProposals([]);
        }
      })}>Refresh guest access</button>
      {!session.linked && <button type="button" className="ghost-button" disabled={busy} onClick={() => void act(async () => {
        await guestRequest('/logout', {});
        onExit();
      })}>Sign out as group guest</button>}
    </div>}
    {session?.status === 'active' && session.username && <>
      <h2>Proposals</h2>
      <div className="cp-actions">
        {proposals.map(proposal => <button key={proposal.id} type="button" className="ghost-button"
          aria-pressed={selectedProposal === proposal.id} onClick={() => setSelectedProposal(proposal.id)}>{proposal.item}</button>)}
      </div>
      {selectedProposal && <GuestActionControls key={selectedProposal} groupProposalId={selectedProposal}
        onSessionLost={() => { setSelectedProposal(null); setError('Proposal access ended. Refresh guest access.'); }} />}
      <details>
        <summary>Draft a proposal</summary>
        <form className="cp-form" onSubmit={createProposal}>
          <label>Item<input name="item" maxLength={200} required /></label>
          <label>Budget ($)<input name="budget" inputMode="decimal" required /></label>
          <label>Estimated total ($)<input name="estimate" inputMode="decimal" /></label>
          <label>Product link<input name="productUrl" type="url" maxLength={2048} /></label>
          <label>Requirements<textarea name="requirements" maxLength={4000} /></label>
          <p>The organizer can review this draft and set up the split.</p>
          <button className="primary-button" disabled={busy}>Save proposal draft</button>
        </form>
      </details>
      {!converting && <button type="button" className="text-button" disabled={busy} onClick={() => setConverting(true)}>Link to a regular account</button>}
      {converting && <form className="cp-form" onSubmit={convert}>
        {!destination && <>
          {creatingAccount && <label>Name<input name="accountName" autoComplete="name" required /></label>}
          <label>Email<input name="email" type="email" autoComplete="email" required /></label>
          <label>Account password<input name="accountPassword" type="password" autoComplete={creatingAccount ? 'new-password' : 'current-password'}
            minLength={creatingAccount ? PASSWORD_MIN_LENGTH : undefined} required /></label>
          <button type="button" className="text-button" disabled={busy} onClick={() => setCreatingAccount(!creatingAccount)}>
            {creatingAccount ? 'Use an existing account' : 'Create a regular account'}
          </button>
        </>}
        {destination && <>
          <p>Link your guest history to {destination.name} ({destination.email}).</p>
          <label><input key={destination.id} name="confirmConversion" type="checkbox" required /> Move my guest history to this account and end guest sign-in.</label>
        </>}
        <button className="primary-button" disabled={busy}>{destination ? 'Link guest history' : 'Continue'}</button>
      </form>}
    </>}
    {error && <p className="error-text" role="alert">{error}</p>}
    <button type="button" className="text-button" disabled={busy} onClick={onExit}>Back to home</button>
  </section></main>;
}
