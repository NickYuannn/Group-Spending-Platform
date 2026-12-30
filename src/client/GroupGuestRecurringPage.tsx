import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { RecurringInstanceView, RecurringTemplateView } from '../shared/recurring.js';
import { createLatestOnly } from './latest.js';
import { RecurringAgreement, RecurringInstanceCard } from './RecurringTemplates.js';

type GuestSession = { groupName: string; displayName: string; status: 'pending_approval' | 'active' };
type Invitation = { groupName: string; requiresCode: boolean; requiresApproval: boolean };
const root = '/api/group-guest';

async function guestRequest<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(root + path, {
    cache: 'no-store', referrerPolicy: 'no-referrer',
    ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const result = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(result.error ?? 'Could not load group guest access.');
  return result;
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

  useEffect(() => {
    let current = true;
    const load = async () => {
      if (token) {
        const preview = await guestRequest<Invitation>('/preview', { token });
        if (current) setInvitation(preview);
      } else {
        const guest = await guestRequest<GuestSession>('/session');
        const [tpl, inst] = guest.status === 'active'
          ? await Promise.all([
            guestRequest<{ templates: RecurringTemplateView[] }>('/recurring-templates'),
            guestRequest<{ instances: RecurringInstanceView[] }>('/recurring-instances'),
          ])
          : [{ templates: [] }, { instances: [] }];
        if (current) {
          setSession(guest);
          setTemplates(tpl.templates);
          setInstances(inst.instances);
        }
      }
    };
    void load().catch(cause => {
      if (current) setError(cause instanceof Error ? cause.message : 'Group guest request failed.');
    });
    return () => { current = false; };
  }, [token]);

  function join(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const displayName = String(fields.get('displayName') ?? '').trim();
    const code = String(fields.get('code') ?? '') || undefined;
    void act(async () => {
      await guestRequest<GuestSession>('/join', { token, displayName, code });
      onJoined();
    });
  }

  return <main className="welcome"><section className="auth-card">
    <h1>{invitation?.groupName ?? session?.groupName ?? 'Group guest access'}</h1>
    {invitation && token && <form className="cp-form" onSubmit={join}>
      {invitation.requiresApproval && <p>The organizer approves new group guests.</p>}
      <label>Display name<input name="displayName" maxLength={80} required /></label>
      {invitation.requiresCode && <label>Group joining code<input name="code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required /></label>}
      <button className="primary-button" disabled={busy}>Join as a group guest</button>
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
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void act(async () => {
        const guest = await guestRequest<GuestSession>('/session');
        setSession(guest);
        if (guest.status === 'active') await loadTemplates();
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
