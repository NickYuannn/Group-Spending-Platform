import { useEffect, useId, useRef, useState } from 'react';
import { createLatestOnly } from './latest.js';
import { GroupGuestAccessPanel } from './GroupGuestAccessPanel.js';

export type GroupDeletionCounts = {
  members: number;
  pendingInvites: number;
  pendingLinkInvites: number;
  pendingDirectInvites: number;
  pendingPrivateInvites: number;
  groupGuestMembers: number;
  transactionGuestInvites: number;
  transactionGuestSessions: number;
  transactionPreviewLinks: number;
  receiptAttachments: number;
  draftProposals: number;
  draftReceipts: number;
  protectedProposals: number;
  protectedReceipts: number;
  outstandingCents: number;
  externalPendingRefundCents: number;
  sandboxAvailableCents: number;
  sandboxRemainingCents: number;
  sandboxPendingRefundCents: number;
  auditEvents: number;
  settlementEvents: number;
};

export type GroupDeletionStatus = {
  groupId: string;
  groupName: string;
  canDelete: boolean;
  archived: boolean;
  archivedAt: string | null;
  reasons: string[];
  counts: GroupDeletionCounts;
};

type Step = 'idle' | 'loading' | 'review_delete' | 'confirm_delete' | 'confirm_archive';

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

export function GroupSettingsPanel({
  group,
  onDeleted,
  onArchived,
  onRestored,
}: {
  group: { id: string; name: string; ownerId: string; archivedAt: string | null };
  onDeleted: (groupId: string, groupName: string) => Promise<void> | void;
  onArchived: (groupId: string, groupName: string, archivedAt: string) => Promise<void> | void;
  onRestored: (groupId: string, groupName: string) => Promise<void> | void;
}) {
  const headingId = useId();
  const confirmInputId = useId();
  const latestStatus = useRef(createLatestOnly());
  const mountedGroupId = useRef(group.id);
  const [step, setStep] = useState<Step>('idle');
  const [status, setStatus] = useState<GroupDeletionStatus | null>(null);
  const [confirmName, setConfirmName] = useState('');
  const [busy, setBusy] = useState(false);
  const [panelError, setPanelError] = useState('');

  const isArchived = group.archivedAt !== null;

  useEffect(() => {
    mountedGroupId.current = group.id;
    latestStatus.current.invalidate();
    setStep('idle');
    setStatus(null);
    setConfirmName('');
    setBusy(false);
    setPanelError('');
  }, [group.id]);

  async function loadDeletionStatus(next: 'review_delete' | 'confirm_archive' = 'review_delete') {
    const requestedGroupId = group.id;
    setPanelError('');
    setConfirmName('');
    setStep('loading');
    try {
      const data = await latestStatus.current(async () => {
        const response = await fetch(`/api/groups/${requestedGroupId}/deletion-status`);
        if (!response.ok) {
          const body = await response.json().catch(() => null) as { error?: string } | null;
          throw new Error(body?.error ?? 'Could not check group deletion eligibility.');
        }
        return await response.json() as GroupDeletionStatus;
      });
      if (data && mountedGroupId.current === requestedGroupId) {
        setStatus(data);
        setStep(next);
      }
    } catch (error) {
      if (mountedGroupId.current === requestedGroupId) {
        setPanelError(error instanceof Error ? error.message : 'Could not check group deletion eligibility.');
        setStep('idle');
      }
    }
  }

  function resetFlow() {
    latestStatus.current.invalidate();
    setStep('idle');
    setConfirmName('');
    setPanelError('');
  }

  async function handleArchive() {
    const requestedGroupId = group.id;
    setBusy(true);
    setPanelError('');
    try {
      const response = await fetch(`/api/groups/${requestedGroupId}/archive`, { method: 'POST' });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? 'Could not archive this group.');
      }
      const updated = await response.json() as { archivedAt: string };
      if (mountedGroupId.current === requestedGroupId) {
        setStep('idle');
        setStatus(null);
      }
      await onArchived(requestedGroupId, group.name, updated.archivedAt);
    } catch (error) {
      if (mountedGroupId.current === requestedGroupId) {
        setPanelError(error instanceof Error ? error.message : 'Could not archive this group.');
      }
    } finally {
      if (mountedGroupId.current === requestedGroupId) setBusy(false);
    }
  }

  async function handleRestore() {
    const requestedGroupId = group.id;
    setBusy(true);
    setPanelError('');
    try {
      const response = await fetch(`/api/groups/${requestedGroupId}/restore`, { method: 'POST' });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? 'Could not restore this group.');
      }
      if (mountedGroupId.current === requestedGroupId) {
        setStep('idle');
        setStatus(null);
      }
      await onRestored(requestedGroupId, group.name);
    } catch (error) {
      if (mountedGroupId.current === requestedGroupId) {
        setPanelError(error instanceof Error ? error.message : 'Could not restore this group.');
      }
    } finally {
      if (mountedGroupId.current === requestedGroupId) setBusy(false);
    }
  }

  async function handleConfirmDelete() {
    if (confirmName !== group.name) return;
    const requestedGroupId = group.id;
    setBusy(true);
    setPanelError('');
    try {
      const response = await fetch(`/api/groups/${requestedGroupId}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmName }),
      });
      if (response.status === 409) {
        const body = await response.json().catch(() => null) as { error?: string; status?: GroupDeletionStatus } | null;
        if (mountedGroupId.current === requestedGroupId) {
          setConfirmName('');
          if (body?.status) {
            setStatus(body.status);
            setStep('review_delete');
          } else {
            await loadDeletionStatus();
          }
          setPanelError(body?.error ?? 'Group eligibility changed. Review the updated records below.');
        }
        return;
      }
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? 'Could not delete this group.');
      }
      await onDeleted(requestedGroupId, group.name);
    } catch (error) {
      if (mountedGroupId.current === requestedGroupId) {
        setPanelError(error instanceof Error ? error.message : 'Could not delete this group.');
      }
    } finally {
      if (mountedGroupId.current === requestedGroupId) setBusy(false);
    }
  }

  return (
    <section className="group-settings-panel" aria-labelledby={headingId}>
      <div className="group-settings-header">
        <div className="group-settings-title-row">
          <h4 id={headingId} className="group-settings-heading">Group settings</h4>
          {isArchived && <span className="group-archived-pill">Archived</span>}
        </div>
        <p className="prompt-muted group-settings-note">
          {isArchived
            ? 'This group is archived. Restore it to resume new proposals, receipts, and invitations.'
            : 'Archive to pause new activity while keeping history, or permanently delete only if unused.'}
        </p>
      </div>

      {panelError && <p className="error-text" role="alert">{panelError}</p>}

      {step === 'idle' && <GroupGuestAccessPanel key={group.id} groupId={group.id} archived={isArchived} />}

      {step === 'idle' && (
        <div className="row-actions">
          {isArchived ? (
            <button type="button" className="ghost-button" disabled={busy} onClick={() => void handleRestore()}>
              {busy ? 'Restoring…' : 'Restore group'}
            </button>
          ) : (
            <button
              type="button"
              className="ghost-button"
              disabled={busy}
              onClick={() => void loadDeletionStatus('confirm_archive')}
            >
              Archive group
            </button>
          )}
          <button
            type="button"
            className="text-button group-danger-trigger"
            disabled={busy}
            onClick={() => void loadDeletionStatus()}
          >
            Delete group
          </button>
        </div>
      )}

      {step === 'loading' && (
        <div className="group-settings-box" role="status">
          <p className="prompt-muted">Checking group records and deletion eligibility…</p>
          <button type="button" className="text-button" onClick={resetFlow}>Cancel</button>
        </div>
      )}

      {step === 'confirm_archive' && status && (
        <div className="group-settings-box" role="region" aria-label="Confirm group archive">
          <p className="group-settings-subhead">Archive “{group.name}”?</p>
          <p className="prompt-muted">
            New proposals, receipts, and invitations will be blocked. Existing obligations, confirmations,
            reimbursements, disputes, and history stay intact and accessible to current members.
          </p>
          <ul className="group-settings-list">
            <li>{plural(status.counts.protectedProposals, 'protected proposal')} retained</li>
            <li>{plural(status.counts.protectedReceipts, 'protected receipt')} retained</li>
            <li>{plural(status.counts.auditEvents, 'audit event')} retained</li>
            <li>{plural(status.counts.settlementEvents, 'settlement event')} retained</li>
            <li>Outstanding balance retained: {formatUsd(status.counts.outstandingCents)}</li>
            {status.counts.externalPendingRefundCents > 0 && <li>Pending reported refund requests: {formatUsd(status.counts.externalPendingRefundCents)}</li>}
            {status.counts.sandboxAvailableCents > 0 && <li>Available simulated contributions: {formatUsd(status.counts.sandboxAvailableCents)}</li>}
            {status.counts.sandboxRemainingCents > 0 && <li>Remaining simulated contributions: {formatUsd(status.counts.sandboxRemainingCents)}</li>}
            {status.counts.sandboxPendingRefundCents > 0 && <li>Pending simulated refunds: {formatUsd(status.counts.sandboxPendingRefundCents)}</li>}
          </ul>
          <div className="row-actions">
            <button type="button" className="ink-button-small" disabled={busy} onClick={() => void handleArchive()}>
              {busy ? 'Archiving…' : 'Confirm archive'}
            </button>
            <button type="button" className="ghost-button" disabled={busy} onClick={resetFlow}>Cancel</button>
          </div>
        </div>
      )}

      {step === 'review_delete' && status && (
        <div className="group-settings-box" role="region" aria-label="Group deletion eligibility">
          {status.canDelete ? (
            <>
              <p className="group-settings-subhead">Delete “{group.name}” permanently?</p>
              <p className="prompt-muted">
                This group has no submitted proposals, confirmed receipts, or protected financial history.
                Permanent deletion will remove:
              </p>
              <ul className="group-settings-list">
                <li>{plural(status.counts.members, 'member', 'members')} (membership records only; accounts stay intact)</li>
                <li>{plural(status.counts.pendingInvites, 'pending invitation')}</li>
                {status.counts.groupGuestMembers > 0 && (
                  <li>{plural(status.counts.groupGuestMembers, 'group guest session')}</li>
                )}
                <li>{plural(status.counts.draftProposals, 'draft proposal')}</li>
                <li>{plural(status.counts.draftReceipts, 'unconfirmed receipt')}</li>
                {status.counts.transactionGuestInvites > 0 && <li>{plural(status.counts.transactionGuestInvites, 'transaction guest invitation')}</li>}
                {status.counts.transactionGuestSessions > 0 && <li>{plural(status.counts.transactionGuestSessions, 'transaction guest session')}</li>}
                {status.counts.transactionPreviewLinks > 0 && <li>{plural(status.counts.transactionPreviewLinks, 'transaction preview link')}</li>}
                {status.counts.receiptAttachments > 0 && <li>{plural(status.counts.receiptAttachments, 'receipt attachment')}</li>}
              </ul>
              <div className="row-actions">
                <button
                  type="button"
                  className="danger-button"
                  disabled={busy}
                  onClick={() => { setPanelError(''); setConfirmName(''); setStep('confirm_delete'); }}
                >
                  Continue to delete
                </button>
                {!isArchived && (
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={busy}
                    onClick={() => { setPanelError(''); setStep('confirm_archive'); }}
                  >
                    Archive instead
                  </button>
                )}
                <button type="button" className="text-button" disabled={busy} onClick={resetFlow}>Cancel</button>
              </div>
            </>
          ) : (
            <>
              <p className="group-settings-subhead">Only archiving is available for “{group.name}”</p>
              <p className="prompt-muted">
                This group cannot be permanently deleted because protected records or history must be preserved:
              </p>
              <ul className="group-settings-list">
                {status.reasons.map(reason => <li key={reason}>{reason}</li>)}
                {status.counts.protectedProposals > 0 && (
                  <li>{plural(status.counts.protectedProposals, 'protected proposal')}</li>
                )}
                {status.counts.protectedReceipts > 0 && (
                  <li>{plural(status.counts.protectedReceipts, 'protected receipt')}</li>
                )}
                {status.counts.outstandingCents > 0 && (
                  <li>Outstanding balance retained: {formatUsd(status.counts.outstandingCents)}</li>
                )}
              </ul>
              <div className="row-actions">
                {!isArchived && (
                  <button
                    type="button"
                    className="ink-button-small"
                    disabled={busy}
                    onClick={() => { setPanelError(''); setStep('confirm_archive'); }}
                  >
                    Archive group instead
                  </button>
                )}
                <button type="button" className="ghost-button" disabled={busy} onClick={resetFlow}>Cancel</button>
              </div>
            </>
          )}
        </div>
      )}

      {step === 'confirm_delete' && (
        <div className="group-settings-box group-settings-danger-box" role="region" aria-label="Confirm permanent group deletion">
          <p className="group-settings-subhead">Confirm permanent deletion</p>
          <p className="prompt-muted">
            This action cannot be undone. Type <strong>{group.name}</strong> exactly to permanently delete this group.
          </p>
          <label className="group-confirm-label" htmlFor={confirmInputId}>
            Group name
            <input
              id={confirmInputId}
              type="text"
              value={confirmName}
              onChange={event => setConfirmName(event.target.value)}
              placeholder={group.name}
              autoComplete="off"
              disabled={busy}
            />
          </label>
          <div className="row-actions">
            <button
              type="button"
              className="danger-button"
              disabled={busy || confirmName !== group.name}
              onClick={() => void handleConfirmDelete()}
            >
              {busy ? 'Deleting…' : 'Permanently delete group'}
            </button>
            <button type="button" className="ghost-button" disabled={busy} onClick={resetFlow}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}
