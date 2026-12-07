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

  return <main className="mx-auto max-w-xl px-6 py-16 text-slate-900">
    <h1 className="text-3xl font-bold">Buy together</h1>
    <p className="mt-4 text-lg">A shared space for group purchases.</p>
    {loading ? <p className="mt-6">Checking your session…</p> : user ? <div className="mt-8 space-y-4"><p>Signed in as {user.name} ({user.email}).</p><button className="rounded bg-slate-900 px-4 py-2 text-white disabled:opacity-50" disabled={busy} onClick={signOut}>Sign out</button><Groups userId={user.id} /></div> :
      <form className="mt-8 space-y-4" onSubmit={submit}>
        <h2 className="text-xl font-semibold">{creating ? 'Create account' : 'Sign in'}</h2>
        {creating && <label className="block">Name<input className="mt-1 block w-full rounded border p-2" name="name" required autoComplete="name" /></label>}
        <label className="block">Email<input className="mt-1 block w-full rounded border p-2" name="email" type="email" required autoComplete="email" /></label>
        <label className="block">Password<input className="mt-1 block w-full rounded border p-2" name="password" type="password" minLength={12} required autoComplete={creating ? 'new-password' : 'current-password'} /></label>
        <button className="rounded bg-slate-900 px-4 py-2 text-white disabled:opacity-50" disabled={busy}>{creating ? 'Create account' : 'Sign in'}</button>
        <button className="ml-4 underline" type="button" onClick={() => { setCreating(!creating); setError(''); }}>{creating ? 'Already have an account?' : 'Create an account'}</button>
      </form>}
    {error && <p className="mt-4 text-red-700" role="alert">{error}</p>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
