import { describe, expect, it } from 'vitest';
import { recurringLocalDate, recurringMaximumShares, recurringTermsSchema, type RecurringTerms } from './recurring.js';

const participants = ['u:alex', 'u:blair', 'g:casey'];
const fixed: RecurringTerms = {
  title: 'Monthly rent',
  timeZone: 'America/New_York',
  dayOfMonth: 1,
  startsOn: '2027-01-01',
  endsOn: null,
  payerKey: 'u:alex',
  participantKeys: participants,
  amount: { kind: 'fixed', cents: 100_001 },
  allocation: { mode: 'custom', shares: [
    { userId: 'u:alex', amountCents: 40_001 },
    { userId: 'u:blair', amountCents: 35_000 },
    { userId: 'g:casey', amountCents: 25_000 },
  ] },
  payoutMethodId: null,
};

describe('recurring expense agreements', () => {
  it('retains exact custom shares and rejects a one-cent mismatch', () => {
    const shares = recurringMaximumShares(recurringTermsSchema.parse(fixed));
    expect(shares?.map(share => share.amountCents)).toEqual([25_000, 40_001, 35_000]);
    expect(recurringTermsSchema.safeParse({ ...fixed, amount: { kind: 'fixed', cents: 100_000 } }).success).toBe(false);
  });

  it('illustrates a variable cap deterministically and leaves uncapped shares unknown', () => {
    const capped = recurringTermsSchema.parse({
      ...fixed, amount: { kind: 'variable', capCents: 1_001 }, allocation: { mode: 'equal' },
    });
    expect(recurringMaximumShares(capped)).toEqual([
      { userId: 'g:casey', amountCents: 334 },
      { userId: 'u:alex', amountCents: 334 },
      { userId: 'u:blair', amountCents: 333 },
    ]);
    expect(recurringMaximumShares({ ...capped, amount: { kind: 'variable', capCents: null } })).toBeNull();
    expect(recurringTermsSchema.safeParse({ ...capped, allocation: fixed.allocation }).success).toBe(false);
  });

  it.each([
    { dayOfMonth: 29 },
    { dayOfMonth: 0 },
    { timeZone: 'America/Unknown' },
    { endsOn: '2026-12-31' },
    { payerKey: 'g:casey' },
    { participantKeys: ['u:alex', 'u:alex', 'g:casey'] },
    { amount: { kind: 'fixed', cents: 0 } },
    { amount: { kind: 'variable', capCents: 1.5 } },
  ])('rejects invalid recurring terms %j', override => {
    expect(recurringTermsSchema.safeParse({ ...fixed, ...override }).success).toBe(false);
  });

  it('uses the group day at UTC midnight and through daylight saving changes', () => {
    expect(recurringLocalDate(new Date('2027-03-14T04:59:59Z'), fixed.timeZone)).toBe('2027-03-13');
    expect(recurringLocalDate(new Date('2027-03-14T05:00:00Z'), fixed.timeZone)).toBe('2027-03-14');
    expect(recurringLocalDate(new Date('2027-03-15T04:00:00Z'), fixed.timeZone)).toBe('2027-03-15');
  });
});
