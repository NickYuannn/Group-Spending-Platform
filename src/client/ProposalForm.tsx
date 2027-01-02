import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { allocate, allocatePartial, MAX_CENTS, unallocatedCents } from '../shared/allocation.js';
import { knownOfferSubtotalCents, manualEstimateSourceName, type ManualOffer, type OfferSelection, type ProductOffer, type ProductOfferSnapshot } from '../shared/discovery.js';
import { bookingOfferSourceName, cleanImportUrl, linkImportObservationSchema, parsePublicHttpsUrl, sameImportLocation, suggestLinkDetails, type LinkImportResult } from '../shared/linkImport.js';
import { DiscoveryPanel, OfferSummary, formatDollars, parseDollarCents, type SelectedOfferDraft } from './DiscoveryPanel.js';

export type ProposalFormMember = { id: string; name: string };
const linkAutofillEnabled = import.meta.env.VITE_ENABLE_LINK_AUTOFILL === 'true';
export type ProposalShare = { userId: string; amountCents: number };
export type ProposalVersionLike = {
  version: number;
  item: string;
  budgetCents: number;
  requirements: string;
  productUrl: string | null;
  totalCents: number | null;
  unallocatedCents?: number | null;
  participantIds: string[];
  allocation: { mode: 'equal' | 'custom'; shares: ProposalShare[] } | null;
  buyerId?: string | null;
  offer?: ProductOfferSnapshot | null;
};

const dollars = formatDollars;
export const cents = parseDollarCents;

export function customShareTotalError(totalInput: FormDataEntryValue | null, shareInputs: (FormDataEntryValue | null)[]): string | null {
  const totalCents = cents(totalInput, true);
  if (totalCents === null) return null;
  const sharesCents = shareInputs.reduce((sum, input) => sum + (cents(input) ?? 0), 0);
  return sharesCents === totalCents
    ? null
    : `Custom shares total $${formatDollars(sharesCents)}; estimated total is $${formatDollars(totalCents)}.`;
}

function compareCodepoints(a: string, b: string): number {
  const left = Array.from(a, char => char.codePointAt(0)!);
  const right = Array.from(b, char => char.codePointAt(0)!);
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return left.length - right.length;
}

export function parsePercentBasisPoints(value: FormDataEntryValue | null): number | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(text)) {
    throw new Error('Enter a nonnegative percentage with at most two decimal places.');
  }
  const [whole, fraction = ''] = text.split('.');
  const bps = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(bps) || bps > 10000) {
    throw new Error('Percentages must be between 0% and 100%.');
  }
  return bps;
}

export function formatBasisPoints(bps: number): string {
  return (bps / 100).toFixed(2).replace(/\.?0+$/, '');
}

export function shareBasisPoints(shareCents: number, totalCents: number): number | null {
  if (!Number.isSafeInteger(shareCents) || shareCents < 0 || !Number.isSafeInteger(totalCents) || totalCents <= 0) {
    return null;
  }
  return Number((BigInt(shareCents) * 10000n + BigInt(totalCents) / 2n) / BigInt(totalCents));
}

export function formatSharePercent(shareCents: number, totalCents: number): string {
  if (!Number.isSafeInteger(shareCents) || shareCents < 0 || !Number.isSafeInteger(totalCents) || totalCents <= 0) {
    return '—';
  }
  const tenths = Number((BigInt(shareCents) * 1000n + BigInt(totalCents) / 2n) / BigInt(totalCents));
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  return `${whole}.${frac}%`;
}

export function allocateByBasisPoints(totalCents: number, entries: { userId: string; bps: number }[]): ProposalShare[] {
  if (!Number.isSafeInteger(totalCents) || totalCents < 0 || totalCents > MAX_CENTS) {
    throw new Error('Enter a valid total amount.');
  }
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.bps) || entry.bps < 0 || entry.bps > 10000) {
      throw new Error('Percentages must be between 0% and 100%.');
    }
  }
  const totalBps = entries.reduce((sum, entry) => sum + entry.bps, 0);
  const bigTotal = BigInt(totalCents);
  if (totalBps !== 10000) {
    return entries.map(({ userId, bps }) => ({
      userId,
      amountCents: Number((bigTotal * BigInt(bps) + 5000n) / 10000n),
    }));
  }
  const rows = entries.map(({ userId, bps }) => {
    const numerator = bigTotal * BigInt(bps);
    return {
      userId,
      amountCents: Number(numerator / 10000n),
      remainder: numerator % 10000n,
    };
  });
  let leftover = totalCents - rows.reduce((sum, row) => sum + row.amountCents, 0);
  const order = rows.slice().sort((a, b) => {
    if (a.remainder !== b.remainder) return b.remainder > a.remainder ? 1 : -1;
    return compareCodepoints(a.userId, b.userId);
  });
  for (let i = 0; i < order.length && leftover > 0; i++, leftover--) {
    order[i].amountCents += 1;
  }
  return rows.map(({ userId, amountCents }) => ({ userId, amountCents }));
}

function tryParseCents(value: string): number | null {
  try {
    return cents(value, true);
  } catch {
    return null;
  }
}

function tryParseBps(value: string): number | null {
  try {
    return parsePercentBasisPoints(value);
  } catch {
    return null;
  }
}

export type CostBreakdownResult = {
  totalCents: number | null;
  priceCents: number | null;
  shippingCents: number | null;
  taxCents: number | null;
  hasAnyPart: boolean;
  valid: boolean;
  error: string | null;
};

export type TaxUnit = 'amount' | 'percent';

const TAX_PERCENT_REGEX = /^\d{1,3}(?:\.\d{1,3})?$/;

/** Parses a tax percentage (0–100, up to 3 decimals) into integer thousandths of a percent (0..100000). */
export function parseTaxRateThousandths(raw: string): number | null {
  if (!raw.trim()) return null;
  const trimmed = raw.trim().replace(/%$/, '').trim();
  if (!trimmed || !TAX_PERCENT_REGEX.test(trimmed)) {
    throw new Error('Enter a valid tax percentage (0–100, up to 3 decimal places).');
  }
  const [whole, frac = ''] = trimmed.split('.');
  const value = Number(whole) * 1000 + Number(frac.padEnd(3, '0'));
  if (!Number.isSafeInteger(value) || value < 0 || value > 100_000) {
    throw new Error('Tax percentage must be between 0% and 100%.');
  }
  return value;
}

/** Computes exact integer tax cents from baseCents and integer thousandths-of-a-percent using half-up rounding. */
export function computeTaxCentsFromRate(baseCents: number, rateThousandths: number): number {
  return Math.floor((baseCents * rateThousandths + 50_000) / 100_000);
}

/** Formats an exact integer-cent tax relative to baseCents as a clean percentage string (up to 3 decimals). */
export function formatTaxRateFromCents(baseCents: number, taxCents: number): string {
  if (baseCents <= 0 || taxCents < 0 || taxCents > baseCents) return '';
  const rateThousandths = Math.floor((taxCents * 100_000 + Math.floor(baseCents / 2)) / baseCents);
  if (rateThousandths > 100_000) return '';
  const whole = Math.floor(rateThousandths / 1000);
  const frac = String(rateThousandths % 1000).padStart(3, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

/** Computes exact integer-cent total from optional item price, shipping, and dollar or percentage tax inputs. */
export function computeEstimatedTotalCents(
  priceInput: string,
  shippingInput: string,
  taxInput: string,
  taxUnit: TaxUnit = 'amount',
  taxShipping = true,
): CostBreakdownResult {
  const hasAnyPart = [priceInput, shippingInput, taxInput].some(raw => raw.trim() !== '');
  if (!hasAnyPart) {
    return { totalCents: null, priceCents: null, shippingCents: null, taxCents: null, hasAnyPart: false, valid: true, error: null };
  }
  const baseParts: Array<[string, string]> = [
    ['Item price', priceInput],
    ['Shipping', shippingInput],
  ];
  const parsedBase: Array<number | null> = [];
  for (const [label, raw] of baseParts) {
    try {
      parsedBase.push(cents(raw, true));
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Enter a valid dollar amount.';
      return {
        totalCents: null,
        priceCents: null,
        shippingCents: null,
        taxCents: null,
        hasAnyPart: true,
        valid: false,
        error: `${label}: ${reason}`,
      };
    }
  }
  const [priceCents, shippingCents] = parsedBase;
  let taxCents: number | null = null;
  if (taxUnit === 'amount') {
    try {
      taxCents = cents(taxInput, true);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Enter a valid dollar amount.';
      return {
        totalCents: null,
        priceCents: null,
        shippingCents: null,
        taxCents: null,
        hasAnyPart: true,
        valid: false,
        error: `Tax: ${reason}`,
      };
    }
  } else if (taxInput.trim() !== '') {
    let rateThousandths: number | null;
    try {
      rateThousandths = parseTaxRateThousandths(taxInput);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Enter a valid tax percentage.';
      return {
        totalCents: null,
        priceCents: null,
        shippingCents: null,
        taxCents: null,
        hasAnyPart: true,
        valid: false,
        error: `Tax: ${reason}`,
      };
    }
    if (priceCents === null && (!taxShipping || shippingCents === null)) {
      return {
        totalCents: null,
        priceCents: null,
        shippingCents: null,
        taxCents: null,
        hasAnyPart: true,
        valid: false,
        error: taxShipping
          ? 'Tax: Enter an item price or shipping amount before applying a tax percentage.'
          : 'Tax: Enter an item price before applying a tax percentage.',
      };
    }
    const baseCents = (priceCents ?? 0) + (taxShipping ? (shippingCents ?? 0) : 0);
    if (!Number.isSafeInteger(baseCents) || baseCents > MAX_CENTS) {
      return {
        totalCents: null,
        priceCents,
        shippingCents,
        taxCents: null,
        hasAnyPart: true,
        valid: false,
        error: 'Estimated total exceeds the maximum allowed amount ($21,474,836.47).',
      };
    }
    taxCents = rateThousandths === null ? null : computeTaxCentsFromRate(baseCents, rateThousandths);
  }
  const totalCents = (priceCents ?? 0) + (shippingCents ?? 0) + (taxCents ?? 0);
  if (!Number.isSafeInteger(totalCents) || totalCents > MAX_CENTS) {
    return {
      totalCents: null,
      priceCents,
      shippingCents,
      taxCents,
      hasAnyPart: true,
      valid: false,
      error: 'Estimated total exceeds the maximum allowed amount ($21,474,836.47).',
    };
  }
  return { totalCents, priceCents, shippingCents, taxCents, hasAnyPart: true, valid: true, error: null };
}

/** Validates an optional or required HTTP(S) product link without credentials. */
export function validateProductUrl(value: string, required = false): string | null {
  const trimmed = value.trim();
  if (!trimmed) return required ? 'Product link is required when revising a proposal.' : null;
  if (trimmed.length > 2048) return 'Product link must be 2048 characters or fewer.';
  const parsed = URL.parse(trimmed);
  if (!parsed) return 'Enter a valid HTTP(S) product link.';
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'Product link must start with http:// or https://.';
  }
  if (parsed.username || parsed.password) {
    return 'Product link must not include credentials.';
  }
  return null;
}

/** Resets member selections when switching groups and strips removed members within the same group. */
export function reconcileGroupMembers(
  prevGroupId: string | undefined,
  nextGroupId: string | undefined,
  currentParticipantIds: readonly string[],
  nextMembers: readonly ProposalFormMember[],
): string[] {
  if (prevGroupId !== undefined && nextGroupId !== undefined && prevGroupId !== nextGroupId) {
    return nextMembers.map(member => member.id);
  }
  const allowed = new Set(nextMembers.map(member => member.id));
  return currentParticipantIds.filter(id => allowed.has(id));
}

export type SplitPreviewShare = {
  userId: string;
  name: string;
  amountCents: number;
  hasRemainderCent: boolean;
};

export type SplitPreviewResult = {
  status: 'empty-total' | 'invalid-total' | 'no-participants' | 'zero-total' | 'invalid-custom' | 'under-allocated' | 'over-allocated' | 'ready';
  totalCents: number | null;
  shares: SplitPreviewShare[];
  allocatedCents: number;
  unallocatedCents: number;
  remainderCents: number;
  message: string;
};

/** Computes live preview shares using the shared allocation engine (never a second split engine). */
export function computeSplitPreview(input: {
  totalText: string;
  mode: 'equal' | 'custom';
  customUnit: 'amount' | 'percent';
  participants: readonly ProposalFormMember[];
  shareValues: Record<string, string>;
  percentValues: Record<string, string>;
  breakdownError?: string | null;
}): SplitPreviewResult {
  const { totalText, mode, customUnit, participants, shareValues, percentValues, breakdownError } = input;
  if (breakdownError) {
    return {
      status: 'invalid-total',
      totalCents: null,
      shares: [],
      allocatedCents: 0,
      unallocatedCents: 0,
      remainderCents: 0,
      message: breakdownError,
    };
  }
  let parsedTotal: number | null;
  try {
    parsedTotal = cents(totalText, true);
  } catch (error) {
    return {
      status: 'invalid-total',
      totalCents: null,
      shares: [],
      allocatedCents: 0,
      unallocatedCents: 0,
      remainderCents: 0,
      message: error instanceof Error ? error.message : 'Enter a valid estimated total.',
    };
  }
  if (parsedTotal === null) {
    return {
      status: 'empty-total',
      totalCents: null,
      shares: [],
      allocatedCents: 0,
      unallocatedCents: 0,
      remainderCents: 0,
      message: participants.length === 0
        ? 'Select at least one participant.'
        : 'Add an item price or estimated total to preview each share.',
    };
  }
  if (participants.length === 0) {
    return {
      status: 'no-participants',
      totalCents: parsedTotal,
      shares: [],
      allocatedCents: 0,
      unallocatedCents: parsedTotal,
      remainderCents: 0,
      message: 'Select at least one participant to split this estimate.',
    };
  }

  const nameById = new Map(participants.map(member => [member.id, member.name]));
  const ids = participants.map(member => member.id);

  if (parsedTotal === 0 && mode === 'equal') {
    const shares = allocate(0, ids, { mode: 'equal' }).map(share => ({
      userId: share.userId,
      name: nameById.get(share.userId) ?? share.userId,
      amountCents: share.amountCents,
      hasRemainderCent: false,
    }));
    return {
      status: 'zero-total',
      totalCents: 0,
      shares,
      allocatedCents: 0,
      unallocatedCents: 0,
      remainderCents: 0,
      message: '$0.00 estimated total — everyone starts at $0.00.',
    };
  }

  if (mode === 'equal') {
    const allocated = allocate(parsedTotal, ids, { mode: 'equal' });
    const remainderCents = parsedTotal % ids.length;
    const shares: SplitPreviewShare[] = allocated.map((share, index) => ({
      userId: share.userId,
      name: nameById.get(share.userId) ?? share.userId,
      amountCents: share.amountCents,
      hasRemainderCent: remainderCents > 0 && index < remainderCents,
    }));
    const remainderText = remainderCents > 0
      ? `Includes ${remainderCents}¢ remainder distributed +1¢ to the first ${remainderCents} participant${remainderCents === 1 ? '' : 's'} (ID order).`
      : `Split equally across ${ids.length} participant${ids.length === 1 ? '' : 's'}.`;
    return {
      status: 'ready',
      totalCents: parsedTotal,
      shares,
      allocatedCents: parsedTotal,
      unallocatedCents: 0,
      remainderCents,
      message: remainderText,
    };
  }

  if (customUnit === 'percent') {
    const parsedEntries: Array<{ userId: string; bps: number }> = [];
    for (const member of participants) {
      let bps: number | null;
      try {
        bps = parsePercentBasisPoints(percentValues[member.id] ?? '');
      } catch (error) {
        return {
          status: 'invalid-custom',
          totalCents: parsedTotal,
          shares: [],
          allocatedCents: 0,
          unallocatedCents: parsedTotal,
          remainderCents: 0,
          message: error instanceof Error ? error.message : 'Enter a valid percentage for every participant.',
        };
      }
      if (bps === null) {
        return {
          status: 'invalid-custom',
          totalCents: parsedTotal,
          shares: [],
          allocatedCents: 0,
          unallocatedCents: parsedTotal,
          remainderCents: 0,
          message: 'Enter a valid percentage for every participant.',
        };
      }
      parsedEntries.push({ userId: member.id, bps });
    }
    const totalBps = parsedEntries.reduce((sum, entry) => sum + entry.bps, 0);
    if (totalBps !== 10000) {
      const roughShares = allocateByBasisPoints(parsedTotal, parsedEntries);
      const allocatedCents = roughShares.reduce((sum, share) => sum + share.amountCents, 0);
      const remaining = unallocatedCents(parsedTotal, roughShares);
      return {
        status: 'invalid-custom',
        totalCents: parsedTotal,
        shares: roughShares
          .slice()
          .sort((a, b) => compareCodepoints(a.userId, b.userId))
          .map(share => ({
            userId: share.userId,
            name: nameById.get(share.userId) ?? share.userId,
            amountCents: share.amountCents,
            hasRemainderCent: false,
          })),
        allocatedCents,
        unallocatedCents: remaining,
        remainderCents: 0,
        message: `Percentages total ${formatBasisPoints(totalBps)}% (must equal 100%).`,
      };
    }
  }

  const rawShares: ProposalShare[] = [];
  for (const member of participants) {
    let amount: number | null;
    try {
      amount = cents(shareValues[member.id] ?? '', false);
    } catch {
      return {
        status: 'invalid-custom',
        totalCents: parsedTotal,
        shares: [],
        allocatedCents: 0,
        unallocatedCents: parsedTotal,
        remainderCents: 0,
        message: 'Enter a valid amount for every participant.',
      };
    }
    rawShares.push({ userId: member.id, amountCents: amount ?? 0 });
  }

  const remaining = unallocatedCents(parsedTotal, rawShares);
  const allocatedCents = parsedTotal - remaining;

  if (remaining > 0) {
    const partial = allocatePartial(parsedTotal, ids, { mode: 'custom', shares: rawShares });
    return {
      status: 'under-allocated',
      totalCents: parsedTotal,
      shares: partial.shares.map(share => ({
        userId: share.userId,
        name: nameById.get(share.userId) ?? share.userId,
        amountCents: share.amountCents,
        hasRemainderCent: false,
      })),
      allocatedCents,
      unallocatedCents: partial.unallocatedCents,
      remainderCents: 0,
      message: `Allocated $${dollars(allocatedCents)} / $${dollars(parsedTotal)} (${formatSharePercent(allocatedCents, parsedTotal)}) — $${dollars(partial.unallocatedCents)} remaining (resolve before approving).`,
    };
  }

  if (remaining < 0) {
    const ordered = rawShares.slice().sort((a, b) => compareCodepoints(a.userId, b.userId));
    return {
      status: 'over-allocated',
      totalCents: parsedTotal,
      shares: ordered.map(share => ({
        userId: share.userId,
        name: nameById.get(share.userId) ?? share.userId,
        amountCents: share.amountCents,
        hasRemainderCent: false,
      })),
      allocatedCents,
      unallocatedCents: remaining,
      remainderCents: 0,
      message: `Allocated $${dollars(allocatedCents)} / $${dollars(parsedTotal)} (${formatSharePercent(allocatedCents, parsedTotal)}) — custom shares exceed total by $${dollars(-remaining)} (overallocated; reduce before approving).`,
    };
  }

  const exactShares = allocate(parsedTotal, ids, { mode: 'custom', shares: rawShares });
  return {
    status: 'ready',
    totalCents: parsedTotal,
    shares: exactShares.map(share => ({
      userId: share.userId,
      name: nameById.get(share.userId) ?? share.userId,
      amountCents: share.amountCents,
      hasRemainderCent: false,
    })),
    allocatedCents: parsedTotal,
    unallocatedCents: 0,
    remainderCents: 0,
    message: `Allocated $${dollars(parsedTotal)} / $${dollars(parsedTotal)} (100.0%).`,
  };
}

function buildEqualShareValues(totalStr: string, participantIds: string[]): Record<string, string> {
  const totalCents = tryParseCents(totalStr);
  if (totalCents === null || participantIds.length === 0) return {};
  return Object.fromEntries(
    allocate(totalCents, participantIds, { mode: 'equal' }).map(share => [share.userId, dollars(share.amountCents)]),
  );
}

function buildEqualPercentValues(participantIds: string[]): Record<string, string> {
  if (participantIds.length === 0) return {};
  return Object.fromEntries(
    allocate(10000, participantIds, { mode: 'equal' }).map(share => [share.userId, formatBasisPoints(share.amountCents)]),
  );
}

function buildPercentValuesFromShares(totalStr: string, participantIds: string[], shares: Record<string, string>): Record<string, string> {
  const totalCents = tryParseCents(totalStr);
  if (totalCents === null || totalCents <= 0 || participantIds.length === 0) {
    return buildEqualPercentValues(participantIds);
  }
  const hasAny = participantIds.some(id => (shares[id] ?? '').trim() !== '');
  if (!hasAny) return buildEqualPercentValues(participantIds);
  const next: Record<string, string> = {};
  for (const id of participantIds) {
    const shareCents = tryParseCents(shares[id] ?? '');
    const bps = shareCents === null ? null : shareBasisPoints(shareCents, totalCents);
    next[id] = bps === null ? '' : formatBasisPoints(bps);
  }
  return next;
}

function buildShareValuesFromPercents(totalStr: string, participantIds: string[], percents: Record<string, string>): Record<string, string> | null {
  const totalCents = tryParseCents(totalStr);
  if (totalCents === null || participantIds.length === 0) return null;
  const entries: { userId: string; bps: number }[] = [];
  for (const id of participantIds) {
    const bps = tryParseBps(percents[id] ?? '');
    if (bps === null) return null;
    entries.push({ userId: id, bps });
  }
  return Object.fromEntries(
    allocateByBasisPoints(totalCents, entries).map(share => [share.userId, dollars(share.amountCents)]),
  );
}

function offerToManual(offer: ProductOffer): ManualOffer {
  return {
    title: offer.title,
    merchant: offer.merchant,
    url: offer.url,
    priceCents: offer.priceCents,
    currency: 'USD',
    shipping: offer.shipping,
    tax: offer.tax,
  };
}

function memberInitial(name: string): string {
  return Array.from(name.trim())[0]?.toLocaleUpperCase() ?? '';
}

export function autoImportHref(nextValue: string, lastImportedHref: string | null): string | null {
  const url = cleanImportUrl(nextValue);
  if (!url) return null;
  if (lastImportedHref === url.href) return null;
  return url.href;
}

const importMessages = {
  invalid: 'Enter a public HTTPS product or booking link.',
  unsupported: 'Automatic import is unavailable for this link. Enter the details below.',
  blocked: 'This page could not be imported. You can still enter the details below.',
  unavailable: 'The source is unavailable. Try importing again or enter the details below.',
  timeout: 'The source took too long to respond. Try again or enter the details below.',
  rate_limited: 'Too many import requests. Try again in a minute or enter the details below.',
};
type SourceField = 'item' | 'merchant' | 'itemPrice' | 'shipping' | 'tax' | 'budget';

function offerFieldValues(offer: ProductOffer): Partial<Record<SourceField, string>> {
  const total = knownOfferSubtotalCents(offer).allInCents;
  return {
    item: offer.title,
    merchant: offer.merchant,
    itemPrice: dollars(offer.priceCents),
    ...(offer.shipping.status === 'known' ? { shipping: dollars(offer.shipping.cents) } : {}),
    ...(offer.tax.status === 'known' ? { tax: dollars(offer.tax.cents) } : {}),
    ...(total !== null ? { budget: dollars(total) } : {}),
  };
}

export function ProposalForm({
  groupId,
  groupName,
  members,
  groupGuests,
  existingGuests,
  initial,
  initialOffer,
  initialRequirements,
  initialProductUrl,
  revision,
  busy,
  saveDisabled,
  onSubmit,
  onCancel,
}: {
  groupId?: string;
  groupName?: string;
  members: ProposalFormMember[];
  groupGuests?: Array<{ id: string; displayName: string }>;
  existingGuests?: Array<{ participantId: string; displayName: string; amountCents?: number | null }>;
  initial?: ProposalVersionLike;
  initialOffer: SelectedOfferDraft | null;
  initialRequirements?: string;
  initialProductUrl?: string;
  revision: boolean;
  busy: boolean;
  saveDisabled: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>, offerSelection: OfferSelection | null | undefined) => void;
  onCancel: () => void;
}) {
  const sourceOffer = initialOffer?.preview ?? initial?.offer ?? null;
  const itemInputId = useId();
  const budgetInputId = useId();
  const [mode, setMode] = useState<'equal' | 'custom'>(initial?.allocation?.mode ?? 'equal');
  const [participants, setParticipants] = useState<string[]>(() => [
    ...(initial?.participantIds ?? members.map(member => member.id)),
    ...(existingGuests ?? []).map(guest => `existing-guest:${guest.participantId}`),
  ]);
  const [offerDraft, setOfferDraft] = useState<SelectedOfferDraft | null>(initialOffer);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [manualSeed, setManualSeed] = useState<ManualOffer | null>(null);
  const [initialSuggestions] = useState(() => suggestLinkDetails(initialProductUrl ?? ''));
  const [itemText, setItemText] = useState(() => initial?.item ?? initialOffer?.preview.title ?? initialSuggestions.item);
  const [merchantText, setMerchantText] = useState(() => sourceOffer?.merchant ?? initialSuggestions.merchant);
  const [itemPriceText, setItemPriceText] = useState(() => sourceOffer ? dollars(sourceOffer.priceCents) : '');
  const [shippingText, setShippingText] = useState(() => (sourceOffer?.shipping.status === 'known' ? dollars(sourceOffer.shipping.cents) : ''));
  const [taxText, setTaxText] = useState(() => (sourceOffer?.tax.status === 'known' ? dollars(sourceOffer.tax.cents) : ''));
  const [taxUnit, setTaxUnit] = useState<TaxUnit>('amount');
  const [taxShipping, setTaxShipping] = useState(true);
  const [budgetText, setBudgetText] = useState(() => {
    if (initial) return dollars(initial.budgetCents);
    const known = initialOffer ? knownOfferSubtotalCents(initialOffer.preview).allInCents : null;
    return known !== null ? dollars(known) : '';
  });
  const [urlText, setUrlText] = useState(() => initial?.productUrl ?? initialOffer?.preview.url ?? initialProductUrl ?? '');
  const [imported, setImported] = useState<Extract<LinkImportResult, { observation: unknown }> | null>(null);
  const [importStatus, setImportStatus] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [bookingLink, setBookingLink] = useState(false);
  const [recognizedBookingLink, setRecognizedBookingLink] = useState(false);
  const [bookingConfirmed, setBookingConfirmed] = useState(false);
  const importRequest = useRef<AbortController | null>(null);
  const formEdits = useRef(new Set<string>());
  const sourceValues = useRef<Partial<Record<SourceField, string>>>(
    !initial && initialOffer ? offerFieldValues(initialOffer.preview) : { ...initialSuggestions },
  );
  const totalIsDerived = useRef(sourceValues.current.budget !== undefined);
  // Debounced auto-import on paste: fires one import after the field settles, never per keystroke.
  const autoImportTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoImportedHref = useRef<string | null>(null);
  const cancelAutoImport = () => {
    if (autoImportTimer.current !== null) {
      clearTimeout(autoImportTimer.current);
      autoImportTimer.current = null;
    }
  };

  const [totalText, setTotalText] = useState(() => {
    if (initial) return dollars(initial.totalCents);
    const known = initialOffer ? knownOfferSubtotalCents(initialOffer.preview).allInCents : null;
    return known !== null ? dollars(known) : '';
  });
  const [splitError, setSplitError] = useState('');
  const [customUnit, setCustomUnit] = useState<'amount' | 'percent'>('amount');
  const [shareValues, setShareValues] = useState<Record<string, string>>(() => {
    if (initial?.allocation?.mode !== 'custom') return {};
    const initialShares: Record<string, string> = Object.fromEntries(initial.allocation.shares.map(share => [share.userId, dollars(share.amountCents)]));
    for (const guest of existingGuests ?? []) {
      if (guest.amountCents != null) initialShares[`existing-guest:${guest.participantId}`] = dollars(guest.amountCents);
    }
    return initialShares;
  });
  const [percentValues, setPercentValues] = useState<Record<string, string>>({});
  const [sharesDirty, setSharesDirty] = useState(() => initial?.allocation?.mode === 'custom');
  const prevGroupIdRef = useRef<string | undefined>(groupId);
  const guestFormMembers = useMemo(
    () => (groupGuests ?? []).map(guest => ({ id: `guest:${guest.id}`, rawId: guest.id, name: guest.displayName, existing: false })),
    [groupGuests],
  );
  const existingGuestFormMembers = useMemo(
    () => (existingGuests ?? []).map(guest => ({ id: `existing-guest:${guest.participantId}`, rawId: guest.participantId, name: guest.displayName, existing: true })),
    [existingGuests],
  );
  const allSelectableMembers = useMemo<ProposalFormMember[]>(
    () => [...members, ...guestFormMembers.map(({ id, name }) => ({ id, name })), ...existingGuestFormMembers.map(({ id, name }) => ({ id, name }))],
    [members, guestFormMembers, existingGuestFormMembers],
  );
  const guestRawIdByKey = useMemo(
    () => new Map([...guestFormMembers, ...existingGuestFormMembers].map(guest => [guest.id, { rawId: guest.rawId, existing: guest.existing }])),
    [guestFormMembers, existingGuestFormMembers],
  );

  useEffect(() => {
    const prevGroupId = prevGroupIdRef.current;
    prevGroupIdRef.current = groupId;
    setParticipants(current => {
      const next = prevGroupId !== undefined && groupId !== undefined && prevGroupId !== groupId
        ? members.map(member => member.id)
        : reconcileGroupMembers(prevGroupId, groupId, current, allSelectableMembers);
      if (next.length === current.length && next.every((id, index) => id === current[index])) {
        return current;
      }
      return next;
    });
    if (prevGroupId !== undefined && groupId !== undefined && prevGroupId !== groupId) {
      setShareValues({});
      setPercentValues({});
      setSharesDirty(false);
      setSplitError('');
    }
  }, [groupId, members, allSelectableMembers]);

  const activeMembers = members.filter(member => participants.includes(member.id));
  const activeParticipants = allSelectableMembers.filter(member => participants.includes(member.id));
  const breakdown = computeEstimatedTotalCents(itemPriceText, shippingText, taxText, taxUnit, taxShipping);
  const parsedTotalCents = tryParseCents(totalText);
  const urlError = validateProductUrl(urlText, false);
  let budgetError: string | null = null;
  if (budgetText.trim() !== '') {
    try {
      cents(budgetText, false);
    } catch (error) {
      budgetError = error instanceof Error ? error.message : 'Enter a valid budget.';
    }
  }
  const splitPreview = computeSplitPreview({
    totalText,
    mode,
    customUnit,
    participants: activeParticipants,
    shareValues,
    percentValues,
    breakdownError: breakdown.hasAnyPart && !breakdown.valid ? breakdown.error : null,
  });

  function syncEqualShares(nextTotal: string, nextIds: string[]) {
    const nextShares = buildEqualShareValues(nextTotal, nextIds);
    setShareValues(nextShares);
    setPercentValues(buildPercentValuesFromShares(nextTotal, nextIds, nextShares));
  }

  function syncEqualPercents(nextTotal: string, nextIds: string[]) {
    const nextPercents = buildEqualPercentValues(nextIds);
    setPercentValues(nextPercents);
    setShareValues(buildShareValuesFromPercents(nextTotal, nextIds, nextPercents) ?? {});
  }

  function resetToEqual() {
    setSplitError('');
    setSharesDirty(false);
    if (customUnit === 'percent') {
      syncEqualPercents(totalText, participants);
    } else {
      syncEqualShares(totalText, participants);
    }
  }

  function changeSplitMode(nextMode: 'equal' | 'custom') {
    setMode(nextMode);
    setSplitError('');
    if (nextMode === 'custom') {
      setSharesDirty(false);
      syncEqualShares(totalText, participants);
      setCustomUnit('amount');
    }
  }

  function changeCustomUnit(nextUnit: 'amount' | 'percent') {
    if (nextUnit === customUnit) return;
    setSplitError('');
    if (nextUnit === 'percent') {
      setPercentValues(buildPercentValuesFromShares(totalText, participants, shareValues));
    } else if (!sharesDirty) {
      syncEqualShares(totalText, participants);
    }
    setCustomUnit(nextUnit);
  }

  function syncCustomForTotal(nextTotal: string) {
    if (mode !== 'custom') return;
    if (customUnit === 'percent') {
      setShareValues(buildShareValuesFromPercents(nextTotal, participants, percentValues) ?? {});
    } else if (!sharesDirty) {
      syncEqualShares(nextTotal, participants);
    }
  }

  function handleTotalChange(nextTotal: string) {
    totalIsDerived.current = false;
    setBookingConfirmed(false);
    setTotalText(nextTotal);
    setSplitError('');
    syncCustomForTotal(nextTotal);
  }

  function changeTaxUnit(nextUnit: TaxUnit) {
    if (nextUnit === taxUnit) return;
    formEdits.current.add('tax');
    delete sourceValues.current.tax;
    let nextTax = '';
    if (nextUnit === 'percent') {
      const baseCents = (breakdown.priceCents ?? 0) + (taxShipping ? (breakdown.shippingCents ?? 0) : 0);
      if (breakdown.valid && breakdown.taxCents !== null && baseCents > 0) {
        nextTax = formatTaxRateFromCents(baseCents, breakdown.taxCents);
      }
    } else if (breakdown.valid && breakdown.taxCents !== null) {
      nextTax = dollars(breakdown.taxCents);
    }
    setTaxUnit(nextUnit);
    handleBreakdownChange('tax', nextTax, nextUnit, taxShipping);
  }

  function handleTaxShippingChange(nextTaxShipping: boolean) {
    formEdits.current.add('tax');
    delete sourceValues.current.tax;
    setTaxShipping(nextTaxShipping);
    handleBreakdownChange('tax', taxText, taxUnit, nextTaxShipping);
  }

  function handleBreakdownChange(field: 'price' | 'shipping' | 'tax', nextValue: string, nextTaxUnit: TaxUnit = taxUnit, nextTaxShipping: boolean = taxShipping) {
    setBookingConfirmed(false);
    const nextPrice = field === 'price' ? nextValue : itemPriceText;
    const nextShipping = field === 'shipping' ? nextValue : shippingText;
    const nextTax = field === 'tax' ? nextValue : taxText;
    setItemPriceText(nextPrice);
    setShippingText(nextShipping);
    setTaxText(nextTax);
    setSplitError('');
    const nextBreakdown = computeEstimatedTotalCents(nextPrice, nextShipping, nextTax, nextTaxUnit, nextTaxShipping);
    const missingImportedCost = imported && [nextPrice, nextShipping, nextTax].some(value => !value.trim());
    if (booking || missingImportedCost) {
      if (totalIsDerived.current) handleTotalChange('');
      return;
    }
    if (imported && totalText.trim() && !totalIsDerived.current) return;
    if (nextBreakdown.valid && nextBreakdown.totalCents !== null) {
      const nextTotal = dollars(nextBreakdown.totalCents);
      totalIsDerived.current = true;
      setTotalText(nextTotal);
      syncCustomForTotal(nextTotal);
    } else if (!nextBreakdown.hasAnyPart || totalIsDerived.current) {
      handleTotalChange('');
    }
  }

  function handleShareChange(userId: string, nextValue: string) {
    setSplitError('');
    setSharesDirty(true);
    setShareValues(current => ({ ...current, [userId]: nextValue }));
  }

  function handlePercentChange(userId: string, nextValue: string) {
    setSplitError('');
    setSharesDirty(true);
    const nextPercents = { ...percentValues, [userId]: nextValue };
    setPercentValues(nextPercents);
    setShareValues(buildShareValuesFromPercents(totalText, participants, nextPercents) ?? {});
  }

  function toggleParticipant(memberId: string, checked: boolean) {
    const nextIds = checked
      ? (participants.includes(memberId) ? participants : [...participants, memberId])
      : participants.filter(id => id !== memberId);
    setParticipants(nextIds);
    setSplitError('');
    if (mode === 'custom') {
      if (customUnit === 'percent') {
        if (!sharesDirty) {
          syncEqualPercents(totalText, nextIds);
        } else {
          setShareValues(buildShareValuesFromPercents(totalText, nextIds, percentValues) ?? {});
        }
      } else if (!sharesDirty) {
        syncEqualShares(totalText, nextIds);
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (bookingNeedsConfirmation) return;
    if (activeMembers.length === 0) {
      setSplitError(activeParticipants.length > 0 ? 'Select at least one group member.' : 'Select at least one participant.');
      return;
    }
    if (breakdown.hasAnyPart && !breakdown.valid) {
      setSplitError(breakdown.error ?? 'Enter valid cost breakdown amounts.');
      return;
    }
    if (urlError) {
      setSplitError(urlError);
      return;
    }
    if (budgetError) {
      setSplitError(budgetError);
      return;
    }
    if (mode === 'custom') {
      try {
        const form = new FormData(event.currentTarget);
        const totalCents = cents(form.get('total'), true);
        if (totalCents !== null) {
          const memberIds = form.getAll('participant').map(String);
          const guestIds = form.getAll('groupGuest').map(id => `guest:${String(id)}`);
          const existingGuestKeys = existingGuestFormMembers.map(guest => guest.id);
          const ids = [...memberIds, ...guestIds, ...existingGuestKeys];
          if (customUnit === 'percent') {
            const entries = ids.map(id => {
              const bps = parsePercentBasisPoints(percentValues[id] ?? '');
              if (bps === null) throw new Error('Enter a percentage for every participant.');
              return { userId: id, bps };
            });
            const totalBps = entries.reduce((sum, entry) => sum + entry.bps, 0);
            if (totalBps !== 10000) {
              setSplitError(`Percentages total ${formatBasisPoints(totalBps)}%; must equal 100%.`);
              return;
            }
          }
          // Validate every custom share parses as a nonnegative finite USD amount within bounds.
          for (const id of memberIds) {
            cents(form.get(`share-${id}`));
          }
          for (const guestId of form.getAll('groupGuest').map(String)) {
            cents(form.get(`guest-share-${guestId}`));
          }
          for (const guest of existingGuestFormMembers) {
            cents(form.get(`existing-guest-share-${guest.rawId}`));
          }
        }
      } catch (error) {
        setSplitError(error instanceof Error ? error.message : 'Enter a valid amount for every participant.');
        return;
      }
    }
    setSplitError('');
    onSubmit(event, effectiveSelection);
  }

  function applyOffer(chosen: SelectedOfferDraft) {
    const previous = discardSourceValues();
    clearImport();
    setBookingLink(false);
    setRecognizedBookingLink(false);
    setOfferDraft(chosen);
    setPickerOpen(false);
    setManualSeed(null);
    const fields = offerFieldValues(chosen.preview);
    if (itemText.trim() && itemText !== previous.item) delete fields.item;
    if (budgetText.trim() && budgetText !== previous.budget) delete fields.budget;
    sourceValues.current = fields;
    setItemText(current => current.trim() ? current : chosen.preview.title);
    setMerchantText(chosen.preview.merchant);
    setItemPriceText(dollars(chosen.preview.priceCents));
    setShippingText(chosen.preview.shipping.status === 'known' ? dollars(chosen.preview.shipping.cents) : '');
    setTaxUnit('amount');
    setTaxText(chosen.preview.tax.status === 'known' ? dollars(chosen.preview.tax.cents) : '');
    setUrlText(chosen.preview.url);
    const { allInCents } = knownOfferSubtotalCents(chosen.preview);
    totalIsDerived.current = allInCents !== null;
    if (allInCents !== null) {
      const nextTotal = dollars(allInCents);
      setTotalText(nextTotal);
      setBudgetText(current => current.trim() ? current : nextTotal);
      if (mode === 'custom') {
        if (customUnit === 'percent') {
          setShareValues(buildShareValuesFromPercents(nextTotal, participants, percentValues) ?? {});
        } else if (!sharesDirty) {
          syncEqualShares(nextTotal, participants);
        }
      }
    } else {
      setTotalText('');
      if (mode === 'custom' && (customUnit === 'percent' || !sharesDirty)) {
        setShareValues({});
        if (!sharesDirty) setPercentValues(buildEqualPercentValues(participants));
      }
    }
  }

  function clearImport() {
    cancelAutoImport();
    importRequest.current?.abort();
    autoImportedHref.current = null;
    setImported(null);
    setImportBusy(false);
    setImportStatus('');
    setBookingConfirmed(false);
  }

  const importFields = {
    item: { value: itemText, set: setItemText },
    merchant: { value: merchantText, set: setMerchantText },
    itemPrice: { value: itemPriceText, set: setItemPriceText },
    shipping: { value: shippingText, set: setShippingText },
    tax: { value: taxText, set: setTaxText },
    budget: { value: budgetText, set: setBudgetText },
  };

  function discardSourceValues() {
    const previous = sourceValues.current;
    sourceValues.current = {};
    for (const field of Object.keys(previous) as SourceField[]) {
      importFields[field].set(current => current === previous[field] ? '' : current);
    }
    if (totalIsDerived.current && (previous.itemPrice !== undefined || previous.shipping !== undefined || previous.tax !== undefined)) {
      handleTotalChange('');
    }
    return previous;
  }

  async function importLink(explicitHref?: string) {
    if (!linkAutofillEnabled) return;
    cancelAutoImport();
    const url = cleanImportUrl(explicitHref ?? urlText);
    if (!url) {
      setImportStatus(importMessages.invalid);
      return;
    }
    importRequest.current?.abort();
    const controller = new AbortController();
    importRequest.current = controller;
    // Remember the imported link so an identical later paste does not auto-import again.
    autoImportedHref.current = url.href;
    setImportBusy(true);
    setImportStatus('Importing link…');
    const editedFields = formEdits.current;
    const localSuggestions = suggestLinkDetails(url.href);
    try {
      const response = await fetch('/api/discovery/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: url.href }),
        signal: controller.signal,
      });
      const result = await response.json() as LinkImportResult;
      if (controller.signal.aborted) return;
      if (!('observation' in result)) {
        if (result.kind === 'booking') setRecognizedBookingLink(true);
        setImportStatus(importMessages[result.status] ?? importMessages.unavailable);
        return;
      }
      const observation = linkImportObservationSchema.parse(result.observation);
      const fill = (name: SourceField, value: string | undefined) => {
        const field = importFields[name];
        const untouchedSuggestion = (name === 'item' || name === 'merchant')
          && sourceValues.current[name] === field.value && field.value === localSuggestions[name];
        if (value === undefined || (field.value.trim() && !untouchedSuggestion) || editedFields.has(name)) return;
        sourceValues.current[name] = value;
        if (name === 'tax') setTaxUnit('amount');
        field.set(value);
      };
      setOfferDraft(null);
      fill('item', observation.title);
      fill('merchant', observation.merchant);
      fill('itemPrice', observation.priceCents === undefined ? undefined : dollars(observation.priceCents));
      fill('shipping', observation.shipping.status === 'known' ? dollars(observation.shipping.cents) : undefined);
      fill('tax', observation.tax.status === 'known' ? dollars(observation.tax.cents) : undefined);
      setImported({ ...result, observation });
      if (observation.kind === 'booking') setRecognizedBookingLink(true);
      setImportStatus(result.status === 'ok' ? 'Details imported. Review the estimates below.' : 'Some details were unavailable. Review and complete the fields below.');
    } catch {
      if (!controller.signal.aborted) setImportStatus(importMessages.unavailable);
    } finally {
      if (!controller.signal.aborted) setImportBusy(false);
    }
  }

  const runScheduledImport = useRef(importLink);
  useEffect(() => { runScheduledImport.current = importLink; });

  function scheduleAutoImport(nextValue: string) {
    cancelAutoImport();
    const href = autoImportHref(nextValue, autoImportedHref.current);
    if (!href) return;
    autoImportTimer.current = setTimeout(() => {
      autoImportTimer.current = null;
      void runScheduledImport.current(href);
    }, 600);
  }

  const scheduleHandoff = useEffectEvent(() => {
    if (linkAutofillEnabled && initialProductUrl) scheduleAutoImport(initialProductUrl);
  });
  useEffect(() => {
    scheduleHandoff();
    return () => {
      importRequest.current?.abort();
      if (autoImportTimer.current !== null) clearTimeout(autoImportTimer.current);
    };
  }, []);

  const hasLocalTitle = !!itemText && sourceValues.current.item === itemText && suggestLinkDetails(urlText).item === itemText;
  const offerMatchesUrl = !offerDraft || urlText.trim() === offerDraft.preview.url;
  const knownBooking = imported?.observation.kind === 'booking' || recognizedBookingLink || (
    sourceOffer?.provenance.kind === 'manual' && sourceOffer.provenance.sourceName === bookingOfferSourceName
    && sameImportLocation(sourceOffer.url, urlText)
  );
  const booking = knownBooking || bookingLink;
  const bookingUrl = booking ? cleanImportUrl(urlText) : null;
  const reconcileImportedTotal = useEffectEvent(() => {
    if (totalText.trim() && !totalIsDerived.current) return;
    if (booking || breakdown.priceCents === null || breakdown.shippingCents === null || breakdown.taxCents === null || breakdown.totalCents === null) {
      if (totalIsDerived.current) handleTotalChange('');
      return;
    }
    const nextTotal = dollars(breakdown.totalCents);
    totalIsDerived.current = true;
    setTotalText(nextTotal);
    syncCustomForTotal(nextTotal);
  });
  useLayoutEffect(() => {
    if (imported) reconcileImportedTotal();
  }, [imported]);
  const bookingNeedsConfirmation = booking && (!bookingConfirmed || parsedTotalCents === null || !bookingUrl);
  const snapshotPrice = booking ? parsedTotalCents : breakdown.priceCents;
  const merchantEdited = offerDraft?.selection.source === 'existing'
    && offerDraft.preview.provenance.kind === 'manual'
    && offerDraft.preview.provenance.sourceName === manualEstimateSourceName
    && merchantText.trim() !== offerDraft.preview.merchant;
  const reusableOffer = offerDraft && offerMatchesUrl && !merchantEdited ? offerDraft : null;
  const manualLinkUrl = merchantText.trim() && !reusableOffer && parsePublicHttpsUrl(urlText) ? urlText.trim() : undefined;
  const effectiveSelection: OfferSelection | null | undefined = (imported || bookingUrl || manualLinkUrl) && snapshotPrice !== null
    ? {
        source: 'manual',
        offer: {
          title: itemText.trim(),
          merchant: merchantText.trim() || imported?.observation.merchant || bookingUrl?.hostname.slice(0, 100) || '',
          url: bookingUrl?.href ?? imported?.observation.url ?? manualLinkUrl ?? urlText,
          priceCents: snapshotPrice,
          currency: 'USD',
          shipping: !booking && breakdown.shippingCents !== null ? { status: 'known', cents: breakdown.shippingCents } : { status: 'unknown' },
          tax: !booking && breakdown.taxCents !== null ? { status: 'known', cents: breakdown.taxCents } : { status: 'unknown' },
        },
        ...(imported ? { importProof: imported.proof } : {}),
        ...(bookingConfirmed ? { bookingTotalConfirmed: true } : {}),
      }
    : reusableOffer?.selection ?? (initial?.offer ? null : undefined);
  const subtotalInfo = offerDraft ? knownOfferSubtotalCents(offerDraft.preview) : null;

  const isNewWithGroupName = !initial && !revision && Boolean(groupName?.trim());
  const submitLabel = isNewWithGroupName ? `Send to ${groupName!.trim()}` : 'Save';
  const termsInvalid = (
    bookingNeedsConfirmation || activeMembers.length === 0
    || (breakdown.hasAnyPart && !breakdown.valid)
    || urlError !== null
    || budgetError !== null
    || splitPreview.status === 'invalid-total'
    || splitPreview.status === 'no-participants'
    || splitPreview.status === 'invalid-custom'
    || (revision && parsedTotalCents === null)
  );

  const previewToneClass =
    splitPreview.status === 'ready' || splitPreview.status === 'zero-total'
      ? 'proposal-preview-status is-ready'
      : splitPreview.status === 'empty-total'
        ? 'proposal-preview-status is-muted'
        : 'proposal-preview-status is-warn';

  const allSharesValid = activeParticipants.every(member => tryParseCents(shareValues[member.id] ?? '') !== null);
  const allocatedCents = activeParticipants.reduce((sum, member) => sum + (tryParseCents(shareValues[member.id] ?? '') ?? 0), 0);
  const diffCents = parsedTotalCents !== null ? parsedTotalCents - allocatedCents : null;
  const canCoverRemaining = customUnit === 'amount' && parsedTotalCents !== null && diffCents !== null && diffCents > 0 && allSharesValid && activeParticipants.length > 0;

  function coverRemaining(userId: string) {
    if (!diffCents || diffCents <= 0) return;
    const current = tryParseCents(shareValues[userId] ?? '');
    if (current === null) return;
    setSplitError('');
    setSharesDirty(true);
    setShareValues(prev => ({ ...prev, [userId]: dollars(current + diffCents) }));
  }

  function splitRemainingEqually() {
    if (!diffCents || diffCents <= 0 || activeParticipants.length === 0) return;
    const extras = new Map(allocate(diffCents, activeParticipants.map(m => m.id), { mode: 'equal' }).map(s => [s.userId, s.amountCents]));
    setSplitError('');
    setSharesDirty(true);
    setShareValues(prev => {
      const next = { ...prev };
      for (const member of activeParticipants) {
        const current = tryParseCents(prev[member.id] ?? '');
        if (current !== null) next[member.id] = dollars(current + (extras.get(member.id) ?? 0));
      }
      return next;
    });
  }

  return (
    <div className="prompt-card proposal-form-card">
      <div className="proposal-form-topbar">
        <p className="proposal-form-guidance">
          Manual prices and links are unverified estimates — your group reviews before buying.
        </p>
        {!offerDraft && (
          <div className="discovery-mode-switch proposal-entry-switch" role="group" aria-label="Proposal entry mode">
            <button
              type="button"
              aria-pressed={!pickerOpen}
              className={!pickerOpen ? 'mode-tab is-active' : 'mode-tab'}
              onClick={() => { setManualSeed(null); setPickerOpen(false); }}
            >
              Manual entry
            </button>
            <button
              type="button"
              aria-pressed={pickerOpen}
              className={pickerOpen ? 'mode-tab is-active' : 'mode-tab'}
              onClick={() => { setManualSeed(null); setPickerOpen(true); }}
            >
              Sourced offer
            </button>
          </div>
        )}
      </div>

      {offerDraft && offerMatchesUrl ? (
        <div className="attached-offer-box space-y-2">
          <OfferSummary offer={offerDraft.preview} compact />
          <div className="row-actions">
            <button type="button" className="ghost-button" onClick={() => { setManualSeed(null); setPickerOpen(open => !open); }}>
              {pickerOpen ? 'Close offer search' : 'Change offer'}
            </button>
            <button type="button" className="ghost-button" onClick={() => { setManualSeed(offerToManual(offerDraft.preview)); setPickerOpen(true); }}>
              Edit as manual estimate
            </button>
            <button type="button" className="danger-ghost-button" onClick={() => { setOfferDraft(null); setManualSeed(null); }}>
              Remove offer
            </button>
          </div>
        </div>
      ) : offerDraft && !offerMatchesUrl ? (
        <div className="row-actions">
          <button type="button" className="ghost-button" onClick={() => { setManualSeed(null); setPickerOpen(open => !open); }}>
            {pickerOpen ? 'Hide product discovery' : 'Find or enter a sourced offer'}
          </button>
          <p className="prompt-muted">Product link changed — the previous offer snapshot will be detached on save.</p>
        </div>
      ) : null}

      {pickerOpen && (
        <DiscoveryPanel
          key={manualSeed ? `manual-${manualSeed.url}` : 'search'}
          heading="Select an offer for this proposal"
          headingLevel={3}
          actionLabel="Use this offer"
          defaultManualOpen={!!manualSeed}
          initialManual={manualSeed}
          onSelectOffer={applyOffer}
        />
      )}

      <form onSubmit={submit} className="proposal-form-layout" onChangeCapture={event => {
        const field = event.target;
        if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
          formEdits.current.add(field.name);
          delete sourceValues.current[field.name as SourceField];
        }
      }}>
        <div className="proposal-form-fields">
          <div className="space-y-2">
            <div className={linkAutofillEnabled ? 'proposal-link-row' : undefined}>
              <label className="proposal-field">
                <span>Product link <span className="proposal-optional">(optional)</span></span>
                <input name="url" type="url" value={urlText}
                  onChange={event => {
                    const nextValue = event.target.value;
                    const pasted = (event.nativeEvent as InputEvent).inputType === 'insertFromPaste';
                    const nextUrl = cleanImportUrl(nextValue);
                    const sameUrl = nextUrl !== null && nextUrl.href === cleanImportUrl(urlText)?.href;
                    if (!sameUrl) {
                      const previous = discardSourceValues();
                      formEdits.current = new Set();
                      clearImport();
                      setBookingLink(false);
                      if (!sameImportLocation(urlText, nextValue)) setRecognizedBookingLink(false);
                      const suggestions = suggestLinkDetails(nextValue);
                      for (const name of ['item', 'merchant'] as const) {
                        const { value, set } = importFields[name];
                        if (suggestions[name] && (!value.trim() || value === previous[name])) {
                          sourceValues.current[name] = suggestions[name];
                          set(suggestions[name]);
                        }
                      }
                    }
                    setUrlText(nextValue);
                    if (linkAutofillEnabled && pasted) {
                      if (!sameUrl || autoImportTimer.current === null) scheduleAutoImport(nextValue);
                      if (!nextUrl && nextValue.trim()) setImportStatus(importMessages.invalid);
                    }
                  }}
                  placeholder="https://merchant.example/item" maxLength={2048} required={false}
                  aria-invalid={urlError ? true : undefined} />
              </label>
              {linkAutofillEnabled && <button type="button" className="ghost-button" disabled={!urlText.trim() || importBusy || busy} onClick={() => void importLink()}>
                {importBusy ? 'Importing…' : importStatus ? 'Retry' : 'Import'}
              </button>}
            </div>
            {urlError && <p role="alert" className="error-text proposal-inline-error">{urlError}</p>}
            {linkAutofillEnabled && importStatus && <p className="prompt-muted" role="status">{importStatus}</p>}
            {linkAutofillEnabled && imported && <div className="prompt-muted space-y-1">
              <p>Source: {new URL(imported.observation.sourceUrl).hostname} · <time dateTime={imported.observation.observedAt}>{new Date(imported.observation.observedAt).toLocaleString()}</time></p>
              {imported.observation.priceCents !== undefined && <p>Observed USD estimate: ${dollars(imported.observation.priceCents)}. Check shipping, tax, and the all-in total.</p>}
              {imported.observation.warnings.includes('ambiguous') && <p>Multiple or conflicting prices were found. Enter the price for your selection.</p>}
              {imported.observation.warnings.includes('currency') && <p>A single USD price was unavailable. Enter your USD estimate.</p>}
              {imported.observation.availability && <p>Observed availability: {imported.observation.availability.replaceAll('-', ' ')}</p>}
              {!booking && <button type="button" className="text-button" onClick={() => { sourceValues.current = {}; clearImport(); }}>Use manual estimate</button>}
            </div>}
          </div>
          <div className="proposal-row-title-merchant">
            <div className="proposal-field min-w-0">
              <div className="proposal-label-line">
                <label htmlFor={itemInputId}>Item</label>
                <span className="required-mark" aria-hidden="true">*</span>
              </div>
              <input id={itemInputId} name="item" value={itemText} onChange={event => setItemText(event.target.value)} maxLength={200} required
                aria-describedby={hasLocalTitle ? 'proposal-item-url-suggestion' : undefined} />
              {hasLocalTitle && <p className="prompt-muted" id="proposal-item-url-suggestion">Suggested from the link. Check the item name.</p>}
            </div>
            <label className="proposal-field">
              <span className="proposal-label-line">Merchant <span className="proposal-optional">(optional)</span></span>
              <input name="merchant" value={merchantText} onChange={event => setMerchantText(event.target.value)} maxLength={100} placeholder="Store name" />
            </label>
          </div>

          <div className="proposal-row-costs">
            <label className="proposal-field">
              <span>Item price ($)</span>
              <input
                name="itemPrice"
                inputMode="decimal"
                value={itemPriceText}
                onChange={event => handleBreakdownChange('price', event.target.value)}
                placeholder="0.00"
              />
            </label>
            <label className="proposal-field">
              <span>Shipping ($)</span>
              <input
                name="shipping"
                inputMode="decimal"
                value={shippingText}
                onChange={event => handleBreakdownChange('shipping', event.target.value)}
                placeholder="0.00"
              />
            </label>
            <div className="proposal-field">
              <div className="proposal-tax-head">
                <label htmlFor="proposal-tax-input">Tax ({taxUnit === 'percent' ? '%' : '$'})</label>
                <div className="discovery-mode-switch proposal-tax-switch" role="group" aria-label="Tax input mode">
                  <button type="button" aria-pressed={taxUnit === 'amount'} className={taxUnit === 'amount' ? 'mode-tab is-active' : 'mode-tab'} onClick={() => changeTaxUnit('amount')}>$</button>
                  <button type="button" aria-pressed={taxUnit === 'percent'} className={taxUnit === 'percent' ? 'mode-tab is-active' : 'mode-tab'} onClick={() => changeTaxUnit('percent')}>%</button>
                </div>
              </div>
              <input
                id="proposal-tax-input"
                name="tax"
                inputMode="decimal"
                value={taxText}
                onChange={event => handleBreakdownChange('tax', event.target.value)}
                placeholder={taxUnit === 'percent' ? '8.25' : '0.00'}
                aria-invalid={breakdown.hasAnyPart && !breakdown.valid && breakdown.error?.startsWith('Tax:') ? true : undefined}
              />
            </div>
          </div>

          {taxUnit === 'percent' && (
            <div className="proposal-tax-options">
              <label className="proposal-tax-shipping-toggle">
                <input
                  type="checkbox"
                  checked={taxShipping}
                  onChange={event => handleTaxShippingChange(event.target.checked)}
                />
                <span>Include shipping in tax</span>
              </label>
              {breakdown.valid && breakdown.taxCents !== null && (
                <span className="prompt-muted proposal-tax-computed">= ${dollars(breakdown.taxCents)} tax</span>
              )}
            </div>
          )}

          <div className="proposal-row-totals">
            <label className="proposal-field proposal-field-computed">
              <span className="proposal-label-line">
                <span>Estimated total ($)</span>
                {breakdown.hasAnyPart && breakdown.valid && totalIsDerived.current && (
                  <span className="proposal-auto-pill" aria-hidden="true">Auto</span>
                )}
              </span>
              <input
                name="total"
                className={breakdown.hasAnyPart && breakdown.valid && totalIsDerived.current ? 'proposal-computed-input' : 'proposal-computed-input is-editable'}
                inputMode="decimal"
                value={totalText}
                onChange={event => handleTotalChange(event.target.value)}
                required={revision}
                aria-invalid={breakdown.hasAnyPart && !breakdown.valid ? true : undefined}
                placeholder="Auto-calculated"
              />
            </label>
            <div className="proposal-field">
              <div className="proposal-label-line">
                <label htmlFor={budgetInputId}>Budget ($)</label>
                <span className="required-mark" aria-hidden="true">*</span>
              </div>
              <input
                id={budgetInputId}
                name="budget"
                inputMode="decimal"
                value={budgetText}
                onChange={event => setBudgetText(event.target.value)}
                required
                aria-invalid={budgetError ? true : undefined}
              />
            </div>
          </div>

          {breakdown.hasAnyPart && !breakdown.valid && breakdown.error && (
            <p role="alert" className="error-text proposal-inline-error">{breakdown.error}</p>
          )}
          {budgetError && (
            <p role="alert" className="error-text proposal-inline-error">{budgetError}</p>
          )}
          {subtotalInfo?.hasUnknownFees && (
            <p className="prompt-muted proposal-inline-note">
              This offer has unknown shipping or tax — enter your own estimated all-in total above before submitting.
            </p>
          )}

          {!knownBooking && urlText.trim() && <label className="flex items-start gap-2">
            <input type="checkbox" checked={bookingLink} onChange={event => { setBookingLink(event.target.checked); setBookingConfirmed(false); }} />
            This link is for a booking
          </label>}
          {booking && <label className="flex items-start gap-2">
            <input type="checkbox" checked={bookingConfirmed} onChange={event => setBookingConfirmed(event.target.checked)} />
            I checked the full booking total in USD for the dates and guest count, including fees and taxes.
          </label>}
          {booking && !bookingUrl && <p role="alert" className="error-text">Enter a public HTTPS booking link.</p>}

          <label className="proposal-field">
            <span>Requirements</span>
            <textarea name="requirements" rows={2} defaultValue={initial?.requirements ?? initialRequirements} maxLength={4000}
              onChange={() => setBookingConfirmed(false)} />
          </label>

          <div className="proposal-row-participants">
            <fieldset className="proposal-participants-fieldset">
              <legend className="prompt-label">Participants</legend>
              <div className="proposal-participant-chips">
                {members.map(member => {
                  const checked = participants.includes(member.id);
                  return (
                    <label
                      className={checked ? 'participant-chip is-selected' : 'participant-chip'}
                      key={member.id}
                    >
                      <input
                        type="checkbox"
                        name="participant"
                        value={member.id}
                        checked={checked}
                        onChange={event => toggleParticipant(member.id, event.target.checked)}
                      />
                      <span className="member-avatar participant-chip-avatar" aria-hidden="true">
                        {memberInitial(member.name)}
                      </span>
                      <span className="participant-chip-name">{member.name}</span>
                    </label>
                  );
                })}
                {guestFormMembers.map(guest => {
                  const checked = participants.includes(guest.id);
                  return (
                    <label
                      className={checked ? 'participant-chip is-selected' : 'participant-chip'}
                      key={guest.id}
                    >
                      <input
                        type="checkbox"
                        name="groupGuest"
                        value={guest.rawId}
                        checked={checked}
                        onChange={event => toggleParticipant(guest.id, event.target.checked)}
                      />
                      <span className="member-avatar participant-chip-avatar" aria-hidden="true">
                        {memberInitial(guest.name)}
                      </span>
                      <span className="participant-chip-name">{guest.name}</span>
                      <span className="guest-kind-tag">Guest</span>
                    </label>
                  );
                })}
                {existingGuestFormMembers.map(guest => (
                  <label className="participant-chip is-selected" key={guest.id}>
                    <input type="checkbox" checked disabled readOnly />
                    <span className="member-avatar participant-chip-avatar" aria-hidden="true">
                      {memberInitial(guest.name)}
                    </span>
                    <span className="participant-chip-name">{guest.name}</span>
                    <span className="guest-kind-tag">Guest</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="proposal-split-controls">
              <label className="proposal-field">
                <span>Split</span>
                <select name="mode" value={mode} onChange={event => changeSplitMode(event.target.value as 'equal' | 'custom')}>
                  <option value="equal">Equal</option>
                  <option value="custom">Custom</option>
                </select>
              </label>
              {revision && (
                <label className="proposal-field">
                  <span>Buyer</span>
                  <select name="buyer" defaultValue={initial?.buyerId ?? ''} required>
                    <option value="">Select a buyer</option>
                    {activeMembers.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
                  </select>
                </label>
              )}
            </div>
          </div>

          {mode === 'custom' && (
            <div className="custom-split-panel proposal-custom-panel space-y-2">
              <div className="row-actions">
                <div className="discovery-mode-switch" role="group" aria-label="Custom split input mode">
                  <button type="button" aria-pressed={customUnit === 'amount'} className={customUnit === 'amount' ? 'mode-tab is-active' : 'mode-tab'} onClick={() => changeCustomUnit('amount')}>Amount ($)</button>
                  <button type="button" aria-pressed={customUnit === 'percent'} className={customUnit === 'percent' ? 'mode-tab is-active' : 'mode-tab'} onClick={() => changeCustomUnit('percent')}>Percent (%)</button>
                </div>
                <button type="button" className="text-button" onClick={resetToEqual}>Reset to equal</button>
                {canCoverRemaining && (
                  <button type="button" className="text-button" onClick={splitRemainingEqually}>Split remaining equally</button>
                )}
              </div>
              {activeParticipants.map(member => {
                const guestMeta = guestRawIdByKey.get(member.id);
                const shareInputName = guestMeta
                  ? (guestMeta.existing ? `existing-guest-share-${guestMeta.rawId}` : `guest-share-${guestMeta.rawId}`)
                  : `share-${member.id}`;
                const shareValue = shareValues[member.id] ?? '';
                const shareCents = tryParseCents(shareValue);
                const pctValue = percentValues[member.id] ?? '';
                const pctLabel = shareCents !== null && parsedTotalCents !== null ? formatSharePercent(shareCents, parsedTotalCents) : '—';
                return (
                  <div key={member.id} className="custom-split-row">
                    {customUnit === 'amount' ? (
                      <>
                        <label className="block">{member.name} share ($)<input name={shareInputName} inputMode="decimal" value={shareValue} required={!!totalText.trim()} onChange={event => handleShareChange(member.id, event.target.value)} /></label>
                        <div className="custom-split-trailing">
                          {canCoverRemaining && (
                            <button
                              type="button"
                              className="custom-split-cover"
                              aria-label={`Cover remaining for ${member.name}`}
                              onClick={() => coverRemaining(member.id)}
                            >
                              +${dollars(diffCents)}
                            </button>
                          )}
                          <output className="custom-split-indicator" aria-label={`${member.name} percentage`}>{pctLabel}</output>
                        </div>
                      </>
                    ) : (
                      <>
                        <label className="block">{member.name} share (%)<input inputMode="decimal" value={pctValue} required={!!totalText.trim()} onChange={event => handlePercentChange(member.id, event.target.value)} /></label>
                        <input type="hidden" name={shareInputName} value={shareValue} />
                        <output className="custom-split-indicator" aria-label={`${member.name} amount`}>{shareCents !== null ? `$${dollars(shareCents)}` : '—'}</output>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {splitError && <p role="alert" className="error-text">{splitError}</p>}

          <div className="proposal-form-actions">
            <button type="submit" className="ink-button" disabled={busy || saveDisabled || termsInvalid}>
              {submitLabel}
            </button>
            <button type="button" className="ghost-button" disabled={busy} onClick={onCancel}>Cancel</button>
          </div>
        </div>

        <aside className="proposal-split-preview" aria-label="Live split preview">
          <div className="proposal-preview-header">
            <p className="prompt-label">Live split preview</p>
            <span className="proposal-preview-mode">{mode === 'equal' ? 'Equal' : 'Custom'}</span>
          </div>

          <div className="proposal-preview-total">
            <span className="proposal-preview-total-label">Estimated total</span>
            <output className="proposal-preview-total-value" aria-label="Preview estimated total">
              {splitPreview.totalCents === null ? 'Pending' : `$${dollars(splitPreview.totalCents)}`}
            </output>
          </div>

          {breakdown.hasAnyPart && breakdown.valid && (
            <dl className="proposal-preview-breakdown">
              <div><dt>Item</dt><dd>{breakdown.priceCents !== null ? `$${dollars(breakdown.priceCents)}` : '—'}</dd></div>
              <div><dt>Shipping</dt><dd>{breakdown.shippingCents !== null ? `$${dollars(breakdown.shippingCents)}` : '$0.00'}</dd></div>
              <div><dt>Tax</dt><dd>{breakdown.taxCents !== null ? `$${dollars(breakdown.taxCents)}` : '$0.00'}</dd></div>
            </dl>
          )}

          {merchantText.trim() && (
            <p className="proposal-preview-merchant">Merchant: {merchantText.trim()}</p>
          )}

          <p className={previewToneClass} aria-live="polite" role={splitPreview.status === 'invalid-total' || splitPreview.status === 'no-participants' ? 'alert' : undefined}>
            {splitPreview.message}
          </p>

          {splitPreview.shares.length > 0 && (
            <ul className="proposal-preview-list" aria-label="Estimated participant shares">
              {splitPreview.shares.map(share => (
                <li key={share.userId} className="proposal-preview-row">
                  <span className="proposal-preview-person">
                    <span className="member-avatar proposal-preview-avatar" aria-hidden="true">
                      {memberInitial(share.name)}
                    </span>
                    <span className="proposal-preview-name">
                      {share.name}
                      {share.hasRemainderCent && (
                        <span className="proposal-remainder-badge" title="Includes +1¢ remainder rounding">+1¢</span>
                      )}
                    </span>
                  </span>
                  <span className="proposal-preview-amount">${dollars(share.amountCents)}</span>
                </li>
              ))}
              {mode === 'custom' && splitPreview.unallocatedCents > 0 && (
                <li className="proposal-preview-row is-unallocated">
                  <span className="proposal-preview-name">Unallocated</span>
                  <span className="proposal-preview-amount">${dollars(splitPreview.unallocatedCents)}</span>
                </li>
              )}
              {mode === 'custom' && splitPreview.unallocatedCents < 0 && (
                <li className="proposal-preview-row is-overallocated">
                  <span className="proposal-preview-name">Overallocated</span>
                  <span className="proposal-preview-amount">+${dollars(-splitPreview.unallocatedCents)}</span>
                </li>
              )}
            </ul>
          )}

          <p className="proposal-preview-disclaimer">
            Selecting members proposes involvement only — no one is charged or approves on their behalf.
          </p>
        </aside>
      </form>
    </div>
  );
}
