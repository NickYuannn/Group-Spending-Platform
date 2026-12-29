import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { type PersonalHistoryEntry, type PersonalHistoryPage } from '../shared/personalHistory.js';
import { formatDollars } from './OfferSummary.js';

const statuses: Record<PersonalHistoryEntry['status'], string> = {
  pending: 'Pending agreement',
  approved: 'Approved',
  checkout: 'Checkout opened',
  completed: 'Purchase recorded',
  cancelled: 'Cancelled',
  failed: 'Failed or expired',
  refunded: 'Refunded',
  revised: 'Participation ended with revision',
};

const modes: Record<PersonalHistoryEntry['mode'], string> = {
  reported: 'User-reported · Unverified',
  planned: 'Planned purchase',
  sandbox: 'Sandbox · Simulated',
  demo: 'Demo offer',
};

const payments: Record<NonNullable<PersonalHistoryEntry['paymentActivity']>, string> = {
  reported: 'Participant reported a payment (not bank-verified)',
  confirmed: 'Recipient confirmed a payment (not bank-verified)',
  disputed: 'Recipient disputed a payment (not bank-verified)',
  recipient_recorded: 'Recipient recorded a payment (not bank-verified)',
  corrected: 'Recipient corrected a payment record (not bank-verified)',
  refund_requested: 'Refund requested (not bank-verified)',
  refunded: 'Recipient reported a refund (not bank-verified)',
};

const roles: Record<PersonalHistoryEntry['role'], string> = {
  buyer: 'Designated buyer',
  payer: 'Original payer',
  participant: 'Participant',
  organizer: 'Organizer',
};

function historyDetailUrl(entry: PersonalHistoryEntry) {
  if (!entry.groupId || (entry.kind === 'receipt' && import.meta.env.VITE_RECEIPT_PILOT !== 'true')) return null;
  const params = new URLSearchParams({ group: entry.groupId, historyKind: entry.kind, historyId: entry.id });
  return '/groups?' + params.toString();
}

function HistoryResults({ filters }: { filters: string }) {
  const [entries, setEntries] = useState<PersonalHistoryEntry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async (before?: string) => {
    request.current?.abort();
    const current = new AbortController();
    request.current = current;
    setBusy(true);
    setError('');
    const params = new URLSearchParams(filters);
    if (before) params.set('before', before);
    try {
      const response = await fetch('/api/account/personal-history?' + params.toString(), {
        cache: 'no-store', signal: current.signal,
      });
      if (!response.ok) throw new Error('Could not load personal history.');
      const page = await response.json() as PersonalHistoryPage;
      if (!current.signal.aborted) {
        setEntries(items => before ? [...items, ...page.entries] : page.entries);
        setNext(page.before);
      }
    } catch {
      if (!current.signal.aborted) setError('Could not load personal history.');
    } finally {
      if (!current.signal.aborted) setBusy(false);
    }
  }, [filters]);

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);

  return (
    <>
      {busy && <p className="prompt-muted" role="status">Loading history…</p>}
      {error && <div className="row-actions">
        <p className="error-text" role="alert">{error}</p>
        <button className="ghost-button" type="button" onClick={() => void load(next ?? undefined)}>Try again</button>
      </div>}
      {!busy && !error && entries.length === 0 && <p className="prompt-muted">No purchases or receipt expenses match these filters.</p>}
      {entries.length > 0 && (
        <ul className="account-settings" aria-label="Personal history results">
          {entries.map(entry => {
            const detailUrl = historyDetailUrl(entry);
            return <li className="account-setting" key={entry.kind + ':' + entry.id}>
              <div className="min-w-0 break-words">
                <p className="account-setting-title">{entry.item}</p>
                <p className="prompt-muted">
                  {entry.kind === 'purchase' ? 'Purchase' : 'Receipt expense'} · {entry.groupName ?? 'Former group'} · {entry.date}
                </p>
                {entry.merchant && entry.merchant !== entry.item && <p>{entry.merchant}</p>}
                <p>{roles[entry.role]} · {modes[entry.mode]}</p>
                <p>{entry.kind === 'receipt' && entry.status === 'completed' ? 'Receipt split confirmed' : statuses[entry.status]}</p>
                {entry.paymentActivity && <p className="prompt-muted">Latest reimbursement activity · {payments[entry.paymentActivity]}</p>}
                {detailUrl && <a className="account-link-title" href={detailUrl}>View {entry.kind} details for {entry.item}</a>}
              </div>
              <dl>
                <dt>{entry.agreed ? 'Your agreed share' : 'Your proposed share'}</dt>
                <dd>{entry.ownShareCents === null ? 'Undetermined' : '$' + formatDollars(entry.ownShareCents)}</dd>
                <dt>Full group total</dt>
                <dd>{entry.groupTotalCents === null ? 'Undetermined' : '$' + formatDollars(entry.groupTotalCents)}</dd>
              </dl>
            </li>;
          })}
        </ul>
      )}
      {next && !error && <button className="ghost-button" type="button" disabled={busy} onClick={() => void load(next)}>Load older history</button>}
    </>
  );
}

export function PersonalHistory({ groups }: { groups: readonly { id: string; name: string }[] }) {
  const [filters, setFilters] = useState('');

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(event.currentTarget)) {
      if (typeof value === 'string' && value.trim()) params.set(key, value.trim());
    }
    setFilters(params.toString());
  }

  return (
    <section className="account-section space-y-3" aria-labelledby="personal-history-heading">
      <h4 id="personal-history-heading" className="prompt-label">Personal history</h4>
      <form className="space-y-3" aria-label="Filter personal history" onSubmit={applyFilters}>
        <label className="block">Search <input type="search" name="search" maxLength={100} /></label>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="min-w-0">Group <select name="group" className="w-full"><option value="">All groups</option>
            {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select></label>
          <label className="min-w-0">Activity type <select name="kind" className="w-full"><option value="">All activity</option>
            <option value="purchase">Purchases</option><option value="receipt">Receipts</option>
          </select></label>
          <label className="min-w-0">Status <select name="status" className="w-full"><option value="">All statuses</option>
            {Object.entries(statuses).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select></label>
          <label className="min-w-0">From <input className="w-full" type="date" name="from" /></label>
          <label className="min-w-0">Through <input className="w-full" type="date" name="to" /></label>
        </div>
        <div className="row-actions">
          <button className="ghost-button" type="submit">Apply filters</button>
          <button className="ghost-button" type="reset" onClick={() => setFilters('')}>Clear filters</button>
        </div>
      </form>
      <HistoryResults key={filters} filters={filters} />
    </section>
  );
}
