import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ContextSidebar,
  DiscoverContextSidebar,
  GroupsContextSidebar,
  PeopleContextSidebar,
  computeEstimatedEqualShare,
  summarizeGroupLifecycle,
} from './ContextSidebar.js';
import type { SelectedOfferDraft } from './DiscoveryPanel.js';
import type { ProductOffer } from '../shared/discovery.js';
import type { PurchaseDashboardItem } from '../shared/purchaseDashboard.js';
import { MAX_CENTS } from '../shared/allocation.js';

function makeOffer(overrides: Partial<ProductOffer> = {}): ProductOffer {
  return {
    id: 'offer-1',
    title: 'Compact Kettle',
    merchant: 'Northstar Market',
    url: 'https://northstar.example/kettle',
    priceCents: 1000,
    currency: 'USD',
    shipping: { status: 'known', cents: 0 },
    tax: { status: 'known', cents: 0 },
    observedAt: '2026-12-20T12:00:00.000Z',
    retrievedAt: '2026-12-20T12:00:00.000Z',
    provenance: {
      kind: 'catalog',
      sourceName: 'Synthetic Demo Catalog',
      sourceUrl: 'https://northstar.example/catalog',
      verified: false,
    },
    availability: 'in-stock',
    ...overrides,
  };
}

function makeDraft(overrides: Partial<ProductOffer> = {}): SelectedOfferDraft {
  const preview = makeOffer(overrides);
  return {
    selection: { source: 'catalog', offerId: preview.id },
    preview,
  };
}

function makeProposal(id: string, status: string, overrides: Partial<PurchaseDashboardItem> = {}): PurchaseDashboardItem {
  return {
    id,
    item: `Item ${id}`,
    status,
    currentVersion: 1,
    budgetCents: 12000,
    totalCents: 10000,
    currency: 'USD',
    createdAt: '2026-12-01T12:00:00.000Z',
    isParticipant: true,
    isBuyer: false,
    yourShareCents: 5000,
    nonBuyerRequiredCents: 5000,
    externalReportedCents: 0,
    yourExternalReportedCents: 0,
    sandboxSettledCents: 0,
    ...overrides,
  };
}

describe('computeEstimatedEqualShare', () => {
  it('allocates odd cents deterministically using shared allocate()', () => {
    const result = computeEstimatedEqualShare(
      makeOffer({ priceCents: 1000, shipping: { status: 'known', cents: 0 }, tax: { status: 'known', cents: 0 } }),
      ['u-b', 'u-a', 'u-c'],
      'u-a',
    );
    expect(result).toEqual({
      ok: true,
      basisCents: 1000,
      basisLabel: 'Estimated all-in',
      hasUnknownFees: false,
      yourShareCents: 334,
      minShareCents: 333,
      maxShareCents: 334,
      memberCount: 3,
    });
  });

  it('never treats unknown fees as zero and labels known subtotal accurately', () => {
    const result = computeEstimatedEqualShare(
      makeOffer({
        priceCents: 5000,
        shipping: { status: 'known', cents: 500 },
        tax: { status: 'unknown' },
      }),
      ['u-a', 'u-b'],
      'u-b',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.basisCents).toBe(5500);
    expect(result.basisLabel).toBe('Known subtotal (excludes unknown fees)');
    expect(result.hasUnknownFees).toBe(true);
    expect(result.yourShareCents).toBe(2750);
  });

  it('rejects totals above MAX_CENTS and empty member lists', () => {
    expect(computeEstimatedEqualShare(makeOffer({ priceCents: MAX_CENTS + 1 }), ['u-a'], 'u-a').ok).toBe(false);
    expect(computeEstimatedEqualShare(makeOffer({ priceCents: 1000 }), [], 'u-a').ok).toBe(false);
  });
});

describe('summarizeGroupLifecycle', () => {
  it('omits zero-count rows and derives real lifecycle counts from dashboard logic', () => {
    const summary = summarizeGroupLifecycle([
      makeProposal('p-neg', 'NEGOTIATING', { yourDecisionType: null, approvedCount: 1, participantCount: 2 }),
      makeProposal('p-ready', 'READY_FOR_CHECKOUT', { mode: 'sandbox', isSimulated: true }),
      makeProposal('p-rep', 'EXTERNAL_SETTLEMENT_REPORTED', {
        mode: 'pilot',
        isBuyer: true,
        nonBuyerRequiredCents: 5000,
        externalReportedCents: 2000,
      }),
    ], 'u-a');

    expect(summary.totalCount).toBe(3);
    expect(summary.simulatedRemainingCents).toBeNull();
    expect(summary.pilotRemainingCents).toBe(3000);
    expect(summary.rows.map(row => [row.id, row.count])).toEqual([
      ['needs_attention', 1],
      ['pending_approvals', 1],
      ['payment_reports', 1],
      ['ready_to_purchase', 1],
      ['purchased_unsettled', 1],
      ['awaiting_payment', 1],
    ]);
  });

  it('does not fabricate a summed remaining balance if any unsettled item in that mode is missing outstandingCents', () => {
    const summary = summarizeGroupLifecycle([
      makeProposal('p-1', 'PURCHASE_REPORTED', { mode: 'pilot', nonBuyerRequiredCents: null, isBuyer: true }),
      makeProposal('p-2', 'EXTERNAL_SETTLEMENT_REPORTED', { mode: 'pilot', nonBuyerRequiredCents: 5000, externalReportedCents: 1000, isBuyer: true }),
    ], 'u-a');

    expect(summary.pilotRemainingCents).toBeNull();
    expect(summary.simulatedRemainingCents).toBeNull();
  });

  it('includes buyer settlement and participant reimbursement actions in the corresponding remaining totals', () => {
    const summary = summarizeGroupLifecycle([
      makeProposal('pilot-action', 'PURCHASE_REPORTED', {
        mode: 'pilot', isBuyer: false, isParticipant: true, yourShareCents: 1000, nonBuyerRequiredCents: 1000,
      }),
      makeProposal('pilot-recorded', 'PURCHASE_REPORTED', {
        mode: 'pilot', isBuyer: false, isParticipant: false, nonBuyerRequiredCents: 2000, externalReportedCents: 1000,
      }),
      makeProposal('pilot-reported-fully', 'EXTERNAL_SETTLEMENT_REPORTED', {
        mode: 'pilot', isBuyer: true, nonBuyerRequiredCents: 1500, externalReportedCents: 1500,
      }),
      makeProposal('simulated-action', 'PURCHASE_RECORDED', {
        mode: 'sandbox', isBuyer: true, nonBuyerRequiredCents: 3000,
      }),
    ], 'u-a');
    expect(summary.pilotRemainingCents).toBe(2000);
    expect(summary.simulatedRemainingCents).toBe(3000);
    expect(summary.rows.find(row => row.id === 'payment_reports')?.label).toBe('Self-reported payments');
    expect(summary.rows.find(row => row.id === 'purchased_unsettled')?.count).toBe(4);
  });
  it('separates sandbox simulated and pilot unsettled totals without conflating them', () => {
    const mixedProposals = [
      makeProposal('p-sim', 'PURCHASE_RECORDED', {
        mode: 'sandbox',
        isSimulated: true,
        isBuyer: false,
        nonBuyerRequiredCents: 4500,
        sandboxSettledCents: 1000,
      }),
      makeProposal('p-pilot', 'EXTERNAL_SETTLEMENT_REPORTED', {
        mode: 'pilot',
        isSimulated: false,
        isBuyer: true,
        nonBuyerRequiredCents: 6000,
        externalReportedCents: 2000,
      }),
    ];
    const summary = summarizeGroupLifecycle(mixedProposals, 'u-a');
    expect(summary.simulatedRemainingCents).toBe(3500);
    expect(summary.pilotRemainingCents).toBe(4000);

    const html = renderToStaticMarkup(
      createElement(GroupsContextSidebar, {
        group: { id: 'g-1', name: 'Mixed Group', ownerId: 'u-a' },
        userId: 'u-a',
        members: [{ id: 'u-a', name: 'Alice' }],
        proposals: mixedProposals,
        loading: false,
        error: '',
        onRetry: () => {},
        onOpenInvite: () => {},
        onJumpToProposals: () => {},
        onBrowseDiscover: () => {},
      }),
    );
    expect(html).toContain('Simulated remaining');
    expect(html).toContain('$35.00');
    expect(html).toContain('Unreported remaining');
    expect(html).toContain('$40.00');
    expect(html).not.toContain('$75.00');
  });

  it('omits only the incomplete mode sum while preserving the complete mode sum', () => {
    const summary = summarizeGroupLifecycle([
      makeProposal('p-sim', 'PURCHASE_RECORDED', {
        mode: 'sandbox',
        isSimulated: true,
        isBuyer: false,
        nonBuyerRequiredCents: 2500,
        sandboxSettledCents: 500,
      }),
      makeProposal('p-pilot-missing', 'PURCHASE_REPORTED', {
        mode: 'pilot',
        isSimulated: false,
        isBuyer: true,
        nonBuyerRequiredCents: null,
      }),
    ], 'u-a');
    expect(summary.simulatedRemainingCents).toBe(2000);
    expect(summary.pilotRemainingCents).toBeNull();
  });
});

describe('ContextSidebar SSR rendering', () => {
  it('keeps metadata badges outside buttons', () => {
    const html = renderToStaticMarkup(
      createElement(ContextSidebar, {
        label: 'Test context',
        heading: 'Pending',
        badgeCount: 3,
        children: createElement('p', null, 'Body'),
      }),
    );
    expect(html).toContain('aria-label="Test context"');
    expect(html).toContain('class="context-sidebar-badge"');
    expect(html).not.toMatch(/<button[^>]*>[^<]*context-sidebar-badge/);
  });

  it('renders Discover browsing mode with synthetic disclaimer and session-local recents', () => {
    const html = renderToStaticMarkup(
      createElement(DiscoverContextSidebar, {
        selectedGroup: { id: 'g-1', name: 'Kitchen Crew' },
        memberIds: ['u-1', 'u-2'],
        memberCount: 2,
        userId: 'u-1',
        selectedOffer: null,
        recentOffers: [makeDraft({ id: 'r-1', title: 'Toaster Pro', priceCents: 4999 })],
        onSelectRecent: () => {},
        onClearSelection: () => {},
        onProposeOffer: () => {},
      }),
    );
    expect(html).toContain('Synthetic catalog · estimated prices only');
    expect(html).toContain('Kitchen Crew');
    expect(html).toContain('2 members');
    expect(html).toContain('Session only');
    expect(html).toContain('Toaster Pro');
    expect(html).toContain('$49.99');
    expect(html).not.toContain('Group summary');
    expect(html).not.toContain('Incoming friend requests');
  });

  it('renders Discover selected offer with exact integer-cent share and Start proposal button', () => {
    const html = renderToStaticMarkup(
      createElement(DiscoverContextSidebar, {
        selectedGroup: { id: 'g-1', name: 'Kitchen Crew' },
        memberIds: ['u-a', 'u-b', 'u-c'],
        memberCount: 3,
        userId: 'u-a',
        selectedOffer: makeDraft({
          priceCents: 1000,
          shipping: { status: 'known', cents: 0 },
          tax: { status: 'unknown' },
        }),
        recentOffers: [],
        onSelectRecent: () => {},
        onClearSelection: () => {},
        onProposeOffer: () => {},
      }),
    );
    expect(html).toContain('Selected offer');
    expect(html).toContain('Compact Kettle');
    expect(html).toContain('Known subtotal (excludes unknown fees)');
    expect(html).toContain('$3.33–$3.34');
    expect(html).toContain('Your share: $3.34');
    expect(html).toContain('Unknown fees are excluded until confirmed.');
    expect(html).toContain('Start proposal');
  });

  it('renders Groups lifecycle summary, loading, empty, and error states without zero-count noise', () => {
    const loadingHtml = renderToStaticMarkup(
      createElement(GroupsContextSidebar, {
        group: { id: 'g-1', name: 'Loft', ownerId: 'u-1' },
        userId: 'u-1',
        members: [{ id: 'u-1', name: 'Alice' }],
        proposals: [],
        loading: true,
        error: '',
        onRetry: () => {},
        onOpenInvite: () => {},
        onJumpToProposals: () => {},
        onBrowseDiscover: () => {},
      }),
    );
    expect(loadingHtml).toContain('Loading group activity…');

    const errorHtml = renderToStaticMarkup(
      createElement(GroupsContextSidebar, {
        group: { id: 'g-1', name: 'Loft', ownerId: 'u-1' },
        userId: 'u-1',
        members: [],
        proposals: [],
        loading: false,
        error: 'Could not load group activity.',
        onRetry: () => {},
        onOpenInvite: () => {},
        onJumpToProposals: () => {},
        onBrowseDiscover: () => {},
      }),
    );
    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain('Try again');

    const emptyHtml = renderToStaticMarkup(
      createElement(GroupsContextSidebar, {
        group: { id: 'g-1', name: 'Loft', ownerId: 'u-1' },
        userId: 'u-1',
        members: [{ id: 'u-1', name: 'Alice' }],
        proposals: [],
        loading: false,
        error: '',
        onRetry: () => {},
        onOpenInvite: () => {},
        onJumpToProposals: () => {},
        onBrowseDiscover: () => {},
      }),
    );
    expect(emptyHtml).toContain('No proposals yet in this group.');
    expect(emptyHtml).toContain('Invite member');
    expect(emptyHtml).not.toContain('Pending approvals');

    const populatedHtml = renderToStaticMarkup(
      createElement(GroupsContextSidebar, {
        group: { id: 'g-1', name: 'Loft', ownerId: 'u-2' },
        userId: 'u-1',
        members: [{ id: 'u-1', name: 'Alice' }, { id: 'u-2', name: 'Bob' }],
        proposals: [makeProposal('p-1', 'READY_FOR_CHECKOUT', { mode: 'sandbox', isSimulated: true })],
        loading: false,
        error: '',
        onRetry: () => {},
        onOpenInvite: () => {},
        onJumpToProposals: () => {},
        onBrowseDiscover: () => {},
      }),
    );
    expect(populatedHtml).toContain('Ready to purchase');
    expect(populatedHtml).not.toContain('Invite member');
    expect(populatedHtml).not.toContain('Payment reports to review');
  });

  it('renders People requests, selected person, and omits private/unsupported data', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(PeopleContextSidebar, {
        friends: [],
        incomingRequests: [],
        groupInvites: [],
        outgoingGroupInvites: [],
        selectedPerson: null,
        mutualGroups: [],
        loading: false,
        error: '',
        busy: false,
        onRetry: () => {},
        onAcceptFriend: () => {},
        onDeclineFriend: () => {},
        onRemoveFriend: () => {},
        onRespondGroupInvite: () => {},
        onClearPerson: () => {},
      }),
    );
    expect(emptyHtml).toContain('No pending friend requests or group invitations.');
    expect(emptyHtml).toContain('Pending outgoing friend requests aren&#x27;t listed here for privacy.');

    const activeHtml = renderToStaticMarkup(
      createElement(PeopleContextSidebar, {
        friends: [{ id: 'f-1', userId: 'u-bob', name: 'Bob' }],
        incomingRequests: [{ id: 'r-1', userId: 'u-carol', name: 'Carol', createdAt: '2026-12-01T00:00:00.000Z' }],
        groupInvites: [{ id: 'gi-1', groupId: 'g-9', groupName: 'Study Room', inviterName: 'Dana', expiresAt: '2026-12-30T00:00:00.000Z' }],
        outgoingGroupInvites: [{ id: 'ogi-1', groupName: 'Kitchen Crew', inviteeName: 'Eve', expiresAt: '2026-12-30T00:00:00.000Z' }],
        selectedPerson: { kind: 'friend', id: 'f-1', userId: 'u-bob', name: 'Bob' },
        mutualGroups: [{ id: 'g-1', name: 'Kitchen Crew' }],
        loading: false,
        error: '',
        busy: false,
        onRetry: () => {},
        onAcceptFriend: () => {},
        onDeclineFriend: () => {},
        onRemoveFriend: () => {},
        onRespondGroupInvite: () => {},
        onClearPerson: () => {},
      }),
    );
    expect(activeHtml).toContain('Person details');
    expect(activeHtml).toContain('Connected friend');
    expect(activeHtml).toContain('Shared active group');
    expect(activeHtml).toContain('Kitchen Crew');
    expect(activeHtml).toContain('Accept Carol');
    expect(activeHtml).toContain('Accept Study Room');
    expect(activeHtml).toContain('Sent group invites');
    expect(activeHtml).toContain('Eve');
    expect(activeHtml).not.toContain('@');
    expect(activeHtml).not.toContain('Synthetic catalog');
  });
});
