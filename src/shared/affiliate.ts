import { z } from 'zod';
import { centsSchema } from './allocation.js';
import { isValidMerchantUrl } from './checkout.js';
import { idempotencyKeySchema } from './sandbox.js';

export type AffiliateProgramConfig = {
  programId: string;
  merchant: string;
  allowedHosts: readonly string[];
  eligible: boolean;
  disclosureText: string;
  queryParamName: string;
  queryParamValue: string;
};

export type ResolvedAffiliateLink = {
  url: string;
  isAffiliate: boolean;
  programId: string | null;
  disclosureText: string | null;
  fallbackReason: string | null;
};

export const affiliateClickSchema = z
  .object({
    offerId: z.uuid().nullable().optional(),
    proposalId: z.uuid().nullable().optional(),
    merchant: z.string().trim().min(1).max(120),
    destinationUrl: z.url().max(2048).refine(val => isValidMerchantUrl(val), 'Expected HTTP(S) URL'),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const affiliateCommissionSchema = z
  .object({
    offerId: z.uuid().nullable().optional(),
    proposalId: z.uuid().nullable().optional(),
    merchant: z.string().trim().min(1).max(120),
    programId: z.string().trim().min(1).max(120),
    destinationUrl: z.url().max(2048).refine(val => isValidMerchantUrl(val), 'Expected HTTP(S) URL'),
    commissionCents: centsSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

/**
 * Resolves an affiliate referral URL only when program eligibility is explicitly confirmed
 * AND the destination host matches the program's allowlist. Always falls back cleanly to
 * the ordinary merchant URL otherwise. Never alters offer ranking.
 */
export function resolveAffiliateLink(
  destinationUrl: string,
  programs: readonly AffiliateProgramConfig[],
): ResolvedAffiliateLink {
  if (!isValidMerchantUrl(destinationUrl)) {
    throw new Error('Expected a valid HTTP(S) merchant URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(destinationUrl);
  } catch {
    return {
      url: destinationUrl,
      isAffiliate: false,
      programId: null,
      disclosureText: null,
      fallbackReason: 'invalid_url',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      url: destinationUrl,
      isAffiliate: false,
      programId: null,
      disclosureText: null,
      fallbackReason: 'https_required',
    };
  }

  const host = parsed.hostname.toLowerCase();
  const matched = programs.find(program =>
    program.allowedHosts.some(allowed => {
      const normalized = allowed.toLowerCase();
      return host === normalized || host.endsWith(`.${normalized}`);
    }),
  );

  if (!matched) {
    return {
      url: destinationUrl,
      isAffiliate: false,
      programId: null,
      disclosureText: null,
      fallbackReason: 'no_program',
    };
  }

  if (!matched.eligible) {
    return {
      url: destinationUrl,
      isAffiliate: false,
      programId: null,
      disclosureText: null,
      fallbackReason: 'program_not_eligible',
    };
  }

  if (!matched.disclosureText.trim()) {
    return {
      url: destinationUrl,
      isAffiliate: false,
      programId: null,
      disclosureText: null,
      fallbackReason: 'missing_disclosure',
    };
  }

  const tagged = new URL(parsed.toString());
  tagged.searchParams.set(matched.queryParamName, matched.queryParamValue);
  return {
    url: tagged.toString(),
    isAffiliate: true,
    programId: matched.programId,
    disclosureText: matched.disclosureText.trim(),
    fallbackReason: null,
  };
}

export type AffiliateEventRecord = {
  eventKind: 'click' | 'confirmed_commission';
  isAffiliate: boolean;
  commissionCents: number | null;
};

/**
 * Separates referral clicks from confirmed commissions so clicks never inflate revenue reporting.
 */
export function summarizeAffiliateEvents(events: readonly AffiliateEventRecord[]): {
  totalClicks: number;
  affiliateClicks: number;
  ordinaryClicks: number;
  confirmedCommissionCount: number;
  confirmedCommissionCents: number;
} {
  let totalClicks = 0;
  let affiliateClicks = 0;
  let ordinaryClicks = 0;
  let confirmedCommissionCount = 0;
  let confirmedCommissionCents = 0;

  for (const event of events) {
    if (event.eventKind === 'click') {
      totalClicks += 1;
      if (event.isAffiliate) affiliateClicks += 1;
      else ordinaryClicks += 1;
    } else if (event.eventKind === 'confirmed_commission' && event.isAffiliate && event.commissionCents !== null) {
      confirmedCommissionCount += 1;
      confirmedCommissionCents += event.commissionCents;
    }
  }

  return {
    totalClicks,
    affiliateClicks,
    ordinaryClicks,
    confirmedCommissionCount,
    confirmedCommissionCents,
  };
}

/**
 * Consumer-value offer ordering: sorts strictly by known all-in/base price ascending,
 * then merchant/title tie-breaker. Explicitly ignores affiliate status or commission rate.
 */
export function rankOffersWithoutAffiliateBias<
  T extends { priceCents: number; title: string; merchant: string; isAffiliate?: boolean; commissionRateBps?: number },
>(offers: readonly T[]): T[] {
  return offers.slice().sort((a, b) => {
    if (a.priceCents !== b.priceCents) return a.priceCents - b.priceCents;
    const merchantCmp = a.merchant.localeCompare(b.merchant);
    if (merchantCmp !== 0) return merchantCmp;
    return a.title.localeCompare(b.title);
  });
}
