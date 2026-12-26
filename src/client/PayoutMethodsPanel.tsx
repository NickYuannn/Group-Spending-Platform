import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  PAYOUT_METHODS,
  PAYOUT_METHOD_LABELS,
  PAYOUT_METHOD_PLACEHOLDERS,
  PAYOUT_NOT_VERIFIED_NOTICE,
  formatPayoutHandle,
  normalizePayoutHandle,
  type PayoutMethod,
  type UserPayoutMethodView,
} from '../shared/payout.js';
import { createLatestOnly } from './latest.js';

type PanelStatus = 'loading' | 'ready' | 'error';

export function PayoutMethodsPanel({ userId }: { userId: string }) {
  const [methods, setMethods] = useState<UserPayoutMethodView[]>([]);
  const [status, setStatus] = useState<PanelStatus>('loading');
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Add form state
  const [newMethod, setNewMethod] = useState<PayoutMethod>('venmo');
  const [newHandle, setNewHandle] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newIsDefault, setNewIsDefault] = useState(false);

  // Edit form state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editMethod, setEditMethod] = useState<PayoutMethod>('venmo');
  const [editHandle, setEditHandle] = useState('');
  const [editLabel, setEditLabel] = useState('');
  const [editIsDefault, setEditIsDefault] = useState(false);

  const latestLoad = useRef(createLatestOnly());

  const loadMethods = useCallback(async () => {
    const run = latestLoad.current;
    setStatus('loading');
    try {
      const result = await run(async () => {
        const response = await fetch('/api/account/payout-methods', {
          credentials: 'same-origin',
        });
        if (!response.ok) return { ok: false as const };
        const body = (await response.json().catch(() => ({}))) as { methods?: UserPayoutMethodView[] };
        return { ok: true as const, methods: Array.isArray(body.methods) ? body.methods : [] };
      });
      if (!result) return;
      if (!result.ok) {
        setStatus('error');
        return;
      }
      setMethods(result.methods);
      setStatus('ready');
    } catch {
      setStatus('error');
    }
  }, []);

  useEffect(() => {
    const run = latestLoad.current;
    void loadMethods();
    return () => {
      run.invalidate();
    };
  }, [userId, loadMethods]);

  function startEdit(entry: UserPayoutMethodView) {
    setError(null);
    setEditingId(entry.id);
    setEditMethod(entry.method);
    setEditHandle(entry.handle);
    setEditLabel(entry.label ?? '');
    setEditIsDefault(entry.isDefault);
  }

  function cancelEdit() {
    setEditingId(null);
    setError(null);
  }

  async function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const check = normalizePayoutHandle(newMethod, newHandle);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setSubmitting(true);
    try {
      const response = await fetch('/api/account/payout-methods', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          method: newMethod,
          handle: newHandle,
          label: newLabel.trim().length > 0 ? newLabel : null,
          isDefault: newIsDefault,
        }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? 'Unable to add payout method.');
        return;
      }
      setNewHandle('');
      setNewLabel('');
      setNewIsDefault(false);
      await loadMethods();
    } catch {
      setError('Unable to add payout method.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSaveEdit(event: FormEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    setError(null);
    const check = normalizePayoutHandle(editMethod, editHandle);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setBusyId(id);
    try {
      const response = await fetch(`/api/account/payout-methods/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          method: editMethod,
          handle: editHandle,
          label: editLabel.trim().length > 0 ? editLabel : null,
          isDefault: editIsDefault,
        }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? 'Unable to update payout method.');
        return;
      }
      setEditingId(null);
      await loadMethods();
    } catch {
      setError('Unable to update payout method.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(id: string) {
    setError(null);
    setBusyId(id);
    try {
      const response = await fetch(`/api/account/payout-methods/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (!response.ok && response.status !== 204) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? 'Unable to remove payout method.');
        return;
      }
      if (editingId === id) setEditingId(null);
      await loadMethods();
    } catch {
      setError('Unable to remove payout method.');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="account-section space-y-3" aria-labelledby="payout-methods-heading">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p id="payout-methods-heading" className="prompt-label">Payout methods</p>
        <span className="account-setting-soon max-w-full min-w-0 shrink break-words text-left leading-snug" style={{ flexShrink: 1 }}>{PAYOUT_NOT_VERIFIED_NOTICE}</span>
      </div>
      <p className="prompt-muted">
        Add the external payment handles or PayPal Pool links participants can use when reimbursing you directly.
        Editing or removing a method here never changes snapshots already saved on past proposal versions.
      </p>

      {error && (
        <p role="alert" className="text-sm text-red-700">{error}</p>
      )}

      {status === 'loading' && (
        <p className="prompt-muted">Loading payout methods...</p>
      )}
      {status === 'error' && (
        <p role="alert" className="prompt-muted">Unable to load payout methods right now.</p>
      )}
      {status === 'ready' && methods.length === 0 && (
        <p className="prompt-muted">No payout methods saved yet.</p>
      )}

      {status === 'ready' && methods.length > 0 && (
        <ul className="account-settings">
          {methods.map(entry => {
            const isEditing = editingId === entry.id;
            const isBusy = busyId === entry.id;
            return (
              <li key={entry.id} className="account-setting flex-col items-stretch gap-2">
                {!isEditing ? (
                  <div className="flex w-full flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="account-setting-title">{PAYOUT_METHOD_LABELS[entry.method]}</p>
                        {entry.isDefault && (
                          <span className="account-setting-soon">Default</span>
                        )}
                      </div>
                      <p className="prompt-muted break-all">
                        {formatPayoutHandle(entry.method, entry.handle)}
                        {entry.label ? ` · ${entry.label}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className="header-button"
                        disabled={isBusy}
                        onClick={() => startEdit(entry)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="header-button"
                        disabled={isBusy}
                        onClick={() => void handleDelete(entry.id)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ) : (
                  <form className="grid min-w-0 w-full gap-2" onSubmit={event => void handleSaveEdit(event, entry.id)}>
                    <div className="grid min-w-0 gap-2 sm:grid-cols-2">
                      <label className="grid min-w-0 gap-1 text-sm">
                        <span>Provider</span>
                        <select
                          className="w-full min-w-0 rounded border border-stone-300 px-2 py-1.5"
                          value={editMethod}
                          onChange={event => setEditMethod(event.target.value as PayoutMethod)}
                        >
                          {PAYOUT_METHODS.map(option => (
                            <option key={option} value={option}>{PAYOUT_METHOD_LABELS[option]}</option>
                          ))}
                        </select>
                      </label>
                      <label className="grid min-w-0 gap-1 text-sm">
                        <span>Handle or URL</span>
                        <input
                          type="text"
                          className="w-full min-w-0 rounded border border-stone-300 px-2 py-1.5"
                          value={editHandle}
                          placeholder={PAYOUT_METHOD_PLACEHOLDERS[editMethod]}
                          onChange={event => setEditHandle(event.target.value)}
                          required
                        />
                      </label>
                    </div>
                    <div className="grid min-w-0 gap-2 sm:grid-cols-2">
                      <label className="grid min-w-0 gap-1 text-sm">
                        <span>Label (optional)</span>
                        <input
                          type="text"
                          className="w-full min-w-0 rounded border border-stone-300 px-2 py-1.5"
                          maxLength={80}
                          value={editLabel}
                          placeholder="e.g. Primary personal"
                          onChange={event => setEditLabel(event.target.value)}
                        />
                      </label>
                      <label className="flex min-w-0 items-center gap-2 self-end pb-1.5 text-sm">
                        <input
                          type="checkbox"
                          checked={editIsDefault}
                          onChange={event => setEditIsDefault(event.target.checked)}
                        />
                        <span>Set as default</span>
                      </label>
                    </div>
                    {editMethod === 'paypal_pool' && (
                      <p className="prompt-muted">
                        User-provided link: only HTTPS links on paypal.com or www.paypal.com under /pools/ are accepted.
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="submit" className="header-button" disabled={isBusy}>Save changes</button>
                      <button type="button" className="header-button" disabled={isBusy} onClick={cancelEdit}>Cancel</button>
                    </div>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <form className="grid min-w-0 gap-2 border-t border-stone-200 pt-3" onSubmit={event => void handleAdd(event)}>
        <p className="prompt-label">Add payout method</p>
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          <label className="grid min-w-0 gap-1 text-sm">
            <span>Provider</span>
            <select
              className="w-full min-w-0 rounded border border-stone-300 px-2 py-1.5"
              value={newMethod}
              onChange={event => setNewMethod(event.target.value as PayoutMethod)}
            >
              {PAYOUT_METHODS.map(option => (
                <option key={option} value={option}>{PAYOUT_METHOD_LABELS[option]}</option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 gap-1 text-sm">
            <span>Handle or URL</span>
            <input
              type="text"
              className="w-full min-w-0 rounded border border-stone-300 px-2 py-1.5"
              value={newHandle}
              placeholder={PAYOUT_METHOD_PLACEHOLDERS[newMethod]}
              onChange={event => setNewHandle(event.target.value)}
              required
            />
          </label>
        </div>
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          <label className="grid min-w-0 gap-1 text-sm">
            <span>Label (optional)</span>
            <input
              type="text"
              className="w-full min-w-0 rounded border border-stone-300 px-2 py-1.5"
              maxLength={80}
              value={newLabel}
              placeholder="e.g. Primary personal"
              onChange={event => setNewLabel(event.target.value)}
            />
          </label>
          <label className="flex min-w-0 items-center gap-2 self-end pb-1.5 text-sm">
            <input
              type="checkbox"
              checked={newIsDefault}
              onChange={event => setNewIsDefault(event.target.checked)}
            />
            <span>Set as default</span>
          </label>
        </div>
        {newMethod === 'paypal_pool' && (
          <p className="prompt-muted">
            User-provided link: only HTTPS links on paypal.com or www.paypal.com under /pools/ are accepted.
          </p>
        )}
        <div>
          <button type="submit" className="header-button" disabled={submitting}>
            Add payout method
          </button>
        </div>
      </form>
    </div>
  );
}
