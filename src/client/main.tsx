import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Groups } from './Groups.js';
import './style.css';

type User = { id: string; name: string; email: string };

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  async function refresh() {
    const response = await fetch('/api/me');
    if (response.ok) setUser(await response.json() as User);
    else if (response.status === 401) setUser(null);
    else throw new Error('Unable to check session');
  }
  useEffect(() => { refresh().catch(() => setError('Unable to connect. Please try again.')).finally(() => setLoading(false)); }, []);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(''); setBusy(true);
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
    } catch { setError('Unable to sign out. Please try again.'); }
    finally { setBusy(false); }
  }

  return <div className="app-shell">
    <header className="site-header">
      <a className="brand" href="/" aria-label="Buy together home">buy together<span className="brand-dot" aria-hidden="true">.</span></a>
      {user && <button className="header-button" disabled={busy} onClick={signOut}>Sign out</button>}
    </header>
    <main className={user ? 'workspace' : 'welcome'}>
      {loading ? <p className="loading-message">Checking your session…</p> : user ? <>
        <div className="workspace-intro"><div><p className="eyebrow">YOUR SPACE</p><h1>Good to see you, {user.name}.</h1></div><span className="account-chip">{user.email}</span></div>
        <Groups userId={user.id} />
      </> : <>
        <div className="welcome-copy"><p className="eyebrow">BUY TOGETHER</p><h1>Make room for shared plans.</h1><p>Decide what to buy, together with your people.</p></div>
        <form className="auth-card" onSubmit={submit}>
          <h2>{creating ? 'Create your account' : 'Sign in'}</h2>
          <p className="card-description">{creating ? 'Create a space for your group.' : 'Continue to your groups.'}</p>
          {creating && <label>Name<input name="name" required autoComplete="name" placeholder="Your name" /></label>}
          <label>Email<input name="email" type="email" required autoComplete="email" placeholder="you@example.com" /></label>
          <label>Password<input name="password" type="password" minLength={12} required autoComplete={creating ? 'new-password' : 'current-password'} placeholder="At least 12 characters" /></label>
          <button className="primary-button" disabled={busy}>{creating ? 'Create account' : 'Sign in'}</button>
          <p className="auth-switch">{creating ? 'Already have an account?' : 'New here?'} <button type="button" onClick={() => { setCreating(!creating); setError(''); }}>{creating ? 'Sign in' : 'Create an account'}</button></p>
        </form>
      </>}
      {error && <p className="app-error" role="alert">{error}</p>}
    </main>
    <footer className="site-footer">A little easier, together.</footer>
  </div>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
