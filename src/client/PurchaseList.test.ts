import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  PurchaseList,
  isSandboxStatus,
  moveItem,
  proposalStatusTone,
  settlementBadgeTone,
  type PurchaseListItem,
} from './PurchaseList.js';
import { resolveLocalOfferImagePath } from '../shared/discovery.js';

const makeProposal = (id: string, status: string, overrides: Partial<PurchaseListItem> = {}): PurchaseListItem => ({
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
});

describe('PurchaseList rendering', () => {
  it('renders an empty-group prompt when there are no proposals', () => {
    const html = renderToStaticMarkup(
      createElement(PurchaseList, { proposals: [], busy: false, onOpen: () => {} }),
    );
    expect(html).toContain('No proposals yet.');
    expect(html).not.toContain('data-dashboard-section=');
  });

  it('renders a Pinned area for pinned items without duplicating the lifecycle card', () => {
    const proposals = [
      makeProposal('p-pinned', 'NEGOTIATING', { approvedCount: 0, participantCount: 2 }),
      makeProposal('p-plain', 'DRAFT'),
    ];
    const pins = { personal: new Set(['p-pinned']), group: new Set<string>(), personalOrder: ['p-pinned'], groupOrder: [] as string[] };
    const html = renderToStaticMarkup(
      createElement(PurchaseList, { proposals, busy: false, onOpen: () => {}, pins, onTogglePin: () => {} }),
    );
    // The pinned area exists and references the pinned item in the personal ("Your pins") list.
    expect(html).toContain('aria-label="Pinned items"');
    expect(html).toContain('aria-label="Your pins"');
    expect(html).toContain('Unpin');
    // The lifecycle card for the pinned item still appears exactly once in its section (no duplicate card).
    const cardMatches = html.match(/data-proposal-id="p-pinned"/g) ?? [];
    expect(cardMatches).toHaveLength(1);
    // The per-card pin control reflects pressed state for the pinned item and unpressed for the plain one.
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
  });

  it('omits the Pinned area when no pins are provided', () => {
    const html = renderToStaticMarkup(
      createElement(PurchaseList, { proposals: [makeProposal('d', 'DRAFT')], busy: false, onOpen: () => {} }),
    );
    expect(html).not.toContain('aria-label="Pinned items"');
  });

  it('renders separate personal and group pin lists with reorder controls in saved order', () => {
    const proposals = [
      makeProposal('g1', 'DRAFT'),
      makeProposal('g2', 'NEGOTIATING', { approvedCount: 0, participantCount: 2 }),
      makeProposal('mine', 'APPROVED', { isBuyer: false }),
    ];
    const pins = {
      personal: new Set(['mine']),
      group: new Set(['g1', 'g2']),
      personalOrder: ['mine'],
      groupOrder: ['g2', 'g1'],
    };
    const html = renderToStaticMarkup(
      createElement(PurchaseList, {
        proposals, busy: false, onOpen: () => {}, pins, isGroupOwner: true,
        onTogglePin: () => {}, onReorderPins: () => {},
      }),
    );
    expect(html).toContain('aria-label="Your pins"');
    expect(html).toContain('aria-label="Group pins"');
    // The owner sees reorder controls on the multi-item group list, in the saved order (g2 before g1).
    expect(html).toContain('aria-label="Move');
    expect(html.indexOf('g2')).toBeLessThan(html.indexOf('g1'));
    // Group unpin control uses the "for everyone" label; personal uses "from your dashboard".
    expect(html).toContain('for everyone');
    expect(html).toContain('from your dashboard');
  });

  it('hides group reorder and group-unpin controls from non-owners', () => {
    const proposals = [makeProposal('g1', 'DRAFT'), makeProposal('g2', 'DRAFT')];
    const pins = { personal: new Set<string>(), group: new Set(['g1', 'g2']), personalOrder: [] as string[], groupOrder: ['g1', 'g2'] };
    const html = renderToStaticMarkup(
      createElement(PurchaseList, {
        proposals, busy: false, onOpen: () => {}, pins, isGroupOwner: false,
        onTogglePin: () => {}, onReorderPins: () => {},
      }),
    );
    // Members still see the group list, but it is read-only: no reorder move buttons, no unpin-for-everyone.
    expect(html).toContain('aria-label="Group pins"');
    expect(html).not.toContain('Move ');
    expect(html).not.toContain('for everyone');
  });

  it('groups items into non-overlapping sections and omits empty sections', () => {
    const proposals = [
      makeProposal('draft-1', 'DRAFT'),
      makeProposal('neg-1', 'NEGOTIATING', { approvedCount: 1, participantCount: 3 }),
      makeProposal('appr-1', 'APPROVED', { isBuyer: false }),
      makeProposal('ready-1', 'READY_FOR_CHECKOUT', { mode: 'sandbox', isSimulated: true }),
      makeProposal('pilot-1', 'EXTERNAL_SETTLEMENT_REPORTED', {
        mode: 'pilot',
        isBuyer: true,
        externalReportedCents: 2500,
        nonBuyerRequiredCents: 5000,
      }),
      makeProposal('settled-1', 'SETTLED', { mode: 'sandbox', isSimulated: true, sandboxSettledCents: 5000 }),
      makeProposal('cancel-1', 'CANCELLED'),
    ];

    const html = renderToStaticMarkup(
      createElement(PurchaseList, { proposals, busy: false, onOpen: () => {} }),
    );

    expect(html).toContain('data-dashboard-section="needs_attention"');
    expect(html).toContain('data-dashboard-section="ready_to_purchase"');
    expect(html).toContain('data-dashboard-section="purchased_unsettled"');
    expect(html).toContain('data-dashboard-section="completed"');
    expect(html).toContain('data-dashboard-section="cancelled"');
    expect(html).not.toContain('data-dashboard-section="in_progress"');

    // Distinct context and settlement labels appear alongside lifecycle badges.
    expect(html).toContain('Approved (not funded)');
    expect(html).toContain('Ready to purchase');
    expect(html).toContain('Self-reported (unverified)');
    expect(html).toContain('Simulated settled');
    expect(html).toContain('Simulation');
    expect(html).toContain('1/3 approved');
    expect(html).toContain('Unreported');
    expect(html).toContain('$25.00');

    // Filter pills and sort select render with accessible labels.
    expect(html).toContain('aria-label="Filter purchases"');
    expect(html).toContain('data-filter-id="awaiting_payment"');
    expect(html).toContain('dashboard-sort-select');

    // Each card renders exactly once across sections.
    for (const p of proposals) {
      const matches = html.match(new RegExp(`data-proposal-id="${p.id}"`, 'g')) ?? [];
      expect(matches, p.id).toHaveLength(1);
    }
  });

  it('keeps metadata badges outside the card open button for clean accessible names', () => {
    const html = renderToStaticMarkup(
      createElement(PurchaseList, {
        proposals: [makeProposal('p1', 'EXTERNAL_SETTLEMENT_REPORTED', { mode: 'pilot', isBuyer: true })],
        busy: false,
        onOpen: () => {},
      }),
    );
    expect(html).toMatch(/<button[^>]*class="proposal-card-open"[^>]*aria-labelledby="[^"]+"[^>]*data-proposal-id="p1"[^>]*><\/button>/);
  });

  it('renders Total pending when totalCents is null and hides Your share when null', () => {
    const html = renderToStaticMarkup(
      createElement(PurchaseList, {
        proposals: [makeProposal('p1', 'DRAFT', { totalCents: null, yourShareCents: null })],
        busy: false,
        onOpen: () => {},
      }),
    );
    expect(html).toContain('Total pending');
    expect(html).not.toContain('Your share');
  });
});

describe('isSandboxStatus', () => {
  it('returns true only for simulated sandbox funding/refund statuses', () => {
    for (const status of ['AWAITING_FUNDING', 'READY_FOR_CHECKOUT', 'REFUND_PENDING', 'REFUNDED']) {
      expect(isSandboxStatus(status), status).toBe(true);
    }
    for (const status of [
      'DRAFT',
      'NEGOTIATING',
      'APPROVED',
      'PURCHASE_RECORDED',
      'CHECKOUT_OPENED',
      'PURCHASE_REPORTED',
      'CANCELLED',
      'EXPIRED',
      'SETTLED',
      'EXTERNAL_SETTLEMENT_REPORTED',
    ]) {
      expect(isSandboxStatus(status), status).toBe(false);
    }
  });
});

describe('proposalStatusTone and settlementBadgeTone', () => {
  it('returns expected pill CSS classes for each status group', () => {
    expect(proposalStatusTone('DRAFT')).toBe('pill pill-draft');
    expect(proposalStatusTone('NEGOTIATING')).toBe('pill pill-negotiating');
    expect(proposalStatusTone('APPROVED')).toBe('pill pill-approved');
    expect(proposalStatusTone('AWAITING_FUNDING')).toBe('pill pill-funding');
    expect(proposalStatusTone('PURCHASE_RECORDED')).toBe('pill pill-funding');
    expect(proposalStatusTone('CHECKOUT_OPENED')).toBe('pill pill-funding');
    expect(proposalStatusTone('PURCHASE_REPORTED')).toBe('pill pill-funding');
    expect(proposalStatusTone('READY_FOR_CHECKOUT')).toBe('pill pill-ready');
    expect(proposalStatusTone('REFUND_PENDING')).toBe('pill pill-refund-pending');
    expect(proposalStatusTone('CANCELLED')).toBe('pill pill-danger');
    expect(proposalStatusTone('EXPIRED')).toBe('pill pill-danger');
    expect(proposalStatusTone('REFUNDED')).toBe('pill pill-danger');
    expect(proposalStatusTone('SETTLED')).toBe('pill pill-closed');
    expect(proposalStatusTone('EXTERNAL_SETTLEMENT_REPORTED')).toBe('pill pill-closed');
    expect(proposalStatusTone('UNRECOGNIZED')).toBe('pill');
  });

  it('returns distinct badge classes for settlement statuses', () => {
    expect(settlementBadgeTone('unpaid')).toBe('settlement-badge settlement-unpaid');
    expect(settlementBadgeTone('self_reported_unverified')).toBe('settlement-badge settlement-unverified');
    expect(settlementBadgeTone('simulated_settled')).toBe('settlement-badge settlement-simulated');
  });
});

describe('resolveLocalOfferImagePath', () => {
  it('resolves safe local product images only for valid synthetic catalog offer IDs', () => {
    expect(resolveLocalOfferImagePath('synth-electronics-001-northstar')).toBe('/catalog/synthetic/products/synth-electronics-001.svg');
    expect(resolveLocalOfferImagePath('synth-outdoor-equipment-050-common')).toBe('/catalog/synthetic/products/synth-outdoor-equipment-050.svg');
    expect(resolveLocalOfferImagePath(null)).toBeNull();
    expect(resolveLocalOfferImagePath(undefined)).toBeNull();
    expect(resolveLocalOfferImagePath('https://evil.example/track.png')).toBeNull();
    expect(resolveLocalOfferImagePath('synth-electronics-001-../secret')).toBeNull();
    expect(resolveLocalOfferImagePath('manual-offer-123')).toBeNull();
  });
});

describe('moveItem', () => {
  it('moves an item forward and backward, clamping out-of-range targets', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    // A target past the end clamps to the last index rather than dropping the item.
    expect(moveItem(['a', 'b', 'c'], 0, 9)).toEqual(['b', 'c', 'a']);
    // A target before the start clamps to 0.
    expect(moveItem(['a', 'b', 'c'], 2, -5)).toEqual(['c', 'a', 'b']);
    // An out-of-range source is a no-op copy.
    expect(moveItem(['a', 'b'], 5, 0)).toEqual(['a', 'b']);
  });
});
