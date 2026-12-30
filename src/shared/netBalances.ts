import { z } from 'zod';
import {
  derivePendingAndDisputedCents,
  type MinimalReimbursementEvent,
  type ObligationStatus,
} from './settlement.js';

export const NET_BALANCE_MODES = ['reported', 'sandbox'] as const;
export type NetBalanceMode = (typeof NET_BALANCE_MODES)[number];
export const netBalanceModeSchema = z.enum(NET_BALANCE_MODES);

export const netBalancesQuerySchema = z.strictObject({
  mode: netBalanceModeSchema.default('reported'),
});
export type NetBalancesQuery = z.infer<typeof netBalancesQuerySchema>;

export type MinimalNetBalanceEvent = MinimalReimbursementEvent & {
  seq: number;
};

export type NetBalanceObligationInput = {
  kind: 'purchase' | 'receipt';
  id: string;
  groupId: string;
  currency: string;
  mode: NetBalanceMode;
  isDemo?: boolean;
  isGuest?: boolean;
  title: string;
  date: string;
  version: number;
  fromUserId: string | null;
  toUserId: string;
  owedCents: number;
  events: readonly MinimalNetBalanceEvent[];
  /** Applies only when mode === 'sandbox'. Unsettled sandbox purchases carry owedCents as remaining. */
  sandboxSettled?: boolean;
};

export type NetBalancePendingCommitmentInput = {
  kind: 'purchase' | 'receipt';
  id: string;
  groupId: string;
  currency: string;
  mode: NetBalanceMode;
  isDemo?: boolean;
  amountCents: number;
};

export type NetBalanceMemberInfo = {
  userId: string;
  displayName: string;
};

export type NetBalanceMemberSummary = {
  userId: string;
  displayName: string;
  grossOwedCents: number;
  grossReceivableCents: number;
  /** Positive = owed to this member; negative = this member owes others. */
  netCents: number;
  selfReportedPendingCents: number;
  disputedCents: number;
};

export type NetBalanceObligationView = {
  kind: 'purchase' | 'receipt';
  id: string;
  title: string;
  date: string;
  version: number;
  fromUserId: string;
  toUserId: string;
  owedCents: number;
  confirmedRemainingCents: number;
  selfReportedPendingCents: number;
  disputedCents: number;
  status: ObligationStatus;
  lastEventSeq: number;
};

export type BilateralObligationRef = {
  kind: 'purchase' | 'receipt';
  id: string;
  version: number;
  lastEventSeq: number;
  fromUserId: string;
  toUserId: string;
  nettableCents: number;
};

export type BilateralNetSuggestion = {
  suggestionOnly: true;
  userAId: string;
  userADisplayName: string;
  userBId: string;
  userBDisplayName: string;
  grossAToBCents: number;
  grossBToACents: number;
  offsetCents: number;
  netFromUserId: string | null;
  netToUserId: string | null;
  netAmountCents: number;
  obligationIds: BilateralObligationRef[];
  snapshotFingerprint: string;
};

export type NetBalanceTotals = {
  grossOwedCents: number;
  grossReceivableCents: number;
  netSumCents: number;
  selfReportedPendingCents: number;
  disputedCents: number;
};

export type NetBalancePendingCommitments = {
  count: number;
  totalCents: number;
};

export type NetBalanceGuestSummary = {
  count: number;
  confirmedRemainingCents: number;
  selfReportedPendingCents: number;
  disputedCents: number;
};

export type GroupNetBalancesResult = {
  groupId: string;
  mode: NetBalanceMode;
  currency: 'USD';
  bankVerified: false;
  isSimulated: boolean;
  offsetsDeferred: true;
  disclaimer: string;
  totals: NetBalanceTotals;
  members: NetBalanceMemberSummary[];
  obligations: NetBalanceObligationView[];
  bilateralSuggestions: BilateralNetSuggestion[];
  pendingCommitments: NetBalancePendingCommitments;
  guestObligations: NetBalanceGuestSummary;
  snapshotFingerprint: string;
};

export type NetBalancesResponse = GroupNetBalancesResult & {
  groupName: string;
  archivedAt: string | null;
};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift));
}

/**
 * Pure, synchronous FIPS 180-4 SHA-256 hex digest so `deriveGroupNetBalances`
 * works identically in Node, Vitest, and browser environments.
 */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(word => word.toString(16).padStart(8, '0'))
    .join('');
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function netBalanceDisclaimer(mode: NetBalanceMode): string {
  if (mode === 'sandbox') {
    return 'Read-only summary — simulated sandbox suggestions are not settled debts or automatic transfers. No real funds or bank transfers occur.';
  }
  return 'Read-only summary — suggestions are not settled debts or automatic transfers. User-reported, not bank-verified.';
}

function deriveSingleObligationBreakdown(input: NetBalanceObligationInput): {
  confirmedRemainingCents: number;
  selfReportedPendingCents: number;
  disputedCents: number;
  status: ObligationStatus;
  lastEventSeq: number;
  eventCount: number;
} {
  const owed = Math.max(0, Math.trunc(input.owedCents));
  if (input.mode === 'sandbox') {
    const remaining = input.sandboxSettled ? 0 : owed;
    return {
      confirmedRemainingCents: remaining,
      selfReportedPendingCents: 0,
      disputedCents: 0,
      status: remaining === 0 ? 'CONFIRMED' : 'UNPAID',
      lastEventSeq: 0,
      eventCount: input.events.length,
    };
  }
  const ordered = [...input.events].sort((a, b) => a.seq - b.seq);
  const { state, confirmedRemainingCents, selfReportedPendingCents, disputedCents } =
    derivePendingAndDisputedCents(owed, ordered);
  const lastEventSeq = ordered.length > 0 ? ordered[ordered.length - 1].seq : 0;
  return {
    confirmedRemainingCents,
    selfReportedPendingCents,
    disputedCents,
    status: state.status,
    lastEventSeq,
    eventCount: ordered.length,
  };
}

function fingerprintPayload(
  groupId: string,
  mode: NetBalanceMode,
  items: readonly (NetBalanceObligationView & { eventCount: number })[],
): string {
  const sorted = [...items].sort((a, b) =>
    compareStrings(a.kind, b.kind)
    || compareStrings(a.id, b.id)
    || compareStrings(a.fromUserId, b.fromUserId)
    || compareStrings(a.toUserId, b.toUserId)
    || a.version - b.version
    || a.lastEventSeq - b.lastEventSeq,
  );
  return sha256Hex(JSON.stringify({
    v: 1,
    groupId,
    mode,
    currency: 'USD',
    items: sorted.map(item => [
      item.kind,
      item.id,
      item.version,
      item.fromUserId,
      item.toUserId,
      item.owedCents,
      item.confirmedRemainingCents,
      item.selfReportedPendingCents,
      item.disputedCents,
      item.status,
      item.lastEventSeq,
      item.eventCount,
    ]),
  }));
}

/**
 * Pure integer-cent derivation for group-wide read-only net balances and
 * strictly same-two-party bilateral offset suggestions.
 *
 * Invariants:
 * - Only USD obligations matching `groupId` and `mode` are included.
 * - Demo items are excluded from `reported` mode.
 * - Guest obligations are isolated from registered bilateral netting.
 * - Self-reported pending and disputed amounts are kept strictly separate
 *   and excluded from bilateral nettable amounts.
 * - `sum(grossOwedCents) === sum(grossReceivableCents)` and `sum(netCents) === 0`.
 * - Zero multi-party rerouting, cross-group netting, or cross-currency netting.
 */
export function deriveGroupNetBalances(input: {
  groupId: string;
  mode: NetBalanceMode;
  members: readonly NetBalanceMemberInfo[];
  obligations: readonly NetBalanceObligationInput[];
  pendingCommitments?: readonly NetBalancePendingCommitmentInput[];
}): GroupNetBalancesResult {
  const { groupId, mode } = input;
  const memberNames = new Map<string, string>();
  const memberMap = new Map<string, NetBalanceMemberSummary>();

  for (const m of input.members) {
    memberNames.set(m.userId, m.displayName);
    if (!memberMap.has(m.userId)) {
      memberMap.set(m.userId, {
        userId: m.userId,
        displayName: m.displayName,
        grossOwedCents: 0,
        grossReceivableCents: 0,
        netCents: 0,
        selfReportedPendingCents: 0,
        disputedCents: 0,
      });
    }
  }

  function ensureMember(userId: string): NetBalanceMemberSummary {
    let existing = memberMap.get(userId);
    if (!existing) {
      existing = {
        userId,
        displayName: memberNames.get(userId) ?? 'Former member',
        grossOwedCents: 0,
        grossReceivableCents: 0,
        netCents: 0,
        selfReportedPendingCents: 0,
        disputedCents: 0,
      };
      memberMap.set(userId, existing);
    }
    return existing;
  }

  const eligibleWithMeta: (NetBalanceObligationView & { eventCount: number; nettableCents: number })[] = [];
  const guestObligations: NetBalanceGuestSummary = {
    count: 0,
    confirmedRemainingCents: 0,
    selfReportedPendingCents: 0,
    disputedCents: 0,
  };

  for (const raw of input.obligations) {
    if (raw.groupId !== groupId) continue;
    if (raw.currency !== 'USD') continue;
    if (raw.mode !== mode) continue;
    if (mode === 'reported' && raw.isDemo) continue;
    if (!Number.isSafeInteger(raw.owedCents) || raw.owedCents < 0) continue;

    const breakdown = deriveSingleObligationBreakdown(raw);
    if (breakdown.confirmedRemainingCents <= 0) continue;

    if (raw.isGuest || raw.fromUserId === null) {
      guestObligations.count += 1;
      guestObligations.confirmedRemainingCents += breakdown.confirmedRemainingCents;
      guestObligations.selfReportedPendingCents += breakdown.selfReportedPendingCents;
      guestObligations.disputedCents += breakdown.disputedCents;
      continue;
    }

    if (raw.fromUserId === raw.toUserId) continue;

    const payer = ensureMember(raw.fromUserId);
    const recipient = ensureMember(raw.toUserId);

    payer.grossOwedCents += breakdown.confirmedRemainingCents;
    payer.selfReportedPendingCents += breakdown.selfReportedPendingCents;
    payer.disputedCents += breakdown.disputedCents;
    recipient.grossReceivableCents += breakdown.confirmedRemainingCents;

    const nettableCents = Math.max(
      0,
      breakdown.confirmedRemainingCents
        - breakdown.selfReportedPendingCents
        - breakdown.disputedCents,
    );

    eligibleWithMeta.push({
      kind: raw.kind,
      id: raw.id,
      title: raw.title,
      date: raw.date,
      version: raw.version,
      fromUserId: raw.fromUserId,
      toUserId: raw.toUserId,
      owedCents: raw.owedCents,
      confirmedRemainingCents: breakdown.confirmedRemainingCents,
      selfReportedPendingCents: breakdown.selfReportedPendingCents,
      disputedCents: breakdown.disputedCents,
      status: breakdown.status,
      lastEventSeq: breakdown.lastEventSeq,
      eventCount: breakdown.eventCount,
      nettableCents,
    });
  }

  eligibleWithMeta.sort((a, b) =>
    compareStrings(b.date, a.date)
    || compareStrings(a.kind, b.kind)
    || compareStrings(a.id, b.id)
    || compareStrings(a.fromUserId, b.fromUserId),
  );

  const members = [...memberMap.values()]
    .map(m => ({
      ...m,
      netCents: m.grossReceivableCents - m.grossOwedCents,
    }))
    .sort((a, b) =>
      a.netCents - b.netCents
      || compareStrings(a.displayName, b.displayName)
      || compareStrings(a.userId, b.userId),
    );

  const totals = members.reduce<NetBalanceTotals>(
    (acc, m) => ({
      grossOwedCents: acc.grossOwedCents + m.grossOwedCents,
      grossReceivableCents: acc.grossReceivableCents + m.grossReceivableCents,
      netSumCents: acc.netSumCents + m.netCents,
      selfReportedPendingCents: acc.selfReportedPendingCents + m.selfReportedPendingCents,
      disputedCents: acc.disputedCents + m.disputedCents,
    }),
    {
      grossOwedCents: 0,
      grossReceivableCents: 0,
      netSumCents: 0,
      selfReportedPendingCents: 0,
      disputedCents: 0,
    },
  );

  // Build strictly same-two-party bilateral suggestions. Zero multi-party rerouting.
  type PairBucket = {
    userAId: string;
    userBId: string;
    grossAToBCents: number;
    grossBToACents: number;
    items: (NetBalanceObligationView & { eventCount: number; nettableCents: number })[];
  };
  const pairBuckets = new Map<string, PairBucket>();

  for (const item of eligibleWithMeta) {
    if (item.nettableCents <= 0) continue;
    const [userAId, userBId] = compareStrings(item.fromUserId, item.toUserId) < 0
      ? [item.fromUserId, item.toUserId]
      : [item.toUserId, item.fromUserId];
    const key = `${userAId}\u0000${userBId}`;
    let bucket = pairBuckets.get(key);
    if (!bucket) {
      bucket = { userAId, userBId, grossAToBCents: 0, grossBToACents: 0, items: [] };
      pairBuckets.set(key, bucket);
    }
    if (item.fromUserId === userAId) {
      bucket.grossAToBCents += item.nettableCents;
    } else {
      bucket.grossBToACents += item.nettableCents;
    }
    bucket.items.push(item);
  }

  const bilateralSuggestions: BilateralNetSuggestion[] = [];
  for (const bucket of pairBuckets.values()) {
    if (bucket.grossAToBCents <= 0 || bucket.grossBToACents <= 0) continue;
    const offsetCents = Math.min(bucket.grossAToBCents, bucket.grossBToACents);
    const netAmountCents = Math.abs(bucket.grossAToBCents - bucket.grossBToACents);
    const netFromUserId = bucket.grossAToBCents > bucket.grossBToACents
      ? bucket.userAId
      : bucket.grossBToACents > bucket.grossAToBCents
        ? bucket.userBId
        : null;
    const netToUserId = netFromUserId === null
      ? null
      : netFromUserId === bucket.userAId
        ? bucket.userBId
        : bucket.userAId;

    const obligationIds: BilateralObligationRef[] = [...bucket.items]
      .sort((a, b) =>
        compareStrings(a.kind, b.kind)
        || compareStrings(a.id, b.id)
        || compareStrings(a.fromUserId, b.fromUserId)
        || a.version - b.version,
      )
      .map(item => ({
        kind: item.kind,
        id: item.id,
        version: item.version,
        lastEventSeq: item.lastEventSeq,
        fromUserId: item.fromUserId,
        toUserId: item.toUserId,
        nettableCents: item.nettableCents,
      }));

    bilateralSuggestions.push({
      suggestionOnly: true,
      userAId: bucket.userAId,
      userADisplayName: ensureMember(bucket.userAId).displayName,
      userBId: bucket.userBId,
      userBDisplayName: ensureMember(bucket.userBId).displayName,
      grossAToBCents: bucket.grossAToBCents,
      grossBToACents: bucket.grossBToACents,
      offsetCents,
      netFromUserId,
      netToUserId,
      netAmountCents,
      obligationIds,
      snapshotFingerprint: fingerprintPayload(groupId, mode, bucket.items),
    });
  }

  bilateralSuggestions.sort((a, b) =>
    b.offsetCents - a.offsetCents
    || compareStrings(a.userAId, b.userAId)
    || compareStrings(a.userBId, b.userBId),
  );

  const pendingCommitments: NetBalancePendingCommitments = { count: 0, totalCents: 0 };
  for (const pending of input.pendingCommitments ?? []) {
    if (pending.groupId !== groupId) continue;
    if (pending.currency !== 'USD') continue;
    if (pending.mode !== mode) continue;
    if (mode === 'reported' && pending.isDemo) continue;
    if (!Number.isSafeInteger(pending.amountCents) || pending.amountCents <= 0) continue;
    pendingCommitments.count += 1;
    pendingCommitments.totalCents += pending.amountCents;
  }

  const obligations: NetBalanceObligationView[] = eligibleWithMeta.map(item => ({
    kind: item.kind,
    id: item.id,
    title: item.title,
    date: item.date,
    version: item.version,
    fromUserId: item.fromUserId,
    toUserId: item.toUserId,
    owedCents: item.owedCents,
    confirmedRemainingCents: item.confirmedRemainingCents,
    selfReportedPendingCents: item.selfReportedPendingCents,
    disputedCents: item.disputedCents,
    status: item.status,
    lastEventSeq: item.lastEventSeq,
  }));

  return {
    groupId,
    mode,
    currency: 'USD',
    bankVerified: false,
    isSimulated: mode === 'sandbox',
    offsetsDeferred: true,
    disclaimer: netBalanceDisclaimer(mode),
    totals,
    members,
    obligations,
    bilateralSuggestions,
    pendingCommitments,
    guestObligations,
    snapshotFingerprint: fingerprintPayload(groupId, mode, eligibleWithMeta),
  };
}
