import { describe, expect, it } from 'vitest';
import {
  affiliateClickSchema,
  affiliateCommissionSchema,
  rankOffersWithoutAffiliateBias,
  resolveAffiliateLink,
  summarizeAffiliateEvents,
  type AffiliateProgramConfig,
} from './affiliate.js';

const eligibleProgram: AffiliateProgramConfig = {
  programId: 'prog-example',
  merchant: 'Example Store',
  allowedHosts: ['example-store.test'],
  eligible: true,
  disclosureText: 'Commission disclosure: we may earn a small referral fee at no extra cost to you.',
  queryParamName: 'ref',
  queryParamValue: 'groupbuy-mvp',
};

describe('disclosed affiliate link support (#17)', () => {
  it('uses affiliate link only when eligible, HTTPS, host-matched, and disclosed; otherwise falls back to ordinary URL', () => {
    const ok = resolveAffiliateLink('https://www.example-store.test/microwave?color=black', [eligibleProgram]);
    expect(ok.isAffiliate).toBe(true);
    expect(ok.programId).toBe('prog-example');
    expect(ok.url).toContain('ref=groupbuy-mvp');
    expect(ok.url).toContain('color=black');
    expect(ok.disclosureText).toMatch(/commission disclosure/i);

    const ineligible = resolveAffiliateLink('https://example-store.test/item', [
      { ...eligibleProgram, eligible: false },
    ]);
    expect(ineligible).toEqual({
      url: 'https://example-store.test/item',
      isAffiliate: false,
      programId: null,
      disclosureText: null,
      fallbackReason: 'program_not_eligible',
    });

    const noDisclosure = resolveAffiliateLink('https://example-store.test/item', [
      { ...eligibleProgram, disclosureText: '   ' },
    ]);
    expect(noDisclosure.isAffiliate).toBe(false);
    expect(noDisclosure.fallbackReason).toBe('missing_disclosure');

    const httpOnly = resolveAffiliateLink('http://example-store.test/item', [eligibleProgram]);
    expect(httpOnly.isAffiliate).toBe(false);
    expect(httpOnly.fallbackReason).toBe('https_required');

    const unknownHost = resolveAffiliateLink('https://other-merchant.test/item', [eligibleProgram]);
    expect(unknownHost.isAffiliate).toBe(false);
    expect(unknownHost.fallbackReason).toBe('no_program');
    expect(() => resolveAffiliateLink('javascript:alert(1)', [eligibleProgram])).toThrow();
  });

  it('never biases offer ranking toward affiliate links or higher commissions', () => {
    const ranked = rankOffersWithoutAffiliateBias([
      { title: 'Expensive High Commission', merchant: 'Store A', priceCents: 12000, isAffiliate: true, commissionRateBps: 1500 },
      { title: 'Best Value Ordinary', merchant: 'Store B', priceCents: 8900, isAffiliate: false, commissionRateBps: 0 },
      { title: 'Mid Value Affiliate', merchant: 'Store C', priceCents: 9900, isAffiliate: true, commissionRateBps: 500 },
    ]);
    expect(ranked.map(o => o.title)).toEqual([
      'Best Value Ordinary',
      'Mid Value Affiliate',
      'Expensive High Commission',
    ]);
  });

  it('separates referral clicks from confirmed commissions and validates schemas strictly', () => {
    expect(
      summarizeAffiliateEvents([
        { eventKind: 'click', isAffiliate: true, commissionCents: null },
        { eventKind: 'click', isAffiliate: false, commissionCents: null },
        { eventKind: 'confirmed_commission', isAffiliate: true, commissionCents: 300 },
        { eventKind: 'confirmed_commission', isAffiliate: false, commissionCents: 999 },
      ]),
    ).toEqual({
      totalClicks: 2,
      affiliateClicks: 1,
      ordinaryClicks: 1,
      confirmedCommissionCount: 1,
      confirmedCommissionCents: 300,
    });

    expect(
      affiliateClickSchema.safeParse({
        merchant: 'Example',
        destinationUrl: 'https://example.test/p',
        idempotencyKey: 'click-12345678',
        commissionCents: 500, // rejected on click schema!
      }).success,
    ).toBe(false);

    expect(
      affiliateCommissionSchema.safeParse({
        merchant: 'Example',
        programId: 'prog-1',
        destinationUrl: 'https://example.test/p',
        commissionCents: -1,
        idempotencyKey: 'comm-12345678',
      }).success,
    ).toBe(false);
  });
});
