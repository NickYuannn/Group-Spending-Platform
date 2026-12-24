import { useEffect, useState, useRef, type FormEvent } from 'react';
import { knownOfferSubtotalCents, type ManualOffer, type OfferSelection, type ProductOffer, type ProductOfferSnapshot } from '../shared/discovery.js';
import { isProposalLockedStatus } from '../shared/checkout.js';
import { isFundingLockedStatus } from '../shared/sandbox.js';
import { DiscoveryPanel, OfferSummary, formatDollars, parseDollarCents, type SelectedOfferDraft } from './DiscoveryPanel.js';
import { PurchaseList, proposalStatusTone } from './PurchaseList.js';
import { createLatestOnly } from './latest.js';
import { SandboxFunding } from './SandboxFunding.js';
import { CheckoutAndSettlementPanel } from './CheckoutAndSettlementPanel.js';
import { SplitChart, type SplitDatum } from './SplitChart.js';

type Member = { id: string; name: string };
type Share = { userId: string; amountCents: number };
type Version = { version: number; item: string; budgetCents: number; requirements: string; productUrl: string | null; totalCents: number | null; participantIds: string[]; allocation: { mode: 'equal' | 'custom'; shares: Share[] } | null; buyerId?: string | null; offer?: ProductOfferSnapshot | null; approvals?: { userId: string }[]; responses?: { userId: string; type: string; amountCents: number | null }[] };
type Proposal = { id: string; item?: string; status: string; currentVersion: number; budgetCents?: number; totalCents?: number | null; currency?: string };
type Detail = { proposal: Proposal; versions: Version[] };
export type PendingOffer = SelectedOfferDraft & { nonce: string };

export const cents = parseDollarCents;
const dollars = formatDollars;

async function request(url: string, options?: RequestInit) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    if (response.status === 409) throw new Error(body?.error ?? 'The proposal changed. Refresh it and try again.');
    throw new Error(body?.error ?? 'Request failed. Check the details and try again.');
  }
  return response.json();
}
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export function Purchases({
  groupId,
  members,
  userId,
  pendingOffer,
  onPendingOfferConsumed,
}: {
  groupId: string;
  members: Member[];
  userId: string;
  pendingOffer?: PendingOffer | null;
  onPendingOfferConsumed?: (nonce: string) => void;
}) {
  const [list, setList] = useState<Proposal[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [stagedOffer, setStagedOffer] = useState<SelectedOfferDraft | null>(null);
  const [formKey, setFormKey] = useState('new');
  const [showHistory, setShowHistory] = useState(false);
  const selection = useRef<string | null>(null);
  const latestDetail = useRef(createLatestOnly());
  const latestList = useRef(createLatestOnly());

  function clearDetail() {
    selection.current = null;
    setDetail(null);
  }

  useEffect(() => {
    let active = true;
    const loadList = latestList.current;
    loadList(() => request(`/api/groups/${groupId}/proposals`))
      .then(data => { if (active && data) setList(data.proposals); })
      .catch(() => { if (active) setError('Could not load proposals.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [groupId]);

  useEffect(() => {
    if (!pendingOffer) return;
    clearDetail();
    setEditing(false);
    setCreating(true);
    setStagedOffer({ selection: pendingOffer.selection, preview: pendingOffer.preview });
    setFormKey(`pending-${pendingOffer.nonce}`);
    onPendingOfferConsumed?.(pendingOffer.nonce);
  }, [pendingOffer, onPendingOfferConsumed]);

  async function loadDetail(id: string) {
    if (selection.current !== id) return;
    const current = await latestDetail.current(() => request('/api/proposals/' + id));
    if (current && selection.current === id) setDetail(current);
  }
  async function refresh(id?: string) {
    const loadList = async () => {
      const data = await latestList.current(() => request('/api/groups/' + groupId + '/proposals'));
      if (data) setList(data.proposals);
    };
    await Promise.all([loadList(), id ? loadDetail(id) : undefined]);
  }
  async function action(task: () => Promise<void>) {
    setBusy(true); setError('');
    try { await task(); } catch (e) { setError(e instanceof Error ? e.message : 'Request failed.'); } finally { setBusy(false); }
  }
  const proposalLocked = detail ? isProposalLockedStatus(detail.proposal.status) : false;
  const version = detail?.versions.find(v => v.version === detail.proposal.currentVersion);
  async function save(event: FormEvent<HTMLFormElement>, offerSelection: OfferSelection | null | undefined) {
    event.preventDefault();
    await action(async () => {
      const form = new FormData(event.currentTarget);
      const ids = form.getAll('participant').map(String);
      const totalCents = cents(form.get('total'), true);
      const mode = form.get('mode');
      const allocation = totalCents === null ? undefined : mode === 'custom' ? { mode, shares: ids.map(id => ({ userId: id, amountCents: cents(form.get(`share-${id}`)) })) } : { mode: 'equal' };
      const rawUrl = String(form.get('url') ?? '').trim() || null;
      const body = {
        item: String(form.get('item') ?? ''),
        budgetCents: cents(form.get('budget')),
        requirements: String(form.get('requirements') ?? ''),
        productUrl: rawUrl,
        totalCents,
        participantIds: ids,
        allocation,
        ...(offerSelection !== undefined ? { offer: offerSelection } : {}),
      };
      let id = detail?.proposal.id;
      if (creating) { const result = await request(`/api/groups/${groupId}/proposals`, json('POST', body)); id = result.id; }
      else if (detail && version) {
        const revision = detail.proposal.status !== 'DRAFT';
        await request(`/api/proposals/${id}/${revision ? 'revision' : 'draft'}`, json('PUT', { ...body, expectedVersion: version.version, ...(revision ? { buyerId: String(form.get('buyer') ?? '') } : {}) }));
      }
      setCreating(false); setEditing(false); setStagedOffer(null); selection.current = id ?? null; await refresh(id);
    });
  }
  async function mutate(path: string, body: object) {
    if (!detail || !version) return;
    await action(async () => { await request(`/api/proposals/${detail.proposal.id}/${path}`, json('POST', { expectedVersion: version.version, ...body })); await refresh(detail.proposal.id); });
  }
  const formVisible = creating || editing;

  const chartItems: SplitDatum[] = version
    ? version.participantIds.map(id => ({
        userId: id,
        label: members.find(m => m.id === id)?.name ?? id,
        amountCents: version.allocation?.shares.find(s => s.userId === id)?.amountCents ?? 0,
      }))
    : [];

  return <section className="space-y-4" aria-labelledby="purchases-heading">
    <div className="prompt-card space-y-3">
      <div className="group-detail-header">
        <h4 id="purchases-heading" className="prompt-label">Purchases</h4>
        <button className="ink-button-small" disabled={busy} onClick={() => { clearDetail(); setEditing(false); setStagedOffer(null); setFormKey(`new-${Date.now()}`); setCreating(true); }}>New proposal</button>
      </div>
      {loading ? <p className="prompt-muted">Loading proposals…</p> : (
        <PurchaseList
          proposals={list}
          selectedId={detail?.proposal.id ?? null}
          busy={busy}
          onOpen={id => action(async () => {
            setCreating(false); setEditing(false); setStagedOffer(null); setShowHistory(false);
            selection.current = id;
            await loadDetail(id);
          })}
        />
      )}
    </div>

    {formVisible && (
      <ProposalForm
        key={creating ? formKey : `${detail?.proposal.id}-${version?.version}`}
        members={members}
        initial={creating ? undefined : version}
        initialOffer={creating ? stagedOffer : version?.offer ? { selection: { source: 'existing', id: version.offer.id }, preview: version.offer } : null}
        revision={!creating && detail?.proposal.status !== 'DRAFT'}
        busy={busy}
        onSubmit={save}
        onCancel={() => { setCreating(false); setEditing(false); setStagedOffer(null); }}
      />
    )}

    {detail && version && !formVisible && (
      <div className="split-view space-y-4">
        <div className="prompt-card space-y-3">
          <div className="split-view-topbar">
            <button type="button" className="text-button" onClick={clearDetail}>Back to proposals</button>
            <button type="button" className="ghost-button" disabled={busy} onClick={() => action(async () => { await refresh(detail.proposal.id); })}>Refresh</button>
          </div>
          <div className="split-title-row">
            <h5 className="split-title">{version.item} · version {version.version}</h5>
            <span className={proposalStatusTone(detail.proposal.status)}>{detail.proposal.status}</span>
          </div>
          <p className="prompt-muted">Status: {detail.proposal.status}</p>
          <p className="split-stats">Budget: ${dollars(version.budgetCents)} · Total: {version.totalCents === null ? 'Unknown' : `$${dollars(version.totalCents)}`}</p>
          {version.requirements && <p className="split-requirements">{version.requirements}</p>}
          <p className="split-buyer">Buyer: {members.find(m => m.id === version.buyerId)?.name ?? 'Not selected'}</p>
        </div>

        <div className="prompt-card space-y-3">
          <p className="prompt-label">The cut</p>
          <SplitChart totalCents={version.totalCents} items={chartItems} />
        </div>

        <div className="prompt-card space-y-3">
          <p className="prompt-label">Who&apos;s willing to split?</p>
          <ul className="willingness-list">
            {version.participantIds.map(id => {
              const name = members.find(m => m.id === id)?.name ?? id;
              const share = version.allocation?.shares.find(s => s.userId === id)?.amountCents;
              const approved = version.approvals?.some(a => a.userId === id);
              const responses = version.responses?.filter(r => r.userId === id) ?? [];
              return <li key={id} className="willingness-row">
                <div className="person-identity">
                  <span className="member-avatar" aria-hidden="true">{Array.from(name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                  <div>
                    <p className="person-name">{name}: ${dollars(share)}</p>
                    <p className={approved ? 'status-approved' : 'prompt-muted'}>
                      {approved ? '· Approved' : '· Awaiting approval'}
                      {responses.map((r, i) => <span key={i}> · {r.type}{r.amountCents != null ? ` $${dollars(r.amountCents)}` : ''}</span>)}
                    </p>
                  </div>
                </div>
              </li>;
            })}
          </ul>
          {!version.buyerId && detail.proposal.status !== 'DRAFT' && <p className="prompt-muted">Revise this proposal to select a buyer before approving.</p>}
        </div>

        {(version.offer || version.productUrl) && (
          <div className="prompt-card space-y-3">
            <p className="prompt-label">Where it&apos;s from</p>
            {version.offer ? <OfferSummary offer={version.offer} /> : <a className="offer-link underline" href={version.productUrl!} target="_blank" rel="noreferrer">Product link</a>}
          </div>
        )}

        <CheckoutAndSettlementPanel
          key={`checkout-${detail.proposal.id}-${version.version}`}
          proposalId={detail.proposal.id}
          proposalStatus={detail.proposal.status}
          proposalVersion={version.version}
          members={members}
          userId={userId}
          isParticipant={version.participantIds.includes(userId)}
          onStatusChange={() => refresh(detail.proposal.id)}
        />

        <SandboxFunding
          key={`${detail.proposal.id}-${version.version}`}
          proposalId={detail.proposal.id}
          proposalStatus={detail.proposal.status}
          proposalVersion={version.version}
          members={members}
          userId={userId}
          isParticipant={version.participantIds.includes(userId)}
          onStatusChange={() => refresh(detail.proposal.id)}
        />

        <div className="prompt-card space-y-4">
          <p className="prompt-label">{proposalLocked ? 'Proposal history' : 'Your decision'}</p>
          {proposalLocked ? (
            <p className="prompt-muted">
              {['CANCELLED', 'EXPIRED', 'REFUNDED'].includes(detail.proposal.status)
                ? 'This proposal is closed after simulated funding.'
                : isFundingLockedStatus(detail.proposal.status)
                  ? 'Cancel or refund simulated funding before changing this proposal.'
                  : 'Checkout and settlement use this approved version.'}
            </p>
          ) : (
            <>
              <div className="row-actions">
                <button className="ghost-button" disabled={busy} onClick={() => setEditing(true)}>{detail.proposal.status === 'DRAFT' ? 'Edit draft' : 'Revise proposal'}</button>
                {detail.proposal.status === 'DRAFT' && <button className="ink-button-small" disabled={busy} onClick={() => mutate('submit', {})}>Submit</button>}
                {detail.proposal.status !== 'DRAFT' && version.participantIds.includes(userId) && <>
                  <button className="ink-button-small" disabled={busy || !version.buyerId} onClick={() => mutate('approve', {})}>Approve this version and buyer</button>
                  <button className="ghost-button" disabled={busy} onClick={() => mutate('respond', { type: 'decline' })}>Decline</button>
                </>}
              </div>

              {detail.proposal.status !== 'DRAFT' && version.participantIds.includes(userId) && (
                <form onSubmit={event => { event.preventDefault(); const form = new FormData(event.currentTarget); try { void mutate('respond', { type: 'counteroffer', amountCents: cents(form.get('counter')) }); } catch (e) { setError(e instanceof Error ? e.message : 'Invalid amount.'); } }} className="inline-form">
                  <label className="counter-label">Counteroffer ($)<input name="counter" inputMode="decimal" required placeholder="15.00" /></label>
                  <button className="ink-button-small" disabled={busy}>Offer my share</button>
                </form>
              )}
            </>
          )}

          {detail.versions.length > 1 && (
            <div>
              <button className="text-button" type="button" onClick={() => setShowHistory(open => !open)}>
                {showHistory ? 'Hide version history' : `View version history (${detail.versions.length})`}
              </button>
              {showHistory && (
                <ul className="version-history space-y-3 mt-3">
                  {detail.versions.slice().reverse().map(entry => (
                    <li key={entry.version} className="version-history-item space-y-2">
                      <p className="font-medium">Version {entry.version} · {entry.item} · Total: {entry.totalCents === null ? 'Unknown' : `$${dollars(entry.totalCents)}`}</p>
                      {entry.buyerId && <p>Buyer: {members.find(member => member.id === entry.buyerId)?.name ?? entry.buyerId}</p>}
                      {entry.allocation && (
                        <ul aria-label={'Shares for version ' + entry.version}>
                          {entry.allocation.shares.map(share => (
                            <li key={share.userId}>
                              {members.find(member => member.id === share.userId)?.name ?? share.userId}: ${dollars(share.amountCents)}
                            </li>
                          ))}
                        </ul>
                      )}
                      {entry.offer && <OfferSummary offer={entry.offer} compact />}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    )}

    {error && <p role="alert" className="error-text">{error}</p>}
  </section>;
}

function offerToManual(offer: ProductOffer): ManualOffer {
  return {
    title: offer.title,
    merchant: offer.merchant,
    url: offer.url,
    priceCents: offer.priceCents,
    currency: 'USD',
    shipping: offer.shipping,
    tax: offer.tax,
  };
}

function ProposalForm({
  members,
  initial,
  initialOffer,
  revision,
  busy,
  onSubmit,
  onCancel,
}: {
  members: Member[];
  initial?: Version;
  initialOffer: SelectedOfferDraft | null;
  revision: boolean;
  busy: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>, offerSelection: OfferSelection | null | undefined) => void;
  onCancel: () => void;
}) {
  const [mode, setMode] = useState(initial?.allocation?.mode ?? 'equal');
  const [participants, setParticipants] = useState(() => initial?.participantIds ?? members.map(member => member.id));
  const [offerDraft, setOfferDraft] = useState<SelectedOfferDraft | null>(initialOffer);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [manualSeed, setManualSeed] = useState<ManualOffer | null>(null);
  const [itemText, setItemText] = useState(() => initial?.item ?? initialOffer?.preview.title ?? '');
  const [budgetText, setBudgetText] = useState(() => {
    if (initial) return dollars(initial.budgetCents);
    const known = initialOffer ? knownOfferSubtotalCents(initialOffer.preview).allInCents : null;
    return known !== null ? dollars(known) : '';
  });
  const [urlText, setUrlText] = useState(() => initial?.productUrl ?? initialOffer?.preview.url ?? '');
  const [totalText, setTotalText] = useState(() => {
    if (initial) return dollars(initial.totalCents);
    const known = initialOffer ? knownOfferSubtotalCents(initialOffer.preview).allInCents : null;
    return known !== null ? dollars(known) : '';
  });

  function applyOffer(chosen: SelectedOfferDraft) {
    setOfferDraft(chosen);
    setPickerOpen(false);
    setManualSeed(null);
    setItemText(current => current.trim() ? current : chosen.preview.title);
    setUrlText(chosen.preview.url);
    const { allInCents } = knownOfferSubtotalCents(chosen.preview);
    if (allInCents !== null) {
      setTotalText(dollars(allInCents));
      setBudgetText(current => current.trim() ? current : dollars(allInCents));
    } else {
      setTotalText('');
    }
  }

  const offerMatchesUrl = !offerDraft || urlText.trim() === offerDraft.preview.url;
  const effectiveSelection: OfferSelection | null | undefined = offerDraft && offerMatchesUrl
    ? offerDraft.selection
    : initial?.offer ? null : undefined;
  const subtotalInfo = offerDraft ? knownOfferSubtotalCents(offerDraft.preview) : null;

  return <div className="prompt-card space-y-4">
    <h5 className="split-title">{revision ? 'Revise proposal' : initial ? 'Edit draft' : 'New proposal'}</h5>

    {offerDraft && offerMatchesUrl ? (
      <div className="attached-offer-box space-y-2">
        <OfferSummary offer={offerDraft.preview} compact />
        <div className="row-actions">
          <button type="button" className="text-button" onClick={() => { setManualSeed(null); setPickerOpen(open => !open); }}>
            {pickerOpen ? 'Close offer search' : 'Change offer'}
          </button>
          <button type="button" className="text-button" onClick={() => { setManualSeed(offerToManual(offerDraft.preview)); setPickerOpen(true); }}>
            Edit as manual estimate
          </button>
          <button type="button" className="text-button" onClick={() => { setOfferDraft(null); setManualSeed(null); }}>
            Remove offer
          </button>
        </div>
      </div>
    ) : (
      <div className="space-y-2">
        <button type="button" className="text-button" onClick={() => { setManualSeed(null); setPickerOpen(open => !open); }}>
          {pickerOpen ? 'Hide product discovery' : 'Find or enter a sourced offer'}
        </button>
        {offerDraft && !offerMatchesUrl && (
          <p className="prompt-muted">Product link changed — the previous offer snapshot will be detached on save.</p>
        )}
      </div>
    )}

    {pickerOpen && (
      <DiscoveryPanel
        key={manualSeed ? `manual-${manualSeed.url}` : 'search'}
        heading="Select an offer for this proposal"
        headingLevel={3}
        actionLabel="Use this offer"
        defaultManualOpen={!!manualSeed}
        initialManual={manualSeed}
        onSelectOffer={applyOffer}
      />
    )}

    <form onSubmit={event => onSubmit(event, effectiveSelection)} className="space-y-3">
      <label className="block">Item<input name="item" value={itemText} onChange={event => setItemText(event.target.value)} maxLength={200} required /></label>
      <label className="block">Budget ($)<input name="budget" inputMode="decimal" value={budgetText} onChange={event => setBudgetText(event.target.value)} required /></label>
      <label className="block">Requirements<textarea name="requirements" defaultValue={initial?.requirements} maxLength={4000} /></label>
      <label className="block">Product link<input name="url" type="url" value={urlText} onChange={event => setUrlText(event.target.value)} /></label>
      <label className="block">Estimated total ($)<input name="total" inputMode="decimal" value={totalText} onChange={event => setTotalText(event.target.value)} required={revision} /></label>
      {subtotalInfo?.hasUnknownFees && (
        <p className="prompt-muted">This offer has unknown shipping or tax — enter your own estimated all-in total above before submitting.</p>
      )}
      <fieldset><legend className="prompt-label">Participants</legend>{members.map(member => <label className="participant-option" key={member.id}><input type="checkbox" name="participant" value={member.id} checked={participants.includes(member.id)} onChange={event => setParticipants(ids => event.target.checked ? [...ids, member.id] : ids.filter(id => id !== member.id))} /><span>{member.name}</span></label>)}</fieldset>
      {revision && <label className="block">Buyer<select name="buyer" defaultValue={initial?.buyerId ?? ''} required><option value="">Select a buyer</option>{members.filter(member => participants.includes(member.id)).map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>}
      <label className="block">Split<select name="mode" value={mode} onChange={event => setMode(event.target.value as 'equal' | 'custom')}><option value="equal">Equal</option><option value="custom">Custom</option></select></label>{mode === 'custom' && members.filter(member => participants.includes(member.id)).map(member => <label className="block" key={member.id}>{member.name} share ($)<input name={`share-${member.id}`} inputMode="decimal" defaultValue={dollars(initial?.allocation?.shares.find(s => s.userId === member.id)?.amountCents)} /></label>)}
      <div className="row-actions"><button className="ink-button" disabled={busy}>Save</button><button type="button" className="text-button" disabled={busy} onClick={onCancel}>Cancel</button></div>
    </form>
  </div>;
}
