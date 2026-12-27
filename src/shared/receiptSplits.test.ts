import { describe, expect, it } from 'vitest';
import type { ReceiptClaim } from './receiptClaims.js';
import type { ReceiptDraft } from './receiptExpenses.js';
import { calculateReceiptSplit } from './receiptSplits.js';

function claim(lineIndex: number, ownerId: string, invitedIds: string[] = []): ReceiptClaim {
  return {
    id: 'e6950b83-ca24-4667-b0f0-' + String(lineIndex).padStart(12, '0'),
    lineIndex, ownerId, quantity: 1, extraCentUnits: 0, invitedIds, acceptedIds: invitedIds,
  };
}

function receiptFor(itemCents: number[], participantIds: string[]): ReceiptDraft {
  return {
    merchant: 'Dinner', purchasedOn: '2026-12-24', currency: 'USD', payerId: participantIds[0],
    participantIds,
    items: itemCents.map((amount, index) => ({
      description: index < 2 ? 'Tacos' : 'Item ' + index,
      quantity: 1, unitCents: amount, lineCents: amount, discountCents: 0,
    })),
    discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0,
    totalCents: itemCents.reduce((sum, amount) => sum + amount, 0),
  };
}

describe('receipt itemized splits', () => {
  it('preserves item discounts and distributes receipt adjustments in canonical cent order', () => {
    const receipt = {
      ...receiptFor([501, 1001], ['bob', 'amy']),
      discountCents: 3, taxCents: 5, feeCents: 1, tipCents: 9, totalCents: 1514,
    };
    receipt.items[0] = { ...receipt.items[0], unitCents: 503, discountCents: 2 };
    const claims = [claim(0, 'amy'), claim(1, 'bob', ['amy'])];
    const result = calculateReceiptSplit(receipt, claims);
    expect(result).toEqual({
      ready: true,
      totalCents: 1514,
      participants: [
        { userId: 'amy', itemCents: 1002, discountCents: 2, taxCents: 3, feeCents: 1, tipCents: 6, totalCents: 1010 },
        { userId: 'bob', itemCents: 500, discountCents: 1, taxCents: 2, feeCents: 0, tipCents: 3, totalCents: 504 },
      ],
    });
    expect(calculateReceiptSplit({ ...receipt, participantIds: [...receipt.participantIds].reverse() }, [...claims].reverse())).toEqual(result);
  });

  it('blocks unclaimed and pending free items and inconsistent receipt arithmetic', () => {
    const receipt = receiptFor([0, 100], ['amy', 'bob']);
    expect(calculateReceiptSplit(receipt, [claim(1, 'amy')])).toEqual({
      ready: false, errors: ['Finish claiming all units on line 1'],
    });
    expect(calculateReceiptSplit(receipt, [{ ...claim(0, 'bob', ['amy']), acceptedIds: [] }, claim(1, 'amy')]).ready).toBe(false);
    expect(calculateReceiptSplit({ ...receipt, totalCents: 101 }, [claim(0, 'bob'), claim(1, 'amy')]).ready).toBe(false);
    expect(calculateReceiptSplit(receipt, [claim(0, 'bob'), claim(1, 'amy')]).ready).toBe(true);
  });

  it('requires a complete explicit split when adjustments have no item balance', () => {
    const receipt = { ...receiptFor([0], ['amy', 'bob']), taxCents: 11, totalCents: 11 };
    const claims = [claim(0, 'amy')];
    expect(calculateReceiptSplit(receipt, claims).ready).toBe(false);
    expect(calculateReceiptSplit(receipt, claims, { taxCents: [{ userId: 'amy', amountCents: 11 }] }).ready).toBe(false);
    expect(calculateReceiptSplit(receipt, claims, {
      taxCents: [{ userId: 'amy', amountCents: 4 }, { userId: 'bob', amountCents: 7 }],
    })).toMatchObject({ ready: true, participants: [{ totalCents: 4 }, { totalCents: 7 }] });
    const discounted = { ...receiptFor([1, 20], ['amy', 'bob']), discountCents: 3, totalCents: 18 };
    expect(calculateReceiptSplit(discounted, [claim(0, 'amy'), claim(1, 'bob')], {
      discountCents: [{ userId: 'amy', amountCents: 2 }, { userId: 'bob', amountCents: 1 }],
    }).ready).toBe(false);
  });

  it('allocates large adjustment products exactly without floating point', () => {
    const receipt = {
      ...receiptFor([1_500_000_001, 500_000_000], ['a', 'b']),
      discountCents: 1_234_567_891, totalCents: 765_432_110,
    };
    expect(calculateReceiptSplit(receipt, [claim(0, 'a'), claim(1, 'b')])).toMatchObject({
      ready: true,
      participants: [
        { discountCents: 925_925_918, totalCents: 574_074_083 },
        { discountCents: 308_641_973, totalCents: 191_358_027 },
      ],
    });
  });

  it('reconciles every category and preserves nonnegative cents across seeded valid receipts', () => {
    let seed = 20261226;
    const random = (bound: number) => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return seed % bound;
    };
    for (let run = 0; run < 500; run++) {
      const ids = Array.from({ length: 1 + random(100) }, (_, index) => 'guest-' + index);
      const receipt = receiptFor(ids.map(() => 1 + random(1_000_000)), ids);
      const claims = ids.map((id, index) => claim(index, id));
      receipt.discountCents = random(receipt.totalCents);
      receipt.taxCents = random(100_000);
      receipt.feeCents = random(100_000);
      receipt.tipCents = random(100_000);
      receipt.totalCents += receipt.taxCents + receipt.feeCents + receipt.tipCents - receipt.discountCents;
      const result = calculateReceiptSplit(receipt, claims);
      if (!result.ready) throw new Error(result.errors.join('; '));
      for (const key of ['totalCents', 'taxCents', 'feeCents', 'tipCents', 'discountCents'] as const) {
        expect(result.participants.reduce((sum, row) => sum + row[key], 0)).toBe(receipt[key]);
      }
      expect(result.participants.every(row => Number.isInteger(row.totalCents) && row.totalCents >= 0)).toBe(true);
    }
  });
});
