import { useEffect, useRef, useState, type FormEvent } from 'react';
import { PAYOUT_METHOD_LABELS, formatPayoutHandle, type UserPayoutMethodView } from '../shared/payout.js';
import {
  recurringLocalDate,
  type RecurringInstanceStatus,
  type RecurringInstanceView,
  type RecurringTemplateView,
  type RecurringTerms,
} from '../shared/recurring.js';
import {
  RECURRING_STATE_LABELS,
  countByState,
  outstandingForViewer,
  partitionInstances,
  summarizeTemplates,
  type RecurringStateBucket,
  type ShareEstimate,
} from '../shared/recurringSummary.js';
import { REIMBURSEMENT_METHOD_LABELS, REIMBURSEMENT_METHODS } from '../shared/settlement.js';
import { formatDollars, parseDollarCents } from './DiscoveryPanel.js';
import { fileToBase64 } from './fileToBase64.js';
import { createLatestOnly } from './latest.js';
import { PaymentLinksPanel } from './PaymentLinksPanel.js';
import { useRevalidate } from './revalidate.js';
import { UnverifiedBadge } from './UnverifiedBadge.js';

type Member = { id: string; name: string };
type GuestMember = { id: string; displayName: string; status: string };
type Candidate = { key: string; name: string };

const stateLabels: Record<RecurringTemplateView['state'], string> = {
  pending: 'Awaiting consent',
  active: 'Active',
  paused: 'Paused',
  ended: 'Ended',
};

const instanceStatusLabels: Record<RecurringInstanceStatus, string> = {
  NEEDS_AMOUNT: 'Needs bill amount',
  NEEDS_APPROVAL: 'Needs approval',
  LOCKED: 'Locked',
  DECLINED: 'Declined',
  MISSED_REVIEW: 'Missed period — review',
  SKIPPED: 'Skipped',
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
  const amountLabel = terms.amount.kind === 'fixed'
    ? `Fixed total ${usd(terms.amount.cents)}`
    : terms.amount.capCents === null ? 'Variable · approval each month'
      : `Variable · cap ${usd(terms.amount.capCents)}`;
  return (
    <div className="agreement-body">
      <div className="agreement-header">
        <div className="agreement-title-group">
          <h5 className="agreement-title">{terms.title}</h5>
          <span className={`cp-status-pill${template.state === 'active' ? ' cp-status-confirmed' : template.state === 'paused' ? ' cp-status-reported' : ''}`}>
            {stateLabels[template.state]}
          </span>
        </div>
        <span className="agreement-version">Version {template.version}</span>
      </div>
      <dl className="agreement-meta-grid">
        <div>
          <dt>Schedule</dt>
          <dd>Monthly on day {terms.dayOfMonth} ({terms.timeZone}). Starts {terms.startsOn}{terms.endsOn && `, ends ${terms.endsOn}`}.</dd>
        </div>
        <div>
          <dt>Amount</dt>
          <dd>{amountLabel}</dd>
        </div>
        <div>
          <dt>Split</dt>
          <dd>{terms.allocation.mode === 'equal' ? 'Equal shares' : 'Custom fixed shares'}</dd>
        </div>
        <div>
          <dt>Payout</dt>
          <dd>{method ? `${PAYOUT_METHOD_LABELS[method.method]} ${formatPayoutHandle(method.method, method.handle)}` : 'Arranged privately by payer'}</dd>
        </div>
        {terms.notes && (
          <div className="agreement-meta-full">
            <dt>Notes</dt>
            <dd>{terms.notes}</dd>
          </div>
        )}
      </dl>
      <div className="agreement-participants">
        <p className="agreement-section-label">Participants</p>
        <ul className="agreement-participant-list" aria-label="Recurring expense participants">
          {template.participants.map(person => (
            <li className="agreement-participant-row" key={person.key}>
              <span className="agreement-participant-name">
                {person.name}
                {person.key === terms.payerKey && <span className="context-pill">Payer</span>}
              </span>
              <span className="agreement-participant-meta">
                {person.maximumShareCents === null ? 'Monthly approval' : `Up to ${usd(person.maximumShareCents)}`}
                {' · '}
                {person.decision === 'accept' ? 'Accepted' : person.decision === 'decline' ? 'Declined'
                  : person.decision === 'withdraw' ? 'Withdrawn' : 'Awaiting decision'}
              </span>
            </li>
          ))}
        </ul>
      </div>
      {template.needsRevision && <p className="prompt-muted">Revise the agreement and collect fresh consent before generating future expenses.</p>}
      {template.canDecide && <div className="cp-actions">
        <button className="ink-button-small" type="button" disabled={busy} onClick={() => onDecision('accept')}>Accept recurring terms</button>
        <button className="ghost-button" type="button" disabled={busy} onClick={() => onDecision('decline')}>Decline</button>
        <button className="danger-ghost-button" type="button" disabled={busy} onClick={() => onDecision('withdraw')}>Withdraw future consent</button>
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

export function RecurringInstanceCard({
  instance,
  busy,
  userId,
  onRecordAmount,
  onDecision,
  onTriggerMissed,
  onSkipMissed,
  onReimburse,
}: {
  instance: RecurringInstanceView;
  busy: boolean;
  userId?: string;
  onRecordAmount?: (payload: { totalCents: number; billReference?: string; alreadyPaid?: boolean; pngBase64?: string; redacted?: true }) => void;
  onDecision?: (decision: 'approve' | 'decline') => void;
  onTriggerMissed?: () => void;
  onSkipMissed?: () => void;
  onReimburse?: (expenseId: string, body: object) => void;
}) {
  const [amountError, setAmountError] = useState('');
  const [reportErrors, setReportErrors] = useState<Record<string, string>>({});

  async function handleAmountSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!onRecordAmount) return;
    const fields = new FormData(event.currentTarget);
    const rawAmount = String(fields.get('total') ?? '').trim();
    let totalCents: number | null;
    try {
      totalCents = parseDollarCents(rawAmount, false);
    } catch (cause) {
      setAmountError(cause instanceof Error ? cause.message : 'Enter a valid dollar amount.');
      return;
    }
    if (totalCents === null || totalCents <= 0) {
      setAmountError('Enter a positive dollar amount.');
      return;
    }
    const file = fields.get('billPng');
    let pngBase64: string | undefined;
    let redacted: true | undefined;
    if (file instanceof File && file.size > 0) {
      if (fields.get('redacted') !== 'on') {
        setAmountError('Confirm that sensitive personal data has been redacted from the PNG.');
        return;
      }
      try {
        pngBase64 = await fileToBase64(file);
        redacted = true;
      } catch (cause) {
        setAmountError(cause instanceof Error ? cause.message : 'Could not read PNG.');
        return;
      }
    }
    setAmountError('');
    const billReference = String(fields.get('billReference') ?? '').trim() || undefined;
    const alreadyPaid = fields.get('alreadyPaid') === 'on';
    onRecordAmount({ totalCents, billReference, alreadyPaid, pngBase64, redacted });
  }

  return (
    <section className="proposal-section min-w-0 max-w-full" aria-label={`${instance.title} ${instance.billingPeriod}`}>
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <h5 className="discovery-heading">{instance.title} · {instance.billingPeriod}</h5>
        <span className="cp-status-pill">{instanceStatusLabels[instance.status]}</span>
      </div>
      <p className="prompt-muted">
        Scheduled {instance.scheduledDate} · Payer: {instance.payerName}
        {instance.recordedTotalCents !== null ? ` · Total ${usd(instance.recordedTotalCents)}` : ''}
        {instance.alreadyPaid ? ' · Already paid by payer' : ''}
      </p>
      {instance.billReference && <p className="prompt-muted break-words">Reference: {instance.billReference}</p>}

      {instance.status === 'NEEDS_AMOUNT' && (
        <p className="prompt-muted">No obligations or payment links exist until the actual bill amount is recorded.</p>
      )}
      {instance.status === 'NEEDS_APPROVAL' && (
        <p className="prompt-muted">No obligations or payment links exist until all participants approve this amount.</p>
      )}

      {instance.canReviewMissed && onTriggerMissed && onSkipMissed && (
        <div className="cp-actions">
          <button className="ink-button-small" type="button" disabled={busy} onClick={onTriggerMissed}>
            Generate missed period
          </button>
          <button className="ghost-button" type="button" disabled={busy} onClick={onSkipMissed}>
            Skip period
          </button>
        </div>
      )}

      {instance.canRecordAmount && onRecordAmount && (
        <form className="cp-form" aria-label={`Record bill amount for ${instance.billingPeriod}`} onSubmit={event => void handleAmountSubmit(event)}>
          <label>
            Actual bill amount ($)
            <input name="total" inputMode="decimal" required />
          </label>
          <label>
            Bill reference (optional)
            <input name="billReference" maxLength={300} />
          </label>
          <label>
            <input type="checkbox" name="alreadyPaid" /> Already paid by payer
          </label>
          <label>
            Redacted PNG bill (optional)
            <input type="file" name="billPng" accept="image/png" />
          </label>
          <label>
            <input type="checkbox" name="redacted" /> Sensitive personal data is redacted from the PNG
          </label>
          {amountError && <p className="error-text" role="alert">{amountError}</p>}
          <button className="ink-button-small" disabled={busy}>Record amount</button>
        </form>
      )}

      {instance.shares && (
        <ul className="cp-list" aria-label={`Monthly shares for ${instance.billingPeriod}`}>
          {instance.shares.map(share => (
            <li className="cp-list-item" key={share.key}>
              <span>{share.name}</span>
              <span>{usd(share.amountCents)}</span>
            </li>
          ))}
        </ul>
      )}

      {instance.status === 'NEEDS_APPROVAL' && (
        <>
          <ul className="cp-list" aria-label={`Approvals for ${instance.billingPeriod}`}>
            {instance.approvals.map(item => (
              <li className="cp-list-item" key={item.key}>
                <span>{item.name}</span>
                <span>{item.decision === 'approve' ? 'Approved' : item.decision === 'decline' ? 'Declined' : 'Pending'}</span>
              </li>
            ))}
          </ul>
          {instance.canApprove && onDecision && (
            <div className="cp-actions">
              <button className="ink-button-small" type="button" disabled={busy} onClick={() => onDecision('approve')}>
                Approve expense
              </button>
              <button className="ghost-button" type="button" disabled={busy} onClick={() => onDecision('decline')}>
                Decline
              </button>
            </div>
          )}
        </>
      )}

      {instance.status === 'LOCKED' && instance.expenseId && (
        <div className="space-y-2 min-w-0 max-w-full">
          {userId && instance.hasAttachment && (
            <a className="ghost-button" href={`/api/receipt-expenses/${instance.expenseId}/attachment`} download>
              Download bill image
            </a>
          )}
          {instance.obligations.map(obligation => {
            const isOwer = userId === obligation.userId;
            const isPayer = userId === obligation.recipientUserId;
            const remaining = Math.max(0, obligation.outstandingCents - obligation.pendingReportCents);
            const obligationKey = `${instance.id}:${obligation.userId}`;
            const obligationError = reportErrors[obligationKey] ?? '';
            const lastEventId = obligation.events.at(-1)?.id;
            return (
              <div key={obligation.userId} className="cp-form min-w-0 max-w-full">
                <p>
                  {obligation.userName} owes {instance.payerName} {usd(obligation.owedCents)} ·{' '}
                  Outstanding {usd(obligation.outstandingCents)}
                  {obligation.pendingReportCents > 0 ? ` · Pending confirmation ${usd(obligation.pendingReportCents)}` : ''}
                </p>
                {isOwer && obligation.outstandingCents > 0 && instance.payoutMethod && (
                  <PaymentLinksPanel
                    proposalStatus="PURCHASE_REPORTED"
                    obligationStatus={obligation.status}
                    outstandingCents={obligation.outstandingCents}
                    snapshot={{ recipientDisplayName: instance.payerName, methods: [instance.payoutMethod] }}
                    memo={`${instance.title} ${instance.billingPeriod}`}
                  />
                )}
                {isOwer && remaining > 0 && onReimburse && (
                  <form className="cp-form" onSubmit={event => {
                    event.preventDefault();
                    const fields = new FormData(event.currentTarget);
                    let amountCents: number | null;
                    try {
                      amountCents = parseDollarCents(String(fields.get('amount') ?? '').trim(), false);
                    } catch (cause) {
                      setReportErrors(prev => ({
                        ...prev,
                        [obligationKey]: cause instanceof Error ? cause.message : 'Enter a valid amount.',
                      }));
                      return;
                    }
                    if (!amountCents || amountCents <= 0) {
                      setReportErrors(prev => ({ ...prev, [obligationKey]: 'Enter a positive amount.' }));
                      return;
                    }
                    setReportErrors(prev => ({ ...prev, [obligationKey]: '' }));
                    onReimburse(instance.expenseId!, {
                      action: 'report',
                      expectedVersion: 1,
                      amountCents,
                      method: String(fields.get('method') ?? 'venmo'),
                      note: String(fields.get('note') ?? '').trim() || undefined,
                      idempotencyKey: crypto.randomUUID(),
                    });
                  }}>
                    <label>
                      Amount sent ($)
                      <input name="amount" inputMode="decimal" defaultValue={formatDollars(remaining)} required />
                    </label>
                    <label>
                      Method
                      <select name="method" defaultValue="venmo">
                        {REIMBURSEMENT_METHODS.map(m => (
                          <option key={m} value={m}>{REIMBURSEMENT_METHOD_LABELS[m]}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Note (optional)
                      <input name="note" maxLength={200} />
                    </label>
                    {obligationError && <p className="error-text" role="alert">{obligationError}</p>}
                    <button className="ink-button-small" disabled={busy}>Report reimbursement</button>
                  </form>
                )}
                {isPayer && obligation.pendingReportCents > 0 && onReimburse && (
                  <div className="cp-actions">
                    <button
                      className="ink-button-small"
                      type="button"
                      disabled={busy}
                      onClick={() => onReimburse(instance.expenseId!, {
                        action: 'confirm',
                        expectedVersion: 1,
                        payerId: obligation.userId,
                        confirmedAmountCents: Math.min(obligation.outstandingCents, obligation.pendingReportCents),
                        expectedLastEventId: lastEventId,
                        idempotencyKey: crypto.randomUUID(),
                      })}
                    >
                      Confirm {usd(Math.min(obligation.outstandingCents, obligation.pendingReportCents))}
                    </button>
                    <button
                      className="ghost-button"
                      type="button"
                      disabled={busy}
                      onClick={() => onReimburse(instance.expenseId!, {
                        action: 'dispute',
                        expectedVersion: 1,
                        payerId: obligation.userId,
                        note: 'Not received',
                        expectedLastEventId: lastEventId,
                        idempotencyKey: crypto.randomUUID(),
                      })}
                    >
                      Dispute
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function shareText(estimate: ShareEstimate | null): string {
  if (estimate === null) return 'You are not a participant';
  if (estimate.kind === 'known') return `Your share ${usd(estimate.cents)}`;
  if (estimate.kind === 'estimate') return `Your share up to ${usd(estimate.cents)} (estimate)`;
  return 'Your share set each month';
}

function RecurringSummary({
  templates,
  instances,
  userId,
}: {
  templates: RecurringTemplateView[];
  instances: RecurringInstanceView[];
  userId: string;
}) {
  const counts = countByState(templates);
  const summaries = summarizeTemplates(templates, instances, userId);
  const outstanding = outstandingForViewer(instances, userId);
  const buckets: RecurringStateBucket[] = ['active', 'pending', 'paused', 'ended'];

  return (
    <div className="stats-block recurring-summary space-y-3" aria-labelledby="recurring-summary-heading">
      <div className="stats-block-header">
        <h4 id="recurring-summary-heading" className="stats-subheading">At a glance</h4>
        <UnverifiedBadge
          tooltipAlign="right"
          note="Confirmed, user-reported amounts only. Estimated and variable amounts are shown as estimates and excluded from these totals."
        />
      </div>
      <dl className="recurring-summary-counts">
        {buckets.map(bucket => (
          <div className="stats-metric" key={bucket}>
            <dt>{RECURRING_STATE_LABELS[bucket]}</dt>
            <dd>{counts[bucket]}</dd>
          </div>
        ))}
      </dl>
      <dl className="recurring-summary-balances">
        <div className="stats-metric">
          <dt>You currently owe</dt>
          <dd>{usd(outstanding.viewerOwesCents)}</dd>
        </div>
        <div className="stats-metric">
          <dt>Owed to you</dt>
          <dd>{usd(outstanding.owedToViewerCents)}</dd>
        </div>
        <div className="stats-metric">
          <dt>Open bills</dt>
          <dd>{outstanding.openBillCount}</dd>
        </div>
      </dl>
      {summaries.length > 0 && (
        <ul className="cp-list recurring-overview-list" aria-label="Recurring cost overview">
          {summaries.map(entry => (
            <li className="cp-list-item recurring-overview-row" key={entry.template.id}>
              <span className="recurring-overview-name">
                {entry.template.terms.title}
                <span className="cp-status-pill">{RECURRING_STATE_LABELS[entry.bucket]}</span>
                {entry.needsRevision && <span className="cp-status-pill">Needs fresh consent</span>}
              </span>
              <span className="recurring-overview-meta prompt-muted">
                {entry.amountKind === 'fixed' ? 'Fixed' : 'Variable'} · Payer {entry.payerName}
                {entry.nextOccurrence ? ` · Next ${entry.nextOccurrence}` : ''} · {shareText(entry.viewerShare)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function RecurringCostsPanel({
  groupId,
  members,
  userId,
  active,
}: {
  groupId: string;
  members: Member[];
  userId: string;
  active: boolean;
}) {
  const endpoint = `/api/groups/${groupId}/recurring-templates`;
  const instancesEndpoint = `/api/groups/${groupId}/recurring-instances`;
  const [templates, setTemplates] = useState<RecurringTemplateView[]>([]);
  const [instances, setInstances] = useState<RecurringInstanceView[]>([]);
  const [guests, setGuests] = useState<GuestMember[]>([]);
  const [payoutMethods, setPayoutMethods] = useState<UserPayoutMethodView[]>([]);
  const [form, setForm] = useState<null | true | RecurringTemplateView>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const formDialog = useRef<HTMLDialogElement>(null);
  const latest = useRef(createLatestOnly());
  const latestMeta = useRef(createLatestOnly());

  useEffect(() => {
    const dialog = formDialog.current;
    if (!dialog) return;
    if (form && !dialog.open) dialog.showModal();
    if (!form && dialog.open) dialog.close();
  }, [form]);

  async function load() {
    const result = await latest.current(() => Promise.all([
      request<{ templates: RecurringTemplateView[] }>(endpoint),
      request<{ instances: RecurringInstanceView[] }>(instancesEndpoint),
    ]));
    if (result) {
      setTemplates(result[0].templates);
      setInstances(result[1].instances);
    }
  }

  async function loadAll() {
    try {
      await load();
      const meta = await latestMeta.current(() => Promise.all([
        request<{ guestMembers: GuestMember[] }>(`/api/groups/${groupId}/guest-members`).catch(() => ({ guestMembers: [] })),
        request<{ methods: UserPayoutMethodView[] }>('/api/account/payout-methods').catch(() => ({ methods: [] })),
      ]));
      if (meta) {
        setGuests(meta[0].guestMembers);
        setPayoutMethods(meta[1].methods);
      }
      setStatus('ready');
      setError('');
    } catch (cause) {
      setStatus('error');
      setError(cause instanceof Error ? cause.message : 'Could not load recurring costs.');
    }
  }

  // Clear stale state immediately when the group changes so no cross-group data flashes,
  // then reload while the section is active.
  useEffect(() => {
    const requests = latest.current;
    const metaRequests = latestMeta.current;
    setTemplates([]);
    setInstances([]);
    setForm(null);
    if (!active) return;
    setStatus('loading');
    void loadAll();
    return () => {
      requests.invalidate();
      metaRequests.invalidate();
    };
  }, [groupId, active]);

  useRevalidate(active, () => load().catch(() => {}));

  async function runAction(url: string, method: 'POST' | 'PUT', body: object, after?: () => void) {
    setBusy(true);
    setError('');
    try {
      await request(url, method, body);
      after?.();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update the agreement.');
    } finally {
      setBusy(false);
    }
  }

  async function act(path: string, method: 'POST' | 'PUT', body: object, after?: () => void) {
    return runAction(endpoint + path, method, body, after);
  }

  const candidates = [
    ...members.map(member => ({ key: 'u:' + member.id, name: member.name })),
    ...guests.filter(member => member.status === 'active').map(member => ({ key: 'g:' + member.id, name: member.displayName })),
  ];
  const { upcoming, prior } = partitionInstances(instances);
  const orderedInstances = [...upcoming, ...prior];

  return (
    <section className="recurring-costs-panel net-balances-panel space-y-4" aria-labelledby="recurring-costs-heading">
      <div className="net-balances-header">
        <div className="min-w-0">
          <h3 id="recurring-costs-heading" className="prompt-label">Recurring costs</h3>
          <p className="prompt-muted net-balances-caption">
            Shared monthly expenses like rent and utilities. Every participant accepts the same terms; agreements create
            no payment links or obligations by themselves, and no automatic transfer ever occurs.
          </p>
        </div>
        <div className="net-balances-controls">
          <button className="ghost-button" type="button" disabled={busy || status === 'loading'} onClick={() => { setError(''); setForm(true); }}>
            Add recurring cost
          </button>
          <button className="ghost-button" type="button" disabled={busy || status === 'loading'} onClick={() => void loadAll()}>
            Refresh
          </button>
        </div>
      </div>

      {error && !form && <p className="error-text" role="alert">{error}</p>}
      {status === 'loading' && templates.length === 0 && instances.length === 0 && (
        <p className="prompt-muted" role="status">Loading recurring costs…</p>
      )}

      <dialog
        ref={formDialog}
        className="workspace-dialog recurring-form-dialog"
        aria-labelledby="recurring-dialog-title"
        onCancel={event => {
          if (busy) { event.preventDefault(); return; }
          setError('');
          setForm(null);
        }}
        onClose={() => { if (!busy) setForm(null); }}
        onClick={event => {
          if (event.target === event.currentTarget && !busy) {
            setError('');
            setForm(null);
          }
        }}
      >
        <div className="workspace-dialog-content">
          <div className="people-rail-heading">
            <h2 id="recurring-dialog-title">
              {form && form !== true ? 'Revise recurring agreement' : 'Add recurring cost'}
            </h2>
            <button type="button" className="ghost-button" disabled={busy} onClick={() => { setError(''); setForm(null); }}>Close</button>
          </div>
          {error && form && <p className="error-text" role="alert">{error}</p>}
          {form && (
            <RecurringForm
              key={form === true ? 'new' : form.id + ':' + form.version}
              previous={form === true ? undefined : form}
              candidates={candidates}
              userId={userId}
              payoutMethods={payoutMethods}
              busy={busy}
              onSave={terms => void (form === true
                ? act('', 'POST', terms, () => { setError(''); setForm(null); })
                : act('/' + form.id + '/revision', 'PUT', { expectedVersion: form.version, terms }, () => { setError(''); setForm(null); }))}
              onCancel={() => { if (!busy) { setError(''); setForm(null); } }}
            />
          )}
        </div>
      </dialog>

      {status !== 'loading' && templates.length === 0 && instances.length === 0 && !form && (
        <p className="prompt-muted">No recurring costs yet. Add one to plan a shared monthly expense with the group.</p>
      )}

      {(templates.length > 0 || instances.length > 0) && (
        <RecurringSummary templates={templates} instances={instances} userId={userId} />
      )}

      {templates.length > 0 && <div className="stats-block space-y-3" aria-labelledby="recurring-agreements-heading">
        <h4 id="recurring-agreements-heading" className="stats-subheading">Agreements</h4>
        <div className="agreement-grid">
        {templates.map(template => <section key={template.id} className="agreement-card">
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
          {template.canManage && <div className="agreement-actions cp-actions">
            <button className="ghost-button" type="button" disabled={busy} onClick={() => { setError(''); setForm(template); }}>Revise terms</button>
            {template.state === 'paused'
              ? <button className="ghost-button" type="button" disabled={busy} onClick={() =>
                void act('/' + template.id + '/status', 'POST', { expectedVersion: template.version, action: 'resume' })}>Resume future expenses</button>
              : template.state !== 'ended' && <button className="ghost-button" type="button" disabled={busy} onClick={() =>
                void act('/' + template.id + '/status', 'POST', { expectedVersion: template.version, action: 'pause' })}>Pause future expenses</button>}
            {template.state !== 'ended' && <button className="danger-ghost-button" type="button" disabled={busy} onClick={() =>
              void act('/' + template.id + '/status', 'POST', { expectedVersion: template.version, action: 'end' })}>End agreement</button>}
          </div>}
        </section>)}
        </div>
      </div>}

      {orderedInstances.length > 0 && <div className="stats-block space-y-2 min-w-0 max-w-full" aria-labelledby="recurring-bills-heading">
        <h4 id="recurring-bills-heading" className="stats-subheading">Monthly bills</h4>
        {upcoming.length === 0 && <p className="prompt-muted">No upcoming bills right now.</p>}
        {orderedInstances.map(instance => (
          <RecurringInstanceCard
            key={instance.id}
            instance={instance}
            busy={busy}
            userId={userId}
            onRecordAmount={payload => void runAction(`${instancesEndpoint}/${instance.id}/amount`, 'POST', payload)}
            onDecision={decision => void runAction(`${instancesEndpoint}/${instance.id}/decision`, 'POST', { decision })}
            onTriggerMissed={() => void runAction(`${instancesEndpoint}/${instance.id}/trigger`, 'POST', {})}
            onSkipMissed={() => void runAction(`${instancesEndpoint}/${instance.id}/skip`, 'POST', {})}
            onReimburse={(expenseId, body) => void runAction(`/api/receipt-expenses/${expenseId}/reimbursements`, 'POST', body)}
          />
        ))}
      </div>}
    </section>
  );
}
