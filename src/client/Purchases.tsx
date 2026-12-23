import { useEffect, useState, type FormEvent } from 'react';

type Member = { id: string; name: string };
type Share = { userId: string; amountCents: number };
type Version = { version: number; item: string; budgetCents: number; requirements: string; productUrl: string | null; totalCents: number | null; participantIds: string[]; allocation: { mode: 'equal' | 'custom'; shares: Share[] } | null; buyerId?: string | null; approvals?: { userId: string }[]; responses?: { userId: string; type: string; amountCents: number | null }[] };
type Proposal = { id: string; item?: string; status: string; currentVersion: number };
type Detail = { proposal: Proposal; versions: Version[] };
const input = 'block w-full rounded border p-2';
const button = 'rounded bg-slate-900 px-3 py-2 text-white disabled:opacity-50';

export function cents(value: FormDataEntryValue | null, optional = false): number | null {
  const text = String(value ?? '').trim();
  if (!text && optional) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw new Error('Enter a nonnegative dollar amount with at most two decimal places.');
  const [whole, fraction = ''] = text.split('.');
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(amount) || amount > 2147483647) throw new Error('Amount is too large.');
  return amount;
}
const dollars = (value: number | null | undefined) => value == null ? '' : (value / 100).toFixed(2);

async function request(url: string, options?: RequestInit) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(response.status === 409 ? 'The proposal changed. Refresh it and try again.' : 'Request failed. Check the details and try again.');
  return response.json();
}
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export function Purchases({ groupId, members, userId }: { groupId: string; members: Member[]; userId: string }) {
  const [list, setList] = useState<Proposal[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    let active = true;
    request(`/api/groups/${groupId}/proposals`).then(data => { if (active) setList(data.proposals); }).catch(() => { if (active) setError('Could not load proposals.'); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [groupId]);
  async function refresh(id?: string) {
    const data = await request(`/api/groups/${groupId}/proposals`); setList(data.proposals);
    if (id) setDetail(await request(`/api/proposals/${id}`));
  }
  async function action(task: () => Promise<void>) {
    setBusy(true); setError('');
    try { await task(); } catch (e) { setError(e instanceof Error ? e.message : 'Request failed.'); } finally { setBusy(false); }
  }
  const version = detail?.versions.find(v => v.version === detail.proposal.currentVersion);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await action(async () => {
      const form = new FormData(event.currentTarget);
      const ids = form.getAll('participant').map(String);
      const totalCents = cents(form.get('total'), true);
      const mode = form.get('mode');
      const allocation = totalCents === null ? undefined : mode === 'custom' ? { mode, shares: ids.map(userId => ({ userId, amountCents: cents(form.get(`share-${userId}`)) })) } : { mode: 'equal' };
      const body = { item: String(form.get('item') ?? ''), budgetCents: cents(form.get('budget')), requirements: String(form.get('requirements') ?? ''), productUrl: String(form.get('url') ?? '').trim() || null, totalCents, participantIds: ids, allocation };
      let id = detail?.proposal.id;
      if (creating) { const result = await request(`/api/groups/${groupId}/proposals`, json('POST', body)); id = result.id; }
      else if (detail && version) {
        const revision = detail.proposal.status !== 'DRAFT';
        await request(`/api/proposals/${id}/${revision ? 'revision' : 'draft'}`, json('PUT', { ...body, expectedVersion: version.version, ...(revision ? { buyerId: String(form.get('buyer') ?? '') } : {}) }));
      }
      setCreating(false); setEditing(false); await refresh(id);
    });
  }
  async function mutate(path: string, body: object) {
    if (!detail || !version) return;
    await action(async () => { await request(`/api/proposals/${detail.proposal.id}/${path}`, json('POST', { expectedVersion: version.version, ...body })); await refresh(detail.proposal.id); });
  }
  const formVisible = creating || editing;
  return <section className="section-divider space-y-4 pt-4" aria-labelledby="purchases-heading">
    <h4 id="purchases-heading" className="text-lg font-semibold">Purchases</h4>
    {loading ? <p>Loading proposals…</p> : <>{list.length === 0 ? <p>No proposals yet.</p> : <ul className="space-y-2">{list.map(p => <li key={p.id}><button className="underline" disabled={busy} onClick={() => action(async () => { setCreating(false); setEditing(false); setDetail(await request(`/api/proposals/${p.id}`)); })}>{p.item ?? p.id.slice(0, 8)} · {p.status}</button></li>)}</ul>}<button className={button} disabled={busy} onClick={() => { setDetail(null); setEditing(false); setCreating(true); }}>New proposal</button></>}
    {formVisible && <ProposalForm key={creating ? 'new' : `${detail?.proposal.id}-${version?.version}`} members={members} initial={creating ? undefined : version} revision={!creating && detail?.proposal.status !== 'DRAFT'} busy={busy} onSubmit={save} onCancel={() => { setCreating(false); setEditing(false); }} />}
    {detail && version && !formVisible && <div className="proposal-panel space-y-3"><h5 className="font-semibold">{version.item} · version {version.version}</h5><p>Status: {detail.proposal.status}</p><p>Budget: ${dollars(version.budgetCents)} · Total: {version.totalCents === null ? 'Unknown' : `$${dollars(version.totalCents)}`}</p><p>{version.requirements}</p>{version.productUrl && <a className="inline-block underline" href={version.productUrl} target="_blank" rel="noreferrer">Product link</a>}
      <p>Buyer: {members.find(m => m.id === version.buyerId)?.name ?? 'Not selected'}</p><ul>{version.participantIds.map(id => <li key={id}>{members.find(m => m.id === id)?.name ?? id}: ${dollars(version.allocation?.shares.find(s => s.userId === id)?.amountCents)} {version.approvals?.some(a => a.userId === id) ? '· Approved' : '· Awaiting approval'} {version.responses?.filter(r => r.userId === id).map((r, i) => <span key={i}>· {r.type}{r.amountCents != null ? ` $${dollars(r.amountCents)}` : ''}</span>)}</li>)}</ul>
      {!version.buyerId && detail.proposal.status !== 'DRAFT' && <p>Revise this proposal to select a buyer before approving.</p>}
      <div className="flex flex-wrap gap-2"><button className={button} disabled={busy} onClick={() => setEditing(true)}>{detail.proposal.status === 'DRAFT' ? 'Edit draft' : 'Revise proposal'}</button>{detail.proposal.status === 'DRAFT' && <button className={button} disabled={busy} onClick={() => mutate('submit', {})}>Submit</button>}
      {detail.proposal.status !== 'DRAFT' && version.participantIds.includes(userId) && <><button className={button} disabled={busy || !version.buyerId} onClick={() => mutate('approve', {})}>Approve this version and buyer</button><button className={button} disabled={busy} onClick={() => mutate('respond', { type: 'decline' })}>Decline</button></>}</div>
      {detail.proposal.status !== 'DRAFT' && version.participantIds.includes(userId) && <form onSubmit={event => { event.preventDefault(); const form = new FormData(event.currentTarget); try { void mutate('respond', { type: 'counteroffer', amountCents: cents(form.get('counter')) }); } catch (e) { setError(e instanceof Error ? e.message : 'Invalid amount.'); } }} className="flex flex-wrap items-end gap-2"><label>Counteroffer ($)<input name="counter" className={input} inputMode="decimal" required /></label><button className={button} disabled={busy}>Offer my share</button></form>}
      <button className="underline" disabled={busy} onClick={() => action(async () => { await refresh(detail.proposal.id); })}>Refresh</button>
    </div>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
  </section>;
}

function ProposalForm({ members, initial, revision, busy, onSubmit, onCancel }: { members: Member[]; initial?: Version; revision: boolean; busy: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void; onCancel: () => void }) {
  const [mode, setMode] = useState(initial?.allocation?.mode ?? 'equal');
  const [participants, setParticipants] = useState(() => initial?.participantIds ?? members.map(member => member.id));
  return <form onSubmit={onSubmit} className="proposal-panel space-y-3"><h5 className="font-semibold">{revision ? 'Revise proposal' : initial ? 'Edit draft' : 'New proposal'}</h5>
    <label className="block">Item<input name="item" className={input} defaultValue={initial?.item} maxLength={200} required /></label><label className="block">Budget ($)<input name="budget" className={input} inputMode="decimal" defaultValue={dollars(initial?.budgetCents)} required /></label><label className="block">Requirements<textarea name="requirements" className={input} defaultValue={initial?.requirements} maxLength={4000} /></label><label className="block">Product link<input name="url" type="url" className={input} defaultValue={initial?.productUrl ?? ''} /></label><label className="block">Estimated total ($)<input name="total" className={input} inputMode="decimal" defaultValue={dollars(initial?.totalCents)} required={revision} /></label>
    <fieldset><legend>Participants</legend>{members.map(member => <label className="participant-option" key={member.id}><input type="checkbox" name="participant" value={member.id} checked={participants.includes(member.id)} onChange={event => setParticipants(ids => event.target.checked ? [...ids, member.id] : ids.filter(id => id !== member.id))} /><span>{member.name}</span></label>)}</fieldset>
    {revision && <label className="block">Buyer<select name="buyer" className={input} defaultValue={initial?.buyerId ?? ''} required><option value="">Select a buyer</option>{members.filter(member => participants.includes(member.id)).map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>}
    <label className="block">Split<select name="mode" className={input} value={mode} onChange={event => setMode(event.target.value as 'equal' | 'custom')}><option value="equal">Equal</option><option value="custom">Custom</option></select></label>{mode === 'custom' && members.filter(member => participants.includes(member.id)).map(member => <label className="block" key={member.id}>{member.name} share ($)<input name={`share-${member.id}`} className={input} inputMode="decimal" defaultValue={dollars(initial?.allocation?.shares.find(s => s.userId === member.id)?.amountCents)} /></label>)}
    <div className="flex gap-2"><button className={button} disabled={busy}>Save</button><button type="button" className="underline" disabled={busy} onClick={onCancel}>Cancel</button></div>
  </form>;
}
