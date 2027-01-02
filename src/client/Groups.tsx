import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { Account, type AccountUser } from './Account.js';
import { idParamsSchema } from '../shared/contracts.js';
import { parsePublicHttpsUrl } from '../shared/linkImport.js';
import {
  DiscoverContextSidebar,
  PeopleContextSidebar,
} from './ContextSidebar.js';
import { DiscoveryPanel, type SelectedOfferDraft } from './DiscoveryPanel.js';
import { GroupSettingsPanel } from './GroupSettingsPanel.js';
import { NetBalancesPanel } from './NetBalancesPanel.js';
import { GroupSpendingOverview } from './GroupSpendingOverview.js';
import { createLatestOnly } from './latest.js';
import { formatDollars } from './OfferSummary.js';
import { useRevalidate } from './revalidate.js';
import { PROPOSAL_NOTIFICATIONS_ID, Purchases, type PendingOffer, type PurchaseListSnapshot } from './Purchases.js';
import { RecurringCostsPanel } from './RecurringTemplates.js';
import { SocialPanel, type FriendEntry, type IncomingGroupInvite, type SocialSnapshot } from './SocialPanel.js';
import { restartToastTimer } from './toast.js';

type Group = { id: string; name: string; ownerId: string; archivedAt: string | null };
type Member = { id: string; name: string };
type Invite = { id: string; expiresAt: string; revokedAt: string | null; acceptedAt: string | null };
type DirectInvite = { id: string; inviteeId: string; inviteeName: string; expiresAt: string };
type InvitePreview = { state: 'loading' } | { state: 'valid'; groupName: string; ownerName: string; alreadyMember: boolean } | { state: 'unavailable' };
type Tab = 'groups' | 'discover' | 'people' | 'account';
type GroupSection = 'purchases' | 'recurring' | 'balances' | 'settings';
type DiscoverProposal = { groupId: string; id: string; draft: boolean };

const pages = { discover: '/', groups: '/groups', people: '/people', account: '/account' } as const;
const pageNames = { discover: 'Discover', groups: 'Groups', people: 'People' } as const;
const navigationPages = ['discover', 'groups', 'people'] as const;
const demoDiscoveryEnabled = import.meta.env.VITE_ENABLE_DISCOVERY === 'true';
const purchaseCategories = ['Household', 'Groceries', 'Camping', 'Travel', 'Utilities', 'Other'];

function currentPage(): Tab {
  if (new URLSearchParams(window.location.hash.slice(1)).has('invite')) return 'groups';
  const path = window.location.pathname.replace(/\/$/, '') || '/';
  return path === pages.groups ? 'groups' : path === pages.people ? 'people' : path === pages.account ? 'account' : 'discover';
}

function readDiscoverProposal(): DiscoverProposal | null {
  if (currentPage() !== 'discover' || window.location.pathname !== pages.discover) return null;
  const query = new URLSearchParams(window.location.search);
  const group = idParamsSchema.safeParse({ id: query.get('proposalGroup') });
  const draft = query.has('proposalDraft');
  const entry = idParamsSchema.safeParse({ id: query.get(draft ? 'proposalDraft' : 'proposal') });
  return group.success && entry.success ? { groupId: group.data.id, id: entry.data.id, draft } : null;
}

function readHistoryTarget(): { groupId: string; id: string; kind: 'purchase' | 'receipt' } | null {
  if (window.location.pathname !== pages.groups) return null;
  const query = new URLSearchParams(window.location.search);
  const group = idParamsSchema.safeParse({ id: query.get('group') });
  const entry = idParamsSchema.safeParse({ id: query.get('historyId') });
  const kind = query.get('historyKind');
  return group.success && entry.success && (kind === 'purchase' || kind === 'receipt')
    ? { groupId: group.data.id, id: entry.data.id, kind }
    : null;
}

export function Groups({ user, onSignOut, signingOut, onUserUpdated, onAccountDeleted, renderHeader }: {
  user: AccountUser;
  onSignOut: () => void;
  signingOut: boolean;
  onUserUpdated?: (updated: AccountUser) => void;
  onAccountDeleted?: () => void;
  renderHeader: (
    navigation: ReactNode,
    demoCatalog: boolean,
    onHome: (event: MouseEvent<HTMLAnchorElement>) => void,
    onAccount: (event: MouseEvent<HTMLAnchorElement>) => void,
  ) => ReactNode;
}) {
  const userId = user.id;
  const [tab, setTab] = useState<Tab>(currentPage);
  const [historyTarget, setHistoryTarget] = useState(readHistoryTarget);
  const [discoverProposal, setDiscoverProposal] = useState(readDiscoverProposal);
  const [demoCatalog, setDemoCatalog] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const inviteDialog = useRef<HTMLDialogElement>(null);
  const activeMain = useRef<HTMLElement>(null);
  const discoverPanel = useRef<HTMLElement>(null);
  const discoverProposalPanel = useRef<HTMLElement>(null);
  const previousDiscoverProposal = useRef<DiscoverProposal | null>(null);

  const clearHistoryTarget = useCallback(() => {
    setHistoryTarget(null);
    const query = new URLSearchParams(window.location.search);
    if (query.has('historyId') || query.has('historyKind') || query.has('group')) {
      query.delete('historyId');
      query.delete('historyKind');
      query.delete('group');
      const search = query.size ? '?' + query.toString() : '';
      window.history.replaceState(null, '', window.location.pathname + search + window.location.hash);
    }
  }, []);

  const navigate = useCallback((page: Tab) => {
    const hash = page === 'groups' ? window.location.hash : '';
    const query = new URLSearchParams(window.location.search);
    query.delete('proposalGroup');
    query.delete('proposal');
    query.delete('proposalDraft');
    if (page !== 'groups' && query.has('historyId')) {
      query.delete('historyId');
      query.delete('historyKind');
      query.delete('group');
      setHistoryTarget(null);
    }
    const search = query.size ? '?' + query.toString() : '';
    if (window.location.pathname !== pages[page] || window.location.hash !== hash || window.location.search !== search) {
      window.history.pushState(null, '', pages[page] + search + hash);
    }
    if (!hash) setToken('');
    setTab(page);
    setDiscoverProposal(null);
    if (page === 'discover') setPendingOffer(null);
    setInviteOpen(false);
  }, []);

  const openDiscoverProposal = useCallback((target: DiscoverProposal, replace = false) => {
    const query = new URLSearchParams({
      proposalGroup: target.groupId,
      [target.draft ? 'proposalDraft' : 'proposal']: target.id,
    });
    const url = pages.discover + '?' + query.toString();
    if (replace) window.history.replaceState(window.history.state, '', url);
    else window.history.pushState({ fromDiscover: true }, '', url);
    setDiscoverProposal(target);
    setHistoryTarget(null);
    setToken('');
    setTab('discover');
    setInviteOpen(false);
  }, []);

  function follow(event: MouseEvent<HTMLAnchorElement>, page: Tab, openPage = navigate) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    openPage(page);
    activeMain.current?.focus({ preventScroll: true });
  }

  const [groups, setGroups] = useState<Group[]>([]);
  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [groupVisit, setGroupVisit] = useState(0);
  const [groupSection, setGroupSection] = useState<GroupSection>('purchases');
  const [selected, setSelected] = useState<Group | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [directInvites, setDirectInvites] = useState<DirectInvite[]>([]);
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [peopleBadge, setPeopleBadge] = useState(0);
  const [inviteLink, setInviteLink] = useState('');
  const [token, setToken] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('invite') ?? '');
  const [preview, setPreview] = useState<InvitePreview | null>(() => (
    new URLSearchParams(window.location.hash.slice(1)).get('invite') ? { state: 'loading' } : null
  ));
  const [notice, setNotice] = useState('');
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [createError, setCreateError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingOffer, setPendingOffer] = useState<(PendingOffer & { groupId: string | null }) | null>(null);
  const [discoverDraft, setDiscoverDraft] = useState<PendingOffer | null>(null);
  const [launchpadLink, setLaunchpadLink] = useState('');
  const [launchpadLinkError, setLaunchpadLinkError] = useState(false);
  const [selectedOffer, setSelectedOffer] = useState<SelectedOfferDraft | null>(null);
  const [groupList, setGroupList] = useState<PurchaseListSnapshot | null>(null);
  const [listRetry, setListRetry] = useState(0);
  const [recentOffers, setRecentOffers] = useState<SelectedOfferDraft[]>([]);
  const [socialSnapshot, setSocialSnapshot] = useState<SocialSnapshot>({
    friends: [],
    incoming: [],
    groupInvites: [],
    loading: true,
    loadError: '',
    selectedPerson: null,
  });
  const [socialRevision, setSocialRevision] = useState(0);
  const [clearPersonNonce, setClearPersonNonce] = useState(0);
  const [socialBusy, setSocialBusy] = useState(false);
  const [joiningGroupFromPeople, setJoiningGroupFromPeople] = useState(false);
  const groupSetupBusy = busy || joiningGroupFromPeople;
  const proposalsSectionRef = useRef<HTMLDivElement>(null);
  const latest = useRef(createLatestOnly());
  const latestGroups = useRef(createLatestOnly());
  const latestPreview = useRef(createLatestOnly());
  const selectedId = useRef<string | null>(null);
  const bindPendingOffer = useCallback((nonce: string | undefined, groupId: string) => {
    setPendingOffer(current => current && current.nonce === nonce ? { ...current, groupId } : current);
  }, []);

  useEffect(() => () => {
    if (toastTimer.current !== null) clearTimeout(toastTimer.current);
  }, []);

  function showToast(message: string) {
    setToast(message);
    toastTimer.current = restartToastTimer(toastTimer.current, () => {
      setToast('');
      toastTimer.current = null;
    });
  }

  const listGroups = useCallback(async (): Promise<Group[]> => {
    let responseGroups: Group[] = [];
    const loaded = await latestGroups.current(async () => {
      const response = await fetch('/api/groups?includeArchived=true');
      if (!response.ok) throw new Error('Could not load your groups.');
      responseGroups = (await response.json()).groups as Group[];
      return responseGroups;
    });
    if (loaded) {
      setGroups(loaded);
      setGroupsLoaded(true);
    }
    return responseGroups;
  }, []);

  const refreshBadge = useCallback(async () => {
    const [friendsRes, invitesRes] = await Promise.all([fetch('/api/friends'), fetch('/api/group-invites')]);
    if (!friendsRes.ok || !invitesRes.ok) return;
    const f = await friendsRes.json() as { friends: FriendEntry[]; incoming: unknown[] };
    const g = await invitesRes.json() as { invites: unknown[] };
    setFriends(f.friends);
    setPeopleBadge(f.incoming.length + g.invites.length);
  }, []);

  useEffect(() => {
    listGroups().catch(() => setLoadError('Could not load your groups.'));
    refreshBadge().catch(() => {});
  }, [listGroups, refreshBadge]);

  useEffect(() => {
    function readInvitation() {
      const next = new URLSearchParams(window.location.hash.slice(1)).get('invite') ?? '';
      setToken(next);
      const page = currentPage();
      const proposal = readDiscoverProposal();
      setTab(page);
      setHistoryTarget(readHistoryTarget());
      setDiscoverProposal(proposal);
      if (page === 'discover' && !proposal) setPendingOffer(null);
      setInviteOpen(false);
    }
    window.addEventListener('hashchange', readInvitation);
    window.addEventListener('popstate', readInvitation);
    return () => {
      window.removeEventListener('hashchange', readInvitation);
      window.removeEventListener('popstate', readInvitation);
    };
  }, []);

  useEffect(() => {
    if (!token) { setPreview(null); return; }
    let active = true;
    setPreview({ state: 'loading' });
    latestPreview.current(async () => {
      const response = await fetch('/api/invitations/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (!response.ok) return { state: 'unavailable' as const };
      const data = await response.json() as { groupName: string; ownerName: string; alreadyMember: boolean };
      return { state: 'valid' as const, ...data };
    }).then(result => {
      if (active && result) setPreview(result);
    }).catch(() => { if (active) setPreview({ state: 'unavailable' }); });
    return () => { active = false; };
  }, [token]);

  const select = useCallback(async (group: Group, clearMessages = true) => {
    const changed = selectedId.current !== group.id;
    selectedId.current = group.id;
    window.sessionStorage.setItem(`active-group:${userId}`, group.id);
    if (clearMessages) { setError(''); setNotice(''); }
    setSelected(group);
    if (changed) {
      setGroupList(null);
      setGroupSection('purchases');
      setInviteOpen(false);
      setInviteLink(''); setMembers([]); setInvites([]); setDirectInvites([]);
    }
    try {
      const data = await latest.current(async () => {
        const response = await fetch(`/api/groups/${group.id}`);
        if (!response.ok) throw new Error();
        const loadedMembers = (await response.json()).members as Member[];
        let invitations: Invite[] = [];
        let pendingDirect: DirectInvite[] = [];
        let currentFriends: FriendEntry[] = [];
        if (group.ownerId === userId) {
          const [result, directRes, friendsRes] = await Promise.all([
            fetch(`/api/groups/${group.id}/invitations`),
            fetch(`/api/groups/${group.id}/direct-invites`),
            fetch('/api/friends'),
          ]);
          if (!result.ok) throw new Error();
          invitations = (await result.json()).invitations as Invite[];
          if (directRes.ok) pendingDirect = (await directRes.json()).invites as DirectInvite[];
          if (friendsRes.ok) currentFriends = (await friendsRes.json()).friends as FriendEntry[];
        }
        return { members: loadedMembers, invitations, pendingDirect, currentFriends };
      });
      if (data && selectedId.current === group.id) {
        setLoadError('');
        setMembers(data.members);
        setInvites(data.invitations);
        setDirectInvites(data.pendingDirect);
        if (group.ownerId === userId) setFriends(data.currentFriends);
      }
    } catch {
      if (selectedId.current === group.id) setLoadError('Could not load this group.');
    }
  }, [userId]);

  useEffect(() => {
    if (discoverProposal) {
      const target = groups.find(group => group.id === discoverProposal.groupId);
      if (target && selectedId.current !== target.id) void select(target, false);
      return;
    }
    if (tab === 'groups' && historyTarget && selectedId.current !== historyTarget.groupId) {
      const target = groups.find(group => group.id === historyTarget.groupId);
      if (target) { void select(target, false); return; }
    }
    if (selectedId.current || !groups.length) return;
    const previous = window.sessionStorage.getItem(`active-group:${userId}`);
    const requested = tab === 'groups' ? new URLSearchParams(window.location.search).get('joinedGroup') : null;
    const initial = groups.find(group => group.id === requested) ?? groups.find(group => group.id === previous)
      ?? groups.find(group => !group.archivedAt) ?? groups[0];
    if (initial.archivedAt) setShowArchived(true);
    void select(initial, false);
  }, [discoverProposal, groups, historyTarget, select, tab, userId]);

  useEffect(() => {
    if (groupSetupBusy || tab !== 'groups' || !selected || selected.archivedAt || !members.length || pendingOffer?.groupId !== selected.id) return;
    setDiscoverDraft(pendingOffer);
    setPendingOffer(null);
    setNotice('');
    openDiscoverProposal({ groupId: selected.id, id: pendingOffer.nonce, draft: true }, true);
  }, [groupSetupBusy, members.length, openDiscoverProposal, pendingOffer, selected, tab]);

  useEffect(() => {
    const previous = previousDiscoverProposal.current;
    previousDiscoverProposal.current = discoverProposal;
    if (discoverProposal && !discoverProposalPanel.current?.contains(document.activeElement)) {
      discoverProposalPanel.current?.focus();
    } else if (previous && !discoverProposal && tab === 'discover') {
      const heading = discoverPanel.current?.querySelector<HTMLElement>('h2');
      if (heading) {
        heading.tabIndex = -1;
        heading.focus();
      } else discoverPanel.current?.focus();
    }
  }, [discoverProposal, tab]);

  useEffect(() => {
    const dialog = inviteDialog.current;
    if (!dialog) return;
    if (inviteOpen && !dialog.open) dialog.showModal();
    if (!inviteOpen && dialog.open) dialog.close();
  }, [inviteOpen]);

  async function reloadGroups() {
    const id = selectedId.current;
    try {
      const loaded = await listGroups();
      if (busy || selectedId.current !== id) return;
      const current = loaded.find(group => group.id === id);
      const next = current ?? loaded.find(group => !group.archivedAt) ?? loaded[0];
      if (next) await select(next, false);
      else {
        latest.current.invalidate();
        selectedId.current = null;
        window.sessionStorage.removeItem(`active-group:${userId}`);
        setSelected(null);
        setGroupList(null);
        setMembers([]);
        setInviteOpen(false);
        setLoadError('');
      }
    } catch {
      setLoadError('Could not load your groups.');
    }
  }

  useRevalidate(true, reloadGroups, groupSetupBusy);
  useRevalidate(tab !== 'people', async () => { await refreshBadge().catch(() => {}); });

  function dismissInvite() {
    setToken('');
    setPreview(null);
    const page = currentPage();
    window.history.replaceState(null, '', pages[page] + window.location.search);
    setTab(page);
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    const form = event.currentTarget;
    setCreateError('');
    try {
      const result = await fetch('/api/groups', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: new FormData(form).get('name') }) });
      if (!result.ok) throw new Error();
      const group = await result.json() as Group;
      form.reset();
      form.closest<HTMLElement>('[popover]')?.hidePopover();
      latestGroups.current.invalidate();
      setGroups(current => current.some(entry => entry.id === group.id) ? current : [...current, group]);
      bindPendingOffer(pendingOffer?.nonce, group.id);
      navigate('groups');
      await select(group);
      try { await listGroups(); }
      catch { setLoadError('Group created. Could not reload your groups.'); }
    } catch { setCreateError('Could not create the group. Please try again.'); }
    finally { setBusy(false); }
  }

  async function accept() {
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch('/api/invitations/accept', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
      if (!result.ok) {
        const body = await result.json().catch(() => null) as { code?: string } | null;
        if (body?.code === 'already_member') {
          setError('You are already a member of this group.');
          return;
        }
        throw new Error();
      }
      const joined = await result.json() as { groupId: string; groupName?: string };
      dismissInvite();
      const loaded = await listGroups();
      const target = loaded.find(group => group.id === joined.groupId);
      if (target) {
        bindPendingOffer(pendingOffer?.nonce, target.id);
        setNotice(`Joined ${joined.groupName ?? target.name}.`);
        await select(target, false);
      } else {
        setNotice('Invitation accepted.');
      }
    } catch { setError('This invitation is unavailable, expired, or already used.'); }
    finally { setBusy(false); }
  }

  async function createInvite() {
    if (!selected) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch(`/api/groups/${selected.id}/invitations`, { method: 'POST' });
      if (!result.ok) throw new Error();
      const invitation = await result.json() as { link: string };
      if (selectedId.current === selected.id) {
        await select(selected, false);
        if (selectedId.current === selected.id) setInviteLink(invitation.link);
      }
    } catch { setError('Could not create the invitation.'); }
    finally { setBusy(false); }
  }

  async function revoke(id: string) {
    if (!selected) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch(`/api/groups/${selected.id}/invitations/${id}`, { method: 'DELETE' });
      if (!result.ok) throw new Error();
      if (selectedId.current === selected.id) await select(selected, false);
    } catch { setError('Could not revoke the invitation.'); }
    finally { setBusy(false); }
  }

  async function sendDirectInvite(friend: FriendEntry) {
    if (!selected) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch(`/api/groups/${selected.id}/direct-invites`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inviteeId: friend.userId }),
      });
      if (!result.ok) {
        const body = await result.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? 'Could not invite this friend.');
      }
      setNotice(`Sent an in-app invite to ${friend.name}.`);
      if (selectedId.current === selected.id) await select(selected, false);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not invite this friend.'); }
    finally { setBusy(false); }
  }

  async function cancelDirectInvite(inviteId: string) {
    if (!selected) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await fetch(`/api/groups/${selected.id}/direct-invites/${inviteId}`, { method: 'DELETE' });
      if (!result.ok) throw new Error();
      if (selectedId.current === selected.id) await select(selected, false);
    } catch { setError('Could not cancel this invite.'); }
    finally { setBusy(false); }
  }

  function continueFromDiscover(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const productUrl = launchpadLink.trim();
    if (productUrl && !parsePublicHttpsUrl(productUrl)) {
      setLaunchpadLinkError(true);
      event.currentTarget.querySelector('input')?.focus();
      return;
    }
    startProposal({ productUrl });
  }

  function startProposal(options: Omit<PendingOffer, 'nonce'>) {
    setLaunchpadLink('');
    setLaunchpadLinkError(false);
    const staged: PendingOffer = { ...options, nonce: crypto.randomUUID() };
    const chosen = options.offer;
    const target = discoverDestination;
    setError('');
    if (!target) {
      setPendingOffer({ ...staged, groupId: null });
      setNotice(chosen
        ? `Choose an active group to continue with "${chosen.preview.title}".`
        : 'Choose, create, or join an active group to continue with your purchase.');
      navigate('groups');
      window.history.replaceState({ fromDiscover: true }, '');
      return;
    }
    setPendingOffer(null);
    setNotice('');
    setDiscoverDraft(staged);
    if (chosen) showToast(`Added "${chosen.preview.title}" to your draft for ${target.name}.`);
    openDiscoverProposal({ groupId: target.id, id: staged.nonce, draft: true });
  }

  function handleSendOffer(chosen: SelectedOfferDraft) {
    startProposal({ offer: chosen });
  }

  function currentDiscoverTarget() {
    const current = readDiscoverProposal();
    return current && current.id === discoverProposal?.id
      && current.groupId === discoverProposal.groupId && current.draft === discoverProposal.draft
      ? current : null;
  }

  function returnToDiscover() {
    if (!currentDiscoverTarget()) return;
    if (window.history.state?.fromDiscover === true) window.history.back();
    else navigate('discover');
  }

  function showSavedDiscoverProposal(id: string) {
    const current = currentDiscoverTarget();
    if (current?.draft) {
      setDiscoverDraft(null);
      openDiscoverProposal({ groupId: current.groupId, id, draft: false }, true);
    }
  }

  const handleJoinedFromSocial = useCallback(async (groupId: string, groupName: string) => {
    setJoiningGroupFromPeople(true);
    try {
      setError('');
      setNotice(`Joined ${groupName}.`);
      const loaded = await listGroups();
      const target = loaded.find(group => group.id === groupId);
      if (target) {
        bindPendingOffer(pendingOffer?.nonce, target.id);
        await select(target, false);
      }
      navigate('groups');
    } finally {
      setJoiningGroupFromPeople(false);
    }
  }, [bindPendingOffer, listGroups, navigate, pendingOffer?.nonce, select]);

  const handleOfferViewed = useCallback((chosen: SelectedOfferDraft) => {
    setRecentOffers(current => [
      chosen,
      ...current.filter(entry => entry.preview.id !== chosen.preview.id),
    ].slice(0, 5));
  }, []);

  const handleSocialStateChange = useCallback((snapshot: SocialSnapshot) => {
    setSocialSnapshot(snapshot);
  }, []);

  async function runSocialAction(task: () => Promise<void>) {
    setSocialBusy(true); setError(''); setNotice('');
    try { await task(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Request failed.'); }
    finally { setSocialBusy(false); }
  }

  async function handleAcceptFriendSidebar(id: string) {
    await runSocialAction(async () => {
      const response = await fetch(`/api/friends/requests/${id}/accept`, { method: 'POST' });
      if (!response.ok) throw new Error('Could not accept this friend request.');
      setNotice('Friend request accepted.');
      setSocialRevision(value => value + 1);
      await refreshBadge().catch(() => {});
    });
  }

  async function handleRemoveFriendSidebar(id: string, message: string) {
    await runSocialAction(async () => {
      const response = await fetch(`/api/friends/${id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('Could not update friendship.');
      setNotice(message);
      setSocialRevision(value => value + 1);
      await refreshBadge().catch(() => {});
    });
  }

  async function handleRespondGroupInviteSidebar(invite: IncomingGroupInvite, action: 'accept' | 'decline') {
    await runSocialAction(async () => {
      const response = await fetch(`/api/group-invites/${invite.id}/respond`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) throw new Error('This invitation is no longer available.');
      const data = await response.json() as { groupId: string; groupName: string };
      setSocialRevision(value => value + 1);
      await refreshBadge().catch(() => {});
      if (action === 'accept') {
        await handleJoinedFromSocial(data.groupId, data.groupName);
      } else {
        setNotice(`Declined invite to ${invite.groupName}.`);
      }
    });
  }

  const invitableFriends = friends.filter(friend =>
    !members.some(member => member.id === friend.userId) &&
    !directInvites.some(invite => invite.inviteeId === friend.userId),
  );

  const mutualGroups = selected && socialSnapshot.selectedPerson && members.some(
    member => member.id === socialSnapshot.selectedPerson!.userId,
  )
    ? [{ id: selected.id, name: selected.name }]
    : [];

  const outgoingGroupInvites = selected && selected.ownerId === userId
    ? directInvites.map(invite => ({
      id: invite.id,
      groupName: selected.name,
      inviteeName: invite.inviteeName,
      expiresAt: invite.expiresAt,
    }))
    : [];

  const visibleGroupList = groupList?.groupId === selected?.id ? groupList : null;
  const groupActivityError = visibleGroupList?.error || (selected && members.length === 0 ? loadError : '');
  const showingGroupProposal = visibleGroupList?.showingProposal === true;
  const activeGroupSection: GroupSection = groupSection === 'settings' && selected?.ownerId !== userId
    ? 'purchases'
    : groupSection;
  const groupDashboardActive = tab === 'groups' && !showingGroupProposal;
  const groupRecurringActive = groupDashboardActive && activeGroupSection === 'recurring';
  const groupBalancesActive = groupDashboardActive && activeGroupSection === 'balances';

  function openGroupDashboard() {
    clearHistoryTarget();
    setGroupSection('purchases');
    setGroupVisit(visit => visit + 1);
    navigate('groups');
  }

  async function handleGroupDeleted(groupId: string, groupName: string) {
    if (selectedId.current === groupId) {
      latest.current.invalidate();
      setInviteOpen(false);
    }
    latestGroups.current.invalidate();
    setGroups(current => current.filter(entry => entry.id !== groupId));
    const loaded = await listGroups().catch(() => groups.filter(entry => entry.id !== groupId));
    if (selectedId.current === groupId) {
      window.sessionStorage.removeItem(`active-group:${userId}`);
      const next = loaded.find(entry => !entry.archivedAt) ?? loaded[0] ?? null;
      if (next) {
        if (next.archivedAt) setShowArchived(true);
        await select(next, true);
      } else {
        selectedId.current = null;
        setSelected(null);
        setGroupList(null);
        setMembers([]);
        setInvites([]);
        setDirectInvites([]);
      }
    }
    showToast(`Deleted "${groupName}".`);
  }

  async function handleGroupArchived(groupId: string, groupName: string, archivedAt: string) {
    latestGroups.current.invalidate();
    setShowArchived(true);
    setGroups(current => current.map(entry => entry.id === groupId ? { ...entry, archivedAt } : entry));
    if (selectedId.current === groupId) {
      setInviteOpen(false);
      setSelected(current => current && current.id === groupId ? { ...current, archivedAt } : current);
    }
    await listGroups().catch(() => {});
    showToast(`Archived "${groupName}".`);
  }

  async function handleGroupRestored(groupId: string, groupName: string) {
    latestGroups.current.invalidate();
    setGroups(current => current.map(entry => entry.id === groupId ? { ...entry, archivedAt: null } : entry));
    if (selectedId.current === groupId) {
      setSelected(current => current && current.id === groupId ? { ...current, archivedAt: null } : current);
    }
    await listGroups().catch(() => {});
    showToast(`Restored "${groupName}".`);
  }

  const activeGroups = groups.filter(group => !group.archivedAt);
  const discoverDestination = selected ? (selected.archivedAt ? null : selected) : activeGroups[0];
  const archivedGroups = groups.filter(group => group.archivedAt !== null);
  const archivedExpanded = showArchived || activeGroups.length === 0 || Boolean(selected?.archivedAt);
  const proposalGroup = discoverProposal && groups.find(group => group.id === discoverProposal.groupId);
  const proposalDraft = discoverProposal?.draft && discoverDraft?.nonce === discoverProposal.id ? discoverDraft : null;

  const groupRail = (
          <aside className="workspace-groups" aria-labelledby="groups-heading">
            <h2 id="groups-heading">Your groups</h2>
            {activeGroups.length === 0 ? <p className="prompt-muted">No active groups.</p> : (
              <ul className="group-list">
                {activeGroups.map(group => (
                  <li key={group.id} className="group-list-item">
                    <button
                      className="group-list-button"
                      aria-current={selected?.id === group.id ? 'true' : undefined}
                      onClick={() => {
                        if (tab === 'groups' && selectedId.current === group.id) setGroupVisit(visit => visit + 1);
                        clearHistoryTarget();
                        bindPendingOffer(pendingOffer?.nonce, group.id);
                        void select(group);
                      }}
                    >
                      {group.name}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {archivedGroups.length > 0 && (
              <div className="archived-groups-section">
                <button
                  type="button"
                  className="archived-groups-toggle"
                  aria-expanded={archivedExpanded}
                  onClick={() => setShowArchived(current => !current)}
                >
                  {archivedExpanded ? 'Hide archived' : `Archived groups (${archivedGroups.length})`}
                </button>
                {archivedExpanded && (
                  <ul className="group-list archived-group-list" aria-label="Archived groups">
                    {archivedGroups.map(group => (
                      <li key={group.id} className="group-list-item group-list-item-archived">
                        <button
                          className="group-list-button"
                          aria-current={selected?.id === group.id ? 'true' : undefined}
                          onClick={() => {
                            if (tab === 'groups' && selectedId.current === group.id) setGroupVisit(visit => visit + 1);
                            void select(group);
                          }}
                        >
                          {group.name}
                        </button>
                        <span className="group-archived-pill">Archived</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <div className="rail-actions">
              <button type="button" className="rail-button" aria-label="New group" aria-haspopup="dialog"
                popoverTarget="create-group-menu" onClick={() => setCreateError('')}>+ New group</button>
              <a className="rail-link" href="/groups" onClick={event => follow(event, 'groups', openGroupDashboard)}>All groups <span aria-hidden="true">→</span></a>
            </div>
            <div
              id="create-group-menu"
              className="group-create-popover"
              popover="auto"
              role="dialog"
              aria-labelledby="create-group-heading"
              onToggle={event => {
                if (event.newState === 'open') event.currentTarget.querySelector('input')?.focus();
              }}
            >
              <h3 id="create-group-heading">Create a group</h3>
              <form className="group-create" onSubmit={create}>
                <label className="sr-only" htmlFor="group-name">Group name</label>
                <input id="group-name" name="name" placeholder="Group name" maxLength={80} required />
                <button className="ink-button" disabled={busy}>Create group</button>
                {createError && <p className="error-text" role="alert">{createError}</p>}
              </form>
            </div>
          </aside>

  );

  const navigation = <nav className="workspace-nav" aria-label="Workspace navigation">
    {navigationPages.map(page => <a key={page} href={pages[page]}
      aria-current={tab === page ? 'page' : undefined} onClick={event => follow(event, page)}>
      {pageNames[page]}
      {page === 'people' && peopleBadge > 0 && <span className="workspace-nav-dot" aria-hidden="true" />}
    </a>)}
  </nav>;

  return <>
    {renderHeader(navigation, demoCatalog, event => follow(event, 'discover'), event => follow(event, 'account'))}
    {toast && <div className="toast-message" role="status" aria-live="polite">{toast}</div>}
    <main ref={activeMain} tabIndex={-1} className={`workspace workspace-layout${discoverProposal ? ' workspace-proposal' : tab === 'account' ? ' workspace-account' : tab === 'groups' ? ' workspace-groups-view' : ''}`}>
      <div className="workspace-rail" hidden={tab === 'account' || !!discoverProposal}>
        {groupRail}
        <aside className="workspace-people" aria-labelledby="people-heading">
          <div className="people-rail-heading">
            <h2 id="people-heading">{selected ? `Members (${members.length})` : 'People'}</h2>
            {selected?.ownerId === userId && !selected.archivedAt && <button type="button" className="rail-button" onClick={() => setInviteOpen(true)}>+ Invite</button>}
          </div>
          {selected ? <ul className="rail-members">{members.map(member => {
                      const isOwner = member.id === selected.ownerId;
                      return <li key={member.id} title={isOwner ? `${member.name} (Owner)` : member.name}>
                        <span className="member-avatar" aria-hidden="true">{Array.from(member.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                        <span className="rail-member-name">{member.name}</span>
                        {isOwner && (
                          <span className="member-owner-crown" role="img" aria-label="Owner" title="Owner">
                            <svg viewBox="0 0 20 20" width="14" height="14" fill="currentColor" aria-hidden="true">
                              <path d="M2.5 14.5 1.5 6l4.75 3.75L10 3.5l3.75 6.25L18.5 6l-1 8.5a1 1 0 0 1-1 .88h-13a1 1 0 0 1-1-.88Zm1 2.25h13a.75.75 0 0 1 0 1.5h-13a.75.75 0 0 1 0-1.5Z" />
                            </svg>
                          </span>
                        )}
                      </li>;
                    })}</ul> : friends.length > 0 ? (
            <ul className="rail-members">{friends.slice(0, 6).map(friend => <li key={friend.id} title={friend.name}>
              <span className="member-avatar" aria-hidden="true">{Array.from(friend.name.trim())[0]?.toLocaleUpperCase()}</span>
              <span className="rail-member-name">{friend.name}</span>
            </li>)}</ul>
          ) : <p className="prompt-muted">Find friends to shop with.</p>}
          <a className="rail-link" href="/people" onClick={event => follow(event, 'people')}>Manage people <span aria-hidden="true">→</span></a>
        </aside>
      </div>
      <div className="workspace-content">
        {!inviteOpen && notice && <p className="status-banner" role="status">{notice}</p>}
        {!inviteOpen && error && <p className="error-text" role="alert">{error}</p>}
        {loadError && <p className="error-text" role="alert">{loadError} <button type="button" className="ghost-button" onClick={() => void reloadGroups()}>Try again</button></p>}
      <section ref={discoverPanel} tabIndex={-1} aria-label="Discover" hidden={tab !== 'discover' || !!discoverProposal} className="space-y-5">
        {demoDiscoveryEnabled ? <DiscoveryPanel browseCatalog onDemoCatalog={setDemoCatalog}
          actionLabel={discoverDestination ? `Send to ${discoverDestination.name}`
            : activeGroups.length ? 'Save offer & choose group' : 'Save offer & create group'}
          onSelectOffer={handleSendOffer}
          onSelectionChange={setSelectedOffer}
          onOfferViewed={handleOfferViewed} /> : (
          <>
            <div className="prompt-card launchpad-card">
              <div className="launchpad-head">
                <h2 className="editorial-heading">Plan a purchase</h2>
                <p className="prompt-muted">
                  {discoverDestination ? `Starts a draft in ${discoverDestination.name}.`
                    : activeGroups.length ? 'Choose an active group to start a draft.' : 'Create a group to start splitting together.'}
                </p>
              </div>
              <form className="launchpad-entry" onSubmit={continueFromDiscover} noValidate>
                <label className="proposal-field" htmlFor="launchpad-product-url">Paste a product or booking link</label>
                <div className="launchpad-link-row">
                  <input id="launchpad-product-url" name="productUrl" type="url" inputMode="url" value={launchpadLink}
                    aria-invalid={launchpadLinkError || undefined}
                    aria-describedby={launchpadLinkError ? 'launchpad-link-error launchpad-link-help' : 'launchpad-link-help'}
                    onChange={event => {
                      setLaunchpadLink(event.target.value);
                      setLaunchpadLinkError(false);
                    }} />
                  <button type="submit" className="ink-button launchpad-action">Continue</button>
                </div>
                {launchpadLinkError && <p className="error-text" id="launchpad-link-error" role="alert">
                  Enter a public HTTPS link (up to 2,048 characters) or clear the field to continue.
                </p>}
                <p className="prompt-muted" id="launchpad-link-help">Don’t have a link? Just press Continue.</p>
              </form>
              <div className="launchpad-categories">
                <span className="launchpad-categories-label">Categories</span>
                <div className="launchpad-category-row" role="group" aria-label="Quick add by category">
                  {purchaseCategories.map(category => (
                    <button type="button" key={category} className="launchpad-category-chip" onClick={() => startProposal({ requirements: category })}>
                      {category}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {selected && (
              <section className="launchpad-planned" aria-labelledby="launchpad-planned-heading">
                <div className="launchpad-planned-head">
                  <h3 id="launchpad-planned-heading">Planned for {selected.name}</h3>
                  <button type="button" className="text-button" onClick={openGroupDashboard}>View all</button>
                </div>
                {groupActivityError ? (
                  <p className="error-text" role="alert">
                    {groupActivityError}{' '}
                    <button type="button" className="text-button" onClick={() => visibleGroupList ? setListRetry(nonce => nonce + 1) : void reloadGroups()}>
                      Try again
                    </button>
                  </p>
                ) : (visibleGroupList?.loading ?? true) ? (
                  <p className="prompt-muted" role="status">Loading planned purchases…</p>
                ) : (() => {
                  const activePlans = (visibleGroupList?.items ?? [])
                    .filter(item => !item.archivedAt && !['CANCELLED', 'EXPIRED', 'REFUNDED', 'SETTLED'].includes(item.status))
                    .slice(0, 4);
                  if (activePlans.length === 0) {
                    return (
                      <div className="launchpad-empty">
                        <p className="launchpad-empty-title">No purchases planned for {selected.name} yet.</p>
                        <p className="prompt-muted">Import a product link, add a purchase manually, or pick a category above to pre-fill a draft.</p>
                      </div>
                    );
                  }
                  return (
                    <ul className="launchpad-plan-list">
                      {activePlans.map(plan => {
                        const hasTotal = typeof plan.totalCents === 'number' && Number.isSafeInteger(plan.totalCents);
                        return (
                          <li key={plan.id} className="launchpad-plan-row">
                            <button type="button" className="launchpad-plan-button"
                              onClick={() => openDiscoverProposal({ groupId: selected.id, id: plan.id, draft: false })}>
                              <span className="launchpad-plan-title">{plan.item || 'Untitled purchase'}</span>
                              <span className="launchpad-plan-meta">
                                {hasTotal ? `$${formatDollars(plan.totalCents)}` : 'Estimate TBD'}
                                {' · '}
                                {plan.status.toLowerCase().replaceAll('_', ' ')}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  );
                })()}
              </section>
            )}
          </>
        )}
      </section>
      {discoverProposal && (
        <section ref={discoverProposalPanel} tabIndex={-1} aria-label="Discover proposal" className="space-y-4">
          <div className="discover-proposal-nav">
            <button type="button" className="proposals-back" onClick={returnToDiscover}>
              <span aria-hidden="true">&larr;</span> Back to Discover
            </button>
            {proposalGroup && <div className="discover-proposal-group">
              <span>{proposalGroup.name}</span>
              <button type="button" className="text-button" onClick={() => {
                if (selectedId.current !== proposalGroup.id) void select(proposalGroup, false);
                openGroupDashboard();
              }}>Open group</button>
            </div>}
          </div>
          {!proposalGroup && groupsLoaded ? (
            <p className="error-text" role="alert">This group is unavailable.</p>
          ) : discoverProposal.draft && (!proposalDraft || proposalGroup?.archivedAt) ? (
            <p className="error-text" role="alert">This purchase draft is unavailable. Start a new proposal from Discover.</p>
          ) : proposalGroup && selected?.id === proposalGroup.id && members.length > 0 ? (
            <Purchases
              key={`${proposalGroup.id}:${discoverProposal.id}:${discoverProposal.draft}`}
              groupId={proposalGroup.id}
              groupOwnerId={proposalGroup.ownerId}
              active
              members={members}
              userId={userId}
              pendingOffer={proposalDraft}
              focusedProposalId={discoverProposal.draft ? undefined : discoverProposal.id}
              onCloseFocused={returnToDiscover}
              onFocusedDraftSaved={showSavedDiscoverProposal}
            />
          ) : !loadError && <p role="status" className="prompt-muted">Loading purchase…</p>}
        </section>
      )}

      <section aria-label="Account" hidden={tab !== 'account'}>
        <Account
          user={user}
          groups={groups}
          active={tab === 'account'}
          busy={signingOut}
          onSignOut={onSignOut}
          onNavigate={(event, page) => follow(event, page)}
          onUserUpdated={updated => {
            onUserUpdated?.(updated);
            if (selected) void select(selected, false);
          }}
          onAccountDeleted={onAccountDeleted}
        />
      </section>

      <div hidden={tab !== 'people'}>
        <SocialPanel
          active={tab === 'people'}
          onJoinedGroup={handleJoinedFromSocial}
          onInviteCountChange={setPeopleBadge}
          onStateChange={handleSocialStateChange}
          refreshNonce={socialRevision}
          clearPersonNonce={clearPersonNonce}
        />
      </div>

      {!discoverProposal && <section aria-label="Groups" hidden={tab !== 'groups'} className="space-y-5">
          {token && (
            <div className="prompt-card invite-card space-y-2">
              {preview?.state === 'loading' && <p>Checking invitation…</p>}
              {preview?.state === 'valid' && !preview.alreadyMember && (
                <>
                  <p className="prompt-label">Group invitation</p>
                  <p>You have an invitation to join <strong>{preview.groupName}</strong> (created by {preview.ownerName}).</p>
                  <div className="row-actions">
                    <button className="ink-button-small" disabled={busy} onClick={accept}>Accept invitation</button>
                    <button className="text-button" type="button" disabled={busy} onClick={dismissInvite}>Dismiss</button>
                  </div>
                </>
              )}
              {preview?.state === 'valid' && preview.alreadyMember && (
                <>
                  <p>You are already a member of <strong>{preview.groupName}</strong> (created by {preview.ownerName}).</p>
                  <button className="text-button" type="button" disabled={busy} onClick={dismissInvite}>Dismiss</button>
                </>
              )}
              {preview?.state === 'unavailable' && (
                <>
                  <p>This invitation is unavailable, expired, or already used.</p>
                  <button className="text-button" type="button" disabled={busy} onClick={dismissInvite}>Dismiss</button>
                </>
              )}
              {!preview && (
                <button className="ink-button-small" disabled={busy} onClick={accept}>Accept invitation</button>
              )}
            </div>
          )}

            {selected && <div className="group-detail space-y-5">
              <header className="group-overview space-y-3">
                <div className="group-overview-bar">
                  <div className="group-title-row">
                    <h3 className="group-title">{selected.name}</h3>
                    {selected.archivedAt && <span className="group-archived-pill">Archived</span>}
                  </div>
                  <div className="group-overview-actions">
                    {(visibleGroupList?.joinNoticeCount ?? 0) > 0 && !showingGroupProposal && (
                      <button
                        type="button"
                        className="ghost-button"
                        onClick={() => {
                          setGroupSection('purchases');
                          requestAnimationFrame(() => {
                            const notifications = document.getElementById(PROPOSAL_NOTIFICATIONS_ID);
                            notifications?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                            notifications?.focus({ preventScroll: true });
                          });
                        }}
                      >
                        Notifications ({visibleGroupList?.joinNoticeCount})
                      </button>
                    )}
                    <button
                      type="button"
                      className="ghost-button"
                      onClick={() => navigate('discover')}
                    >
                      Browse offers
                    </button>
                  </div>
                </div>
                {selected.archivedAt && (
                  <p className="group-archived-banner" role="status">
                    This group is archived. New proposals, receipts, and invitations are paused; existing obligations and history remain available.
                  </p>
                )}
              </header>

              {(members.length > 0 || selected.ownerId === userId) && !showingGroupProposal && (
                <div className="group-tabs" role="tablist" aria-label="Group sections">
                  {members.length > 0 && (
                    <>
                      <button
                        id="group-tab-purchases"
                        type="button"
                        role="tab"
                        aria-selected={activeGroupSection === 'purchases'}
                        aria-controls="group-panel-purchases"
                        className={`group-tab${activeGroupSection === 'purchases' ? ' is-active' : ''}`}
                        onClick={() => setGroupSection('purchases')}
                      >
                        Purchases
                      </button>
                      <button
                        id="group-tab-recurring"
                        type="button"
                        role="tab"
                        aria-selected={activeGroupSection === 'recurring'}
                        aria-controls="group-panel-recurring"
                        className={`group-tab${activeGroupSection === 'recurring' ? ' is-active' : ''}`}
                        onClick={() => setGroupSection('recurring')}
                      >
                        Recurring
                      </button>
                      <button
                        id="group-tab-balances"
                        type="button"
                        role="tab"
                        aria-selected={activeGroupSection === 'balances'}
                        aria-controls="group-panel-balances"
                        className={`group-tab${activeGroupSection === 'balances' ? ' is-active' : ''}`}
                        onClick={() => setGroupSection('balances')}
                      >
                        Balances
                      </button>
                    </>
                  )}
                  {selected.ownerId === userId && (
                    <button
                      id="group-tab-settings"
                      type="button"
                      role="tab"
                      aria-selected={activeGroupSection === 'settings'}
                      aria-controls="group-panel-settings"
                      className={`group-tab${activeGroupSection === 'settings' ? ' is-active' : ''}`}
                      onClick={() => setGroupSection('settings')}
                    >
                      Settings
                    </button>
                  )}
                </div>
              )}

              {members.length > 0 && (
                <div
                  id="group-panel-purchases"
                  role={showingGroupProposal ? undefined : 'tabpanel'}
                  aria-labelledby={showingGroupProposal ? undefined : 'group-tab-purchases'}
                  hidden={!showingGroupProposal && activeGroupSection !== 'purchases'}
                  ref={proposalsSectionRef}
                  tabIndex={-1}
                >
                  <Purchases
                    key={selected.id + ':' + groupVisit}
                    groupId={selected.id}
                    groupOwnerId={selected.ownerId}
                    active={tab === 'groups' && (showingGroupProposal || activeGroupSection === 'purchases')}
                    preloadList={tab === 'discover' && !demoDiscoveryEnabled}
                    members={members}
                    userId={userId}
                    onListChange={setGroupList}
                    listRetry={listRetry}
                    historyTarget={historyTarget?.groupId === selected.id ? historyTarget : null}
                    onHistoryOpened={clearHistoryTarget}
                  />
                </div>
              )}

              {members.length > 0 && !showingGroupProposal && (
                <div
                  id="group-panel-recurring"
                  role="tabpanel"
                  aria-labelledby="group-tab-recurring"
                  hidden={activeGroupSection !== 'recurring'}
                  className="space-y-5"
                >
                  <RecurringCostsPanel
                    key={selected.id + ':recurring:' + groupVisit}
                    groupId={selected.id}
                    members={members}
                    userId={userId}
                    active={groupRecurringActive}
                  />
                </div>
              )}

              {members.length > 0 && !showingGroupProposal && (
                <div
                  id="group-panel-balances"
                  role="tabpanel"
                  aria-labelledby="group-tab-balances"
                  hidden={activeGroupSection !== 'balances'}
                  className="space-y-5"
                >
                  <p className="consolidated-notice" role="note">
                    Balances reflect user-reported records and are not bank-verified. Planned estimates and sandbox simulations stay separate.
                  </p>
                  <GroupSpendingOverview
                    groupId={selected.id}
                    active={groupBalancesActive}
                    refreshKey={`${groupVisit}:${(visibleGroupList?.items ?? []).map(item => `${item.id}:${item.currentVersion}:${item.status}`).join('|')}`}
                  />
                  <NetBalancesPanel
                    groupId={selected.id}
                    active={groupBalancesActive}
                    refreshKey={`${groupVisit}:${(visibleGroupList?.items ?? []).map(item => `${item.id}:${item.currentVersion}:${item.status}`).join('|')}`}
                  />
                </div>
              )}

              {selected.ownerId === userId && !showingGroupProposal && (
                <div
                  id="group-panel-settings"
                  role="tabpanel"
                  aria-labelledby="group-tab-settings"
                  hidden={activeGroupSection !== 'settings'}
                  className="space-y-5"
                >
                  <GroupSettingsPanel
                    group={selected}
                    onDeleted={handleGroupDeleted}
                    onArchived={handleGroupArchived}
                    onRestored={handleGroupRestored}
                  />
                </div>
              )}

            </div>}
            {!selected && <p className="prompt-muted">Create a group to start planning a purchase.</p>}
      </section>}
    </div>
    {tab === 'discover' && !discoverProposal && (
      <DiscoverContextSidebar
        demoDiscovery={demoDiscoveryEnabled}
        selectedGroup={selected}
        memberIds={members.map(member => member.id)}
        memberCount={members.length}
        userId={userId}
        selectedOffer={selectedOffer}
        recentOffers={recentOffers}
        proposals={visibleGroupList?.items ?? []}
        proposalsLoading={!!selected && !groupActivityError && (visibleGroupList?.loading ?? true)}
        proposalsError={groupActivityError}
        onSelectRecent={setSelectedOffer}
        onClearSelection={() => setSelectedOffer(null)}
        onProposeOffer={handleSendOffer}
        onOpenGroup={openGroupDashboard}
        onRetry={() => visibleGroupList ? setListRetry(nonce => nonce + 1) : void reloadGroups()}
      />
    )}
    {tab === 'people' && (
      <PeopleContextSidebar
        friends={socialSnapshot.friends}
        incomingRequests={socialSnapshot.incoming}
        groupInvites={socialSnapshot.groupInvites}
        outgoingGroupInvites={outgoingGroupInvites}
        selectedPerson={socialSnapshot.selectedPerson}
        mutualGroups={mutualGroups}
        loading={socialSnapshot.loading}
        error={socialSnapshot.loadError}
        busy={socialBusy}
        onRetry={() => setSocialRevision(value => value + 1)}
        onAcceptFriend={id => void handleAcceptFriendSidebar(id)}
        onDeclineFriend={id => void handleRemoveFriendSidebar(id, 'Friend request declined.')}
        onRemoveFriend={(id, name) => void handleRemoveFriendSidebar(id, `Removed ${name}.`)}
        onRespondGroupInvite={(invite, action) => void handleRespondGroupInviteSidebar(invite, action)}
        onClearPerson={() => setClearPersonNonce(value => value + 1)}
      />
    )}
    <dialog ref={inviteDialog} className="workspace-dialog" aria-labelledby="invite-dialog-title" onClose={() => setInviteOpen(false)}
      onClick={event => { if (event.target === event.currentTarget) setInviteOpen(false); }}>
      <div className="workspace-dialog-content">
        <div className="people-rail-heading">
          <h2 id="invite-dialog-title">Invite to {selected?.name}</h2>
          <button type="button" className="ghost-button" onClick={() => setInviteOpen(false)}>Close</button>
        </div>
        {inviteOpen && error && <p className="error-text" role="alert">{error}</p>}
        {inviteOpen && notice && <p className="status-banner" role="status">{notice}</p>}
        <div className="space-y-4">
          {invitableFriends.length > 0 && (
            <div className="space-y-2">
              <p className="prompt-muted">Invite a friend directly in-app:</p>
              <ul className="person-list">
                {invitableFriends.map(friend => (
                  <li key={friend.id} className="person-row">
                    <div className="person-identity">
                      <span className="member-avatar" aria-hidden="true">{Array.from(friend.name.trim())[0]?.toLocaleUpperCase() ?? ''}</span>
                      <span className="person-name">{friend.name}</span>
                    </div>
                    <button type="button" className="ink-button-small" disabled={busy} onClick={() => sendDirectInvite(friend)}>Invite</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {directInvites.length > 0 && (
            <div className="space-y-2">
              <p className="prompt-muted">Pending friend invites:</p>
              <ul className="person-list">
                {directInvites.map(invite => (
                  <li key={invite.id} className="person-row">
                    <span className="person-name">{invite.inviteeName} · Pending</span>
                    <button type="button" className="text-button" disabled={busy} onClick={() => cancelDirectInvite(invite.id)}>Cancel</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="invite-link-block space-y-3">
            <p className="prompt-muted">Share a one-time link (expires in 7 days) for someone without an account yet.</p>
            <button className="ghost-button" disabled={busy} onClick={createInvite}>Create invitation link</button>
            {inviteLink && (
              <label className="block">
                Share this link
                <input className="mt-1 block w-full" readOnly value={inviteLink} onFocus={event => event.currentTarget.select()} />
              </label>
            )}
            {invites.length > 0 && (
              <ul className="invite-history">
                {invites.map(invite => {
                  const expired = Date.parse(invite.expiresAt) <= Date.now();
                  const state = invite.acceptedAt ? 'Used' : invite.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Active';
                  return <li key={invite.id} className="invite-history-row">
                    <span>{state} · expires {new Date(invite.expiresAt).toLocaleString()}</span>
                    {state === 'Active' && <button className="text-button" disabled={busy} onClick={() => revoke(invite.id)}>Revoke</button>}
                  </li>;
                })}
              </ul>
            )}
          </div>
        </div>
      </div>
    </dialog>
    </main>
  </>;
}
