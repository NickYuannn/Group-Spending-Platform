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

/** Canonical ID order assigns leftover cents independently of input ordering. */
export function allocate(totalCents: number, participantIds: string[], allocation: Allocation = { mode: 'equal' }): Share[] {
  centsSchema.parse(totalCents);
  const ids = participantIdsSchema.parse(participantIds).slice().sort((a, b) => {
    const left = Array.from(a, char => char.codePointAt(0)!);
    const right = Array.from(b, char => char.codePointAt(0)!);
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      if (left[index] !== right[index]) return left[index] - right[index];
    }
    return left.length - right.length;
  });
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
