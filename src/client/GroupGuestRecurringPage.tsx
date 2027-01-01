import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { RecurringInstanceView, RecurringTemplateView } from '../shared/recurring.js';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../shared/groupInvites.js';
import { createLatestOnly } from './latest.js';
import { RecurringAgreement, RecurringInstanceCard } from './RecurringTemplates.js';

type GuestSession = {
  groupName: string;
  displayName: string;
  status: 'pending_approval' | 'active';
  groupLocator?: string;
  username?: string;
};
type RecoveryDetails = { groupLocator: string; username: string; recoveryKey: string };
type Invitation = { groupName: string; requiresCode: boolean; requiresApproval: boolean };
const root = '/api/group-guest';

async function guestRequest<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(root + path, {
    cache: 'no-store', referrerPolicy: 'no-referrer',
    ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const result = await response.json() as { error?: string };
    throw new Error(result.error ?? 'Could not load group guest access.');
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export function GroupGuestRecurringPage({ token, onJoined, onExit }: {
  token: string | null;
  onJoined: () => void;
  onExit: () => void;
}) {
  const [session, setSession] = useState<GuestSession | null>(null);
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [templates, setTemplates] = useState<RecurringTemplateView[]>([]);
  const [instances, setInstances] = useState<RecurringInstanceView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(true);
  const [recovering, setRecovering] = useState(false);
  const [recoveryDetails, setRecoveryDetails] = useState<RecoveryDetails | null>(null);
  const latest = useRef(createLatestOnly());

  useEffect(() => {
    const req = latest.current;
    return () => req.invalidate();
  }, []);

  async function loadTemplates() {
    const result = await latest.current(() => Promise.all([
      guestRequest<{ templates: RecurringTemplateView[] }>('/recurring-templates'),
      guestRequest<{ instances: RecurringInstanceView[] }>('/recurring-instances'),
    ]));
    if (result) {
      setTemplates(result[0].templates);
      setInstances(result[1].instances);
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
    const result = await fetch(root + '/session', { cache: 'no-store' });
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
      if (guest?.status === 'active') await loadTemplates();
    };
    void load().catch(cause => {
      if (current) setError(cause instanceof Error ? cause.message : 'Group guest request failed.');
    }).finally(() => { if (current) setChecking(false); });
    return () => { current = false; };
  }, [token]);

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
      if (guest?.status === 'active') await loadTemplates();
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
    {invitation && token && !recoveryDetails && <form className="cp-form" onSubmit={join}>
      {invitation.requiresApproval && <p>The organizer approves new group guests.</p>}
      <label>Display name<input name="displayName" maxLength={80} required autoComplete="nickname" /></label>
      <label>Guest username<input name="username" minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_.\x2d]{2,31}" required autoComplete="username" autoCapitalize="none" /></label>
      <label>Password<input name="password" type="password" minLength={PASSWORD_MIN_LENGTH} maxLength={PASSWORD_MAX_LENGTH} required autoComplete="new-password" /></label>
      {invitation.requiresCode && <label>Group joining code<input name="code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required /></label>}
      <button className="primary-button" disabled={busy}>Join as a group guest</button>
    </form>}
    {!token && !session && !checking && !recoveryDetails && <form className="cp-form" onSubmit={signIn}>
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
          await guestRequest('/recurring-templates/' + template.id + '/decision', { decision, expectedVersion: template.version });
          await loadTemplates();
        })} />)}
      {instances.map(instance => <RecurringInstanceCard key={instance.id} instance={instance} busy={busy}
        onDecision={decision => void act(async () => {
          await guestRequest('/recurring-instances/' + instance.id + '/decision', { decision });
          await loadTemplates();
        })} />)}
    </>}
    {session && <div className="cp-actions">
      {session.groupLocator && <label>Group ID<input readOnly value={session.groupLocator} /></label>}
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void act(async () => {
        const guest = await loadSession();
        setSession(guest);
        if (guest?.status === 'active') await loadTemplates();
        else {
          setTemplates([]);
          setInstances([]);
        }
      })}>Refresh guest access</button>
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void act(async () => {
        await guestRequest('/logout', {});
        onExit();
      })}>Sign out as group guest</button>
    </div>}
    {error && <p className="error-text" role="alert">{error}</p>}
    <button type="button" className="text-button" disabled={busy} onClick={onExit}>Back to home</button>
  </section></main>;
}
