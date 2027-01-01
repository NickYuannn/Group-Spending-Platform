import React, { useState } from 'react';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../shared/groupInvites.js';

export function ResetPasswordPage({
  token,
  onSuccess,
  onBackToSignIn,
}: {
  token: string | null;
  onSuccess: () => void;
  onBackToSignIn: () => void;
}) {
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    if (!token) {
      setError('Invalid or expired reset link.');
      return;
    }
    if (newPassword.length < PASSWORD_MIN_LENGTH) {
      setError(`Password must be at least ${PASSWORD_MIN_LENGTH} characters.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      const response = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, newPassword }),
      });
      const body = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) {
        setError(body?.error ?? 'Invalid or expired reset link.');
        return;
      }
      setNewPassword('');
      setConfirmPassword('');
      onSuccess();
    } catch {
      setError('Unable to connect. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="welcome">
      <div className="welcome-copy">
        <p className="eyebrow">POOLS</p>
        <h1>Choose a new password.</h1>
        <p>Resetting your password signs out your other active sessions.</p>
      </div>
      <div className="auth-card">
        <h2>Reset password</h2>
        {!token ? (
          <>
            <p className="error-text" role="alert">
              Invalid or expired reset link. This link is missing its reset token. During open beta, message Nick for a new link.
            </p>
            <p className="auth-switch">
              <button type="button" onClick={onBackToSignIn}>Back to sign in</button>
            </p>
          </>
        ) : (
          <form onSubmit={event => void submit(event)}>
            <p className="card-description">Enter a new password with at least {PASSWORD_MIN_LENGTH} characters.</p>
            <label>
              New password
              <input
                name="newPassword"
                type="password"
                minLength={PASSWORD_MIN_LENGTH}
                maxLength={PASSWORD_MAX_LENGTH}
                required
                autoComplete="new-password"
                placeholder={`At least ${PASSWORD_MIN_LENGTH} characters`}
                value={newPassword}
                onChange={event => setNewPassword(event.target.value)}
              />
            </label>
            <label>
              Confirm new password
              <input
                name="confirmPassword"
                type="password"
                minLength={PASSWORD_MIN_LENGTH}
                maxLength={PASSWORD_MAX_LENGTH}
                required
                autoComplete="new-password"
                placeholder="Re-enter your new password"
                value={confirmPassword}
                onChange={event => setConfirmPassword(event.target.value)}
              />
            </label>
            {error && <p className="error-text" role="alert">{error}</p>}
            <button className="primary-button" disabled={busy}>
              {busy ? 'Resetting password…' : 'Reset password'}
            </button>
            <p className="auth-switch">
              <button type="button" onClick={onBackToSignIn}>Back to sign in</button>
            </p>
          </form>
        )}
      </div>
    </main>
  );
}
