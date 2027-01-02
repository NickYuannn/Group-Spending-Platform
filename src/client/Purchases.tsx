import { allocate } from '../shared/allocation.js';
import { useEffect, useEffectEvent, useState, useRef, type FormEvent } from 'react';
import { isDemoMerchantUrl } from '../shared/discovery.js';
import type { OfferSelection, ProductOfferSnapshot } from '../shared/discovery.js';
import { isProposalLockedStatus } from '../shared/checkout.js';
import { isFundingLockedStatus } from '../shared/sandbox.js';
import { OfferSummary, formatDollars, type SelectedOfferDraft } from './DiscoveryPanel.js';
import { PurchaseList, ProposalStatus, type PurchaseListItem, type PinState } from './PurchaseList.js';
import { LookingToBuyPanel } from './LookingToBuyPanel.js';
import { ProposalForm, cents } from './ProposalForm.js';
import { createLatestOnly } from './latest.js';
import { useRevalidate } from './revalidate.js';
import { SandboxFunding } from './SandboxFunding.js';
import { CheckoutAndSettlementPanel } from './CheckoutAndSettlementPanel.js';
import { PurchaseActivity } from './PurchaseActivity.js';
import { SplitChart, type SplitDatum } from './SplitChart.js';
import { ProductPageLink } from './ProductPageLink.js';
import { GuestInvitesPanel } from './GuestInvitesPanel.js';
import { ReceiptExpensesPanel } from './ReceiptExpensesPanel.js';
import { UnverifiedBadge } from './UnverifiedBadge.js';

export {
  allocateByBasisPoints,
  cents,
  customShareTotalError,
  formatBasisPoints,
  formatSharePercent,
  parsePercentBasisPoints,
} from './ProposalForm.js';

type Member = { id: string; name: string };
type Share = { userId: string; amountCents: number };
type GuestParticipantView = { participantId: string; displayName: string; amountCents: number | null; approved: boolean; responses: { type: string; amountCents: number | null }[] };
type Version = { id: string; version: number; item: string; budgetCents: number; requirements: string; productUrl: string | null; totalCents: number | null; unallocatedCents?: number | null; participantIds: string[]; guestParticipants?: GuestParticipantView[]; allocation: { mode: 'equal' | 'custom'; shares: Share[] } | null; buyerId?: string | null; offer?: ProductOfferSnapshot | null; approvals?: { userId: string }[]; responses?: { userId: string; type: string; amountCents: number | null }[] };
type JoinRequest = {
  id: string;
  requesterUserId: string;
  requesterName: string;
  status: 'pending' | 'withdrawn' | 'rejected' | 'accepted' | 'stale';
  current: boolean;
};
type JoinNotice = { id: string; proposalId: string; title: string; body: string };
type Detail = {
  proposal: PurchaseListItem & {
    groupId: string;
    groupOwnerId?: string;
    createdBy?: string;
    fundingVersionId?: string | null;
    mode?: 'sandbox' | 'pilot' | null;
  };
  versions: Version[];
  joinRequests: JoinRequest[];
  alreadyLinkedAsGuest?: boolean;
};
export const PROPOSAL_NOTIFICATIONS_ID = 'proposal-notifications';
export type PurchaseListSnapshot = {
  groupId: string;
  items: PurchaseListItem[];
  loading: boolean;
  error: string;
  joinNoticeCount: number;
  showingProposal: boolean;
};
export type PendingOffer = {
  nonce: string;
  offer?: SelectedOfferDraft;
  productUrl?: string;
  requirements?: string;
};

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
  groupName,
  groupOwnerId,
  active,
  preloadList = false,
  members,
  userId,
  pendingOffer,
  focusedProposalId,
  onCloseFocused,
  onFocusedDraftSaved,
  onListChange,
  listRetry = 0,
  historyTarget,
  onHistoryOpened,
}: {
  groupId: string;
  groupName?: string;
  groupOwnerId?: string | null;
  active: boolean;
  preloadList?: boolean;
  members: Member[];
  userId: string;
  pendingOffer?: PendingOffer | null;
  focusedProposalId?: string;
  onCloseFocused?: () => void;
  onFocusedDraftSaved?: (id: string) => void;
  onListChange?: (snapshot: PurchaseListSnapshot) => void;
  listRetry?: number;
  historyTarget?: { id: string; kind: 'purchase' | 'receipt' } | null;
  onHistoryOpened?: () => void;
}) {
  const [joinNotices, setJoinNotices] = useState<JoinNotice[]>([]);
  const [list, setList] = useState<PurchaseListItem[]>([]);
  const [pins, setPins] = useState<PinState>({ personal: new Set(), group: new Set(), personalOrder: [], groupOrder: [] });
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const focused = Boolean(onCloseFocused);
  const ProposalHeading = focused ? 'h2' : 'h4';
  const [creating, setCreating] = useState(Boolean(pendingOffer));
  const [editBase, setEditBase] = useState<Detail | null>(null);
  const editing = editBase !== null;
  const formVisible = creating || editing;
  const viewKey = creating ? 'create' : editing ? 'edit' : detail?.proposal.id;
  const showingProposal = Boolean(viewKey);
  const [stagedOffer, setStagedOffer] = useState<PendingOffer | null>(pendingOffer ?? null);
  const [formKey, setFormKey] = useState('new');
  const [groupGuestState, setGroupGuestState] = useState<{ groupId: string; guests: Array<{ id: string; displayName: string }> } | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [detailTab, setDetailTab] = useState<'overview' | 'manage'>('overview');
  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowRef = useRef<HTMLDivElement>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement>(null);
  const overflowMenuRef = useRef<HTMLDivElement>(null);
  const [confirmAction, setConfirmAction] = useState<'delete' | 'cancel' | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const indexRef = useRef<HTMLDivElement>(null);
  const viewHeading = useRef<HTMLHeadingElement>(null);
  const returnCard = useRef<string | null>(null);
  const returnToList = useRef(false);
  const selection = useRef<string | null>(focusedProposalId ?? null);
  const latestDetail = useRef(createLatestOnly());
  const latestList = useRef(createLatestOnly());
  const latestPins = useRef(createLatestOnly());
  const latestGuests = useRef(createLatestOnly());

  function clearDetail() {
    selection.current = null;
    setDetail(null);
    setConfirmAction(null);
    setCancelReason('');
    setOverflowOpen(false);
    setDetailTab('overview');
    setError('');
  }

  const listActive = !focused && (active || preloadList);
  useEffect(() => {
    if (!listActive) return;
    let listening = true;
    setLoading(true);
    const loadList = latestList.current;
    loadList(() => request(`/api/groups/${groupId}/proposals`))
      .then(data => { if (listening && data) { setList(data.proposals); setLoadError(''); } })
      .catch(() => { if (listening) setLoadError('Could not load proposals.'); })
      .finally(() => { if (listening) setLoading(false); });
    // Load existing pins so the Pinned shortcut area reflects server state on first render,
    // not only after the viewer toggles a pin this session.
    void loadPins();
    return () => { listening = false; };
  }, [listActive, groupId, listRetry]);

  useEffect(() => {
    onListChange?.({ groupId, items: list, loading, error: loadError, joinNoticeCount: joinNotices.length, showingProposal });
  }, [groupId, list, loading, loadError, joinNotices.length, showingProposal, onListChange]);

  useEffect(() => {
    const req = latestGuests.current;
    if (!creating || !active || groupOwnerId !== userId) {
      req.invalidate();
      return;
    }
    let listening = true;
    req(() => request(`/api/groups/${groupId}/guest-members`))
      .then((data: { guestMembers?: Array<{ id: string; displayName: string; canJoinProposals?: boolean }> } | undefined) => {
        if (!listening || !data) return;
        setGroupGuestState({
          groupId,
          guests: (data.guestMembers ?? [])
            .filter(guest => guest.canJoinProposals)
            .map(({ id, displayName }) => ({ id, displayName })),
        });
      })
      .catch(() => { if (listening) setGroupGuestState({ groupId, guests: [] }); });
    return () => { listening = false; req.invalidate(); };
  }, [creating, active, groupId, groupOwnerId, userId]);

  async function loadDetail(id: string) {
    if (selection.current !== id) return;
    const current = await latestDetail.current(async (): Promise<Detail> => {
      const proposal = await request('/api/proposals/' + id) as Detail;
      if (proposal.proposal.groupId !== groupId) throw new Error('This purchase is unavailable in the selected group.');
      return proposal;
    });
    if (current && selection.current === id) setDetail(current);
  }
  async function refresh(id?: string) {
    const loadList = async () => {
      const data = await latestList.current(() => request('/api/groups/' + groupId + '/proposals'));
      if (data) setList(data.proposals);
    };
    await Promise.all([focused ? undefined : loadList(), focused ? undefined : loadPins(), id ? loadDetail(id) : undefined]);
    setLoadError('');
  }

  async function loadPins() {
    const data = await latestPins.current(() => request('/api/groups/' + groupId + '/pins').catch(() => ({ pins: [] })));
    if (data) {
      const personalPins = data.pins.filter((p: { scope: string }) => p.scope === 'personal') as { subjectId: string }[];
      const groupPins = data.pins.filter((p: { scope: string }) => p.scope === 'group') as { subjectId: string }[];
      setPins({
        personal: new Set<string>(personalPins.map(p => p.subjectId)),
        group: new Set<string>(groupPins.map(p => p.subjectId)),
        // The API already returns each scope in saved display order (position, then createdAt).
        personalOrder: personalPins.map(p => p.subjectId),
        groupOrder: groupPins.map(p => p.subjectId),
      });
    }
  }

  async function togglePin(subjectId: string, scope: 'personal' | 'group', pinned: boolean) {
    await action(async () => {
      await request('/api/groups/' + groupId + '/pins', json(pinned ? 'POST' : 'DELETE', { subjectType: 'proposal', subjectId, scope }));
      await loadPins();
    });
  }

  // Persist a drag/keyboard reorder of one pin scope. The optimistic order was already applied in
  // PurchaseList's local state; here we save it and reconcile against the server's canonical order.
  async function reorderPins(scope: 'personal' | 'group', orderedSubjectIds: string[]) {
    await action(async () => {
      await request('/api/groups/' + groupId + '/pins/order', json('PUT', {
        scope,
        order: orderedSubjectIds.map(subjectId => ({ subjectType: 'proposal', subjectId })),
      }));
      await loadPins();
    });
  }

  const latestJoinNotices = useRef(createLatestOnly());
  async function refreshJoinNotices() {
    const data = await latestJoinNotices.current(() => request('/api/groups/' + groupId + '/proposal-join-notifications'));
    if (data) setJoinNotices(data.notifications);
  }

  useEffect(() => {
    const runner = latestJoinNotices.current;
    setJoinNotices([]);
    if (active && !focused) {
      void runner(() => request('/api/groups/' + groupId + '/proposal-join-notifications'))
        .then(data => { if (data) setJoinNotices(data.notifications); })
        .catch(() => {});
    }
    return () => { runner.invalidate(); };
  }, [active, focused, groupId]);

  async function reload() {
    if (!focused) void refreshJoinNotices().catch(() => {});
    try { await refresh(selection.current ?? undefined); }
    catch (e) {
      setLoadError(focused && e instanceof Error ? e.message : 'Could not load the latest purchases.');
    }
  }

  const loadFocusedProposal = useEffectEvent(reload);
  useEffect(() => {
    if (focusedProposalId) void loadFocusedProposal();
  }, [focusedProposalId]);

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
  const isSimulated = detail && version && (detail.proposal.mode === 'sandbox'
    || (detail.proposal.mode == null && detail.proposal.fundingVersionId === version.id));
  const editVersion = editBase?.versions.find(v => v.version === editBase.proposal.currentVersion);
  const editIsStale = editing && (version?.version !== editVersion?.version || proposalLocked);
  async function save(event: FormEvent<HTMLFormElement>, offerSelection: OfferSelection | null | undefined) {
    event.preventDefault();
    await action(async () => {
      const form = new FormData(event.currentTarget);
      const ids = form.getAll('participant').map(String);
      const groupGuestMemberIds = creating ? form.getAll('groupGuest').map(String) : [];
      const totalCents = cents(form.get('total'), true);
      const mode = form.get('mode');
      const allocation = totalCents === null ? undefined : mode === 'custom' ? { mode, shares: ids.map(id => ({ userId: id, amountCents: cents(form.get(`share-${id}`)) ?? 0 })) } : { mode: 'equal' };
      const guestShares = creating && totalCents !== null && mode === 'custom' && groupGuestMemberIds.length > 0
        ? groupGuestMemberIds.map(id => ({ groupGuestMemberId: id, amountCents: cents(form.get(`guest-share-${id}`)) ?? 0 }))
        : undefined;
      const rawUrl = String(form.get('url') ?? '').trim() || null;
      const body = {
        item: String(form.get('item') ?? ''),
        budgetCents: cents(form.get('budget')),
        requirements: String(form.get('requirements') ?? ''),
        productUrl: rawUrl,
        totalCents,
        participantIds: ids,
        ...(groupGuestMemberIds.length > 0 ? { groupGuestMemberIds } : {}),
        allocation,
        ...(guestShares ? { guestShares } : {}),
        ...(offerSelection !== undefined ? { offer: offerSelection } : {}),
      };
      let id = detail?.proposal.id;
      if (creating) {
        const result = await request(`/api/groups/${groupId}/proposals`, json('POST', body));
        id = result.id;
        if (onFocusedDraftSaved && id) {
          onFocusedDraftSaved(id);
          return;
        }
      }
      else if (editBase && editVersion && !editIsStale) {
        const revision = editBase.proposal.status !== 'DRAFT';
        const existingDraftGuests = !revision ? (editVersion.guestParticipants ?? []) : [];
        const guestDraftFields = existingDraftGuests.length > 0
          ? (totalCents !== null && mode === 'custom'
              ? { guestParticipantShares: existingDraftGuests.map(guest => ({ participantId: guest.participantId, amountCents: cents(form.get(`existing-guest-share-${guest.participantId}`)) ?? 0 })) }
              : { preserveGuests: true })
          : {};
        await request(`/api/proposals/${id}/${revision ? 'revision' : 'draft'}`, json('PUT', {
          ...body,
          ...guestDraftFields,
          expectedVersion: editVersion.version,
          ...(revision ? { buyerId: String(form.get('buyer') ?? '') } : {}),
        }));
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
  useEffect(() => {
    if (!overflowOpen) return;
    overflowMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    function handlePointer(event: PointerEvent) {
      if (overflowRef.current && !overflowRef.current.contains(event.target as Node)) {
        setOverflowOpen(false);
      }
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOverflowOpen(false);
        overflowTriggerRef.current?.focus();
      }
    }
    document.addEventListener('pointerdown', handlePointer);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('pointerdown', handlePointer);
      document.removeEventListener('keydown', handleKey);
    };
  }, [overflowOpen]);

  async function openPurchase(id: string) {
    setCreating(false);
    setEditBase(null);
    setStagedOffer(null);
    setShowHistory(false);
    setDetailTab('overview');
    setOverflowOpen(false);
    setConfirmAction(null);
    setCancelReason('');
    selection.current = id;
    returnCard.current = id;
    await loadDetail(id);
  }
  async function deleteDraft() {
    if (!detail || !version) return;
    await action(async () => {
      await request(`/api/proposals/${detail.proposal.id}`, json('DELETE', { expectedVersion: version.version }));
      if (onCloseFocused) {
        onCloseFocused();
        return;
      }
      returnToList.current = true;
      clearDetail();
      await refresh();
    });
  }
  async function cancelProposal() {
    if (!detail || !version) return;
    const trimmed = cancelReason.trim();
    await action(async () => {
      await request(
        `/api/proposals/${detail.proposal.id}/cancel`,
        json('POST', { expectedVersion: version.version, ...(trimmed ? { reason: trimmed } : {}) }),
      );
      setConfirmAction(null);
      setCancelReason('');
      await refresh(detail.proposal.id);
    });
  }
  async function toggleArchiveProposal(archive: boolean) {
    if (!detail || !version) return;
    await action(async () => {
      await request(
        `/api/proposals/${detail.proposal.id}/${archive ? 'archive' : 'unarchive'}`,
        json('POST', { expectedVersion: version.version }),
      );
      await refresh(detail.proposal.id);
    });
  }

  const openHistoryPurchase = useEffectEvent((id: string) => {
    onHistoryOpened?.();
    if (list.some(entry => entry.id === id)) {
      void openPurchase(id).catch(() => setLoadError('Could not load this purchase.'));
    } else {
      setLoadError('This purchase is unavailable in the selected group.');
    }
  });

  useEffect(() => {
    if (active && !loading && !loadError && historyTarget?.kind === 'purchase') {
      openHistoryPurchase(historyTarget.id);
    }
  }, [active, historyTarget, loading, loadError]);

  useEffect(() => {
    if (viewKey) {
      const productLinkField = viewKey === 'create' && stagedOffer?.productUrl
        ? viewHeading.current?.parentElement?.querySelector<HTMLInputElement>('input[name="url"]')
        : null;
      (productLinkField ?? viewHeading.current)?.focus();
    } else if (returnToList.current) {
      const card = [...(indexRef.current?.querySelectorAll<HTMLButtonElement>('[data-proposal-id]') ?? [])]
        .find(button => button.dataset.proposalId === returnCard.current);
      (card ?? indexRef.current?.querySelector<HTMLButtonElement>('[data-new-proposal]'))?.focus();
      returnToList.current = false;
    }
  }, [viewKey, stagedOffer]);

  function backToList() {
    if (onCloseFocused) {
      onCloseFocused();
      return;
    }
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
    {!focused && <div ref={indexRef} className="purchase-index space-y-3" hidden={!!viewKey}>
      <div className="group-detail-header">
        <h4 id="purchases-heading" className="purchase-heading">Purchases</h4>
        <button data-new-proposal className="ink-button-small" disabled={busy} onClick={() => { returnCard.current = null; clearDetail(); setEditBase(null); setStagedOffer(null); setFormKey(`new-${Date.now()}`); setCreating(true); }}>New proposal</button>
      </div>
      {loading ? <p className="prompt-muted">Loading proposals…</p> : (
        <>
          <LookingToBuyPanel
            groupId={groupId}
            items={list}
            userId={userId}
            groupOwnerId={groupOwnerId ?? null}
            busy={busy}
            onChanged={() => refresh()}
            onClaimed={id => void action(() => openPurchase(id))}
          />
          <PurchaseList
            proposals={list}
            busy={busy}
            onOpen={id => action(() => openPurchase(id))}
            currentUserId={userId}
            pins={pins}
            isGroupOwner={groupOwnerId === userId}
            onTogglePin={togglePin}
            onReorderPins={reorderPins}
          />
        </>
      )}
    </div>}

    {joinNotices.length > 0 && (
      <section id={PROPOSAL_NOTIFICATIONS_ID} tabIndex={-1} className="proposal-section space-y-2" aria-label="Proposal notifications">
        <h5 className="prompt-label">Proposal notifications</h5>
        <ul className="space-y-2">
          {joinNotices.map(notice => (
            <li key={notice.id}>
              <p><strong>{notice.title}</strong></p>
              <p>{notice.body}</p>
              <button type="button" className="ghost-button" disabled={busy} onClick={() => void action(async () => {
                await openPurchase(notice.proposalId);
                await request('/api/notifications/' + notice.id + '/read', { method: 'POST' });
                setJoinNotices(current => current.filter(entry => entry.id !== notice.id));
              })}>
                Review proposal
              </button>
            </li>
          ))}
        </ul>
      </section>
    )}

    {!focused && !viewKey && import.meta.env.VITE_RECEIPT_PILOT === 'true' && <ReceiptExpensesPanel key={groupId}
      groupId={groupId} members={members} userId={userId} active={active}
      historyId={historyTarget?.kind === 'receipt' ? historyTarget.id : null} onHistoryOpened={onHistoryOpened} />}

    {!focused && viewKey && (
      <button type="button" className="proposals-back" disabled={busy} onClick={backToList}>
        <span aria-hidden="true">&larr;</span> Proposals
      </button>
    )}
    {focusedProposalId && !viewKey && !loadError && <p role="status" className="prompt-muted">Loading purchase…</p>}

    {formVisible && <div className="proposal-editor space-y-3">
      <ProposalHeading ref={viewHeading} tabIndex={-1} className="purchase-heading">
        {creating ? 'New proposal' : editBase?.proposal.status === 'DRAFT' ? 'Edit draft' : 'Revise proposal'}
      </ProposalHeading>
      {editIsStale && <p className="status-banner" role="status">The proposal changed while you were editing. Your entries are still here. Cancel to see the latest proposal.</p>}
      <ProposalForm
        key={creating ? formKey : editBase?.proposal.id}
        groupId={groupId}
        groupName={groupName}
        members={members}
        groupGuests={creating && groupOwnerId === userId && groupGuestState?.groupId === groupId ? groupGuestState.guests : undefined}
        existingGuests={editing && editBase.proposal.status === 'DRAFT' ? editVersion?.guestParticipants?.map(g => ({ participantId: g.participantId, displayName: g.displayName, amountCents: g.amountCents })) : undefined}
        initial={creating ? undefined : editVersion}
        initialOffer={creating ? stagedOffer?.offer ?? null : editVersion?.offer ? { selection: { source: 'existing', id: editVersion.offer.id }, preview: editVersion.offer } : null}
        initialRequirements={creating ? stagedOffer?.requirements : undefined}
        initialProductUrl={creating ? stagedOffer?.productUrl : undefined}
        revision={editing && editBase.proposal.status !== 'DRAFT'}
        busy={busy}
        saveDisabled={editIsStale}
        onSubmit={save}
        onCancel={creating ? backToList : () => { setEditBase(null); setError(''); setStagedOffer(null); }}
      />
    </div>}

    {detail && version && !formVisible && (() => {
      const canManageLifecycle = detail.proposal.groupOwnerId === userId || detail.proposal.createdBy === userId;
      const canDeleteDraft = canManageLifecycle && detail.proposal.status === 'DRAFT';
      const canCancelProposal = canManageLifecycle && ['NEGOTIATING', 'APPROVED'].includes(detail.proposal.status) && !detail.proposal.fundingVersionId;
      const canArchiveProposal = canManageLifecycle && ['SETTLED', 'CANCELLED', 'EXPIRED', 'REFUNDED', 'PURCHASE_RECORDED', 'PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED'].includes(detail.proposal.status);
      const hasOverflowActions = canDeleteDraft || canCancelProposal || canArchiveProposal;
      const hasDetailsOrManage = Boolean(
        version.offer
        || isDemoMerchantUrl(version.productUrl)
        || (version.participantIds.includes(userId) && detail.proposal.status !== 'DRAFT')
        || canManageLifecycle
        || detail.versions.length > 1,
      );
      return (
      <div className="split-view space-y-4">
        <header className="proposal-overview space-y-3">
          <div className="proposal-overview-topbar">
            <div className="proposal-card-badges proposal-status-eyebrow">
              <ProposalStatus status={detail.proposal.status} />
              {detail.proposal.archivedAt && <span className="pill pill-draft">Archived</span>}
              {isSimulated
                ? <span className="sandbox-badge">Simulation</span>
                : <UnverifiedBadge note="Prices, purchase reports, and reimbursements are user-reported and not bank-verified." />}
            </div>
            {hasOverflowActions && (
              <div className="proposal-overflow" ref={overflowRef}>
                <button
                  ref={overflowTriggerRef}
                  type="button"
                  className="ghost-button proposal-overflow-trigger"
                  aria-haspopup="menu"
                  aria-expanded={overflowOpen}
                  aria-label="More proposal actions"
                  onClick={() => setOverflowOpen(open => !open)}
                >
                  <span aria-hidden="true">⋯</span>
                </button>
                {overflowOpen && (
                  <div
                    ref={overflowMenuRef}
                    className="proposal-overflow-menu"
                    role="menu"
                    aria-label="Proposal actions"
                    onKeyDown={event => {
                      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
                      if (!items.length) return;
                      const current = items.indexOf(document.activeElement as HTMLButtonElement);
                      if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        items[(current + 1) % items.length].focus();
                      } else if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        items[(current - 1 + items.length) % items.length].focus();
                      } else if (event.key === 'Home') {
                        event.preventDefault();
                        items[0].focus();
                      } else if (event.key === 'End') {
                        event.preventDefault();
                        items[items.length - 1].focus();
                      }
                    }}
                  >
                    {canArchiveProposal && (
                      <button
                        type="button"
                        role="menuitem"
                        className="proposal-overflow-item"
                        disabled={busy}
                        onClick={() => {
                          setOverflowOpen(false);
                          overflowTriggerRef.current?.focus();
                          void toggleArchiveProposal(!detail.proposal.archivedAt);
                        }}
                      >
                        {detail.proposal.archivedAt ? 'Restore proposal' : 'Archive proposal'}
                      </button>
                    )}
                    {canCancelProposal && (
                      <button
                        type="button"
                        role="menuitem"
                        className="proposal-overflow-item is-danger"
                        disabled={busy}
                        onClick={() => {
                          setOverflowOpen(false);
                          setDetailTab('overview');
                          setConfirmAction('cancel');
                        }}
                      >
                        Cancel proposal
                      </button>
                    )}
                    {canDeleteDraft && (
                      <button
                        type="button"
                        role="menuitem"
                        className="proposal-overflow-item is-danger"
                        disabled={busy}
                        onClick={() => {
                          setOverflowOpen(false);
                          setDetailTab('overview');
                          setConfirmAction('delete');
                        }}
                      >
                        Delete draft
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="proposal-product-heading">
            <ProposalHeading ref={viewHeading} tabIndex={-1} className="split-title">{version.item}</ProposalHeading>
            {!version.offer && version.productUrl && !isDemoMerchantUrl(version.productUrl) && <ProductPageLink url={version.productUrl} />}
          </div>
          <dl className="proposal-card-meta">
            <div><dt>Total</dt><dd>{version.totalCents === null ? 'Pending' : '$' + dollars(version.totalCents)}</dd></div>
            {currentShare != null && <div><dt>Your share</dt><dd>{'$' + dollars(currentShare)}</dd></div>}
            <div><dt>Budget</dt><dd>{'$' + dollars(version.budgetCents)}</dd></div>
            <div><dt>Buyer</dt><dd>{members.find(m => m.id === version.buyerId)?.name ?? 'Not selected'}</dd></div>
          </dl>
          {version.requirements && <p className="split-requirements">{version.requirements}</p>}
          {detail.proposal.status === 'CANCELLED' && detail.proposal.cancellationReason && (
            <p className="prompt-muted">Cancellation reason: {detail.proposal.cancellationReason}</p>
          )}
        </header>

        {canDeleteDraft && confirmAction === 'delete' && (
          <div className="proposal-section proposal-confirm-panel space-y-2" role="region" aria-label="Confirm draft deletion">
            <p className="prompt-muted">
              Permanently delete this draft? All draft versions, guest invitations, and preview links will be removed. This cannot be undone.
            </p>
            <div className="row-actions">
              <button type="button" className="danger-button" disabled={busy} onClick={() => void deleteDraft()}>
                Confirm delete draft
              </button>
              <button type="button" className="ghost-button" disabled={busy} onClick={() => setConfirmAction(null)}>
                Keep draft
              </button>
            </div>
          </div>
        )}

        {canCancelProposal && confirmAction === 'cancel' && (
          <form
            className="proposal-section proposal-confirm-panel space-y-3"
            aria-label="Confirm proposal cancellation"
            onSubmit={event => { event.preventDefault(); void cancelProposal(); }}
          >
            <p className="prompt-muted">
              Cancel this proposal? Pending join requests and unused guest invitations will be closed, while existing history remains preserved.
            </p>
            <label className="block space-y-1">
              <span className="prompt-label">Cancellation reason (optional)</span>
              <input
                name="cancellationReason"
                maxLength={500}
                value={cancelReason}
                onChange={event => setCancelReason(event.target.value)}
                placeholder="Why is this proposal being cancelled?"
              />
            </label>
            <div className="row-actions">
              <button type="submit" className="danger-button" disabled={busy}>
                Confirm cancel proposal
              </button>
              <button type="button" className="ghost-button" disabled={busy} onClick={() => { setConfirmAction(null); setCancelReason(''); }}>
                Keep proposal
              </button>
            </div>
          </form>
        )}

        {hasDetailsOrManage && (
          <div
            className="group-tabs proposal-detail-tabs"
            role="tablist"
            aria-label="Proposal sections"
            onKeyDown={event => {
              const order: ('overview' | 'manage')[] = ['overview', 'manage'];
              const current = order.indexOf(detailTab);
              let nextIndex = -1;
              if (event.key === 'ArrowRight') nextIndex = (current + 1) % order.length;
              else if (event.key === 'ArrowLeft') nextIndex = (current - 1 + order.length) % order.length;
              else if (event.key === 'Home') nextIndex = 0;
              else if (event.key === 'End') nextIndex = order.length - 1;
              if (nextIndex < 0) return;
              event.preventDefault();
              const next = order[nextIndex];
              setDetailTab(next);
              document.getElementById(`proposal-tab-${next}`)?.focus();
            }}
          >
            <button
              id="proposal-tab-overview"
              type="button"
              role="tab"
              tabIndex={detailTab === 'overview' ? 0 : -1}
              aria-selected={detailTab === 'overview'}
              aria-controls="proposal-panel-overview"
              className={`group-tab${detailTab === 'overview' ? ' is-active' : ''}`}
              onClick={() => setDetailTab('overview')}
            >
              Overview
            </button>
            <button
              id="proposal-tab-manage"
              type="button"
              role="tab"
              tabIndex={detailTab === 'manage' ? 0 : -1}
              aria-selected={detailTab === 'manage'}
              aria-controls="proposal-panel-manage"
              className={`group-tab${detailTab === 'manage' ? ' is-active' : ''}`}
              onClick={() => setDetailTab('manage')}
            >
              Details &amp; manage
            </button>
          </div>
        )}

        <div
          id="proposal-panel-overview"
          role={hasDetailsOrManage ? 'tabpanel' : undefined}
          aria-labelledby={hasDetailsOrManage ? 'proposal-tab-overview' : undefined}
          hidden={hasDetailsOrManage && detailTab !== 'overview'}
          className="space-y-4"
        >
        {!proposalLocked && !detail.alreadyLinkedAsGuest && ['NEGOTIATING', 'APPROVED'].includes(detail.proposal.status) && (
          <ProposalJoinControls
            key={detail.proposal.id + ':' + version.version}
            userId={userId}
            version={version}
            members={members}
            requests={detail.joinRequests ?? []}
            busy={busy}
            mutate={mutate}
            reportError={setError}
          />
        )}

        <div className="proposal-section split-legend-section">
          <p className="prompt-label">Split breakdown</p>
          <SplitChart totalCents={version.totalCents} items={chartItems} unallocatedCents={version.unallocatedCents ?? 0} />
          {(version.unallocatedCents ?? 0) < 0 && (
            <div className="overallocated-banner" role="alert">
              <p className="prompt-muted">
                <strong>${dollars(-(version.unallocatedCents ?? 0))} overallocated</strong> — suggested shares exceed the total. Revise shares to match the total before approving.
              </p>
            </div>
          )}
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
            {(version.guestParticipants ?? []).map(g => {
              const counteroffer = [...g.responses].reverse().find(r => r.type === 'counteroffer' && r.amountCents !== null);
              const canAcceptCounteroffer = Boolean(
                counteroffer
                && detail.proposal.groupOwnerId === userId
                && !proposalLocked
                && ['NEGOTIATING', 'APPROVED'].includes(detail.proposal.status),
              );
              return (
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
                  <div className="row-actions">
                    {canAcceptCounteroffer && counteroffer && (
                      <button
                        type="button"
                        className="ghost-button"
                        disabled={busy}
                        onClick={() => void mutate('accept-counteroffer', { participantId: g.participantId })}
                      >
                        Accept counteroffer (${dollars(counteroffer.amountCents)})
                      </button>
                    )}
                    <span className="guest-kind-tag">Guest</span>
                  </div>
                </li>
              );
            })}
          </ul>
          {!version.buyerId && detail.proposal.status !== 'DRAFT' && <p className="prompt-muted">Revise this proposal to select a buyer before approving.</p>}
        </div>

        <CheckoutAndSettlementPanel
          key={`checkout-${detail.proposal.id}-${version.version}`}
          proposalId={detail.proposal.id}
          proposalStatus={detail.proposal.status}
          proposalVersion={version.version}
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
          hasFundingHistory={Boolean(detail.proposal.fundingVersionId)}
          onStatusChange={() => refresh(detail.proposal.id)}
        />

        <div className="proposal-section space-y-4">
          {!proposalLocked && <p className="prompt-label">Your decision</p>}
          {proposalLocked ? (
            <p className="prompt-muted">
              {['CANCELLED', 'EXPIRED', 'REFUNDED'].includes(detail.proposal.status)
                ? (detail.proposal.fundingVersionId
                  ? 'This proposal is closed after simulated funding.'
                  : 'This proposal is closed and no longer accepts approvals or edits.')
                : isFundingLockedStatus(detail.proposal.status)
                  ? 'Cancel or refund simulated funding before changing this proposal.'
                  : 'Checkout and settlement use this approved version.'}
            </p>
          ) : (
            <>
              <div className="row-actions decision-actions">
                <button className="ghost-button" disabled={busy} onClick={() => setEditBase(detail)}>{detail.proposal.status === 'DRAFT' ? 'Edit draft' : 'Revise proposal'}</button>
                {detail.proposal.status === 'DRAFT' && <button className="ink-button-small" disabled={busy} onClick={() => mutate('submit', {})}>Submit</button>}
                {detail.proposal.status !== 'DRAFT' && version.participantIds.includes(userId) && <>
                  <button className="ink-button-small" disabled={busy || !version.buyerId || (version.unallocatedCents ?? 0) !== 0} onClick={() => mutate('approve', {})}>Approve this version and buyer</button>
                  <button className="ghost-button" disabled={busy} onClick={() => mutate('respond', { type: 'decline' })}>Decline</button>
                </>}
              </div>

              {detail.proposal.status !== 'DRAFT' && version.participantIds.includes(userId) && (
                <form onSubmit={event => {
                  event.preventDefault();
                  const form = new FormData(event.currentTarget);
                  try {
                    const amountCents = cents(form.get('counter'));
                    if (amountCents === null) { setError('Enter a valid dollar amount.'); return; }
                    if (version.totalCents !== null) {
                      const maxAllowed = currentShare !== undefined && version.unallocatedCents != null
                        ? Math.max(0, currentShare + version.unallocatedCents)
                        : version.totalCents;
                      if (amountCents > maxAllowed) {
                        setError(`Counteroffer cannot exceed $${dollars(maxAllowed)} with the other current shares.`);
                        return;
                      }
                    }
                    void mutate('respond', { type: 'counteroffer', amountCents });
                  } catch (e) { setError(e instanceof Error ? e.message : 'Invalid amount.'); }
                }} className="inline-form">
                  <label className="counter-label">Counteroffer ($)<input name="counter" inputMode="decimal" required placeholder="15.00" /></label>
                  <button className="ink-button-small" disabled={busy}>Offer my share</button>
                </form>
              )}
            </>
          )}
        </div>
        </div>

        {hasDetailsOrManage && (
        <div
          id="proposal-panel-manage"
          role="tabpanel"
          aria-labelledby="proposal-tab-manage"
          hidden={detailTab !== 'manage'}
          className="space-y-4"
        >
          {(version.offer || isDemoMerchantUrl(version.productUrl)) && (
            <div className="proposal-section space-y-3">
              <p className="prompt-label">Product</p>
              {version.offer ? <OfferSummary offer={version.offer} /> : <p className="offer-provenance">Simulated offer</p>}
            </div>
          )}

          {version.participantIds.includes(userId) && detail.proposal.status !== 'DRAFT' && <PurchaseActivity
            key={`activity-${detail.proposal.id}-${version.version}`}
            url={`/api/proposals/${detail.proposal.id}/purchase-activity`}
          />}

          {canManageLifecycle && (
            <GuestInvitesPanel
              key={`guests-${detail.proposal.id}`}
              proposalId={detail.proposal.id}
              onProposalUpdated={() => void refresh(detail.proposal.id)}
            />
          )}

          {detail.versions.length > 1 && (
            <div className="proposal-section space-y-3">
              <button
                className="version-history-toggle"
                type="button"
                aria-expanded={showHistory}
                onClick={() => setShowHistory(open => !open)}
              >
                <span className="version-history-toggle-label">
                  {showHistory ? 'Hide version history' : `View version history (${detail.versions.length})`}
                </span>
                <svg
                  className={`disclosure-chevron${showHistory ? ' is-open' : ''}`}
                  viewBox="0 0 20 20"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m6 8 4 4 4-4" />
                </svg>
              </button>
              {showHistory && (
                <ul className="version-history space-y-3">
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
        )}
      </div>
      );
    })()}

    {loadError && <p role="alert" className="error-text">{loadError} <button type="button" className="ghost-button" onClick={() => void reload()}>Try again</button></p>}
    {error && <p role="alert" className="error-text">{error}</p>}
  </section>;
}


function ProposalJoinControls({ userId, version, members, requests, busy, mutate, reportError }: {
  userId: string;
  version: Version;
  members: Member[];
  requests: JoinRequest[];
  busy: boolean;
  mutate: (path: string, body: object) => Promise<void>;
  reportError: (message: string) => void;
}) {
  const participants = [
    ...version.participantIds.map(id => ({
      id,
      name: members.find(member => member.id === id)?.name ?? 'Group member',
      amount: version.allocation?.shares.find(share => share.userId === id)?.amountCents ?? null,
    })),
    ...(version.guestParticipants ?? []).map(guest => ({
      id: guest.participantId, name: guest.displayName, amount: guest.amountCents,
    })),
  ];
  const isParticipant = version.participantIds.includes(userId);
  const ownRequest = requests.find(entry => entry.requesterUserId === userId);
  const activeRequests = requests.filter(entry => entry.status === 'pending' && entry.current);
  if (isParticipant && activeRequests.length === 0) return null;
  const total = version.totalCents;
  const custom = version.allocation?.mode === 'custom';
  function estimateShare(requesterId: string) {
    if (version.allocation?.mode !== 'equal' || total === null || participants.length >= 100) return null;
    return allocate(total, [...participants.map(person => person.id), requesterId])
      .find(share => share.userId === requesterId)?.amountCents ?? null;
  }
  const estimate = isParticipant ? null : estimateShare(userId);
  return (
    <section className="proposal-section space-y-3" aria-label="Join requests">
      <h5 className="prompt-label">Join requests</h5>
      {!isParticipant && (ownRequest?.status === 'pending' ? (
        <>
          <p role="status">Your request is pending.</p>
          <button type="button" className="ghost-button" disabled={busy}
            onClick={() => void mutate('join-requests/' + ownRequest.id + '/withdraw', {})}>
            Withdraw request
          </button>
        </>
      ) : (
        <>
          {ownRequest?.status === 'stale' && <p role="status">The proposal changed. Review the current terms before requesting again.</p>}
          {ownRequest?.status === 'rejected' && <p role="status">Your previous request was declined.</p>}
          {estimate !== null && <p>Estimated equal share {'$' + dollars(estimate)}</p>}
          <p className="prompt-muted">Requesting to join creates no obligation. If accepted, everyone will review the revised split.</p>
          <button type="button" className="ink-button-small" disabled={busy || participants.length >= 100}
            onClick={() => void mutate('join-requests', {})}>
            Request to join
          </button>
        </>
      ))}
      {isParticipant && activeRequests.map(entry => {
        const people = [...participants, { id: entry.requesterUserId, name: entry.requesterName, amount: null }];
        const revisedShares = version.allocation?.mode === 'equal' && total !== null && people.length <= 100
          ? allocate(total, people.map(person => person.id))
          : [];
        const path = 'join-requests/' + entry.id + '/decision';
        return (
          <form key={entry.id} className="space-y-2" onSubmit={event => {
            event.preventDefault();
            if (!custom) {
              void mutate(path, { action: 'accept' });
              return;
            }
            const form = new FormData(event.currentTarget);
            try {
              const shares = people.map(person => ({
                participantKey: person.id, amountCents: cents(form.get(person.id)),
              }));
              if (shares.some(share => share.amountCents === null) ||
                shares.reduce((sum, share) => sum + (share.amountCents ?? 0), 0) !== total) {
                throw new Error('Enter every revised share and make sure they add up to the proposal total.');
              }
              void mutate(path, { action: 'accept', customShares: shares });
            } catch (cause) {
              reportError(cause instanceof Error ? cause.message : 'Check the revised shares.');
            }
          }}>
            <p><strong>{entry.requesterName}</strong> requested to join.</p>
            {revisedShares.length > 0 && (
              <ul aria-label="Revised equal shares">
                {people.map(person => (
                  <li key={person.id}>
                    {person.name} {'$' + dollars(revisedShares.find(share => share.userId === person.id)?.amountCents)}
                  </li>
                ))}
              </ul>
            )}
            <p className="prompt-muted">Accepting creates a new version and everyone must approve it again.</p>
            {custom && (
              <fieldset className="space-y-2" disabled={busy}>
                <legend>Revised shares in dollars (total {'$' + dollars(total ?? 0)})</legend>
                {people.map(person => (
                  <label className="block" key={person.id}>
                    {person.name}
                    <input name={person.id} inputMode="decimal" required
                      defaultValue={person.amount === null ? '' : (person.amount / 100).toFixed(2)} />
                  </label>
                ))}
              </fieldset>
            )}
            <div className="row-actions">
              <button type="submit" className="ink-button-small"
                disabled={busy || total === null || !version.allocation || participants.length >= 100}>
                Accept join request
              </button>
              <button type="button" className="ghost-button" disabled={busy}
                onClick={() => void mutate(path, { action: 'reject' })}>
                Decline join request
              </button>
            </div>
          </form>
        );
      })}
    </section>
  );
}
