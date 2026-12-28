import { describe, expect, it } from 'vitest';
import {
  analyticsEventInputSchema,
  analyticsEventNameSchema,
  analyticsEventRowSchema,
  analyticsModeSchema,
  computePilotFunnel,
  makeAnalyticsEventKey,
  type AnalyticsEventRow,
} from './analytics.js';

function makeRow(overrides: Partial<AnalyticsEventRow> & Pick<AnalyticsEventRow, 'eventName' | 'mode' | 'groupId'>): AnalyticsEventRow {
  const receiptEvent = overrides.eventName.startsWith('receipt_');
  const proposalId = overrides.proposalId !== undefined
    ? overrides.proposalId
    : overrides.eventName === 'group_activated' || receiptEvent ? null : 'prop-1';
  const receiptId = overrides.receiptId !== undefined ? overrides.receiptId : receiptEvent ? 'receipt-1' : null;
  const entityId = overrides.eventName === 'group_activated' ? overrides.groupId : receiptId ?? proposalId ?? overrides.groupId;
  return {
    id: 'evt-1',
    eventKey: overrides.eventKey ?? makeAnalyticsEventKey(overrides.eventName, overrides.mode, entityId),
    eventName: overrides.eventName,
    mode: overrides.mode,
    groupId: overrides.groupId,
    proposalId,
    receiptId,
    versionId: overrides.versionId ?? null,
    occurredAt: overrides.occurredAt ?? '2026-12-20T12:00:00.000Z',
  };
}

describe('analytics schemas and privacy invariants', () => {
  it('exposes the exact event names and modes', () => {
    expect(analyticsEventNameSchema.options).toEqual([
      'group_activated',
      'proposal_created',
      'proposal_approved',
      'checkout_opened',
      'purchase_reported',
      'sandbox_settled',
      'receipt_created',
      'receipt_claims_completed',
      'receipt_split_confirmed',
      'receipt_reimbursement_reported',
    ]);
    expect(analyticsModeSchema.options).toEqual(['none', 'sandbox', 'pilot']);
  });

  it('builds deterministic deduplication keys and rejects invalid identifiers', () => {
    const first = makeAnalyticsEventKey('proposal_approved', 'none', 'prop-123');
    const second = makeAnalyticsEventKey('proposal_approved', 'none', 'prop-123');
    expect(first).toBe('proposal_approved:none:prop-123');
    expect(second).toBe(first);
    expect(makeAnalyticsEventKey('purchase_reported', 'pilot', 'prop-123'))
      .not.toBe(makeAnalyticsEventKey('sandbox_settled', 'sandbox', 'prop-123'));

    expect(() => makeAnalyticsEventKey('group_activated', 'none', '')).toThrow();
    expect(() => makeAnalyticsEventKey('group_activated', 'none', 'user@example.com')).toThrow();
    expect(() => makeAnalyticsEventKey('group_activated', 'none', 'a:b')).toThrow();
  });

  it('accepts minimal non-PII analytics events', () => {
    const groupEvent = {
      eventKey: makeAnalyticsEventKey('group_activated', 'none', 'group-1'),
      eventName: 'group_activated',
      mode: 'none',
      groupId: 'group-1',
    };
    expect(analyticsEventInputSchema.safeParse(groupEvent).success).toBe(true);

    const pilotPurchase = {
      eventKey: makeAnalyticsEventKey('purchase_reported', 'pilot', 'prop-1'),
      eventName: 'purchase_reported',
      mode: 'pilot',
      groupId: 'group-1',
      proposalId: 'prop-1',
      versionId: 'ver-1',
      occurredAt: '2026-12-21T00:00:00.000Z',
    };
    expect(analyticsEventInputSchema.safeParse(pilotPurchase).success).toBe(true);
    expect(analyticsEventRowSchema.safeParse(pilotPurchase).success).toBe(true);

    const receiptCreated = {
      eventKey: makeAnalyticsEventKey('receipt_created', 'none', 'receipt-1'),
      eventName: 'receipt_created',
      mode: 'none',
      groupId: 'group-1',
      receiptId: 'receipt-1',
    };
    expect(analyticsEventInputSchema.safeParse(receiptCreated).success).toBe(true);
    expect(analyticsEventRowSchema.safeParse({ ...receiptCreated, proposalId: null, versionId: null, occurredAt: '2026-12-21T00:00:00.000Z' }).success).toBe(true);
    expect(analyticsEventInputSchema.safeParse({ ...receiptCreated, merchant: 'Cafe', receiptId: undefined }).success).toBe(false);
  });

  it.each([
    { field: 'email', value: 'alice@example.com' },
    { field: 'name', value: 'Alice Smith' },
    { field: 'ipAddress', value: '203.0.113.10' },
    { field: 'password', value: 'secret-password' },
    { field: 'receiptReference', value: 'ORDER-12345-HOME' },
    { field: 'cardNumber', value: '4111111111111111' },
    { field: 'bankAccount', value: '000123456789' },
  ])('strictly rejects PII or sensitive field $field on input and row schemas', ({ field, value }) => {
    const base = {
      eventKey: makeAnalyticsEventKey('proposal_created', 'none', 'prop-1'),
      eventName: 'proposal_created',
      mode: 'none',
      groupId: 'group-1',
      proposalId: 'prop-1',
      versionId: 'ver-1',
      occurredAt: '2026-12-21T00:00:00.000Z',
    };
    expect(analyticsEventInputSchema.safeParse({ ...base, [field]: value }).success).toBe(false);
    expect(analyticsEventRowSchema.safeParse({ ...base, [field]: value }).success).toBe(false);
  });

  it('rejects mode mismatches and missing proposalId on proposal events', () => {
    expect(analyticsEventInputSchema.safeParse({
      eventKey: makeAnalyticsEventKey('sandbox_settled', 'pilot', 'prop-1'),
      eventName: 'sandbox_settled',
      mode: 'pilot',
      groupId: 'group-1',
      proposalId: 'prop-1',
    }).success).toBe(false);

    expect(analyticsEventInputSchema.safeParse({
      eventKey: makeAnalyticsEventKey('purchase_reported', 'sandbox', 'prop-1'),
      eventName: 'purchase_reported',
      mode: 'sandbox',
      groupId: 'group-1',
      proposalId: 'prop-1',
    }).success).toBe(false);

    expect(analyticsEventInputSchema.safeParse({
      eventKey: makeAnalyticsEventKey('checkout_opened', 'none', 'prop-1'),
      eventName: 'checkout_opened',
      mode: 'none',
      groupId: 'group-1',
      proposalId: 'prop-1',
    }).success).toBe(false);

    expect(analyticsEventInputSchema.safeParse({
      eventKey: makeAnalyticsEventKey('proposal_created', 'none', 'prop-1'),
      eventName: 'proposal_created',
      mode: 'none',
      groupId: 'group-1',
      proposalId: null,
    }).success).toBe(false);
  });
});

describe('computePilotFunnel', () => {
  it('returns zero counts and null rates (never NaN or Infinity) for empty events', () => {
    const funnel = computePilotFunnel([], new Set());
    expect(funnel).toEqual({
      totalUniqueEvents: 0,
      duplicateEventsIgnored: 0,
      groupsActivated: 0,
      activatedGroupsWithProposal: 0,
      proposalsCreated: 0,
      proposalsSubmitted: 0,
      proposalsApproved: 0,
      pilotCheckoutOpened: 0,
      pilotPurchasesReported: 0,
      sandboxSettled: 0,
      sandboxCheckoutOpened: 0,
      receiptExpensesCreated: 0,
      receiptClaimsCompleted: 0,
      receiptSplitsConfirmed: 0,
      receiptReimbursementsReported: 0,
      groupsWithReceiptRepeatUse: 0,
      cohort: { startAt: null, endAt: null },
      metrics: {
        activatedGroupProposalRate: { numerator: 0, denominator: 0, rate: null },
        proposalApprovalRate: { numerator: 0, denominator: 0, rate: null },
        approvedToPilotCheckoutRate: { numerator: 0, denominator: 0, rate: null },
        approvedToPilotPurchaseRate: { numerator: 0, denominator: 0, rate: null },
        repeatWithin30DaysRate: { numerator: 0, denominator: 0, rate: null },
        receiptRepeatUseRate: { numerator: 0, denominator: 0, rate: null },
      },
    });
  });

  it('deduplicates repeated eventKey rows so duplicates never inflate counts or ratios', () => {
    const dupGroup = makeRow({ eventName: 'group_activated', mode: 'none', groupId: 'g1' });
    const dupCreated = makeRow({ eventName: 'proposal_created', mode: 'none', groupId: 'g1', proposalId: 'p1' });
    const dupApproved = makeRow({ eventName: 'proposal_approved', mode: 'none', groupId: 'g1', proposalId: 'p1' });
    const dupCheckout = makeRow({ eventName: 'checkout_opened', mode: 'pilot', groupId: 'g1', proposalId: 'p1' });
    const dupPurchase = makeRow({ eventName: 'purchase_reported', mode: 'pilot', groupId: 'g1', proposalId: 'p1' });
    const dupSandbox = makeRow({ eventName: 'sandbox_settled', mode: 'sandbox', groupId: 'g1', proposalId: 'p1' });

    const funnel = computePilotFunnel([
      dupGroup, dupGroup,
      dupCreated, dupCreated,
      dupApproved, dupApproved,
      dupCheckout, dupCheckout,
      dupPurchase, dupPurchase,
      dupSandbox, dupSandbox,
    ], new Set(['p1']));

    expect(funnel.totalUniqueEvents).toBe(6);
    expect(funnel.duplicateEventsIgnored).toBe(6);
    expect(funnel.groupsActivated).toBe(1);
    expect(funnel.activatedGroupsWithProposal).toBe(1);
    expect(funnel.proposalsCreated).toBe(1);
    expect(funnel.proposalsApproved).toBe(1);
    expect(funnel.pilotCheckoutOpened).toBe(1);
    expect(funnel.pilotPurchasesReported).toBe(1);
    expect(funnel.sandboxSettled).toBe(1);
    expect(funnel.metrics.activatedGroupProposalRate).toEqual({ numerator: 1, denominator: 1, rate: 1 });
    expect(funnel.metrics.proposalApprovalRate).toEqual({ numerator: 1, denominator: 1, rate: 1 });
    expect(funnel.metrics.approvedToPilotCheckoutRate).toEqual({ numerator: 1, denominator: 1, rate: 1 });
    expect(funnel.metrics.approvedToPilotPurchaseRate).toEqual({ numerator: 1, denominator: 1, rate: 1 });
  });

  it('strictly separates sandbox settlements from pilot purchases and ignores non-pilot checkout/purchase rows', () => {
    const events: AnalyticsEventRow[] = [
      makeRow({ eventName: 'group_activated', mode: 'none', groupId: 'g1', occurredAt: '2026-12-10T00:00:00.000Z' }),
      makeRow({ eventName: 'proposal_created', mode: 'none', groupId: 'g1', proposalId: 'p1', occurredAt: '2026-12-11T00:00:00.000Z' }),
      makeRow({ eventName: 'proposal_approved', mode: 'none', groupId: 'g1', proposalId: 'p1', occurredAt: '2026-12-12T00:00:00.000Z' }),
      makeRow({ eventName: 'sandbox_settled', mode: 'sandbox', groupId: 'g1', proposalId: 'p1', occurredAt: '2026-12-13T00:00:00.000Z' }),
      // Defensive checks: even if malformed rows sneak past ingestion, computePilotFunnel never counts them as pilot
      makeRow({ eventName: 'checkout_opened', mode: 'sandbox', groupId: 'g1', proposalId: 'p1', eventKey: 'checkout_opened:sandbox:p1' }),
      makeRow({ eventName: 'purchase_reported', mode: 'sandbox', groupId: 'g1', proposalId: 'p1', eventKey: 'purchase_reported:sandbox:p1' }),
      makeRow({ eventName: 'purchase_reported', mode: 'none', groupId: 'g1', proposalId: 'p1', eventKey: 'purchase_reported:none:p1' }),
      makeRow({ eventName: 'sandbox_settled', mode: 'pilot', groupId: 'g1', proposalId: 'p1', eventKey: 'sandbox_settled:pilot:p1' }),
    ];

    const funnel = computePilotFunnel(events, new Set(['p1']));
    expect(funnel.sandboxSettled).toBe(1);
    expect(funnel.pilotCheckoutOpened).toBe(0);
    expect(funnel.pilotPurchasesReported).toBe(0);
    expect(funnel.metrics.approvedToPilotCheckoutRate).toEqual({ numerator: 0, denominator: 1, rate: 0 });
    expect(funnel.metrics.approvedToPilotPurchaseRate).toEqual({ numerator: 0, denominator: 1, rate: 0 });
  });

  it('computes explicit denominators, distinct group/proposal counts, and cohort bounds', () => {
    const events: AnalyticsEventRow[] = [
      // 3 activated groups: g1 and g2 create proposals; g3 does not
      makeRow({ eventName: 'group_activated', mode: 'none', groupId: 'g1', occurredAt: '2026-12-01T10:00:00.000Z' }),
      makeRow({ eventName: 'group_activated', mode: 'none', groupId: 'g2', occurredAt: '2026-12-02T10:00:00.000Z' }),
      makeRow({ eventName: 'group_activated', mode: 'none', groupId: 'g3', occurredAt: '2026-12-03T10:00:00.000Z' }),
      // Non-activated group creates a proposal — must NOT count in activatedGroupsWithProposal
      makeRow({ eventName: 'proposal_created', mode: 'none', groupId: 'g-unactivated', proposalId: 'p4', occurredAt: '2026-12-04T10:00:00.000Z' }),
      // 4 total proposals created (p1, p2, p3, p4); 2 approved (p1, p2); p1 re-approved on v2
      makeRow({ eventName: 'proposal_created', mode: 'none', groupId: 'g1', proposalId: 'p1', occurredAt: '2026-12-04T11:00:00.000Z' }),
      makeRow({ eventName: 'proposal_created', mode: 'none', groupId: 'g1', proposalId: 'p2', occurredAt: '2026-12-04T12:00:00.000Z' }),
      makeRow({ eventName: 'proposal_created', mode: 'none', groupId: 'g2', proposalId: 'p3', occurredAt: '2026-12-05T10:00:00.000Z' }),
      makeRow({ eventName: 'proposal_approved', mode: 'none', groupId: 'g1', proposalId: 'p1', versionId: 'v1', eventKey: 'proposal_approved:none:p1-v1', occurredAt: '2026-12-05T12:00:00.000Z' }),
      makeRow({ eventName: 'proposal_approved', mode: 'none', groupId: 'g1', proposalId: 'p1', versionId: 'v2', eventKey: 'proposal_approved:none:p1-v2', occurredAt: '2026-12-05T13:00:00.000Z' }),
      makeRow({ eventName: 'proposal_approved', mode: 'none', groupId: 'g1', proposalId: 'p2', occurredAt: '2026-12-06T10:00:00.000Z' }),
      // p1 opens pilot checkout and reports pilot purchase; p2 completes sandbox only
      makeRow({ eventName: 'checkout_opened', mode: 'pilot', groupId: 'g1', proposalId: 'p1', occurredAt: '2026-12-07T10:00:00.000Z' }),
      makeRow({ eventName: 'purchase_reported', mode: 'pilot', groupId: 'g1', proposalId: 'p1', occurredAt: '2026-12-08T10:00:00.000Z' }),
      makeRow({ eventName: 'sandbox_settled', mode: 'sandbox', groupId: 'g1', proposalId: 'p2', occurredAt: '2026-12-09T10:00:00.000Z' }),
    ];

    const funnel = computePilotFunnel(events, new Set(['p1', 'p2', 'p3']));
    expect(funnel.groupsActivated).toBe(3);
    expect(funnel.activatedGroupsWithProposal).toBe(2);
    expect(funnel.proposalsCreated).toBe(4);
    expect(funnel.proposalsApproved).toBe(2);
    expect(funnel.pilotCheckoutOpened).toBe(1);
    expect(funnel.pilotPurchasesReported).toBe(1);
    expect(funnel.sandboxSettled).toBe(1);
    expect(funnel.cohort).toEqual({
      startAt: '2026-12-01T10:00:00.000Z',
      endAt: '2026-12-09T10:00:00.000Z',
    });
    expect(funnel.metrics.activatedGroupProposalRate).toEqual({
      numerator: 2,
      denominator: 3,
      rate: 2 / 3,
    });
    expect(funnel.metrics.proposalApprovalRate).toEqual({
      numerator: 2,
      denominator: 3,
      rate: 2 / 3,
    });
    expect(funnel.metrics.approvedToPilotCheckoutRate).toEqual({
      numerator: 1,
      denominator: 2,
      rate: 0.5,
    });
    expect(funnel.metrics.approvedToPilotPurchaseRate).toEqual({
      numerator: 1,
      denominator: 2,
      rate: 0.5,
    });
  });

  it('returns null rate when proposalsCreated is 0 or proposalsApproved is 0 even if other events exist', () => {
    const funnel = computePilotFunnel([
      makeRow({ eventName: 'group_activated', mode: 'none', groupId: 'g1' }),
    ], new Set());
    expect(funnel.metrics.activatedGroupProposalRate).toEqual({ numerator: 0, denominator: 1, rate: 0 });
    expect(funnel.metrics.proposalApprovalRate).toEqual({ numerator: 0, denominator: 0, rate: null });
    expect(funnel.metrics.approvedToPilotCheckoutRate).toEqual({ numerator: 0, denominator: 0, rate: null });
    expect(funnel.metrics.approvedToPilotPurchaseRate).toEqual({ numerator: 0, denominator: 0, rate: null });
  });

  it('counts privacy-safe receipt lifecycle events and derives group repeat receipt use', () => {
    const events = [
      makeRow({ eventName: 'receipt_created', mode: 'none', groupId: 'g1', receiptId: 'r1', eventKey: 'receipt_created:none:r1' }),
      makeRow({ eventName: 'receipt_created', mode: 'none', groupId: 'g1', receiptId: 'r2', eventKey: 'receipt_created:none:r2' }),
      makeRow({ eventName: 'receipt_created', mode: 'none', groupId: 'g2', receiptId: 'r3', eventKey: 'receipt_created:none:r3' }),
      makeRow({ eventName: 'receipt_claims_completed', mode: 'none', groupId: 'g1', receiptId: 'r1', eventKey: 'receipt_claims_completed:none:r1:v2' }),
      makeRow({ eventName: 'receipt_split_confirmed', mode: 'none', groupId: 'g1', receiptId: 'r1', eventKey: 'receipt_split_confirmed:none:r1:v2' }),
      makeRow({ eventName: 'receipt_reimbursement_reported', mode: 'none', groupId: 'g1', receiptId: 'r1', eventKey: 'receipt_reimbursement_reported:none:r1:report-1' }),
      makeRow({ eventName: 'receipt_reimbursement_reported', mode: 'none', groupId: 'g1', receiptId: 'r1', eventKey: 'receipt_reimbursement_reported:none:r1:report-2' }),
    ];
    const funnel = computePilotFunnel(events, new Set());
    expect(funnel).toMatchObject({
      receiptExpensesCreated: 3,
      receiptClaimsCompleted: 1,
      receiptSplitsConfirmed: 1,
      receiptReimbursementsReported: 2,
      groupsWithReceiptRepeatUse: 1,
      metrics: { receiptRepeatUseRate: { numerator: 1, denominator: 2, rate: 0.5 } },
    });
  });
});
