import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createLatestOnly } from './latest.js';
import type { AccountUser } from './Account.js';

type NotificationPreferences = {
  paymentActivityEnabled: boolean;
  reminderEnabled: boolean;
  reminderAfterHours: number;
};

export function AccountSettingsPanel({
  user,
  onUserUpdated,
}: {
  user: AccountUser;
  onUserUpdated?: (updated: AccountUser) => void;
}) {
  const [nameInput, setNameInput] = useState(user.name);
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileNotice, setProfileNotice] = useState('');
  const [profileError, setProfileError] = useState('');

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(true);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordNotice, setPasswordNotice] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [revokeBusy, setRevokeBusy] = useState(false);

  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [prefsStatus, setPrefsStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [prefsBusy, setPrefsBusy] = useState(false);
  const [prefsNotice, setPrefsNotice] = useState('');
  const [prefsError, setPrefsError] = useState('');
  const [hoursInput, setHoursInput] = useState('24');
  const latestPrefs = useRef(createLatestOnly());

  useEffect(() => {
    setNameInput(user.name);
  }, [user.name]);

  useEffect(() => {
    const run = latestPrefs.current;
    setPrefsStatus('loading');
    setPrefsError('');
    void (async () => {
      try {
        const result = await run(async () => {
          const response = await fetch('/api/account/notification-preferences', {
            credentials: 'same-origin',
            cache: 'no-store',
          });
          if (!response.ok) return { ok: false as const };
          const body = await response.json().catch(() => null) as { preferences?: NotificationPreferences } | null;
          return body?.preferences
            ? { ok: true as const, preferences: body.preferences }
            : { ok: false as const };
        });
        if (result === undefined) return;
        if (!result.ok) {
          setPrefsStatus('error');
          return;
        }
        setPrefs(result.preferences);
        setHoursInput(String(result.preferences.reminderAfterHours));
        setPrefsStatus('ready');
      } catch {
        setPrefsStatus('error');
      }
    })();
    return () => {
      run.invalidate();
    };
  }, [user.id]);

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = nameInput.trim();
    if (!trimmed) {
      setProfileError('Display name is required.');
      setProfileNotice('');
      return;
    }
    if (trimmed.length > 80) {
      setProfileError('Display name must be 80 characters or fewer.');
      setProfileNotice('');
      return;
    }
    setProfileBusy(true);
    setProfileError('');
    setProfileNotice('');
    try {
      const response = await fetch('/api/account/profile', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ name: trimmed }),
      });
      const body = await response.json().catch(() => null) as { user?: AccountUser; error?: string } | null;
      if (!response.ok || !body?.user) {
        setProfileError(body?.error ?? 'Could not save your profile.');
        return;
      }
      setNameInput(body.user.name);
      onUserUpdated?.(body.user);
      setProfileNotice('Display name saved.');
    } catch {
      setProfileError('Could not save your profile.');
    } finally {
      setProfileBusy(false);
    }
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPasswordError('');
    setPasswordNotice('');
    if (newPassword.length < 12) {
      setPasswordError('New password must be at least 12 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('New passwords do not match.');
      return;
    }
    setPasswordBusy(true);
    try {
      const response = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ currentPassword, newPassword, revokeOtherSessions }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
        setPasswordError(body?.message ?? body?.error ?? 'Could not update your password. Check your current password and try again.');
        return;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordNotice(
        revokeOtherSessions
          ? 'Password updated and other sessions signed out.'
          : 'Password updated.',
      );
    } catch {
      setPasswordError('Could not update your password.');
    } finally {
      setPasswordBusy(false);
    }
  }

  async function signOutOtherDevices() {
    setRevokeBusy(true);
    setPasswordError('');
    setPasswordNotice('');
    try {
      const response = await fetch('/api/auth/revoke-other-sessions', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!response.ok) {
        setPasswordError('Could not sign out other devices.');
        return;
      }
      setPasswordNotice('Signed out of all other sessions.');
    } catch {
      setPasswordError('Could not sign out other devices.');
    } finally {
      setRevokeBusy(false);
    }
  }

  async function savePreferences(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!prefs) return;
    const hours = Number(hoursInput);
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
      setPrefsError('Reminder delay must be a whole number from 1 to 168 hours.');
      setPrefsNotice('');
      return;
    }
    setPrefsBusy(true);
    setPrefsError('');
    setPrefsNotice('');
    try {
      const response = await fetch('/api/account/notification-preferences', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          paymentActivityEnabled: prefs.paymentActivityEnabled,
          reminderEnabled: prefs.reminderEnabled,
          reminderAfterHours: hours,
        }),
      });
      const body = await response.json().catch(() => null) as { preferences?: NotificationPreferences; error?: string } | null;
      if (!response.ok || !body?.preferences) {
        setPrefsError(body?.error ?? 'Could not save notification preferences.');
        return;
      }
      setPrefs(body.preferences);
      setHoursInput(String(body.preferences.reminderAfterHours));
      setPrefsNotice('Notification preferences saved.');
    } catch {
      setPrefsError('Could not save notification preferences.');
    } finally {
      setPrefsBusy(false);
    }
  }

  return (
    <div className="account-section space-y-5" aria-labelledby="account-settings-heading">
      <div className="space-y-1">
        <p id="account-settings-heading" className="prompt-label">Account settings</p>
        <p className="prompt-muted">Manage your display name, password, and in-app notification preferences.</p>
      </div>

      <form className="space-y-3" aria-label="Profile settings" onSubmit={event => void saveProfile(event)}>
        <h4 className="account-setting-title">Profile</h4>
        <label className="block">
          Display name
          <input
            type="text"
            value={nameInput}
            maxLength={80}
            autoComplete="name"
            required
            onChange={event => setNameInput(event.target.value)}
          />
        </label>
        <label className="block">
          Email address
          <input type="email" value={user.email} readOnly aria-describedby="email-readonly-note" />
        </label>
        <p id="email-readonly-note" className="prompt-muted">
          Email changes are unavailable until email verification delivery is configured.
        </p>
        {profileError && <p className="error-text" role="alert">{profileError}</p>}
        {profileNotice && <p className="status-banner" role="status">{profileNotice}</p>}
        <button type="submit" className="ink-button-small" disabled={profileBusy}>
          {profileBusy ? 'Saving…' : 'Save display name'}
        </button>
      </form>

      <form className="space-y-3" aria-label="Security settings" onSubmit={event => void changePassword(event)}>
        <h4 className="account-setting-title">Password &amp; sessions</h4>
        <label className="block">
          Current password
          <input
            type="password"
            value={currentPassword}
            autoComplete="current-password"
            required
            onChange={event => setCurrentPassword(event.target.value)}
          />
        </label>
        <label className="block">
          New password
          <input
            type="password"
            value={newPassword}
            minLength={12}
            autoComplete="new-password"
            placeholder="At least 12 characters"
            required
            onChange={event => setNewPassword(event.target.value)}
          />
        </label>
        <label className="block">
          Confirm new password
          <input
            type="password"
            value={confirmPassword}
            minLength={12}
            autoComplete="new-password"
            required
            onChange={event => setConfirmPassword(event.target.value)}
          />
        </label>
        <label className="participant-option">
          <input
            type="checkbox"
            checked={revokeOtherSessions}
            onChange={event => setRevokeOtherSessions(event.target.checked)}
          />
          Sign out other sessions after changing password
        </label>
        {passwordError && <p className="error-text" role="alert">{passwordError}</p>}
        {passwordNotice && <p className="status-banner" role="status">{passwordNotice}</p>}
        <div className="row-actions">
          <button type="submit" className="ink-button-small" disabled={passwordBusy || revokeBusy}>
            {passwordBusy ? 'Updating…' : 'Change password'}
          </button>
          <button type="button" className="ghost-button" disabled={passwordBusy || revokeBusy} onClick={() => void signOutOtherDevices()}>
            {revokeBusy ? 'Signing out…' : 'Sign out other devices'}
          </button>
        </div>
      </form>

      <div className="space-y-3">
        <h4 className="account-setting-title">Notifications</h4>
        <p className="prompt-muted">In-app notifications only — no email or SMS is sent.</p>
        {prefsStatus === 'loading' && <p className="prompt-muted" role="status">Loading notification preferences…</p>}
        {prefsStatus === 'error' && <p className="error-text" role="alert">Unable to load notification preferences right now.</p>}
        {prefsStatus === 'ready' && prefs && (
          <form className="space-y-3" aria-label="Notification preferences" onSubmit={event => void savePreferences(event)}>
            <label className="participant-option">
              <input
                type="checkbox"
                checked={prefs.paymentActivityEnabled}
                onChange={event => setPrefs({ ...prefs, paymentActivityEnabled: event.target.checked })}
              />
              Payment activity alerts
            </label>
            <label className="participant-option">
              <input
                type="checkbox"
                checked={prefs.reminderEnabled}
                onChange={event => setPrefs({ ...prefs, reminderEnabled: event.target.checked })}
              />
              Unreviewed payment reminders
            </label>
            <label className="block">
              Remind after (hours)
              <input
                type="number"
                min={1}
                max={168}
                step={1}
                value={hoursInput}
                disabled={!prefs.reminderEnabled}
                onChange={event => setHoursInput(event.target.value)}
              />
            </label>
            {prefsError && <p className="error-text" role="alert">{prefsError}</p>}
            {prefsNotice && <p className="status-banner" role="status">{prefsNotice}</p>}
            <button type="submit" className="ink-button-small" disabled={prefsBusy}>
              {prefsBusy ? 'Saving…' : 'Save notification preferences'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
