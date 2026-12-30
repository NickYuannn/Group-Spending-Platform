import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createLatestOnly } from './latest.js';

type DeletionBlocker = {
  groupId: string;
  groupName: string;
  memberCount: number;
  members: Array<{ id: string; name: string }>;
  reason: string;
};

type SoloGroupAction = {
  groupId: string;
  groupName: string;
  action: 'delete' | 'archive';
  reasons: string[];
};

type DeletionStatus = {
  canDelete: boolean;
  blockers: DeletionBlocker[];
  soloGroups: SoloGroupAction[];
};

export function AccountDataPanel({
  userId,
  active = true,
  onAccountDeleted,
}: {
  userId: string;
  active?: boolean;
  onAccountDeleted?: () => void;
}) {
  const [exportPassword, setExportPassword] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportNotice, setExportNotice] = useState('');
  const [exportError, setExportError] = useState('');

  const [status, setStatus] = useState<DeletionStatus | null>(null);
  const [statusState, setStatusState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [transferTargets, setTransferTargets] = useState<Record<string, string>>({});
  const [transferBusyId, setTransferBusyId] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [deleteNotice, setDeleteNotice] = useState('');
  const latestStatus = useRef(createLatestOnly());

  const loadDeletionStatus = useCallback(async () => {
    const run = latestStatus.current;
    setStatusState('loading');
    try {
      const result = await run(async () => {
        const res = await fetch('/api/account/deletion-status', {
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!res.ok) return { ok: false as const };
        const data = await res.json().catch(() => null) as DeletionStatus | null;
        return data ? { ok: true as const, data } : { ok: false as const };
      });
      if (result === undefined) return;
      if (!result.ok) {
        setStatusState('error');
        return;
      }
      setStatus(result.data);
      setTransferTargets(prev => {
        const next = { ...prev };
        for (const blocker of result.data.blockers) {
          const validCurrent = blocker.members.some(member => member.id === next[blocker.groupId]);
          if (!validCurrent && blocker.members[0]) {
            next[blocker.groupId] = blocker.members[0].id;
          }
        }
        return next;
      });
      setStatusState('ready');
    } catch {
      setStatusState('error');
    }
  }, []);

  useEffect(() => {
    const run = latestStatus.current;
    if (!active) return;
    void loadDeletionStatus();
    return () => { run.invalidate(); };
  }, [userId, active, loadDeletionStatus]);

  async function handleExport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setExportError('');
    setExportNotice('');
    setExportBusy(true);
    try {
      const response = await fetch('/api/account/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ password: exportPassword }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        setExportError(body?.error ?? 'Could not export your data.');
        return;
      }
      const blob = await response.blob();
      const disposition = response.headers.get('content-disposition') ?? '';
      const filenameMatch = disposition.match(/filename="([^"]+)"/);
      const filename = filenameMatch?.[1] ?? `account-export-${new Date().toISOString().slice(0, 10)}.json`;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setExportPassword('');
      setExportNotice(`Downloaded ${filename}.`);
    } catch {
      setExportError('Could not export your data.');
    } finally {
      setExportBusy(false);
    }
  }

  async function handleTransfer(groupId: string) {
    const newOwnerId = transferTargets[groupId];
    if (!newOwnerId) return;
    setTransferBusyId(groupId);
    setDeleteError('');
    setDeleteNotice('');
    try {
      const response = await fetch(`/api/groups/${groupId}/transfer-ownership`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ newOwnerId }),
      });
      const body = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) {
        setDeleteError(body?.error ?? 'Could not transfer group ownership.');
        return;
      }
      setDeleteNotice('Group ownership transferred.');
      await loadDeletionStatus();
    } catch {
      setDeleteError('Could not transfer group ownership.');
    } finally {
      setTransferBusyId(null);
    }
  }

  async function handleDelete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setDeleteError('');
    setDeleteNotice('');
    if (deleteConfirm !== 'DELETE') {
      setDeleteError('Type DELETE in all caps to confirm account deletion.');
      return;
    }
    setDeleteBusy(true);
    try {
      const response = await fetch('/api/account/delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ password: deletePassword, confirm: 'DELETE' }),
      });
      const body = await response.json().catch(() => null) as { deleted?: boolean; error?: string } | null;
      if (!response.ok || !body?.deleted) {
        setDeleteError(body?.error ?? 'Could not delete your account.');
        return;
      }
      setDeletePassword('');
      setDeleteConfirm('');
      onAccountDeleted?.();
    } catch {
      setDeleteError('Could not delete your account.');
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="account-section space-y-5" aria-labelledby="account-data-heading">
      <div className="space-y-1">
        <p id="account-data-heading" className="prompt-label">Data &amp; privacy</p>
        <p className="prompt-muted">
          Download a copy of your account data or permanently delete your account.
        </p>
      </div>

      <form className="space-y-3" aria-label="Export account data" onSubmit={event => void handleExport(event)}>
        <h4 className="account-setting-title">Export your data</h4>
        <p className="prompt-muted">
          Generates a JSON file containing your profile, groups, proposals, receipts, reimbursements, notifications, and saved guest participation. Excludes credentials, tokens, other users&apos; private details, and binary attachment images.
        </p>
        <label className="block">
          Current password to confirm export
          <input
            type="password"
            value={exportPassword}
            autoComplete="current-password"
            required
            onChange={event => setExportPassword(event.target.value)}
          />
        </label>
        {exportError && <p className="error-text" role="alert">{exportError}</p>}
        {exportNotice && <p className="status-banner" role="status">{exportNotice}</p>}
        <button type="submit" className="ghost-button" disabled={exportBusy}>
          {exportBusy ? 'Preparing export…' : 'Download data export'}
        </button>
      </form>

      <div className="group-settings-box group-settings-danger-box space-y-3" aria-labelledby="delete-account-heading">
        <h4 id="delete-account-heading" className="group-settings-subhead">Delete account</h4>
        <p className="group-settings-note">
          Deleting your account signs out all sessions, removes your password, profile email, friendships, notifications, and saved payout methods, and replaces your name on shared records with <strong>Deleted user</strong>. Append-only financial records and previously issued payout snapshots remain retained so counterparties&apos; histories and claims are not corrupted. Deleting your account does not mark unpaid balances as paid or erase external backups immediately.
        </p>

        {statusState === 'loading' && <p className="prompt-muted" role="status">Checking account deletion eligibility…</p>}
        {statusState === 'error' && (
          <p className="error-text" role="alert">
            Unable to check deletion eligibility.{' '}
            <button type="button" className="text-button" onClick={() => void loadDeletionStatus()}>Try again</button>
          </p>
        )}

        {statusState === 'ready' && status && status.blockers.length > 0 && (
          <div className="space-y-2">
            <p className="error-text" role="alert">
              Transfer ownership of these active shared groups before deleting your account:
            </p>
            <ul className="group-settings-list">
              {status.blockers.map(blocker => (
                <li key={blocker.groupId} className="space-y-2">
                  <span><strong>{blocker.groupName}</strong> ({blocker.memberCount} members)</span>
                  <div className="row-actions">
                    <label className="sr-only" htmlFor={`transfer-${blocker.groupId}`}>
                      New owner for {blocker.groupName}
                    </label>
                    <select
                      id={`transfer-${blocker.groupId}`}
                      value={transferTargets[blocker.groupId] ?? ''}
                      onChange={event => setTransferTargets(prev => ({ ...prev, [blocker.groupId]: event.target.value }))}
                    >
                      {blocker.members.map(member => (
                        <option key={member.id} value={member.id}>{member.name}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="ghost-button"
                      disabled={transferBusyId === blocker.groupId}
                      onClick={() => void handleTransfer(blocker.groupId)}
                    >
                      {transferBusyId === blocker.groupId ? 'Transferring…' : 'Transfer ownership'}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {statusState === 'ready' && status && status.soloGroups.length > 0 && (
          <div className="space-y-1">
            <p className="prompt-muted">Solo groups you own:</p>
            <ul className="group-settings-list">
              {status.soloGroups.map(solo => (
                <li key={solo.groupId}>
                  <strong>{solo.groupName}</strong> — will be {solo.action === 'delete' ? 'deleted' : 'archived to preserve shared history'}.
                </li>
              ))}
            </ul>
          </div>
        )}

        {deleteError && <p className="error-text" role="alert">{deleteError}</p>}
        {deleteNotice && <p className="status-banner" role="status">{deleteNotice}</p>}

        {!deleteOpen ? (
          <button
            type="button"
            className="ghost-button group-danger-trigger"
            disabled={statusState !== 'ready' || !status?.canDelete}
            onClick={() => {
              setDeleteOpen(true);
              setDeleteError('');
              setDeleteNotice('');
            }}
          >
            Delete account
          </button>
        ) : (
          <form className="space-y-3" aria-label="Confirm account deletion" onSubmit={event => void handleDelete(event)}>
            <label className="group-confirm-label">
              Current password
              <input
                type="password"
                value={deletePassword}
                autoComplete="current-password"
                required
                onChange={event => setDeletePassword(event.target.value)}
              />
            </label>
            <label className="group-confirm-label">
              Type DELETE to confirm
              <input
                type="text"
                value={deleteConfirm}
                autoComplete="off"
                required
                onChange={event => setDeleteConfirm(event.target.value)}
              />
            </label>
            <div className="row-actions">
              <button type="submit" className="danger-button" disabled={deleteBusy || deleteConfirm !== 'DELETE'}>
                {deleteBusy ? 'Deleting…' : 'Confirm delete account'}
              </button>
              <button
                type="button"
                className="ghost-button"
                disabled={deleteBusy}
                onClick={() => {
                  setDeleteOpen(false);
                  setDeletePassword('');
                  setDeleteConfirm('');
                  setDeleteError('');
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
