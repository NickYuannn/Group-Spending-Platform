import { useId, useState, type FormEvent } from 'react';
import type { PurchaseListItem } from './PurchaseList.js';
import { formatDollars, parseDollarCents } from './DiscoveryPanel.js';

/**
 * Looking to Buy (#109): a lightweight shared list of things a group wants before choosing a
 * product, price, or buyer. A need is the same logical proposal in the NEEDED planning status;
 * claiming it hands off to the existing proposal negotiation flow. This panel owns adding,
 * editing, removing, and claiming needs; the needs also appear read-only in the board's
 * "Looking to buy" section via the shared dashboard classifier.
 */

export type NeedItem = PurchaseListItem & { requirements?: string; claimedBy?: string | null };

async function request<T>(url: string, method: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? 'Could not update Looking to Buy.');
  return data;
}

function NeedForm({
  previous, busy, onSave, onCancel,
}: {
  previous?: NeedItem;
  busy: boolean;
  onSave: (fields: { item: string; notes?: string; budgetCents?: number | null }) => void;
  onCancel?: () => void;
}) {
  const [error, setError] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const item = String(data.get('item') ?? '').trim();
    if (!item) { setError('Enter what the group needs.'); return; }
    const budgetRaw = String(data.get('budget') ?? '').trim();
    let budgetCents: number | null = null;
    if (budgetRaw) {
      try { budgetCents = parseDollarCents(budgetRaw); }
      catch { setError('Enter a valid rough budget or leave it blank.'); return; }
      if (budgetCents !== null && budgetCents <= 0) { setError('Rough budget must be more than $0, or blank.'); return; }
    }
    setError('');
    onSave({ item, notes: String(data.get('notes') ?? '').trim() || undefined, budgetCents });
  }
  return (
    <form className="cp-form" aria-label={previous ? 'Edit need' : 'Add a need'} onSubmit={submit}>
      <label>What does the group need?
        <input name="item" maxLength={200} defaultValue={previous?.item} required />
      </label>
      <label>Notes (optional)
        <input name="notes" maxLength={4000} defaultValue={previous?.requirements} />
      </label>
      <label>Rough budget (optional)
        <input name="budget" inputMode="decimal" defaultValue={
          previous?.budgetCents ? formatDollars(previous.budgetCents) : undefined
        } />
      </label>
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="cp-actions">
        <button className="ink-button-small" disabled={busy}>{previous ? 'Save need' : 'Add to Looking to buy'}</button>
        {onCancel && <button type="button" className="ghost-button" disabled={busy} onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}

export function LookingToBuyPanel({
  groupId,
  items,
  userId,
  groupOwnerId,
  busy,
  onChanged,
  onClaimed,
}: {
  groupId: string;
  items: readonly NeedItem[];
  userId: string;
  groupOwnerId: string | null;
  busy: boolean;
  /** Reload the board after a need mutation. */
  onChanged: () => Promise<void> | void;
  /** A need was claimed and is now a DRAFT; open it for the buyer to add details. */
  onClaimed: (proposalId: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState('');
  const helpId = useId();
  const needs = items.filter(item => item.status === 'NEEDED');
  const disabled = busy || localBusy;

  async function run(task: () => Promise<void>) {
    setLocalBusy(true);
    setError('');
    try { await task(); await onChanged(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update Looking to Buy.'); }
    finally { setLocalBusy(false); }
  }

  return (
    <section className="looking-to-buy proposal-section space-y-3" aria-labelledby="looking-to-buy-heading">
      <div className="group-detail-header">
        <div className="heading-with-help">
          <h5 id="looking-to-buy-heading" className="prompt-label">Looking to buy</h5>
          <button type="button" className="help-icon-button" popoverTarget={helpId}
            aria-label="What is Looking to buy?" title="What is Looking to buy?">
            <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="8" cy="8" r="6.5" />
              <path d="M6.2 6.1a1.8 1.8 0 0 1 3.4.6c0 1.2-1.6 1.5-1.6 2.6" />
              <circle cx="8" cy="11.6" r=".35" fill="currentColor" stroke="none" />
            </svg>
          </button>
          <div id={helpId} className="help-popover" popover="auto" role="tooltip">
            <p>Track things the group wants before picking a product, price, or buyer. Adding a need creates no cost or obligation. When someone is ready, they can claim it and propose how to split it.</p>
          </div>
        </div>
        {!adding && (
          <button type="button" className="ghost-button context-compact-button" disabled={disabled} onClick={() => { setEditingId(null); setAdding(true); }}>
            Add a need
          </button>
        )}
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}

      {adding && (
        <NeedForm busy={disabled}
          onSave={fields => void run(async () => {
            await request(`/api/groups/${groupId}/needs`, 'POST', fields);
            setAdding(false);
          })}
          onCancel={() => setAdding(false)} />
      )}

      {needs.length === 0 && !adding && (
        <p className="prompt-muted">Nothing here yet. Add the first thing your group wants to buy.</p>
      )}

      <ul className="looking-to-buy-list space-y-2">
        {needs.map(need => {
          const canManage = need.createdBy === userId || groupOwnerId === userId || need.claimedBy === userId;
          return (
            <li key={need.id} className="looking-to-buy-item cp-form">
              {editingId === need.id ? (
                <NeedForm previous={need} busy={disabled}
                  onSave={fields => void run(async () => {
                    await request(`/api/proposals/${need.id}/need`, 'PUT', { expectedVersion: need.currentVersion, ...fields });
                    setEditingId(null);
                  })}
                  onCancel={() => setEditingId(null)} />
              ) : (
                <>
                  <div className="looking-to-buy-head">
                    <span className="looking-to-buy-title">{need.item}</span>
                    {need.budgetCents ? <span className="prompt-muted">~${formatDollars(need.budgetCents)}</span> : null}
                  </div>
                  {need.requirements ? <p className="prompt-muted break-words">{need.requirements}</p> : null}
                  <div className="cp-actions">
                    <button type="button" className="ink-button-small" disabled={disabled}
                      onClick={() => void run(async () => {
                        const result = await request<{ id: string }>(`/api/proposals/${need.id}/claim-need`, 'POST', { expectedVersion: need.currentVersion });
                        onClaimed(result.id);
                      })}>
                      Claim &amp; propose
                    </button>
                    {canManage && (
                      <button type="button" className="ghost-button" disabled={disabled} onClick={() => { setAdding(false); setEditingId(need.id); }}>
                        Edit
                      </button>
                    )}
                    {canManage && (
                      <button type="button" className="ghost-button" disabled={disabled}
                        onClick={() => void run(async () => {
                          await request(`/api/proposals/${need.id}`, 'DELETE', { expectedVersion: need.currentVersion });
                        })}>
                        Remove
                      </button>
                    )}
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
