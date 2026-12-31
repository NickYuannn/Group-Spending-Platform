import { describe, expect, it } from 'vitest';
import type {
  RecurringInstanceView,
  RecurringTemplateView,
  RecurringTerms,
} from './recurring.js';
import {
  countByState,
  nextOccurrence,
  outstandingForViewer,
  partitionInstances,
  summarizeTemplates,
  viewerShareEstimate,
} from './recurringSummary.js';

const participants = ['u:alex', 'u:blair', 'g:casey'];

function terms(overrides: Partial<RecurringTerms> = {}): Omit<RecurringTerms, 'payoutMethodId'> {
  return {
    title: 'Monthly rent',
    timeZone: 'America/New_York',
    dayOfMonth: 1,
    startsOn: '2027-01-01',
    endsOn: null,
    payerKey: 'u:alex',
    participantKeys: participants,
    amount: { kind: 'fixed', cents: 90_000 },
    allocation: { mode: 'equal' },
    ...overrides,
  };
}

function template(overrides: Partial<RecurringTemplateView> = {}): RecurringTemplateView {
  return {
    id: 'tpl-1',
    version: 1,
    state: 'active',
    needsRevision: false,
    canManage: false,
    canDecide: false,
    canSetPayout: false,
    terms: terms(),
    payoutMethod: null,
    participants: [
      { key: 'u:alex', name: 'Alex', decision: 'accept', maximumShareCents: 30_000 },
      { key: 'u:blair', name: 'Blair', decision: 'accept', maximumShareCents: 30_000 },
      { key: 'g:casey', name: 'Casey', decision: 'accept', maximumShareCents: 30_000 },
    ],
    ...overrides,
  };
}

function instance(overrides: Partial<RecurringInstanceView> = {}): RecurringInstanceView {
  return {
    id: 'inst-1',
    templateId: 'tpl-1',
    templateVersion: 1,
    billingPeriod: '2027-01',
    scheduledDate: '2027-01-01',
    status: 'NEEDS_APPROVAL',
    title: 'Monthly rent',
    amountKind: 'fixed',
    fixedCents: 90_000,
    capCents: null,
    payerKey: 'u:alex',
    payerName: 'Alex',
    recordedTotalCents: 90_000,
    billReference: null,
    alreadyPaid: false,
    expenseId: null,
    hasAttachment: false,
    canRecordAmount: false,
    canApprove: false,
    canReviewMissed: false,
    shares: null,
    approvals: [],
    payoutMethod: null,
    obligations: [],
    ...overrides,
  };
}

describe('viewerShareEstimate', () => {
  it('returns a known exact share for a fixed template the viewer joins', () => {
    expect(viewerShareEstimate(template(), 'blair')).toEqual({ kind: 'known', cents: 30_000 });
  });

  it('returns an estimate for a capped variable template', () => {
    const capped = template({ terms: terms({ amount: { kind: 'variable', capCents: 90_000 }, allocation: { mode: 'equal' } }) });
    expect(viewerShareEstimate(capped, 'blair')).toEqual({ kind: 'estimate', cents: 30_000 });
  });

  it('returns unknown for an uncapped variable template', () => {
    const uncapped = template({ terms: terms({ amount: { kind: 'variable', capCents: null }, allocation: { mode: 'equal' } }) });
    expect(viewerShareEstimate(uncapped, 'blair')).toEqual({ kind: 'unknown' });
  });

  it('returns null when the viewer is not a participant', () => {
    expect(viewerShareEstimate(template(), 'dana')).toBeNull();
  });
});

describe('nextOccurrence', () => {
  it('returns the earliest not-yet-locked scheduled date', () => {
    const instances = [
      instance({ id: 'a', status: 'LOCKED', scheduledDate: '2027-01-01' }),
      instance({ id: 'b', status: 'NEEDS_AMOUNT', scheduledDate: '2027-03-01' }),
      instance({ id: 'c', status: 'NEEDS_APPROVAL', scheduledDate: '2027-02-01' }),
    ];
    expect(nextOccurrence('tpl-1', instances)).toBe('2027-02-01');
  });

  it('ignores locked, skipped, and declined periods and other templates', () => {
    const instances = [
      instance({ id: 'a', status: 'SKIPPED', scheduledDate: '2027-02-01' }),
      instance({ id: 'b', status: 'DECLINED', scheduledDate: '2027-03-01' }),
      instance({ id: 'c', templateId: 'other', status: 'NEEDS_APPROVAL', scheduledDate: '2027-01-01' }),
    ];
    expect(nextOccurrence('tpl-1', instances)).toBeNull();
  });
});

describe('summarizeTemplates', () => {
  it('orders by state bucket then title and carries next occurrence and viewer share', () => {
    const templates = [
      template({ id: 'ended-1', state: 'ended', terms: terms({ title: 'Old streaming' }) }),
      template({ id: 'active-z', state: 'active', terms: terms({ title: 'Zoo pass' }) }),
      template({ id: 'active-a', state: 'active', terms: terms({ title: 'Apartment rent' }) }),
      template({ id: 'pending-1', state: 'pending', terms: terms({ title: 'Water' }) }),
    ];
    const instances = [instance({ templateId: 'active-a', status: 'NEEDS_APPROVAL', scheduledDate: '2027-01-01' })];
    const summary = summarizeTemplates(templates, instances, 'blair');
    expect(summary.map(entry => entry.template.id)).toEqual(['active-a', 'active-z', 'pending-1', 'ended-1']);
    expect(summary[0].nextOccurrence).toBe('2027-01-01');
    expect(summary[0].viewerShare).toEqual({ kind: 'known', cents: 30_000 });
    expect(summary[0].payerName).toBe('Alex');
  });
});

describe('countByState', () => {
  it('counts templates in each bucket', () => {
    const counts = countByState([
      template({ id: '1', state: 'active' }),
      template({ id: '2', state: 'active' }),
      template({ id: '3', state: 'paused' }),
      template({ id: '4', state: 'ended' }),
    ]);
    expect(counts).toEqual({ active: 2, pending: 0, paused: 1, ended: 1 });
  });
});

describe('partitionInstances', () => {
  it('separates upcoming from prior with no bill in both lists', () => {
    const instances = [
      instance({ id: 'locked', status: 'LOCKED', scheduledDate: '2027-01-01' }),
      instance({ id: 'needs', status: 'NEEDS_AMOUNT', scheduledDate: '2027-03-01' }),
      instance({ id: 'approval', status: 'NEEDS_APPROVAL', scheduledDate: '2027-02-01' }),
      instance({ id: 'skipped', status: 'SKIPPED', scheduledDate: '2026-12-01' }),
    ];
    const { upcoming, prior } = partitionInstances(instances);
    expect(upcoming.map(entry => entry.id)).toEqual(['approval', 'needs']);
    expect(prior.map(entry => entry.id)).toEqual(['locked', 'skipped']);
    const ids = new Set([...upcoming, ...prior].map(entry => entry.id));
    expect(ids.size).toBe(4);
  });
});

describe('outstandingForViewer', () => {
  const locked = (obligations: RecurringInstanceView['obligations'], id: string) =>
    instance({ id, status: 'LOCKED', obligations });

  it('sums confirmed outstanding the viewer owes and is owed, excluding pending reports', () => {
    const instances = [
      locked([
        {
          userId: 'blair', userName: 'Blair', recipientUserId: 'alex',
          owedCents: 30_000, confirmedCents: 0, refundedCents: 0, netConfirmedCents: 0,
          outstandingCents: 30_000, overpaidCents: 0, pendingReportCents: 10_000,
          status: 'UNPAID', events: [],
        },
      ], 'jan'),
      locked([
        {
          userId: 'casey', userName: 'Casey', recipientUserId: 'blair',
          owedCents: 15_000, confirmedCents: 0, refundedCents: 0, netConfirmedCents: 0,
          outstandingCents: 15_000, overpaidCents: 0, pendingReportCents: 0,
          status: 'UNPAID', events: [],
        },
      ], 'feb'),
    ];
    const summary = outstandingForViewer(instances, 'blair');
    expect(summary.viewerOwesCents).toBe(20_000);
    expect(summary.owedToViewerCents).toBe(15_000);
    expect(summary.openBillCount).toBe(2);
  });

  it('ignores obligations on bills that are not locked', () => {
    const instances = [
      instance({
        id: 'approval', status: 'NEEDS_APPROVAL', obligations: [
          {
            userId: 'blair', userName: 'Blair', recipientUserId: 'alex',
            owedCents: 30_000, confirmedCents: 0, refundedCents: 0, netConfirmedCents: 0,
            outstandingCents: 30_000, overpaidCents: 0, pendingReportCents: 0,
            status: 'UNPAID', events: [],
          },
        ],
      }),
    ];
    expect(outstandingForViewer(instances, 'blair')).toEqual({
      viewerOwesCents: 0, owedToViewerCents: 0, openBillCount: 0,
    });
  });
});
