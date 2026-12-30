import { useEffect, useRef, useState, type FormEvent } from 'react';
import { PAYOUT_METHOD_LABELS, formatPayoutHandle, type UserPayoutMethodView } from '../shared/payout.js';
import { recurringLocalDate, type RecurringTemplateView, type RecurringTerms } from '../shared/recurring.js';
import { formatDollars, parseDollarCents } from './DiscoveryPanel.js';
import { createLatestOnly } from './latest.js';

type Member = { id: string; name: string };
type GuestMember = { id: string; displayName: string; status: string };
type Candidate = { key: string; name: string };

const stateLabels: Record<RecurringTemplateView['state'], string> = {
  pending: 'Awaiting consent',
  active: 'Active',
  paused: 'Paused',
  ended: 'Ended',
};

const usd = (cents: number) => '$' + formatDollars(cents);

async function request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? 'Could not update recurring expenses.');
  return data;
}

export function RecurringAgreement({
  template, busy, onDecision,
}: {
  template: RecurringTemplateView;
  busy: boolean;
  onDecision: (action: 'accept' | 'decline' | 'withdraw') => void;
}) {
  const terms = template.terms;
  const method = template.payoutMethod;
  return (
    <div className="cp-form">
      <h5 className="discovery-heading">{terms.title}</h5>
      <p>{stateLabels[template.state]} · Version {template.version}</p>
      <p>Monthly on day {terms.dayOfMonth} ({terms.timeZone}). Starts {terms.startsOn}{terms.endsOn && `, ends ${terms.endsOn}`}.</p>
      <p>{terms.amount.kind === 'fixed'
        ? `Fixed total ${usd(terms.amount.cents)}`
        : terms.amount.capCents === null ? 'Variable total · Every amount needs monthly approval'
          : `Variable total · Preapproved cap ${usd(terms.amount.capCents)}`}</p>
      <p>{terms.allocation.mode === 'equal' ? 'Equal shares' : 'Custom fixed shares'}</p>
      {terms.notes && <p className="prompt-muted">{terms.notes}</p>}
      <p>{method ? `Payout destination ${PAYOUT_METHOD_LABELS[method.method]} ${formatPayoutHandle(method.method, method.handle)}`
        : 'The payer arranges reimbursement privately.'}</p>
      <ul className="cp-list" aria-label="Recurring expense participants">
        {template.participants.map(person => <li className="cp-list-item" key={person.key}>
          <span>{person.name}{person.key === terms.payerKey ? ' (payer)' : ''}</span>
          <span>{person.maximumShareCents === null ? 'Monthly approval' : `Up to ${usd(person.maximumShareCents)}`}
            {' · '}{person.decision === 'accept' ? 'Accepted' : person.decision === 'decline' ? 'Declined'
              : person.decision === 'withdraw' ? 'Withdrawn' : 'Awaiting decision'}</span>
        </li>)}
      </ul>
      {template.needsRevision && <p className="prompt-muted">Revise the agreement and collect fresh consent before generating future expenses.</p>}
      {template.canDecide && <div className="cp-actions">
        <button className="ink-button-small" type="button" disabled={busy} onClick={() => onDecision('accept')}>Accept recurring terms</button>
        <button className="ghost-button" type="button" disabled={busy} onClick={() => onDecision('decline')}>Decline</button>
        <button className="ghost-button" type="button" disabled={busy} onClick={() => onDecision('withdraw')}>Withdraw future consent</button>
      </div>}
    </div>
  );
}

function RecurringForm({
  previous, candidates, userId, payoutMethods, busy, onSave, onCancel,
}: {
  previous?: RecurringTemplateView;
  candidates: Candidate[];
  userId: string;
  payoutMethods: UserPayoutMethodView[];
  busy: boolean;
  onSave: (terms: RecurringTerms) => void;
  onCancel: () => void;
}) {
  const existing = previous?.terms;
  const accountKey = 'u:' + userId;
  const [amountKind, setAmountKind] = useState(existing?.amount.kind ?? 'fixed');
  const [split, setSplit] = useState(existing?.allocation.mode ?? 'equal');
  const [payerKey, setPayerKey] = useState(existing?.payerKey ?? accountKey);
  const [error, setError] = useState('');
  const timeZone = existing?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const customShares = new Map(existing?.allocation.mode === 'custom'
    ? existing.allocation.shares.map(share => [share.userId, share.amountCents]) : []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    const participantKeys = fields.getAll('participant').map(String);
    let cents: number | null;
    let shares: { userId: string; amountCents: number }[] = [];
    const custom = amountKind === 'fixed' && split === 'custom';
    try {
      cents = parseDollarCents(text('amount'), amountKind === 'variable');
      if (custom) shares = participantKeys.map(userId => ({ userId, amountCents: parseDollarCents(text('share-' + userId)) ?? 0 }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Enter valid dollar amounts.');
      return;
    }
    if (amountKind === 'fixed' && (cents === null || cents <= 0)) {
      setError('Enter a positive fixed amount in dollars.');
      return;
    }
    if (amountKind === 'variable' && text('amount') && (cents === null || cents <= 0)) {
      setError('Enter a positive cap or leave it blank for monthly approval.');
      return;
    }
    setError('');
    onSave({
      title: text('title'),
      notes: text('notes') || undefined,
      dayOfMonth: Number(text('dayOfMonth')),
      startsOn: text('startsOn'),
      endsOn: text('endsOn') || null,
      timeZone: text('timeZone'),
      payerKey,
      participantKeys,
      amount: amountKind === 'fixed' ? { kind: 'fixed', cents: cents ?? 0 } : { kind: 'variable', capCents: cents },
      allocation: custom ? { mode: 'custom', shares } : { mode: 'equal' },
      payoutMethodId: payerKey === accountKey ? text('payoutMethodId') || null : null,
    });
  }

  return <form className="cp-form" aria-label={previous ? 'Revise recurring terms' : 'Create recurring template'} onSubmit={submit}>
    <label>Expense name<input name="title" maxLength={160} defaultValue={existing?.title} required /></label>
    <label>Monthly day<input name="dayOfMonth" type="number" min={1} max={28} defaultValue={existing?.dayOfMonth ?? 1} required /></label>
    <label>Group time zone<input name="timeZone" defaultValue={timeZone} required /></label>
    <label>Start date<input name="startsOn" type="date" defaultValue={existing?.startsOn ?? recurringLocalDate(new Date(), timeZone)} required /></label>
    <label>End date (optional)<input name="endsOn" type="date" defaultValue={existing?.endsOn ?? undefined} /></label>
    <label>Amount type<select value={amountKind} onChange={event => setAmountKind(event.target.value === 'variable' ? 'variable' : 'fixed')}>
      <option value="fixed">Fixed</option><option value="variable">Variable</option>
    </select></label>
    <label>{amountKind === 'fixed' ? 'Fixed amount ($)' : 'Monthly cap ($, optional)'}
      <input key={amountKind} name="amount" inputMode="decimal" required={amountKind === 'fixed'} defaultValue={
        existing?.amount.kind === amountKind
          ? existing.amount.kind === 'fixed' ? formatDollars(existing.amount.cents)
            : existing.amount.capCents === null ? '' : formatDollars(existing.amount.capCents)
          : undefined
      } />
    </label>
    {amountKind === 'fixed' && <label>Split<select value={split} onChange={event => setSplit(event.target.value === 'custom' ? 'custom' : 'equal')}>
      <option value="equal">Equal shares</option><option value="custom">Custom amounts</option>
    </select></label>}
    <label>Payer<select value={payerKey} onChange={event => setPayerKey(event.target.value)}>
      {candidates.filter(person => person.key.startsWith('u:')).map(person => <option value={person.key} key={person.key}>{person.name}</option>)}
    </select></label>
    {payerKey === accountKey && payoutMethods.length > 0 && <label>Payout destination<select name="payoutMethodId" defaultValue={
      payoutMethods.find(method => method.method === previous?.payoutMethod?.method && method.handle === previous.payoutMethod.handle)?.id ?? ''
    }>
      <option value="">Arrange privately</option>
      {payoutMethods.map(method => <option key={method.id} value={method.id}>{PAYOUT_METHOD_LABELS[method.method]} {formatPayoutHandle(method.method, method.handle)}</option>)}
    </select></label>}
    <fieldset className="space-y-2">
      <legend>Participants, including the payer</legend>
      {candidates.map(person => <div className="row-actions" key={person.key}>
        <label><input type="checkbox" name="participant" value={person.key} defaultChecked={existing?.participantKeys.includes(person.key) ?? person.key === accountKey} /> {person.name}</label>
        {amountKind === 'fixed' && split === 'custom' && <label>{person.name}'s amount ($)
          <input name={'share-' + person.key} inputMode="decimal" defaultValue={
            customShares.has(person.key) ? formatDollars(customShares.get(person.key) ?? 0) : undefined
          } />
        </label>}
      </div>)}
    </fieldset>
    <label>Notes (optional)<input name="notes" maxLength={500} defaultValue={existing?.notes} /></label>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="cp-actions">
      <button className="ink-button-small" disabled={busy}>{previous ? 'Save for renewed consent' : 'Create agreement'}</button>
      <button className="ghost-button" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}

export function RecurringTemplates({ groupId, members, userId }: { groupId: string; members: Member[]; userId: string }) {
  const endpoint = `/api/groups/${groupId}/recurring-templates`;
  const [templates, setTemplates] = useState<RecurringTemplateView[]>([]);
  const [guests, setGuests] = useState<GuestMember[]>([]);
  const [payoutMethods, setPayoutMethods] = useState<UserPayoutMethodView[]>([]);
  const [form, setForm] = useState<null | true | RecurringTemplateView>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef(createLatestOnly());
  useEffect(() => {
    const requests = latest.current;
    return () => requests.invalidate();
  }, []);

  async function load() {
    const result = await latest.current(() => request<{ templates: RecurringTemplateView[] }>(endpoint));
    if (result) setTemplates(result.templates);
  }

  async function open() {
    setError('');
    try {
      await load();
      const [groupGuests, account] = await Promise.all([
        request<{ guestMembers: GuestMember[] }>(`/api/groups/${groupId}/guest-members`).catch(() => ({ guestMembers: [] })),
        request<{ methods: UserPayoutMethodView[] }>('/api/account/payout-methods').catch(() => ({ methods: [] })),
      ]);
      setGuests(groupGuests.guestMembers);
      setPayoutMethods(account.methods);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load recurring expenses.');
    }
  }

  async function act(path: string, method: 'POST' | 'PUT', body: object, after?: () => void) {
    setBusy(true);
    setError('');
    try {
      await request(endpoint + path, method, body);
      after?.();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update the agreement.');
    } finally {
      setBusy(false);
    }
  }

  const candidates = [
    ...members.map(member => ({ key: 'u:' + member.id, name: member.name })),
    ...guests.filter(member => member.status === 'active').map(member => ({ key: 'g:' + member.id, name: member.displayName })),
  ];

  return <details className="proposal-section" onToggle={event => { if (event.currentTarget.open) void open(); }}>
    <summary>Recurring expenses</summary>
    <p className="prompt-muted">Every participant must accept the same monthly terms. Agreements create no payment links or obligations by themselves.</p>
    <div className="cp-actions">
      <button className="ghost-button" type="button" disabled={busy} onClick={() => setForm(true)}>Add recurring expense</button>
      <button className="ghost-button" type="button" disabled={busy} onClick={() => void open()}>Refresh agreements</button>
    </div>
    {error && <p className="error-text" role="alert">{error}</p>}
    {form && <RecurringForm key={form === true ? 'new' : form.id + ':' + form.version}
      previous={form === true ? undefined : form} candidates={candidates} userId={userId} payoutMethods={payoutMethods} busy={busy}
      onSave={terms => void (form === true
        ? act('', 'POST', terms, () => setForm(null))
        : act('/' + form.id + '/revision', 'PUT', { expectedVersion: form.version, terms }, () => setForm(null)))}
      onCancel={() => setForm(null)} />}
    {templates.map(template => <section key={template.id} className="proposal-section">
      <RecurringAgreement template={template} busy={busy} onDecision={decision =>
        void act('/' + template.id + '/decision', 'POST', { expectedVersion: template.version, decision })} />
      {template.canSetPayout && !template.canManage && <form className="cp-form" onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const payoutMethodId = String(fields.get('method') ?? '') || null;
        void act('/' + template.id + '/revision', 'PUT', {
          expectedVersion: template.version, terms: { ...template.terms, payoutMethodId },
        });
      }}>
        <label>Choose your payout destination<select name="method">
          <option value="">Arrange privately</option>
          {payoutMethods.map(method => <option key={method.id} value={method.id}>{PAYOUT_METHOD_LABELS[method.method]} {formatPayoutHandle(method.method, method.handle)}</option>)}
        </select></label>
        <button className="ghost-button" disabled={busy}>Save destination for renewed consent</button>
      </form>}
      {template.canManage && <div className="cp-actions">
        <button className="ghost-button" type="button" disabled={busy} onClick={() => setForm(template)}>Revise terms</button>
        {template.state !== 'paused' && <button className="ghost-button" type="button" disabled={busy} onClick={() =>
          void act('/' + template.id + '/status', 'POST', { expectedVersion: template.version, action: 'pause' })}>Pause future expenses</button>}
        <button className="ghost-button" type="button" disabled={busy} onClick={() =>
          void act('/' + template.id + '/status', 'POST', { expectedVersion: template.version, action: 'end' })}>End agreement</button>
      </div>}
    </section>)}
  </details>;
}
