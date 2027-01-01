import { describe, expect, it } from 'vitest';
import { allocate, allocateNegotiation, allocatePartial, MAX_CENTS, maxCounterofferCents, unallocatedCents } from './allocation.js';
import { createProposalSchema, editDraftProposalSchema, editProposalSchema, proposalDraftSchema, reviseProposalSchema } from './contracts.js';

describe('integer-cent allocation', () => {
  it('assigns remainders in ascending participant ID order regardless of input order', () => {
    expect(allocate(100, ['c', 'a', 'b'])).toEqual([
      { userId: 'a', amountCents: 34 }, { userId: 'b', amountCents: 33 }, { userId: 'c', amountCents: 33 },
    ]);
    expect(allocate(100, ['b', 'c', 'a'])).toEqual(allocate(100, ['a', 'b', 'c']));
    expect(allocate(1, ['𐀀', '\uE000']).map(s => s.amountCents)).toEqual([1, 0]);
  });
  it('handles zero, fewer cents than people, a single participant and the database limit', () => {
    expect(allocate(0, ['b', 'a']).map(s => s.amountCents)).toEqual([0, 0]);
    expect(allocate(2, ['d', 'c', 'b', 'a']).map(s => s.amountCents)).toEqual([1, 1, 0, 0]);
    expect(allocate(MAX_CENTS, ['a'])).toEqual([{ userId: 'a', amountCents: MAX_CENTS }]);
    for (const count of [1, 2, 3, 7, 100]) {
      const ids = Array.from({ length: count }, (_, i) => String(i));
      for (const total of [0, 1, 99, 10000, MAX_CENTS]) {
        const shares = allocate(total, ids);
        expect(shares.reduce((sum, share) => sum + share.amountCents, 0)).toBe(total);
        expect(Math.max(...shares.map(s => s.amountCents)) - Math.min(...shares.map(s => s.amountCents))).toBeLessThanOrEqual(1);
      }
    }
  });
  it('preserves explicit custom zero amounts and canonicalizes order', () => {
    expect(allocate(100, ['b', 'a'], { mode: 'custom', shares: [{ userId: 'b', amountCents: 100 }, { userId: 'a', amountCents: 0 }] }))
      .toEqual([{ userId: 'a', amountCents: 0 }, { userId: 'b', amountCents: 100 }]);
  });
  it.each([-1, 1.5, NaN, Infinity, MAX_CENTS + 1, Number.MAX_SAFE_INTEGER])('rejects invalid total %s', total => {
    expect(() => allocate(total, ['a'])).toThrow();
  });
  it.each([[], ['a', 'a'], [''], Array.from({ length: 101 }, (_, i) => String(i))].map(ids => ({ ids })))('rejects invalid participants $ids', ({ ids }) => {
    expect(() => allocate(100, ids)).toThrow();
  });
  it.each([
    [{ userId: 'a', amountCents: -1 }, { userId: 'b', amountCents: 101 }],
    [{ userId: 'a', amountCents: 0.5 }, { userId: 'b', amountCents: 99.5 }],
    [{ userId: 'a', amountCents: 50 }, { userId: 'b', amountCents: 49 }],
    [{ userId: 'a', amountCents: 50 }, { userId: 'a', amountCents: 50 }],
    [{ userId: 'a', amountCents: 50 }, { userId: 'c', amountCents: 50 }],
    [{ userId: 'a', amountCents: 100 }],
    [{ userId: 'a', amountCents: MAX_CENTS }, { userId: 'b', amountCents: MAX_CENTS }],
  ].map(shares => ({ shares })))('rejects invalid custom shares $shares', ({ shares }) => {
    expect(() => allocate(100, ['a', 'b'], { mode: 'custom', shares })).toThrow();
  });
});

it('allows under- and over-allocated custom suggestions on proposal contracts while rejecting invalid terms', () => {
  const draft = { item: 'Item', budgetCents: 100, requirements: '', productUrl: 'https://merchant.example/item', totalCents: 100, participantIds: ['a'] };
  for (const schema of [proposalDraftSchema, editProposalSchema, reviseProposalSchema]) {
    const input = {
      ...draft,
      ...(schema === editProposalSchema || schema === reviseProposalSchema ? { expectedVersion: 1 } : {}),
      ...(schema === reviseProposalSchema ? { buyerId: 'a' } : {}),
    };
    if (schema !== reviseProposalSchema) {
      expect(schema.safeParse(input).success).toBe(true);
      expect(schema.safeParse({ ...input, totalCents: null, allocation: { mode: 'equal' } }).success).toBe(false);
    }
    expect(schema.safeParse({ ...input, allocation: { mode: 'custom', shares: [{ userId: 'a', amountCents: 99 }] } }).success).toBe(true);
    expect(schema.safeParse({ ...input, allocation: { mode: 'custom', shares: [{ userId: 'a', amountCents: 110 }] } }).success).toBe(true);
    expect(schema.safeParse({ ...input, allocation: { mode: 'custom', shares: [{ userId: 'a', amountCents: -1 }] } }).success).toBe(false);
    expect(schema.safeParse({ ...input, allocation: { mode: 'custom', shares: [{ userId: 'b', amountCents: 100 }] } }).success).toBe(false);
    expect(schema.safeParse({ ...input, allocation: { mode: 'custom', shares: [{ userId: 'a', amountCents: MAX_CENTS + 1 }] } }).success).toBe(false);
  }
});

describe('partial negotiation allocation', () => {
  it('allows custom shares summing below totalCents and rejects over-allocation', () => {
    const partial = allocatePartial(10000, ['b', 'a'], {
      mode: 'custom',
      shares: [{ userId: 'b', amountCents: 1500 }, { userId: 'a', amountCents: 5000 }],
    });
    expect(partial.unallocatedCents).toBe(3500);
    expect(partial.shares).toEqual([{ userId: 'a', amountCents: 5000 }, { userId: 'b', amountCents: 1500 }]);
    expect(unallocatedCents(10000, partial.shares)).toBe(3500);
    expect(() => allocatePartial(10000, ['a', 'b'], {
      mode: 'custom',
      shares: [{ userId: 'a', amountCents: 6000 }, { userId: 'b', amountCents: 5000 }],
    })).toThrow();
    expect(() => allocatePartial(10000, ['a', 'b'], {
      mode: 'custom',
      shares: [{ userId: 'a', amountCents: 5000 }],
    })).toThrow();
  });

  it('allows both under- and over-allocation in allocateNegotiation with safe bounds', () => {
    const under = allocateNegotiation(20000, ['b', 'a'], {
      mode: 'custom',
      shares: [{ userId: 'a', amountCents: 10000 }, { userId: 'b', amountCents: 8000 }],
    });
    expect(under).toEqual({
      shares: [{ userId: 'a', amountCents: 10000 }, { userId: 'b', amountCents: 8000 }],
      unallocatedCents: 2000,
    });
    const over = allocateNegotiation(20000, ['b', 'a'], {
      mode: 'custom',
      shares: [{ userId: 'a', amountCents: 11000 }, { userId: 'b', amountCents: 10000 }],
    });
    expect(over).toEqual({
      shares: [{ userId: 'a', amountCents: 11000 }, { userId: 'b', amountCents: 10000 }],
      unallocatedCents: -1000,
    });
    const maxOver = allocateNegotiation(100, ['a', 'b'], {
      mode: 'custom',
      shares: [{ userId: 'a', amountCents: MAX_CENTS }, { userId: 'b', amountCents: MAX_CENTS }],
    });
    expect(maxOver.unallocatedCents).toBe(100 - MAX_CENTS * 2);
    expect(() => allocateNegotiation(100, ['a', 'b'], {
      mode: 'custom',
      shares: [{ userId: 'a', amountCents: -1 }, { userId: 'b', amountCents: 101 }],
    })).toThrow();
    expect(() => allocateNegotiation(100, ['a', 'b'], {
      mode: 'custom',
      shares: [{ userId: 'a', amountCents: 50 }],
    })).toThrow();
  });
});

describe('createProposalSchema group guest selection', () => {
  const guestA = '11111111-1111-4111-8111-111111111111';
  const guestB = '22222222-2222-4222-8222-222222222222';
  const base = {
    item: 'Camp stove',
    budgetCents: 10000,
    requirements: '',
    productUrl: 'https://merchant.example/stove',
    totalCents: 10000,
    participantIds: ['owner'],
  };

  it('accepts equal, custom, and pending-total proposals with group guests', () => {
    expect(createProposalSchema.safeParse({ ...base, groupGuestMemberIds: [guestA] }).success).toBe(true);
    expect(createProposalSchema.safeParse({ ...base, totalCents: null, groupGuestMemberIds: [guestA] }).success).toBe(true);
    expect(createProposalSchema.safeParse({
      ...base,
      groupGuestMemberIds: [guestA, guestB],
      allocation: { mode: 'custom', shares: [{ userId: 'owner', amountCents: 4000 }] },
      guestShares: [{ groupGuestMemberId: guestA, amountCents: 3500 }, { groupGuestMemberId: guestB, amountCents: 2500 }],
    }).success).toBe(true);
  });

  it('rejects duplicate, mismatched, unexpected, or overflowing guest allocations', () => {
    expect(createProposalSchema.safeParse({ ...base, groupGuestMemberIds: [guestA, guestA] }).success).toBe(false);
    expect(createProposalSchema.safeParse({
      ...base, totalCents: null, groupGuestMemberIds: [guestA],
      guestShares: [{ groupGuestMemberId: guestA, amountCents: 100 }],
    }).success).toBe(false);
    expect(createProposalSchema.safeParse({
      ...base,
      guestShares: [{ groupGuestMemberId: guestA, amountCents: 100 }],
    }).success).toBe(false);
    expect(createProposalSchema.safeParse({
      ...base, groupGuestMemberIds: [guestA], allocation: { mode: 'equal' },
      guestShares: [{ groupGuestMemberId: guestA, amountCents: 5000 }],
    }).success).toBe(false);
    expect(createProposalSchema.safeParse({
      ...base, groupGuestMemberIds: [guestA],
      allocation: { mode: 'custom', shares: [{ userId: 'owner', amountCents: 5000 }] },
    }).success).toBe(false);
    expect(createProposalSchema.safeParse({
      ...base, groupGuestMemberIds: [guestA],
      allocation: { mode: 'custom', shares: [{ userId: 'owner', amountCents: 5000 }] },
      guestShares: [{ groupGuestMemberId: guestB, amountCents: 5000 }],
    }).success).toBe(false);
    expect(editProposalSchema.safeParse({ ...base, expectedVersion: 1, groupGuestMemberIds: [guestA] }).success).toBe(false);
    expect(reviseProposalSchema.safeParse({ ...base, expectedVersion: 1, buyerId: 'owner', allocation: { mode: 'equal' }, groupGuestMemberIds: [guestA] }).success).toBe(false);
  });

  it('supports 128-character member IDs and validates editDraftProposalSchema guest preservation', () => {
    const longMemberId = 'a'.repeat(128);
    expect(createProposalSchema.safeParse({
      ...base,
      participantIds: [longMemberId],
      groupGuestMemberIds: [guestA],
      allocation: { mode: 'custom', shares: [{ userId: longMemberId, amountCents: 6000 }] },
      guestShares: [{ groupGuestMemberId: guestA, amountCents: 4000 }],
    }).success).toBe(true);

    expect(editDraftProposalSchema.safeParse({
      ...base, expectedVersion: 1, totalCents: null, preserveGuests: true,
    }).success).toBe(true);
    expect(editDraftProposalSchema.safeParse({
      ...base, expectedVersion: 1, allocation: { mode: 'equal' }, preserveGuests: true,
    }).success).toBe(true);
    expect(editDraftProposalSchema.safeParse({
      ...base,
      expectedVersion: 1,
      allocation: { mode: 'custom', shares: [{ userId: 'owner', amountCents: 7000 }] },
      guestParticipantShares: [{ participantId: 'tp-guest-1', amountCents: 3000 }],
    }).success).toBe(true);
    expect(editDraftProposalSchema.safeParse({
      ...base, expectedVersion: 1, allocation: { mode: 'custom', shares: [{ userId: 'owner', amountCents: 10000 }] },
      preserveGuests: true,
    }).success).toBe(false);
    expect(editDraftProposalSchema.safeParse({
      ...base, expectedVersion: 1, preserveGuests: true,
      guestParticipantShares: [{ participantId: 'tp-guest-1', amountCents: 10000 }],
    }).success).toBe(false);
    expect(editDraftProposalSchema.safeParse({
      ...base, expectedVersion: 1, totalCents: null,
      guestParticipantShares: [{ participantId: 'tp-guest-1', amountCents: 0 }],
    }).success).toBe(false);
  });
});

describe('maxCounterofferCents', () => {
  it('caps a participant at totalCents minus the sum of all other current shares', () => {
    const fourWay = [
      { participantId: 'p1', amountCents: 2500 },
      { participantId: 'p2', amountCents: 2500 },
      { participantId: 'p3', amountCents: 2500 },
      { participantId: 'p4', amountCents: 2500 },
    ];
    expect(maxCounterofferCents(10000, fourWay, 'p2')).toBe(2500);

    const partial = [
      { participantId: 'p1', amountCents: 2000 },
      { participantId: 'p2', amountCents: 2500 },
      { participantId: 'p3', amountCents: 2500 },
      { participantId: 'p4', amountCents: 2000 },
    ];
    expect(maxCounterofferCents(10000, partial, 'p2')).toBe(3500);

    const overallocated = [
      { participantId: 'p1', amountCents: 6000 },
      { participantId: 'p2', amountCents: 2000 },
      { participantId: 'p3', amountCents: 5000 },
    ];
    expect(maxCounterofferCents(10000, overallocated, 'p2')).toBe(0);
  });
});
