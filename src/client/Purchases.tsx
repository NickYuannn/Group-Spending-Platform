import { useEffect, useState, useRef, type FormEvent } from 'react';
import { allocate, MAX_CENTS } from '../shared/allocation.js';
import { isDemoMerchantUrl, knownOfferSubtotalCents, type ManualOffer, type OfferSelection, type ProductOffer, type ProductOfferSnapshot } from '../shared/discovery.js';
import { isProposalLockedStatus } from '../shared/checkout.js';
import { isFundingLockedStatus } from '../shared/sandbox.js';
import { DiscoveryPanel, OfferSummary, formatDollars, parseDollarCents, type SelectedOfferDraft } from './DiscoveryPanel.js';
import { PurchaseList, ProposalStatus, type PurchaseListItem } from './PurchaseList.js';
import { createLatestOnly } from './latest.js';
import { useRevalidate } from './revalidate.js';
import { SandboxFunding } from './SandboxFunding.js';
import { CheckoutAndSettlementPanel } from './CheckoutAndSettlementPanel.js';
import { SplitChart, type SplitDatum } from './SplitChart.js';
import { ProductPageLink } from './ProductPageLink.js';
import { GuestInvitesPanel } from './GuestInvitesPanel.js';

type Member = { id: string; name: string };
type Share = { userId: string; amountCents: number };
type GuestParticipantView = { participantId: string; displayName: string; amountCents: number | null; approved: boolean; responses: { type: string; amountCents: number | null }[] };
type Version = { version: number; item: string; budgetCents: number; requirements: string; productUrl: string | null; totalCents: number | null; unallocatedCents?: number | null; participantIds: string[]; guestParticipants?: GuestParticipantView[]; allocation: { mode: 'equal' | 'custom'; shares: Share[] } | null; buyerId?: string | null; offer?: ProductOfferSnapshot | null; approvals?: { userId: string }[]; responses?: { userId: string; type: string; amountCents: number | null }[] };
type Detail = { proposal: PurchaseListItem & { groupOwnerId?: string; createdBy?: string }; versions: Version[] };
export type PendingOffer = SelectedOfferDraft & { nonce: string };

export const cents = parseDollarCents;

export function customShareTotalError(totalInput: FormDataEntryValue | null, shareInputs: (FormDataEntryValue | null)[]): string | null {
  const totalCents = cents(totalInput, true);
  if (totalCents === null) return null;
  const sharesCents = shareInputs.reduce((sum, input) => sum + (cents(input) ?? 0), 0);
  return sharesCents === totalCents
    ? null
    : `Custom shares total $${formatDollars(sharesCents)}; estimated total is $${formatDollars(totalCents)}.`;
}

function compareCodepoints(a: string, b: string): number {
  const left = Array.from(a, char => char.codePointAt(0)!);
  const right = Array.from(b, char => char.codePointAt(0)!);
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return left.length - right.length;
}

export function parsePercentBasisPoints(value: FormDataEntryValue | null): number | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(text)) {
    throw new Error('Enter a nonnegative percentage with at most two decimal places.');
  }
  const [whole, fraction = ''] = text.split('.');
  const bps = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(bps) || bps > 10000) {
    throw new Error('Percentages must be between 0% and 100%.');
  }
  return bps;
}

export function formatBasisPoints(bps: number): string {
  return (bps / 100).toFixed(2).replace(/\.?0+$/, '');
}

export function shareBasisPoints(shareCents: number, totalCents: number): number | null {
  if (!Number.isSafeInteger(shareCents) || shareCents < 0 || !Number.isSafeInteger(totalCents) || totalCents <= 0) {
    return null;
  }
  return Number((BigInt(shareCents) * 10000n + BigInt(totalCents) / 2n) / BigInt(totalCents));
}

export function formatSharePercent(shareCents: number, totalCents: number): string {
  if (!Number.isSafeInteger(shareCents) || shareCents < 0 || !Number.isSafeInteger(totalCents) || totalCents <= 0) {
    return '—';
  }
  const tenths = Number((BigInt(shareCents) * 1000n + BigInt(totalCents) / 2n) / BigInt(totalCents));
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  return `${whole}.${frac}%`;
}

export function allocateByBasisPoints(totalCents: number, entries: { userId: string; bps: number }[]): Share[] {
  if (!Number.isSafeInteger(totalCents) || totalCents < 0 || totalCents > MAX_CENTS) {
    throw new Error('Enter a valid total amount.');
  }
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.bps) || entry.bps < 0 || entry.bps > 10000) {
      throw new Error('Percentages must be between 0% and 100%.');
    }
  }
  const totalBps = entries.reduce((sum, entry) => sum + entry.bps, 0);
  const bigTotal = BigInt(totalCents);
  if (totalBps !== 10000) {
    return entries.map(({ userId, bps }) => ({
      userId,
      amountCents: Number((bigTotal * BigInt(bps) + 5000n) / 10000n),
    }));
  }
  const rows = entries.map(({ userId, bps }) => {
    const numerator = bigTotal * BigInt(bps);
    return {
      userId,
      amountCents: Number(numerator / 10000n),
      remainder: numerator % 10000n,
    };
  });
  let leftover = totalCents - rows.reduce((sum, row) => sum + row.amountCents, 0);
  const order = rows.slice().sort((a, b) => {
    if (a.remainder !== b.remainder) return b.remainder > a.remainder ? 1 : -1;
    return compareCodepoints(a.userId, b.userId);
  });
  for (let i = 0; i < order.length && leftover > 0; i++, leftover--) {
    order[i].amountCents += 1;
  }
  return rows.map(({ userId, amountCents }) => ({ userId, amountCents }));
}

function tryParseCents(value: string): number | null {
  try {
    return cents(value, true);
  } catch {
    return null;
  }
}

function tryParseBps(value: string): number | null {
  try {
    return parsePercentBasisPoints(value);
  } catch {
    return null;
  }
}

function buildEqualShareValues(totalStr: string, participantIds: string[]): Record<string, string> {
  const totalCents = tryParseCents(totalStr);
  if (totalCents === null || participantIds.length === 0) return {};
  return Object.fromEntries(
    allocate(totalCents, participantIds, { mode: 'equal' }).map(share => [share.userId, dollars(share.amountCents)]),
  );
}

function buildEqualPercentValues(participantIds: string[]): Record<string, string> {
  if (participantIds.length === 0) return {};
  return Object.fromEntries(
    allocate(10000, participantIds, { mode: 'equal' }).map(share => [share.userId, formatBasisPoints(share.amountCents)]),
  );
}

function buildPercentValuesFromShares(totalStr: string, participantIds: string[], shares: Record<string, string>): Record<string, string> {
  const totalCents = tryParseCents(totalStr);
  if (totalCents === null || totalCents <= 0 || participantIds.length === 0) {
    return buildEqualPercentValues(participantIds);
  }
  const hasAny = participantIds.some(id => (shares[id] ?? '').trim() !== '');
  if (!hasAny) return buildEqualPercentValues(participantIds);
  const next: Record<string, string> = {};
  for (const id of participantIds) {
    const shareCents = tryParseCents(shares[id] ?? '');
    const bps = shareCents === null ? null : shareBasisPoints(shareCents, totalCents);
    next[id] = bps === null ? '' : formatBasisPoints(bps);
  }
  return next;
}

function buildShareValuesFromPercents(totalStr: string, participantIds: string[], percents: Record<string, string>): Record<string, string> | null {
  const totalCents = tryParseCents(totalStr);
  if (totalCents === null || participantIds.length === 0) return null;
  const entries: { userId: string; bps: number }[] = [];
  for (const id of participantIds) {
    const bps = tryParseBps(percents[id] ?? '');
    if (bps === null) return null;
    entries.push({ userId: id, bps });
  }
  return Object.fromEntries(
    allocateByBasisPoints(totalCents, entries).map(share => [share.userId, dollars(share.amountCents)]),
  );
}

const dollars = formatDollars;

class ProposalConflict extends Error {}

async function request(url: string, options?: RequestInit) {
  const response = await fetch(url, options ?? { cache: 'no-store' });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    if (response.status === 409) throw new ProposalConflict(body?.error ?? 'The proposal changed.');
    throw new Error(body?.error ?? 'Request failed. Check the details and try again.');
  }
  return response.json();
}
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export function Purchases({
  groupId,
  active,
  members,
  userId,
  pendingOffer,
  onPendingOfferConsumed,
}: {
  groupId: string;
  active: boolean;
  members: Member[];
  userId: string;
  pendingOffer?: PendingOffer | null;
  onPendingOfferConsumed?: (nonce: string) => void;
}) {
  const [list, setList] = useState<PurchaseListItem[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [editBase, setEditBase] = useState<Detail | null>(null);
  const editing = editBase !== null;
  const [stagedOffer, setStagedOffer] = useState<SelectedOfferDraft | null>(null);
  const [formKey, setFormKey] = useState('new');
  const [showHistory, setShowHistory] = useState(false);
  const indexRef = useRef<HTMLDivElement>(null);
  const viewHeading = useRef<HTMLHeadingElement>(null);
  const returnCard = useRef<string | null>(null);
  const returnToList = useRef(false);
  const selection = useRef<string | null>(null);
  const latestDetail = useRef(createLatestOnly());
  const latestList = useRef(createLatestOnly());

  function clearDetail() {
    selection.current = null;
    setDetail(null);
    setError('');
  }

  useEffect(() => {
    let active = true;
    const loadList = latestList.current;
    loadList(() => request(`/api/groups/${groupId}/proposals`))
      .then(data => { if (active && data) setList(data.proposals); })
      .catch(() => { if (active) setLoadError('Could not load proposals.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [groupId]);

  useEffect(() => {
    if (!pendingOffer) return;
    clearDetail();
    setEditBase(null);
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
    setLoadError('');
  }

  async function reload() {
    try { await refresh(selection.current ?? undefined); }
    catch { setLoadError('Could not load the latest purchases.'); }
  }

  useRevalidate(active, reload, busy);
  async function action(task: () => Promise<void>) {
    latestList.current.invalidate();
    latestDetail.current.invalidate();
    setBusy(true); setError('');
    try { await task(); }
    catch (e) {
      if (e instanceof ProposalConflict) await reload();
      setError(e instanceof ProposalConflict
        ? 'The proposal changed. Check the latest details before trying again.'
        : e instanceof Error ? e.message : 'Request failed.');
    } finally { setBusy(false); }
  }
  const proposalLocked = detail ? isProposalLockedStatus(detail.proposal.status) : false;
  const version = detail?.versions.find(v => v.version === detail.proposal.currentVersion);
  const editVersion = editBase?.versions.find(v => v.version === editBase.proposal.currentVersion);
  const editIsStale = editing && (version?.version !== editVersion?.version || proposalLocked);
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
      else if (editBase && editVersion && !editIsStale) {
        const revision = editBase.proposal.status !== 'DRAFT';
        await request(`/api/proposals/${id}/${revision ? 'revision' : 'draft'}`, json('PUT', { ...body, expectedVersion: editVersion.version, ...(revision ? { buyerId: String(form.get('buyer') ?? '') } : {}) }));
      } else {
        throw new ProposalConflict('The proposal changed.');
      }
      selection.current = id ?? null;
      returnCard.current = id ?? null;
      try { await refresh(id); }
      catch { setLoadError('Saved. Could not load the latest purchase details.'); }
      setCreating(false); setEditBase(null); setStagedOffer(null);
    });
  }
  async function mutate(path: string, body: object) {
    if (!detail || !version) return;
    await action(async () => { await request(`/api/proposals/${detail.proposal.id}/${path}`, json('POST', { expectedVersion: version.version, ...body })); await refresh(detail.proposal.id); });
  }
  const formVisible = creating || editing;
  const viewKey = creating ? 'create' : editing ? 'edit' : detail?.proposal.id;

  useEffect(() => {
    if (viewKey) {
      viewHeading.current?.focus();
    } else if (returnToList.current) {
      const card = [...(indexRef.current?.querySelectorAll<HTMLButtonElement>('[data-proposal-id]') ?? [])]
        .find(button => button.dataset.proposalId === returnCard.current);
      (card ?? indexRef.current?.querySelector<HTMLButtonElement>('[data-new-proposal]'))?.focus();
      returnToList.current = false;
    }
  }, [viewKey]);

  function backToList() {
    returnToList.current = true;
    clearDetail();
    setEditBase(null);
    setCreating(false);
    setStagedOffer(null);
  }

  const currentShare = version?.allocation?.shares.find(share => share.userId === userId)?.amountCents;
  const chartItems: SplitDatum[] = version
    ? [
        ...version.participantIds.map(id => {
          const userResponses = version.responses?.filter(r => r.userId === id) ?? [];
          const latestResponse = userResponses[userResponses.length - 1];
          return {
            userId: id,
            label: members.find(m => m.id === id)?.name ?? id,
            amountCents: version.allocation?.shares.find(s => s.userId === id)?.amountCents ?? 0,
            status: version.approvals?.some(a => a.userId === id)
              ? 'approved' as const
              : latestResponse?.type === 'decline'
                ? 'declined' as const
                : latestResponse?.type === 'counteroffer'
                  ? 'counteroffer' as const
                  : 'awaiting' as const,
          };
        }),
        ...(version.guestParticipants ?? []).map(g => {
          const latestResponse = g.responses[g.responses.length - 1];
          return {
            userId: `guest:${g.participantId}`,
            label: `${g.displayName} (Guest)`,
            amountCents: g.amountCents ?? 0,
            status: g.approved
              ? 'approved' as const
              : latestResponse?.type === 'decline'
                ? 'declined' as const
                : latestResponse?.type === 'counteroffer'
                  ? 'counteroffer' as const
                  : 'awaiting' as const,
          };
        }),
      ]
    : [];

  return <section className="purchase-workspace space-y-4" aria-label="Purchases">
    <div ref={indexRef} className="purchase-index space-y-3" hidden={!!viewKey}>
      <div className="group-detail-header">
        <h4 id="purchases-heading" className="purchase-heading">Purchases</h4>
        <button data-new-proposal className="ink-button-small" disabled={busy} onClick={() => { returnCard.current = null; clearDetail(); setEditBase(null); setStagedOffer(null); setFormKey(`new-${Date.now()}`); setCreating(true); }}>New proposal</button>
      </div>
      {loading ? <p className="prompt-muted">Loading proposals…</p> : (
        <PurchaseList
          proposals={list}
          busy={busy}
          onOpen={id => action(async () => {
            setCreating(false); setEditBase(null); setStagedOffer(null); setShowHistory(false);
            selection.current = id;
            returnCard.current = id;
            await loadDetail(id);
          })}
        />
      )}
    </div>

    {viewKey && (
      <button type="button" className="proposals-back" disabled={busy} onClick={backToList}>
        <span aria-hidden="true">&larr;</span> Proposals
      </button>
    )}

    {formVisible && <div className="proposal-editor space-y-3">
      <h4 ref={viewHeading} tabIndex={-1} className="purchase-heading">
        {creating ? 'New proposal' : editBase?.proposal.status === 'DRAFT' ? 'Edit draft' : 'Revise proposal'}
      </h4>
      {editIsStale && <p className="status-banner" role="status">The proposal changed while you were editing. Your entries are still here. Cancel to see the latest proposal.</p>}
      <ProposalForm
        key={creating ? formKey : editBase?.proposal.id}
        members={members}
        initial={creating ? undefined : editVersion}
        initialOffer={creating ? stagedOffer : editVersion?.offer ? { selection: { source: 'existing', id: editVersion.offer.id }, preview: editVersion.offer } : null}
        revision={editing && editBase.proposal.status !== 'DRAFT'}
        busy={busy}
        saveDisabled={editIsStale}
        onSubmit={save}
        onCancel={creating ? backToList : () => { setEditBase(null); setError(''); setStagedOffer(null); }}
      />
    </div>}

    {detail && version && !formVisible && (
      <div className="split-view space-y-4">
        <header className="proposal-overview space-y-3">
          <div className="proposal-card-badges proposal-status-eyebrow">
            <ProposalStatus status={detail.proposal.status} />
            {list.find(proposal => proposal.id === detail.proposal.id)?.isSimulated && <span className="sandbox-badge">Simulation</span>}
          </div>
          <div className="proposal-product-heading">
            <h4 ref={viewHeading} tabIndex={-1} className="split-title">{version.item}</h4>
            {!version.offer && version.productUrl && !isDemoMerchantUrl(version.productUrl) && <ProductPageLink url={version.productUrl} />}
          </div>
          <dl className="proposal-card-meta">
            <div><dt>Total</dt><dd>{version.totalCents === null ? 'Pending' : '$' + dollars(version.totalCents)}</dd></div>
            {currentShare != null && <div><dt>Your share</dt><dd>{'$' + dollars(currentShare)}</dd></div>}
          </dl>
          <p className="split-stats">{'Budget: $' + dollars(version.budgetCents)}</p>
          {version.requirements && <p className="split-requirements">{version.requirements}</p>}
          <p className="split-buyer">Buyer: {members.find(m => m.id === version.buyerId)?.name ?? 'Not selected'}</p>
        </header>

        <div className="proposal-section split-legend-section">
          <p className="prompt-label">Split breakdown</p>
          <SplitChart totalCents={version.totalCents} items={chartItems} unallocatedCents={version.unallocatedCents ?? 0} />
          {(version.unallocatedCents ?? 0) > 0 && (
            <div className="unallocated-banner space-y-2">
              <p className="prompt-muted" role="status">
                <strong>${dollars(version.unallocatedCents)} unallocated</strong> — assign or pick up the remaining balance before approving.
              </p>
              {!proposalLocked && ['NEGOTIATING', 'APPROVED'].includes(detail.proposal.status) && version.participantIds.includes(userId) && (
                <div className="row-actions">
                  <button
                    type="button"
                    className="ink-button-small"
                    disabled={busy}
                    onClick={() => void mutate('claim', { amountCents: version.unallocatedCents })}
                  >
                    Pick up remaining (${dollars(version.unallocatedCents)})
                  </button>
                  <form
                    className="inline-form"
                    onSubmit={event => {
                      event.preventDefault();
                      const form = new FormData(event.currentTarget);
                      try {
                        const amount = cents(form.get('claimAmount'));
                        if (amount === null || amount <= 0) throw new Error('Enter a positive dollar amount.');
                        void mutate('claim', { amountCents: amount });
                        event.currentTarget.reset();
                      } catch (e) {
                        setError(e instanceof Error ? e.message : 'Invalid amount.');
                      }
                    }}
                  >
                    <label className="sr-only" htmlFor="claim-partial-amount">Partial claim amount ($)</label>
                    <input id="claim-partial-amount" name="claimAmount" inputMode="decimal" required placeholder="Partial ($)" />
                    <button type="submit" className="ghost-button" disabled={busy}>Pick up amount</button>
                  </form>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="proposal-section space-y-3">
          <p className="prompt-label">Participants</p>
          <ul className="willingness-list">
            {version.participantIds.map(id => {
              const name = members.find(m => m.id === id)?.name ?? id;
              const share = version.allocation?.shares.find(s => s.userId === id)?.amountCents;
              const approved = version.approvals?.some(a => a.userId === id);
              const responses = version.responses?.filter(r => r.userId === id) ?? [];
              const counteroffer = [...responses].reverse().find(r => r.type === 'counteroffer' && r.amountCents !== null);
              const canAcceptCounteroffer = Boolean(
                counteroffer
                && detail.proposal.groupOwnerId === userId
                && !proposalLocked
                && ['NEGOTIATING', 'APPROVED'].includes(detail.proposal.status),
              );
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
                {canAcceptCounteroffer && counteroffer && (
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={busy}
                    onClick={() => void mutate('accept-counteroffer', { userId: id })}
                  >
                    Accept counteroffer (${dollars(counteroffer.amountCents)})
                  </button>
                )}
              </li>;
            })}
            {(version.guestParticipants ?? []).map(g => (
              <li key={`guest:${g.participantId}`} className="willingness-row">
                <div className="person-identity">
                  <span className="member-avatar" aria-hidden="true">{Array.from(g.displayName.trim())[0]?.toLocaleUpperCase() ?? 'G'}</span>
                  <div>
                    <p className="person-name">
                      {g.displayName}: {g.amountCents == null ? 'Pending' : `$${dollars(g.amountCents)}`}
                    </p>
                    <p className={g.approved ? 'status-approved' : 'prompt-muted'}>
                      {g.approved ? '· Approved' : '· Awaiting approval'}
                      {g.responses.map((r, i) => <span key={i}> · {r.type}{r.amountCents != null ? ` $${dollars(r.amountCents)}` : ''}</span>)}
                    </p>
                  </div>
                </div>
                <span className="guest-kind-tag">Guest</span>
              </li>
            ))}
          </ul>
          {!version.buyerId && detail.proposal.status !== 'DRAFT' && <p className="prompt-muted">Revise this proposal to select a buyer before approving.</p>}
        </div>

        {(version.offer || isDemoMerchantUrl(version.productUrl)) && (
          <div className="proposal-section space-y-3">
            <p className="prompt-label">Product</p>
            {version.offer ? <OfferSummary offer={version.offer} /> : <p className="offer-provenance">Simulated offer</p>}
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
          demoOffer={isDemoMerchantUrl(version.productUrl, version.offer?.provenance.kind)}
          active={active}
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
          active={active}
          onStatusChange={() => refresh(detail.proposal.id)}
        />

        {(detail.proposal.groupOwnerId === userId || detail.proposal.createdBy === userId) && (
          <GuestInvitesPanel
            key={`guests-${detail.proposal.id}`}
            proposalId={detail.proposal.id}
            onProposalUpdated={() => void refresh(detail.proposal.id)}
          />
        )}

        <div className="proposal-section space-y-4">
          {!proposalLocked && <p className="prompt-label">Your decision</p>}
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
                <button className="ghost-button" disabled={busy} onClick={() => setEditBase(detail)}>{detail.proposal.status === 'DRAFT' ? 'Edit draft' : 'Revise proposal'}</button>
                {detail.proposal.status === 'DRAFT' && <button className="ink-button-small" disabled={busy} onClick={() => mutate('submit', {})}>Submit</button>}
                {detail.proposal.status !== 'DRAFT' && version.participantIds.includes(userId) && <>
                  <button className="ink-button-small" disabled={busy || !version.buyerId || (version.unallocatedCents ?? 0) > 0} onClick={() => mutate('approve', {})}>Approve this version and buyer</button>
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
              <button className="proposals-back" type="button" aria-expanded={showHistory} onClick={() => setShowHistory(open => !open)}>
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
                          {(entry.guestParticipants ?? []).map(g => (
                            <li key={`guest:${g.participantId}`}>
                              {g.displayName} (Guest): {g.amountCents == null ? 'Pending' : `$${dollars(g.amountCents)}`}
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

    {loadError && <p role="alert" className="error-text">{loadError} <button type="button" className="ghost-button" onClick={() => void reload()}>Try again</button></p>}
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
  saveDisabled,
  onSubmit,
  onCancel,
}: {
  members: Member[];
  initial?: Version;
  initialOffer: SelectedOfferDraft | null;
  revision: boolean;
  busy: boolean;
  saveDisabled: boolean;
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
  const [splitError, setSplitError] = useState('');
  const [customUnit, setCustomUnit] = useState<'amount' | 'percent'>('amount');
  const [shareValues, setShareValues] = useState<Record<string, string>>(() => {
    if (initial?.allocation?.mode !== 'custom') return {};
    return Object.fromEntries(initial.allocation.shares.map(share => [share.userId, dollars(share.amountCents)]));
  });
  const [percentValues, setPercentValues] = useState<Record<string, string>>({});
  const [sharesDirty, setSharesDirty] = useState(() => initial?.allocation?.mode === 'custom');

  const activeMembers = members.filter(member => participants.includes(member.id));
  const parsedTotalCents = tryParseCents(totalText);

  function syncEqualShares(nextTotal: string, nextIds: string[]) {
    const nextShares = buildEqualShareValues(nextTotal, nextIds);
    setShareValues(nextShares);
    setPercentValues(buildPercentValuesFromShares(nextTotal, nextIds, nextShares));
  }

  function syncEqualPercents(nextTotal: string, nextIds: string[]) {
    const nextPercents = buildEqualPercentValues(nextIds);
    setPercentValues(nextPercents);
    setShareValues(buildShareValuesFromPercents(nextTotal, nextIds, nextPercents) ?? {});
  }

  function resetToEqual() {
    setSplitError('');
    setSharesDirty(false);
    if (customUnit === 'percent') {
      syncEqualPercents(totalText, participants);
    } else {
      syncEqualShares(totalText, participants);
    }
  }

  function changeSplitMode(nextMode: 'equal' | 'custom') {
    setMode(nextMode);
    setSplitError('');
    if (nextMode === 'custom') {
      setSharesDirty(false);
      syncEqualShares(totalText, participants);
      setCustomUnit('amount');
    }
  }

  function changeCustomUnit(nextUnit: 'amount' | 'percent') {
    if (nextUnit === customUnit) return;
    setSplitError('');
    if (nextUnit === 'percent') {
      setPercentValues(buildPercentValuesFromShares(totalText, participants, shareValues));
    } else if (!sharesDirty) {
      syncEqualShares(totalText, participants);
    }
    setCustomUnit(nextUnit);
  }

  function handleTotalChange(nextTotal: string) {
    setTotalText(nextTotal);
    setSplitError('');
    if (mode !== 'custom') return;
    if (customUnit === 'percent') {
      setShareValues(buildShareValuesFromPercents(nextTotal, participants, percentValues) ?? {});
    } else if (!sharesDirty) {
      syncEqualShares(nextTotal, participants);
    }
  }

  function handleShareChange(userId: string, nextValue: string) {
    setSplitError('');
    setSharesDirty(true);
    setShareValues(current => ({ ...current, [userId]: nextValue }));
  }

  function handlePercentChange(userId: string, nextValue: string) {
    setSplitError('');
    setSharesDirty(true);
    const nextPercents = { ...percentValues, [userId]: nextValue };
    setPercentValues(nextPercents);
    setShareValues(buildShareValuesFromPercents(totalText, participants, nextPercents) ?? {});
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode === 'custom') {
      try {
        const form = new FormData(event.currentTarget);
        const totalCents = cents(form.get('total'), true);
        if (totalCents !== null) {
          const ids = form.getAll('participant').map(String);
          if (customUnit === 'percent') {
            const entries = ids.map(id => {
              const bps = parsePercentBasisPoints(percentValues[id] ?? '');
              if (bps === null) throw new Error('Enter a percentage for every participant.');
              return { userId: id, bps };
            });
            const totalBps = entries.reduce((sum, entry) => sum + entry.bps, 0);
            if (totalBps !== 10000) {
              setSplitError(`Percentages total ${formatBasisPoints(totalBps)}%; must equal 100%.`);
              return;
            }
          }
          const message = customShareTotalError(form.get('total'), ids.map(id => form.get(`share-${id}`)));
          if (message) {
            setSplitError(message);
            return;
          }
        }
      } catch (error) {
        setSplitError(error instanceof Error ? error.message : 'Enter a valid amount for every participant.');
        return;
      }
    }
    setSplitError('');
    onSubmit(event, effectiveSelection);
  }

  function applyOffer(chosen: SelectedOfferDraft) {
    setOfferDraft(chosen);
    setPickerOpen(false);
    setManualSeed(null);
    setItemText(current => current.trim() ? current : chosen.preview.title);
    setUrlText(chosen.preview.url);
    const { allInCents } = knownOfferSubtotalCents(chosen.preview);
    if (allInCents !== null) {
      const nextTotal = dollars(allInCents);
      setTotalText(nextTotal);
      setBudgetText(current => current.trim() ? current : nextTotal);
      if (mode === 'custom') {
        if (customUnit === 'percent') {
          setShareValues(buildShareValuesFromPercents(nextTotal, participants, percentValues) ?? {});
        } else if (!sharesDirty) {
          syncEqualShares(nextTotal, participants);
        }
      }
    } else {
      setTotalText('');
      if (mode === 'custom' && (customUnit === 'percent' || !sharesDirty)) {
        setShareValues({});
        if (!sharesDirty) setPercentValues(buildEqualPercentValues(participants));
      }
    }
  }

  const offerMatchesUrl = !offerDraft || urlText.trim() === offerDraft.preview.url;
  const effectiveSelection: OfferSelection | null | undefined = offerDraft && offerMatchesUrl
    ? offerDraft.selection
    : initial?.offer ? null : undefined;
  const subtotalInfo = offerDraft ? knownOfferSubtotalCents(offerDraft.preview) : null;

  return <div className="prompt-card space-y-4">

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

    <form onSubmit={submit} className="space-y-3">
      <label className="block">Item<input name="item" value={itemText} onChange={event => setItemText(event.target.value)} maxLength={200} required /></label>
      <label className="block">Budget ($)<input name="budget" inputMode="decimal" value={budgetText} onChange={event => setBudgetText(event.target.value)} required /></label>
      <label className="block">Requirements<textarea name="requirements" defaultValue={initial?.requirements} maxLength={4000} /></label>
      {offerDraft && offerMatchesUrl
        ? <input type="hidden" name="url" value={urlText} />
        : <label className="block">Product link<input name="url" type="url" value={urlText} onChange={event => setUrlText(event.target.value)} /></label>}
      <label className="block">Estimated total ($)<input name="total" inputMode="decimal" value={totalText} onChange={event => handleTotalChange(event.target.value)} required={revision} /></label>
      {subtotalInfo?.hasUnknownFees && (
        <p className="prompt-muted">This offer has unknown shipping or tax — enter your own estimated all-in total above before submitting.</p>
      )}
      <fieldset><legend className="prompt-label">Participants</legend>{members.map(member => <label className="participant-option" key={member.id}><input type="checkbox" name="participant" value={member.id} checked={participants.includes(member.id)} onChange={event => {
        const nextIds = event.target.checked ? [...participants, member.id] : participants.filter(id => id !== member.id);
        setParticipants(nextIds);
        setSplitError('');
        if (mode === 'custom') {
          if (customUnit === 'percent') {
            if (!sharesDirty) {
              syncEqualPercents(totalText, nextIds);
            } else {
              setShareValues(buildShareValuesFromPercents(totalText, nextIds, percentValues) ?? {});
            }
          } else if (!sharesDirty) {
            syncEqualShares(totalText, nextIds);
          }
        }
      }} /><span>{member.name}</span></label>)}</fieldset>
      {revision && <label className="block">Buyer<select name="buyer" defaultValue={initial?.buyerId ?? ''} required><option value="">Select a buyer</option>{activeMembers.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>}
      <label className="block">Split<select name="mode" value={mode} onChange={event => changeSplitMode(event.target.value as 'equal' | 'custom')}><option value="equal">Equal</option><option value="custom">Custom</option></select></label>
      {mode === 'custom' && (() => {
        const allSharesValid = activeMembers.every(member => tryParseCents(shareValues[member.id] ?? '') !== null);
        const allocatedCents = activeMembers.reduce((sum, member) => sum + (tryParseCents(shareValues[member.id] ?? '') ?? 0), 0);
        const diffCents = parsedTotalCents !== null ? parsedTotalCents - allocatedCents : null;
        const canCoverRemaining = customUnit === 'amount' && parsedTotalCents !== null && diffCents !== null && diffCents > 0 && allSharesValid && activeMembers.length > 0;
        const previewItems: SplitDatum[] = activeMembers.map(member => ({
          userId: member.id,
          label: member.name,
          amountCents: tryParseCents(shareValues[member.id] ?? '') ?? 0,
        }));
        function coverRemaining(userId: string) {
          if (!diffCents || diffCents <= 0) return;
          const current = tryParseCents(shareValues[userId] ?? '');
          if (current === null) return;
          setSplitError('');
          setSharesDirty(true);
          setShareValues(prev => ({ ...prev, [userId]: dollars(current + diffCents) }));
        }
        function splitRemainingEqually() {
          if (!diffCents || diffCents <= 0 || activeMembers.length === 0) return;
          const extras = new Map(allocate(diffCents, activeMembers.map(m => m.id), { mode: 'equal' }).map(s => [s.userId, s.amountCents]));
          setSplitError('');
          setSharesDirty(true);
          setShareValues(prev => {
            const next = { ...prev };
            for (const member of activeMembers) {
              const current = tryParseCents(prev[member.id] ?? '');
              if (current !== null) next[member.id] = dollars(current + (extras.get(member.id) ?? 0));
            }
            return next;
          });
        }
        return (
        <div className="custom-split-panel space-y-3">
          <div className="row-actions">
            <div className="discovery-mode-switch" role="group" aria-label="Custom split input mode">
              <button type="button" aria-pressed={customUnit === 'amount'} className={customUnit === 'amount' ? 'mode-tab is-active' : 'mode-tab'} onClick={() => changeCustomUnit('amount')}>Amount ($)</button>
              <button type="button" aria-pressed={customUnit === 'percent'} className={customUnit === 'percent' ? 'mode-tab is-active' : 'mode-tab'} onClick={() => changeCustomUnit('percent')}>Percent (%)</button>
            </div>
            <button type="button" className="text-button" onClick={resetToEqual}>Reset to equal</button>
            {canCoverRemaining && (
              <button type="button" className="text-button" onClick={splitRemainingEqually}>Split remaining equally</button>
            )}
          </div>
          {parsedTotalCents !== null && parsedTotalCents > 0 && activeMembers.length > 0 && (
            <div className="custom-split-preview">
              <SplitChart
                totalCents={parsedTotalCents}
                items={previewItems}
                unallocatedCents={diffCents !== null && diffCents > 0 ? diffCents : 0}
                showStatuses={false}
              />
            </div>
          )}
          {activeMembers.map(member => {
            const shareValue = shareValues[member.id] ?? '';
            const shareCents = tryParseCents(shareValue);
            const pctValue = percentValues[member.id] ?? '';
            const pctLabel = shareCents !== null && parsedTotalCents !== null ? formatSharePercent(shareCents, parsedTotalCents) : '—';
            return <div key={member.id} className="custom-split-row">
              {customUnit === 'amount' ? (
                <>
                  <label className="block">{member.name} share ($)<input name={`share-${member.id}`} inputMode="decimal" value={shareValue} required={!!totalText.trim()} onChange={event => handleShareChange(member.id, event.target.value)} /></label>
                  <div className="custom-split-trailing">
                    {canCoverRemaining && (
                      <button
                        type="button"
                        className="custom-split-cover"
                        aria-label={`Cover remaining for ${member.name}`}
                        onClick={() => coverRemaining(member.id)}
                      >
                        +${dollars(diffCents)}
                      </button>
                    )}
                    <output className="custom-split-indicator" aria-label={`${member.name} percentage`}>{pctLabel}</output>
                  </div>
                </>
              ) : (
                <>
                  <label className="block">{member.name} share (%)<input inputMode="decimal" value={pctValue} required={!!totalText.trim()} onChange={event => handlePercentChange(member.id, event.target.value)} /></label>
                  <input type="hidden" name={`share-${member.id}`} value={shareValue} />
                  <output className="custom-split-indicator" aria-label={`${member.name} amount`}>{shareCents !== null ? `$${dollars(shareCents)}` : '—'}</output>
                </>
              )}
            </div>;
          })}
          {parsedTotalCents !== null && activeMembers.length > 0 && (() => {
            const allPercentsValid = customUnit !== 'percent' || activeMembers.every(member => tryParseBps(percentValues[member.id] ?? '') !== null);
            const summaryPct = formatSharePercent(allocatedCents, parsedTotalCents);
            const percentSum = customUnit === 'percent'
              ? activeMembers.reduce((sum, member) => sum + (tryParseBps(percentValues[member.id] ?? '') ?? 0), 0)
              : null;
            const balanced = allSharesValid && allPercentsValid && diffCents === 0 && (percentSum === null || percentSum === 10000);
            const statusText = !allPercentsValid
              ? 'Enter a valid percentage for every participant.'
              : percentSum !== null && percentSum !== 10000
                ? `Total: ${formatBasisPoints(percentSum)}% (need 100%)`
                : !allSharesValid
                  ? 'Enter a valid amount for every participant.'
                  : diffCents === 0
                    ? `Allocated: $${dollars(allocatedCents)} / $${dollars(parsedTotalCents)} (${summaryPct})`
                    : (diffCents ?? 0) > 0
                      ? `Allocated: $${dollars(allocatedCents)} / $${dollars(parsedTotalCents)} (${summaryPct}) · $${dollars(diffCents)} remaining`
                      : `Allocated: $${dollars(allocatedCents)} / $${dollars(parsedTotalCents)} (${summaryPct}) · $${dollars(-(diffCents ?? 0))} over`;
            return <p className={balanced ? 'status-approved' : 'prompt-muted'} aria-live="polite">{statusText}</p>;
          })()}
        </div>
        );
      })()}
      {splitError && <p role="alert" className="error-text">{splitError}</p>}
      <div className="row-actions"><button className="ink-button" disabled={busy || saveDisabled}>Save</button><button type="button" className="text-button" disabled={busy} onClick={onCancel}>Cancel</button></div>
    </form>
  </div>;
}
