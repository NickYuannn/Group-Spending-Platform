import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REMINDER_AFTER_HOURS,
  acknowledgeEarlyPurchaseSchema,
  buildEventNotificationDedupeKey,
  buildReminderDedupeKey,
  deriveReadinessState,
  formatReadinessUsd,
  isReportReminderDue,
  updateNotificationPreferencesSchema,
  type ReadinessEventInput,
  type ReadinessParticipantInput,
} from './readiness.js';

const BASE_TIME_MS = Date.parse('2026-12-26T12:00:00.000Z');
const BASE_ISO = new Date(BASE_TIME_MS).toISOString();

const fourPersonParticipants: ReadinessParticipantInput[] = [
  { participantId: 'tp-buyer', userId: 'u-buyer', displayName: 'Buyer Sam', kind: 'registered', amountCents: 2500 },
  { participantId: 'tp-a', userId: 'u-a', displayName: 'Alex', kind: 'registered', amountCents: 2500 },
  { participantId: 'tp-b', userId: 'u-b', displayName: 'Blake', kind: 'registered', amountCents: 2500 },
  { participantId: 'tp-guest', userId: null, displayName: 'Guest Pat', kind: 'guest', amountCents: 2500 },
];

function makeEvent(overrides: Partial<ReadinessEventInput> & Pick<ReadinessEventInput, 'id' | 'seq' | 'payerParticipantId' | 'eventType' | 'direction' | 'amountCents'>): ReadinessEventInput {
  return {
    versionId: 'v1',
    recipientSnapshotId: 'snap-1',
    note: null,
    createdAt: BASE_ISO,
    ...overrides,
  };
}

describe('purchase readiness & reminders pure derivation (#101)', () => {
  it('excludes buyer own share and reaches isReadyToPurchase only when all non-buyer obligations are confirmed', () => {
    const events: ReadinessEventInput[] = [
      makeEvent({ id: 'e1', seq: 1, payerParticipantId: 'tp-a', eventType: 'confirmed', direction: 'credit', amountCents: 2500 }),
      makeEvent({ id: 'e2', seq: 2, payerParticipantId: 'tp-b', eventType: 'confirmed', direction: 'credit', amountCents: 2500 }),
      makeEvent({ id: 'e3', seq: 3, payerParticipantId: 'tp-guest', eventType: 'recipient_recorded', direction: 'credit', amountCents: 2500 }),
    ];

    const state = deriveReadinessState({
      status: 'APPROVED',
      mode: 'pilot',
      versionId: 'v1',
      totalCents: 10000,
      buyerId: 'u-buyer',
      participants: fourPersonParticipants,
      events,
      currentRecipientSnapshotId: 'snap-1',
      nowMs: BASE_TIME_MS,
    });

    expect(state.subjectType).toBe('proposal');
    expect(state.bankVerified).toBe(false);
    expect(state.sandboxIsolated).toBe(false);
    expect(state.notice.toLowerCase()).toContain('not bank-verified');
    expect(state.buyerShareCents).toBe(2500);
    expect(state.obligations).toHaveLength(3);
    expect(state.obligations.some(o => o.userId === 'u-buyer')).toBe(false);
    expect(state.totals.owedCents).toBe(7500);
    expect(state.totals.netConfirmedCents).toBe(7500);
    expect(state.totals.outstandingCents).toBe(0);
    expect(state.confirmedCount).toBe(3);
    expect(state.unpaidCount).toBe(0);
    expect(state.disputedCount).toBe(0);
    expect(state.partialCount).toBe(0);
    expect(state.reportedUnconfirmedCount).toBe(0);
    expect(state.isReadyToPurchase).toBe(true);
    expect(state.needsEarlyPurchaseAck).toBe(false);
  });

  it('requires early-purchase acknowledgement when a participant is unpaid even if unanimously approved', () => {
    const events: ReadinessEventInput[] = [
      makeEvent({ id: 'e1', seq: 1, payerParticipantId: 'tp-a', eventType: 'confirmed', direction: 'credit', amountCents: 2500 }),
      makeEvent({ id: 'e2', seq: 2, payerParticipantId: 'tp-b', eventType: 'confirmed', direction: 'credit', amountCents: 2500 }),
    ];

    const state = deriveReadinessState({
      status: 'APPROVED',
      mode: 'pilot',
      versionId: 'v1',
      totalCents: 10000,
      buyerId: 'u-buyer',
      participants: fourPersonParticipants,
      events,
      nowMs: BASE_TIME_MS,
    });

    expect(state.isReadyToPurchase).toBe(false);
    expect(state.needsEarlyPurchaseAck).toBe(true);
    expect(state.unpaidCount).toBe(1);
    expect(state.totals.outstandingCents).toBe(2500);
  });

  it('handles reported, disputed, partial, and overpaid obligations accurately', () => {
    const events: ReadinessEventInput[] = [
      makeEvent({ id: 'e1', seq: 1, payerParticipantId: 'tp-a', eventType: 'reported', direction: 'memo', amountCents: 2500 }),
      makeEvent({ id: 'e2', seq: 2, payerParticipantId: 'tp-b', eventType: 'confirmed', direction: 'credit', amountCents: 1200 }),
      makeEvent({ id: 'e3', seq: 3, payerParticipantId: 'tp-b', eventType: 'disputed', direction: 'memo', amountCents: 1300, note: 'Missing transfer' }),
      makeEvent({ id: 'e4', seq: 4, payerParticipantId: 'tp-guest', eventType: 'confirmed', direction: 'credit', amountCents: 3000 }),
    ];

    const state = deriveReadinessState({
      status: 'PURCHASE_REPORTED',
      mode: 'pilot',
      versionId: 'v1',
      totalCents: 10000,
      buyerId: 'u-buyer',
      participants: fourPersonParticipants,
      events,
      nowMs: BASE_TIME_MS,
    });

    expect(state.reportedUnconfirmedCount).toBe(1);
    expect(state.unreviewedReportCount).toBe(1);
    expect(state.disputedCount).toBe(1);
    expect(state.confirmedCount).toBe(1);
    expect(state.totals.overpaidCents).toBe(500);
    expect(state.totals.outstandingCents).toBe(3800);
    expect(state.isReadyToPurchase).toBe(false);
    expect(state.needsEarlyPurchaseAck).toBe(true);

    // Resolving Alex and Blake transitions to ready-to-purchase.
    const resolved = deriveReadinessState({
      status: 'EXTERNAL_SETTLEMENT_REPORTED',
      mode: 'pilot',
      versionId: 'v1',
      totalCents: 10000,
      buyerId: 'u-buyer',
      participants: fourPersonParticipants,
      events: [
        ...events,
        makeEvent({ id: 'e5', seq: 5, payerParticipantId: 'tp-a', eventType: 'confirmed', direction: 'credit', amountCents: 2500 }),
        makeEvent({ id: 'e6', seq: 6, payerParticipantId: 'tp-b', eventType: 'confirmed', direction: 'credit', amountCents: 1300 }),
      ],
      nowMs: BASE_TIME_MS,
    });
    expect(resolved.isReadyToPurchase).toBe(true);
    expect(resolved.needsEarlyPurchaseAck).toBe(false);
    expect(resolved.totals.overpaidCents).toBe(500);
    expect(resolved.totals.outstandingCents).toBe(0);
  });

  it('tracks partial confirmation and keeps readiness false', () => {
    const state = deriveReadinessState({
      status: 'APPROVED',
      mode: 'pilot',
      versionId: 'v1',
      totalCents: 10000,
      buyerId: 'u-buyer',
      participants: fourPersonParticipants,
      events: [
        makeEvent({ id: 'e1', seq: 1, payerParticipantId: 'tp-a', eventType: 'confirmed', direction: 'credit', amountCents: 1000 }),
        makeEvent({ id: 'e2', seq: 2, payerParticipantId: 'tp-b', eventType: 'confirmed', direction: 'credit', amountCents: 2500 }),
        makeEvent({ id: 'e3', seq: 3, payerParticipantId: 'tp-guest', eventType: 'confirmed', direction: 'credit', amountCents: 2500 }),
      ],
      nowMs: BASE_TIME_MS,
    });

    expect(state.partialCount).toBe(1);
    expect(state.confirmedCount).toBe(2);
    expect(state.totals.outstandingCents).toBe(1500);
    expect(state.isReadyToPurchase).toBe(false);
    expect(state.needsEarlyPurchaseAck).toBe(true);
  });

  it('strictly isolates sandbox proposals from pilot readiness and reminders', () => {
    const state = deriveReadinessState({
      status: 'PURCHASE_RECORDED',
      mode: 'sandbox',
      versionId: 'v1',
      totalCents: 10000,
      buyerId: 'u-buyer',
      participants: fourPersonParticipants,
      events: [
        makeEvent({ id: 'e1', seq: 1, payerParticipantId: 'tp-a', eventType: 'reported', direction: 'memo', amountCents: 2500, createdAt: '2026-01-01T00:00:00.000Z' }),
      ],
      nowMs: BASE_TIME_MS,
    });

    expect(state.sandboxIsolated).toBe(true);
    expect(state.bankVerified).toBe(false);
    expect(state.obligations).toEqual([]);
    expect(state.totals.owedCents).toBe(0);
    expect(state.totals.outstandingCents).toBe(0);
    expect(state.unreviewedReportCount).toBe(0);
    expect(state.reminderEligibleCount).toBe(0);
    expect(state.isReadyToPurchase).toBe(false);
    expect(state.needsEarlyPurchaseAck).toBe(false);
  });

  it('detects price, version, and recipient snapshot changes without erasing prior events', () => {
    const prior = [
      makeEvent({
        id: 'old-1',
        seq: 1,
        versionId: 'v1',
        recipientSnapshotId: 'snap-old',
        payerParticipantId: 'tp-a',
        eventType: 'reported',
        direction: 'memo',
        amountCents: 2500,
      }),
      makeEvent({
        id: 'old-2',
        seq: 2,
        versionId: 'v1',
        recipientSnapshotId: 'snap-old',
        payerParticipantId: 'tp-b',
        eventType: 'confirmed',
        direction: 'credit',
        amountCents: 2500,
      }),
    ];

    const state = deriveReadinessState({
      status: 'NEGOTIATING',
      mode: 'pilot',
      versionId: 'v2',
      totalCents: 12000,
      previousTotalCents: 10000,
      buyerId: 'u-buyer',
      participants: fourPersonParticipants.map(p => ({ ...p, amountCents: 3000 })),
      events: [],
      priorVersionEvents: prior,
      currentRecipientSnapshotId: 'snap-new',
      nowMs: BASE_TIME_MS,
    });

    expect(state.isReadyToPurchase).toBe(false);
    expect(state.priceOrDestinationChange.hasChange).toBe(true);
    expect(state.priceOrDestinationChange.priceChanged).toBe(true);
    expect(state.priceOrDestinationChange.versionChanged).toBe(true);
    expect(state.priceOrDestinationChange.destinationChanged).toBe(true);
    expect(state.priceOrDestinationChange.deltaCents).toBe(2000);
    expect(state.priceOrDestinationChange.priorReportedCents).toBe(2500);
    expect(state.priceOrDestinationChange.priorConfirmedCents).toBe(2500);
    expect(state.priceOrDestinationChange.requiresReapproval).toBe(true);
    expect(state.priceOrDestinationChange.requiresReconciliation).toBe(true);
    expect(state.priceOrDestinationChange.notice).toContain('Prior reported and confirmed events remain preserved');
  });

  it('enforces exact time-boundary reminder eligibility (23h59m vs 24h00m)', () => {
    const at23h59m = BASE_TIME_MS + (23 * 60 + 59) * 60_000;
    const at24h00m = BASE_TIME_MS + 24 * 60 * 60_000;

    expect(isReportReminderDue(BASE_ISO, at23h59m, DEFAULT_REMINDER_AFTER_HOURS)).toBe(false);
    expect(isReportReminderDue(BASE_ISO, at24h00m, DEFAULT_REMINDER_AFTER_HOURS)).toBe(true);

    const events = [
      makeEvent({ id: 'rep-1', seq: 1, payerParticipantId: 'tp-a', eventType: 'reported', direction: 'memo', amountCents: 2500, createdAt: BASE_ISO }),
    ];

    const before = deriveReadinessState({
      status: 'EXTERNAL_SETTLEMENT_REPORTED',
      mode: 'pilot',
      versionId: 'v1',
      totalCents: 10000,
      buyerId: 'u-buyer',
      participants: fourPersonParticipants,
      events,
      nowMs: at23h59m,
    });
    expect(before.reminderEligibleCount).toBe(0);
    expect(before.obligations.find(o => o.participantId === 'tp-a')?.isReminderEligible).toBe(false);

    const atBoundary = deriveReadinessState({
      status: 'EXTERNAL_SETTLEMENT_REPORTED',
      mode: 'pilot',
      versionId: 'v1',
      totalCents: 10000,
      buyerId: 'u-buyer',
      participants: fourPersonParticipants,
      events,
      nowMs: at24h00m,
    });
    expect(atBoundary.reminderEligibleCount).toBe(1);
    expect(atBoundary.obligations.find(o => o.participantId === 'tp-a')?.isReminderEligible).toBe(true);
    expect(atBoundary.obligations.find(o => o.participantId === 'tp-a')?.unreviewedReportEventId).toBe('rep-1');

    // Custom 2-hour preference boundary
    expect(isReportReminderDue(BASE_ISO, BASE_TIME_MS + 119 * 60_000, 2)).toBe(false);
    expect(isReportReminderDue(BASE_ISO, BASE_TIME_MS + 120 * 60_000, 2)).toBe(true);
  });

  it('builds stable deduplication keys, formats USD cents, and validates schemas', () => {
    expect(buildReminderDedupeKey('p1', 'v1', 'tp-a', 'e1')).toBe('reminder:p1:v1:tp-a:e1');
    expect(buildEventNotificationDedupeKey('e1', 'payment_reported', 'u-buyer')).toBe('event:e1:payment_reported:u-buyer');
    expect(formatReadinessUsd(2505)).toBe('$25.05');
    expect(formatReadinessUsd(0)).toBe('$0.00');
    expect(formatReadinessUsd(-150)).toBe('-$1.50');

    expect(acknowledgeEarlyPurchaseSchema.safeParse({
      expectedVersion: 1,
      idempotencyKey: 'ack-key-123456',
      reason: 'Ordering early while deal lasts',
    }).success).toBe(true);
    expect(acknowledgeEarlyPurchaseSchema.safeParse({
      expectedVersion: 1,
      idempotencyKey: 'ack-key-123456',
      reason: 'x'.repeat(301),
    }).success).toBe(false);

    expect(updateNotificationPreferencesSchema.safeParse({}).success).toBe(false);
    expect(updateNotificationPreferencesSchema.safeParse({ reminderAfterHours: 0 }).success).toBe(false);
    expect(updateNotificationPreferencesSchema.safeParse({ reminderAfterHours: 169 }).success).toBe(false);
    expect(updateNotificationPreferencesSchema.safeParse({ reminderAfterHours: 12.5 }).success).toBe(false);
    expect(updateNotificationPreferencesSchema.safeParse({ reminderEnabled: false, reminderAfterHours: 48 }).success).toBe(true);
  });
});
