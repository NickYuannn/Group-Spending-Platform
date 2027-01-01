import { z } from 'zod';

export const MAX_CENTS = 2147483647;
export const centsSchema = z.number().int().min(0).max(MAX_CENTS);
export const participantIdsSchema = z.array(z.string().min(1).max(128)).min(1).max(100)
  .refine(ids => new Set(ids).size === ids.length, 'Participants must be unique');
export const shareSchema = z.object({ userId: z.string().min(1).max(128), amountCents: centsSchema }).strict();
export const allocationSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('equal') }).strict(),
  z.object({ mode: z.literal('custom'), shares: z.array(shareSchema).min(1).max(100) }).strict(),
]);
export type Allocation = z.infer<typeof allocationSchema>;
export type Share = z.infer<typeof shareSchema>;

function sortCanonicalIds(participantIds: string[]): string[] {
  return participantIdsSchema.parse(participantIds).slice().sort((a, b) => {
    const left = Array.from(a, char => char.codePointAt(0)!);
    const right = Array.from(b, char => char.codePointAt(0)!);
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      if (left[index] !== right[index]) return left[index] - right[index];
    }
    return left.length - right.length;
  });
}

/** Canonical ID order assigns leftover cents independently of input ordering. */
export function allocate(totalCents: number, participantIds: string[], allocation: Allocation = { mode: 'equal' }): Share[] {
  centsSchema.parse(totalCents);
  const ids = sortCanonicalIds(participantIds);
  const input = allocationSchema.parse(allocation);
  if (input.mode === 'equal') {
    const base = Math.floor(totalCents / ids.length);
    const remainder = totalCents % ids.length;
    return ids.map((userId, index) => ({ userId, amountCents: base + (index < remainder ? 1 : 0) }));
  }
  const shares = new Map(input.shares.map(share => [share.userId, share.amountCents]));
  if (shares.size !== input.shares.length || shares.size !== ids.length || ids.some(id => !shares.has(id))) {
    throw new Error('Custom shares must match participants exactly');
  }
  if (input.shares.reduce((sum, share) => sum + share.amountCents, 0) !== totalCents) {
    throw new Error('Custom shares must sum to total cents');
  }
  return ids.map(userId => ({ userId, amountCents: shares.get(userId)! }));
}

/** Returns remaining unallocated cents (negative if over-allocated). */
export function unallocatedCents(totalCents: number, shares: readonly Share[]): number {
  return totalCents - shares.reduce((sum, share) => sum + share.amountCents, 0);
}

/** Allows custom shares summing to <= totalCents during negotiation (never exceeding totalCents). */
export function allocatePartial(totalCents: number, participantIds: string[], allocation: Allocation): { shares: Share[]; unallocatedCents: number } {
  const result = allocateNegotiation(totalCents, participantIds, allocation);
  if (result.unallocatedCents < 0) {
    throw new Error('Custom shares cannot exceed total cents');
  }
  return result;
}

/** Allows nonbinding custom contribution suggestions below or above totalCents during negotiation. */
export function allocateNegotiation(
  totalCents: number,
  participantIds: string[],
  allocation: Allocation = { mode: 'equal' },
): { shares: Share[]; unallocatedCents: number } {
  centsSchema.parse(totalCents);
  const ids = sortCanonicalIds(participantIds);
  const input = allocationSchema.parse(allocation);
  if (input.mode === 'equal') {
    return { shares: allocate(totalCents, ids, input), unallocatedCents: 0 };
  }
  const shares = new Map(input.shares.map(share => [share.userId, share.amountCents]));
  if (shares.size !== input.shares.length || shares.size !== ids.length || ids.some(id => !shares.has(id))) {
    throw new Error('Custom shares must match participants exactly');
  }
  const ordered = ids.map(userId => ({ userId, amountCents: shares.get(userId)! }));
  const totalAllocated = ordered.reduce((sum, share) => sum + share.amountCents, 0);
  if (!Number.isSafeInteger(totalAllocated)) {
    throw new Error('Custom shares exceed supported monetary bounds');
  }
  const remaining = totalCents - totalAllocated;
  if (!Number.isSafeInteger(remaining)) {
    throw new Error('Custom shares exceed supported monetary bounds');
  }
  return { shares: ordered, unallocatedCents: remaining };
}

/**
 * Maximum counteroffer a participant may submit without pushing the sum of
 * their counteroffer and all other current shares past totalCents.
 */
export function maxCounterofferCents(
  totalCents: number,
  shares: readonly { participantId: string; amountCents: number }[],
  actorParticipantId: string,
): number {
  const othersCents = shares
    .filter(share => share.participantId !== actorParticipantId)
    .reduce((sum, share) => sum + share.amountCents, 0);
  if (!Number.isSafeInteger(othersCents)) return 0;
  return Math.max(0, totalCents - othersCents);
}
