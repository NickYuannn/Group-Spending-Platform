import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Groups } from './Groups.js';
import { GuestInvitePage, type GuestPageMode } from './GuestInvitePage.js';
import { extractHashParam } from '../shared/guest.js';
import { extractGroupGuestHashToken } from '../shared/groupInvites.js';
import { GroupGuestRecurringPage } from './GroupGuestRecurringPage.js';
import { ResetPasswordPage } from './ResetPasswordPage.js';
import './style.css';

type User = { id: string; name: string; email: string };

function readGuestModeFromHash(): GuestPageMode | null {
  const guestToken = extractHashParam(window.location.hash, 'guest');
  if (guestToken) return { kind: 'guest-invite', token: guestToken };
  const previewToken = extractHashParam(window.location.hash, 'preview');
  if (previewToken) return { kind: 'preview', token: previewToken };
  return null;
}

function readGroupGuestMode() {
  const token = extractGroupGuestHashToken(window.location.hash);
  return token ? { token } : window.location.pathname === '/group-guest' ? { token: null } : null;
}

function readResetPasswordMode(): { token: string | null } | null {
  if (window.location.pathname !== '/reset-password') return null;
  const raw = new URLSearchParams(window.location.search).get('token')?.trim() ?? '';
  return { token: raw.length > 0 ? raw : null };
}

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [forgotPasswordOpen, setForgotPasswordOpen] = useState(false);
  const [resetNotice, setResetNotice] = useState('');
  const [error, setError] = useState('');
  const [resetPasswordMode, setResetPasswordMode] = useState(readResetPasswordMode);
  const [groupGuestMode, setGroupGuestMode] = useState(readGroupGuestMode);
  const [guestMode, setGuestMode] = useState<GuestPageMode | null>(() => readGuestModeFromHash());
  const [resumeGuestAfterAuth, setResumeGuestAfterAuth] = useState(false);

  async function refresh() {
    const response = await fetch('/api/me');
    if (response.ok) {
      setUser(await response.json() as User);
      if (resumeGuestAfterAuth) {
        setResumeGuestAfterAuth(false);
        const guestRes = await fetch('/api/guest/session');
        if (guestRes.ok) setGuestMode({ kind: 'session' });
      }
    } else if (response.status === 401) {
      setUser(null);
      if (!readResetPasswordMode() && !readGuestModeFromHash()) {
        const guestRes = await fetch('/api/guest/session');
        if (guestRes.ok) setGuestMode({ kind: 'session' });
        else if (!readGroupGuestMode()) {
          const groupGuestRes = await fetch('/api/group-guest/session', { cache: 'no-store' });
          if (groupGuestRes.ok && !readResetPasswordMode() && !readGuestModeFromHash() && !readGroupGuestMode()) {
            window.history.replaceState(null, '', '/group-guest');
            setGroupGuestMode({ token: null });
          }
        }
      }
    } else throw new Error('Unable to check session');
  }
  useEffect(() => {
    refresh().catch(() => setError('Unable to connect. Please try again.')).finally(() => setLoading(false));
    const onHashChange = () => {
      const groupMode = readGroupGuestMode();
      if (groupMode) { setGroupGuestMode(groupMode); return; }
      const next = readGuestModeFromHash();
      if (next) setGuestMode(next);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(''); setResetNotice(''); setBusy(true);
    const data = new FormData(event.currentTarget);
    const body = { email: String(data.get('email')), password: String(data.get('password')), ...(creating ? { name: String(data.get('name')) } : {}) };
    try {
      const response = await fetch(`/api/auth/${creating ? 'sign-up' : 'sign-in'}/email`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) { setError('Could not sign in or create the account. Check your details and try again.'); return; }
      await refresh();
    } catch { setError('Unable to connect. Please try again.'); }
    finally { setBusy(false); }
  }
  async function signOut() {
    setError(''); setBusy(true);
    try {
      const response = await fetch('/api/auth/sign-out', { method: 'POST' });
      if (!response.ok) throw new Error('Sign out failed');
      setUser(null);
      setCreating(false);
      setForgotPasswordOpen(false);
    } catch { setError('Unable to sign out. Please try again.'); }
    finally { setBusy(false); }
  }

  function renderHeader(navigation?: React.ReactNode, demoCatalog?: boolean, onHome?: React.MouseEventHandler<HTMLAnchorElement>, onAccount?: React.MouseEventHandler<HTMLAnchorElement>) {
    const initial = Array.from(user?.name.trim() ?? '')[0]?.toLocaleUpperCase() ?? '';
    return <header className={user ? 'site-header workspace-header' : 'site-header'}>
      <a className="brand" href="/" onClick={onHome} aria-label="Pools home">Pools<span className="brand-dot" aria-hidden="true">.</span></a>
      {navigation}
      {user && <div className="header-account">
        {demoCatalog && <span className="demo-mode-badge" title="No real money or merchant orders occur in demo mode">Demo mode</span>}
        <div className="header-profile-control">
          <a className="account-chip" href="/account" title={user.email} onClick={onAccount}>
            <span className="member-avatar header-avatar" aria-hidden="true">{initial}</span>
            <span className="account-chip-name">{user.name}</span>
          </a>
          <button type="button" className="account-menu-trigger" aria-label="Account menu" aria-haspopup="menu" popoverTarget="header-account-menu">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m4 6 4 4 4-4" />
            </svg>
          </button>
        </div>
        <div id="header-account-menu" className="header-account-menu" popover="auto" role="menu" aria-label="Account menu">
          <p className="header-account-email" role="presentation">{user.email}</p>
          <a className="header-menu-item" role="menuitem" href="/account" onClick={event => {
            document.getElementById('header-account-menu')?.hidePopover?.();
            onAccount?.(event);
          }}>Account</a>
          <button type="button" className="header-menu-item header-menu-signout" role="menuitem" disabled={busy} onClick={() => {
            document.getElementById('header-account-menu')?.hidePopover?.();
            void signOut();
          }}>Sign out</button>
        </div>
      </div>}
    </header>;
  }

  function dismissGuestMode() {
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    setGuestMode(null);
  }

  if (resetPasswordMode) {
    return <div className="app-shell">
      {renderHeader()}
      <ResetPasswordPage
        token={resetPasswordMode.token}
        onSuccess={() => {
          window.history.replaceState(null, '', '/');
          setResetPasswordMode(null);
          setUser(null);
          setCreating(false);
          setForgotPasswordOpen(false);
          setError('');
          setResetNotice('Password updated. Sign in with your new password.');
        }}
        onBackToSignIn={() => {
          window.history.replaceState(null, '', '/');
          setResetPasswordMode(null);
          setError('');
        }}
      />
      <footer className="site-footer">A little easier, together.</footer>
    </div>;
  }

  if (groupGuestMode && !loading) {
    return <div className="app-shell">
      <GroupGuestRecurringPage key={groupGuestMode.token ?? 'session'} token={groupGuestMode.token} account={user}
        onJoined={() => {
          window.history.replaceState(null, '', '/group-guest');
          setGroupGuestMode({ token: null });
        }}
        onExit={() => {
          window.history.replaceState(null, '', '/');
          setGroupGuestMode(null);
        }} />
    </div>;
  }

  if (guestMode && !loading) {
    return <div className="app-shell">
      {renderHeader(undefined, false, event => { event.preventDefault(); dismissGuestMode(); })}
      <GuestInvitePage
        mode={guestMode}
        hasSignedInUser={user !== null}
        onDone={dismissGuestMode}
        onBackToAccount={user ? dismissGuestMode : undefined}
        onRequestSignIn={() => {
          setResumeGuestAfterAuth(true);
          dismissGuestMode();
        }}
      />
      <footer className="site-footer">A little easier, together.</footer>
      {error && <p className="app-error" role="alert">{error}</p>}
    </div>;
  }

  return <div className="app-shell">
    {user ? <Groups key={user.id} user={user} onSignOut={signOut} signingOut={busy} onUserUpdated={setUser} onAccountDeleted={() => { setUser(null); window.history.replaceState(null, '', '/'); }} renderHeader={renderHeader} /> : <>
      {renderHeader()}
      <main className="welcome">
        {loading ? <p className="loading-message">Checking your session...</p> : <>
        <div className="welcome-copy"><p className="eyebrow">POOLS</p><h1>Make room for shared plans.</h1><p>Decide what to buy, together with your people.</p></div>
        <form className="auth-card" onSubmit={submit}>
          <h2>{creating ? 'Create your account' : 'Sign in'}</h2>
          <p className="card-description">{creating ? 'Create a space for your group.' : 'Continue to your groups.'}</p>
          {creating && <label>Name<input name="name" required autoComplete="name" placeholder="Your name" /></label>}
          <label>Email<input name="email" type="email" required autoComplete="email" placeholder="you@example.com" /></label>
          <label>Password<input name="password" type="password" minLength={12} required autoComplete={creating ? 'new-password' : 'current-password'} placeholder="At least 12 characters" /></label>
          {resetNotice && <p className="status-banner" role="status">{resetNotice}</p>}
          <button className="primary-button" disabled={busy}>{creating ? 'Create account' : 'Sign in'}</button>
          {!creating && (
            <>
              <p className="auth-switch">
                <button type="button" onClick={() => setForgotPasswordOpen(open => !open)}>Forgot password?</button>
              </p>
              {forgotPasswordOpen && (
                <p className="prompt-muted" role="status">During open beta, message Nick to get a password reset link.</p>
              )}
            </>
          )}
          <p className="auth-switch">{creating ? 'Already have an account?' : 'New here?'} <button type="button" onClick={() => { setCreating(!creating); setForgotPasswordOpen(false); setResetNotice(''); setError(''); }}>{creating ? 'Sign in' : 'Create an account'}</button></p>
          <a href="/group-guest">Guest sign-in</a>
        </form>
        </>}
      </main>
      <footer className="site-footer">A little easier, together.</footer>
    </>}
    {error && <p className="app-error" role="alert">{error}</p>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
