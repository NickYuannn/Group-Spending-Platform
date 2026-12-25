import { describe, expect, it } from 'vitest';
import {
  PURCHASE_TABS,
  countByTab,
  filterProposals,
  isSandboxStatus,
  proposalStatusTone,
  purchaseCategory,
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
  ...overrides,
});

describe('PURCHASE_TABS', () => {
  it('defines all six ordered category tabs starting with All', () => {
    expect(PURCHASE_TABS).toEqual([
      { id: 'all', label: 'All' },
      { id: 'drafts', label: 'Drafts' },
      { id: 'negotiating', label: 'Negotiating' },
      { id: 'approved', label: 'Approved' },
      { id: 'funding', label: 'In progress' },
      { id: 'closed', label: 'History' },
    ]);
  });
});

describe('purchaseCategory', () => {
  it('maps core M2 statuses to their exact tabs', () => {
    expect(purchaseCategory('DRAFT')).toBe('drafts');
    expect(purchaseCategory('NEGOTIATING')).toBe('negotiating');
    expect(purchaseCategory('APPROVED')).toBe('approved');
  });

  it('maps sandbox funding and M5 in-progress checkout statuses to funding', () => {
    for (const status of [
      'AWAITING_FUNDING',
      'READY_FOR_CHECKOUT',
      'REFUND_PENDING',
      'PURCHASE_RECORDED',
      'CHECKOUT_OPENED',
      'PURCHASE_REPORTED',
    ]) {
      expect(purchaseCategory(status), status).toBe('funding');
    }
  });

  it('maps terminal and M5 reported settlement statuses to closed', () => {
    for (const status of [
      'CANCELLED',
      'EXPIRED',
      'REFUNDED',
      'SETTLED',
      'EXTERNAL_SETTLEMENT_REPORTED',
    ]) {
      expect(purchaseCategory(status), status).toBe('closed');
    }
  });

  it('falls back to drafts for unrecognized statuses', () => {
    expect(purchaseCategory('UNKNOWN_FUTURE_STATE')).toBe('drafts');
    expect(purchaseCategory('')).toBe('drafts');
  });
});

describe('filterProposals and countByTab', () => {
  it('handles an empty proposal list', () => {
    expect(countByTab([])).toEqual({
      all: 0,
      drafts: 0,
      negotiating: 0,
      approved: 0,
      funding: 0,
      closed: 0,
    });
    for (const tab of PURCHASE_TABS) {
      expect(filterProposals([], tab.id)).toEqual([]);
    }
  });

  it('counts and filters proposals across every tab including M4 and M5 states', () => {
    const proposals = [
      makeProposal('1', 'DRAFT'),
      makeProposal('2', 'NEGOTIATING'),
      makeProposal('3', 'APPROVED'),
      makeProposal('4', 'AWAITING_FUNDING'),
      makeProposal('5', 'READY_FOR_CHECKOUT'),
      makeProposal('6', 'CHECKOUT_OPENED'),
      makeProposal('7', 'PURCHASE_REPORTED'),
      makeProposal('8', 'REFUNDED'),
      makeProposal('9', 'SETTLED'),
      makeProposal('10', 'EXTERNAL_SETTLEMENT_REPORTED'),
      makeProposal('11', 'CANCELLED'),
    ];

    expect(countByTab(proposals)).toEqual({
      all: 11,
      drafts: 1,
      negotiating: 1,
      approved: 1,
      funding: 4,
      closed: 4,
    });

    expect(filterProposals(proposals, 'all')).toHaveLength(11);
    expect(filterProposals(proposals, 'drafts').map(p => p.id)).toEqual(['1']);
    expect(filterProposals(proposals, 'negotiating').map(p => p.id)).toEqual(['2']);
    expect(filterProposals(proposals, 'approved').map(p => p.id)).toEqual(['3']);
    expect(filterProposals(proposals, 'funding').map(p => p.id)).toEqual(['4', '5', '6', '7']);
    expect(filterProposals(proposals, 'closed').map(p => p.id)).toEqual(['8', '9', '10', '11']);
  });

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

describe('proposalStatusTone', () => {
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
});
