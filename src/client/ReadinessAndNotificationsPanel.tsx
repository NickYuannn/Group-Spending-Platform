import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  DEFAULT_REMINDER_AFTER_HOURS,
  MAX_EARLY_ACK_REASON_LENGTH,
  MAX_REMINDER_AFTER_HOURS,
  MIN_REMINDER_AFTER_HOURS,
  READINESS_NOT_BANK_VERIFIED_NOTICE,
  formatReadinessUsd,
  type InAppNotificationView,
  type NotificationPreferenceView,
  type ProposalReadinessSummary,
} from '../shared/readiness.js';
import { obligationStatusLabel } from '../shared/settlement.js';
import { createLatestOnly } from './latest.js';

type PanelStatus = 'loading' | 'ready' | 'error';

export type ReadinessAndNotificationsPanelProps = {
  proposalId?: string | null;
  currentUserId: string;
  onAcknowledge?: (summary: ProposalReadinessSummary) => void;
};

function makeKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `ack-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Accessible panel displaying manual purchase readiness, outstanding balances,
 * early-purchase acknowledgement (buyer only), and deduplicated in-app payment
 * notifications/reminders. Exported standalone for wiring after parallel merges.
 */
export function ReadinessAndNotificationsPanel({
  proposalId,
  currentUserId,
  onAcknowledge,
}: ReadinessAndNotificationsPanelProps) {
  const [readiness, setReadiness] = useState<ProposalReadinessSummary | null>(null);
  const [readinessStatus, setReadinessStatus] = useState<PanelStatus>(proposalId ? 'loading' : 'ready');
  const [readinessError, setReadinessError] = useState<string | null>(null);

  const [reason, setReason] = useState('');
  const [ackSubmitting, setAckSubmitting] = useState(false);
  const [ackError, setAckError] = useState<string | null>(null);

  const [notifications, setNotifications] = useState<InAppNotificationView[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [prefs, setPrefs] = useState<NotificationPreferenceView>({
    paymentActivityEnabled: true,
    reminderEnabled: true,
    reminderAfterHours: DEFAULT_REMINDER_AFTER_HOURS,
    updatedAt: null,
  });
  const [notifStatus, setNotifStatus] = useState<PanelStatus>('loading');
  const [notifError, setNotifError] = useState<string | null>(null);
  const [prefsSaving, setPrefsSaving] = useState(false);
  const [prefsMessage, setPrefsMessage] = useState<string | null>(null);

  const latestReadiness = useRef(createLatestOnly());
  const latestNotifs = useRef(createLatestOnly());

  const loadReadiness = useCallback(async (targetProposalId: string) => {
    const run = latestReadiness.current;
    setReadinessStatus('loading');
    setReadinessError(null);
    try {
      const result = await run(async () => {
        const res = await fetch(`/api/proposals/${encodeURIComponent(targetProposalId)}/readiness`, {
          credentials: 'same-origin',
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          return { ok: false as const, error: body.error ?? 'Unable to load purchase readiness.' };
        }
        const data = (await res.json()) as ProposalReadinessSummary;
        return { ok: true as const, data };
      });
      if (!result) return;
      if (!result.ok) {
        setReadiness(null);
        setReadinessError(result.error);
        setReadinessStatus('error');
        return;
      }
      setReadiness(result.data);
      setReadinessStatus('ready');
    } catch {
      setReadinessError('Unable to load purchase readiness.');
      setReadinessStatus('error');
    }
  }, []);

  const loadNotifications = useCallback(async () => {
    const run = latestNotifs.current;
    setNotifStatus('loading');
    setNotifError(null);
    try {
      const result = await run(async () => {
        const res = await fetch('/api/notifications', { credentials: 'same-origin' });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          return { ok: false as const, error: body.error ?? 'Unable to load notifications.' };
        }
        const data = (await res.json()) as {
          notifications: InAppNotificationView[];
          unreadCount: number;
          preferences: NotificationPreferenceView;
        };
        return { ok: true as const, data };
      });
      if (!result) return;
      if (!result.ok) {
        setNotifError(result.error);
        setNotifStatus('error');
        return;
      }
      setNotifications(Array.isArray(result.data.notifications) ? result.data.notifications : []);
      setUnreadCount(Number(result.data.unreadCount ?? 0));
      if (result.data.preferences) setPrefs(result.data.preferences);
      setNotifStatus('ready');
    } catch {
      setNotifError('Unable to load notifications.');
      setNotifStatus('error');
    }
  }, []);

  useEffect(() => {
    const run = latestReadiness.current;
    if (proposalId) {
      void loadReadiness(proposalId);
    } else {
      setReadiness(null);
      setReadinessStatus('ready');
      setReadinessError(null);
    }
    return () => {
      run.invalidate();
    };
  }, [proposalId, currentUserId, loadReadiness]);

  useEffect(() => {
    const run = latestNotifs.current;
    void loadNotifications();
    return () => {
      run.invalidate();
    };
  }, [currentUserId, loadNotifications]);

  async function handleAcknowledgeEarly(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!readiness) return;
    setAckError(null);
    setAckSubmitting(true);
    try {
      const res = await fetch(`/api/proposals/${encodeURIComponent(readiness.proposalId)}/readiness/acknowledge-early`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: readiness.version,
          idempotencyKey: makeKey(),
          reason: reason.trim().length > 0 ? reason.trim() : undefined,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as ProposalReadinessSummary & { error?: string };
      if (!res.ok) {
        setAckError(body.error ?? 'Unable to record early-purchase acknowledgement.');
        return;
      }
      setReadiness(body);
      setReason('');
      onAcknowledge?.(body);
    } catch {
      setAckError('Unable to record early-purchase acknowledgement.');
    } finally {
      setAckSubmitting(false);
    }
  }

  async function handleMarkRead(notificationId: string) {
    try {
      const res = await fetch(`/api/notifications/${encodeURIComponent(notificationId)}/read`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (!res.ok) return;
      const body = (await res.json()) as { notification: InAppNotificationView };
      setNotifications(prev =>
        prev.map(item => (item.id === notificationId ? body.notification : item)),
      );
      setUnreadCount(prev => Math.max(0, prev - 1));
    } catch {
      // Leave unread state unchanged on transient network error.
    }
  }

  async function handleSavePreferences(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPrefsSaving(true);
    setPrefsMessage(null);
    try {
      const res = await fetch('/api/account/notification-preferences', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          paymentActivityEnabled: prefs.paymentActivityEnabled,
          reminderEnabled: prefs.reminderEnabled,
          reminderAfterHours: prefs.reminderAfterHours,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        preferences?: NotificationPreferenceView;
        error?: string;
      };
      if (!res.ok || !body.preferences) {
        setPrefsMessage(body.error ?? 'Unable to save notification preferences.');
        return;
      }
      setPrefs(body.preferences);
      setPrefsMessage('Preferences saved.');
    } catch {
      setPrefsMessage('Unable to save notification preferences.');
    } finally {
      setPrefsSaving(false);
    }
  }

  return (
    <section className="min-w-0 space-y-4" aria-label="Purchase readiness and notifications">
      <div className="min-w-0 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
        <strong>Not bank-verified:</strong> {READINESS_NOT_BANK_VERIFIED_NOTICE}
      </div>

      {proposalId ? (
        <div className="min-w-0 rounded border border-slate-200 bg-white p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <h3 className="text-base font-semibold text-slate-900">Manual purchase readiness</h3>
            <div className="flex flex-wrap items-center gap-2">
              {readiness?.sandboxIsolated ? (
                <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                  Sandbox isolated
                </span>
              ) : readiness?.isReadyToPurchase ? (
                <span className="rounded bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-900">
                  All shares recipient-confirmed
                </span>
              ) : readiness ? (
                <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
                  Outstanding balances remain
                </span>
              ) : null}
              <button
                type="button"
                className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-800"
                onClick={() => {
                  if (proposalId) void loadReadiness(proposalId);
                }}
              >
                Refresh readiness
              </button>
            </div>
          </div>

          {readinessStatus === 'loading' ? (
            <p className="text-sm text-slate-600">Loading readiness summary…</p>
          ) : readinessStatus === 'error' ? (
            <p className="text-sm text-red-700" role="alert">{readinessError}</p>
          ) : readiness ? (
            <div className="min-w-0 space-y-3">
              <p className="text-xs text-slate-600">{readiness.notice}</p>

              {readiness.priceOrDestinationChange.hasChange && readiness.priceOrDestinationChange.notice ? (
                <div className="rounded border border-orange-300 bg-orange-50 p-2.5 text-xs text-orange-950" role="status">
                  {readiness.priceOrDestinationChange.notice}
                </div>
              ) : null}

              {!readiness.sandboxIsolated ? (
                <>
                  <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
                    <div className="min-w-0 rounded border border-slate-100 bg-slate-50 p-2">
                      <dt className="text-xs text-slate-500">Buyer own share</dt>
                      <dd className="font-medium text-slate-900">{formatReadinessUsd(readiness.buyerShareCents)}</dd>
                    </div>
                    <div className="min-w-0 rounded border border-slate-100 bg-slate-50 p-2">
                      <dt className="text-xs text-slate-500">Others owed</dt>
                      <dd className="font-medium text-slate-900">{formatReadinessUsd(readiness.totals.owedCents)}</dd>
                    </div>
                    <div className="min-w-0 rounded border border-slate-100 bg-slate-50 p-2">
                      <dt className="text-xs text-slate-500">Confirmed</dt>
                      <dd className="font-medium text-slate-900">{formatReadinessUsd(readiness.totals.netConfirmedCents)}</dd>
                    </div>
                    <div className="min-w-0 rounded border border-slate-100 bg-slate-50 p-2">
                      <dt className="text-xs text-slate-500">Outstanding</dt>
                      <dd className="font-medium text-slate-900">{formatReadinessUsd(readiness.totals.outstandingCents)}</dd>
                    </div>
                  </dl>

                  <div className="min-w-0 overflow-x-auto">
                    <ul className="min-w-0 divide-y divide-slate-200 text-sm">
                      {readiness.obligations.map(obligation => (
                        <li key={obligation.participantId} className="flex flex-wrap items-center justify-between gap-2 py-2 min-w-0">
                          <div className="min-w-0">
                            <span className="font-medium text-slate-900 break-words">{obligation.displayName}</span>
                            <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700">
                              {obligation.kind === 'guest' ? 'Guest' : 'Member'}
                            </span>
                            <span className="ml-1 rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-900">
                              {obligationStatusLabel(obligation.status)}
                            </span>
                            {obligation.isReminderEligible ? (
                              <span className="ml-1 rounded bg-orange-100 px-1.5 py-0.5 text-xs text-orange-900">
                                Review reminder due
                              </span>
                            ) : null}
                          </div>
                          <div className="text-xs text-slate-700 tabular-nums">
                            Owed {formatReadinessUsd(obligation.owedCents)} · Confirmed {formatReadinessUsd(obligation.netConfirmedCents)} · Outstanding {formatReadinessUsd(obligation.outstandingCents)}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>

                  {readiness.earlyAck ? (
                    <div className="rounded border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-800">
                      Buyer acknowledged purchasing early with {formatReadinessUsd(readiness.earlyAck.outstandingCents)} outstanding
                      {readiness.earlyAck.reason ? ` — "${readiness.earlyAck.reason}"` : ''}.
                      {' '}Outstanding balances remain payable and open.
                    </div>
                  ) : null}

                  {readiness.canAcknowledgeEarly ? (
                    <form className="min-w-0 space-y-2 border-t border-slate-200 pt-3" onSubmit={handleAcknowledgeEarly}>
                      <p className="text-xs text-slate-700">
                        You can acknowledge purchasing before every share is recipient-confirmed. Unpaid and unreviewed balances stay open.
                      </p>
                      <label className="block text-xs font-medium text-slate-700">
                        Optional note
                        <input
                          type="text"
                          value={reason}
                          onChange={e => setReason(e.target.value)}
                          maxLength={MAX_EARLY_ACK_REASON_LENGTH}
                          placeholder="e.g. Ordering now to lock the deal; friends reimbursing Friday"
                          className="mt-1 w-full rounded border border-slate-300 px-2.5 py-1.5 text-sm"
                        />
                      </label>
                      {ackError ? <p className="text-xs text-red-700" role="alert">{ackError}</p> : null}
                      <button
                        type="submit"
                        disabled={ackSubmitting}
                        className="rounded bg-slate-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                      >
                        Acknowledge early purchase
                      </button>
                    </form>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="min-w-0 rounded border border-slate-200 bg-white p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <h3 className="text-base font-semibold text-slate-900">Payment notifications</h3>
            <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
              {unreadCount} unread
            </span>
          </div>
          <button
            type="button"
            className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-800"
            onClick={() => {
              void loadNotifications();
            }}
          >
            Refresh notifications
          </button>
        </div>

        {notifStatus === 'loading' ? (
          <p className="text-sm text-slate-600">Loading notifications…</p>
        ) : notifStatus === 'error' ? (
          <p className="text-sm text-red-700" role="alert">{notifError}</p>
        ) : notifications.length === 0 ? (
          <p className="text-sm text-slate-600">No payment notifications or reminders right now.</p>
        ) : (
          <ul className="min-w-0 divide-y divide-slate-200">
            {notifications.map(item => (
              <li key={item.id} className="flex flex-wrap items-start justify-between gap-2 py-2.5 min-w-0">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium text-slate-900 break-words">{item.title}</span>
                    {!item.readAt ? (
                      <span className="rounded bg-blue-100 px-1.5 py-0.5 text-xs font-medium text-blue-900">
                        Unread
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-xs text-slate-700 break-words">{item.body}</p>
                </div>
                {!item.readAt ? (
                  <button
                    type="button"
                    className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-800"
                    onClick={() => {
                      void handleMarkRead(item.id);
                    }}
                  >
                    Mark as read
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        <form className="min-w-0 space-y-2 border-t border-slate-200 pt-3" onSubmit={handleSavePreferences}>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
            Reminder preferences (in-app only, zero cost)
          </h4>
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={prefs.paymentActivityEnabled}
                onChange={e => setPrefs(prev => ({ ...prev, paymentActivityEnabled: e.target.checked }))}
              />
              <span>Payment activity alerts</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={prefs.reminderEnabled}
                onChange={e => setPrefs(prev => ({ ...prev, reminderEnabled: e.target.checked }))}
              />
              <span>Unreviewed report reminders</span>
            </label>
            <label className="flex items-center gap-2">
              <span>Remind after (hours)</span>
              <input
                type="number"
                min={MIN_REMINDER_AFTER_HOURS}
                max={MAX_REMINDER_AFTER_HOURS}
                value={prefs.reminderAfterHours}
                onChange={e => setPrefs(prev => ({
                  ...prev,
                  reminderAfterHours: Number(e.target.value) || DEFAULT_REMINDER_AFTER_HOURS,
                }))}
                className="w-20 rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
          </div>
          {prefsMessage ? <p className="text-xs text-slate-700" role="status">{prefsMessage}</p> : null}
          <button
            type="submit"
            disabled={prefsSaving}
            className="rounded border border-slate-300 px-3 py-1 text-xs font-medium text-slate-800 disabled:opacity-50"
          >
            Save preferences
          </button>
        </form>
      </div>
    </section>
  );
}
