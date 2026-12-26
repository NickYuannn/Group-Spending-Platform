import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PAYOUT_NOT_VERIFIED_NOTICE } from '../shared/payout.js';
import { PAYMENT_LINK_RETURN_REMINDER, PAYMENT_LINK_WARNING } from '../shared/paymentLinks.js';
import { PaymentLinksPanel } from './PaymentLinksPanel.js';

const snapshot = {
  recipientDisplayName: 'Alice Organizer',
  methods: [
    { method: 'venmo' as const, handle: 'alice_smith', label: 'Primary' },
    { method: 'paypal' as const, handle: 'Alice123', label: null },
    { method: 'cashapp' as const, handle: 'Alice99', label: null },
    { method: 'paypal_pool' as const, handle: 'https://www.paypal.com/pools/c/8xAbCdEf12', label: 'Pool' },
    { method: 'zelle' as const, handle: 'alice@example.com', label: null },
  ],
};

function render(overrides: Partial<Parameters<typeof PaymentLinksPanel>[0]> = {}): string {
  return renderToStaticMarkup(createElement(PaymentLinksPanel, {
    proposalStatus: 'PURCHASE_REPORTED',
    obligationStatus: 'UNPAID',
    outstandingCents: 1250,
    isStaleVersion: false,
    isRevoked: false,
    snapshot,
    ...overrides,
  }));
}

describe('PaymentLinksPanel SSR rendering (#103)', () => {
  it('renders allowlisted external links with target=_blank and rel=noopener noreferrer, exact USD, warnings, and copy buttons', () => {
    const html = render();
    expect(html).toContain('Pay Alice Organizer');
    expect(html).toContain('$12.50 USD');
    expect(html).toContain(PAYOUT_NOT_VERIFIED_NOTICE);
    expect(html).toContain(PAYMENT_LINK_WARNING);
    expect(html).toContain(PAYMENT_LINK_RETURN_REMINDER.replaceAll('"', '&quot;'));

    expect(html).toContain('href="https://venmo.com/alice_smith?txn=pay&amp;amount=12.50&amp;note=Group%20purchase%20share"');
    expect(html).toContain('href="https://www.paypal.com/paypalme/Alice123/12.50USD"');
    expect(html).toContain('href="https://cash.app/$Alice99/12.50"');
    expect(html).toContain('href="https://www.paypal.com/pools/c/8xAbCdEf12"');

    const anchorTags = html.match(/<a\b[^>]*>/g) ?? [];
    expect(anchorTags).toHaveLength(4); // Venmo, PayPal.Me, Cash App, PayPal Pool — NOT Zelle!
    for (const tag of anchorTags) {
      expect(tag).toContain('target="_blank"');
      expect(tag).toContain('rel="noopener noreferrer"');
      expect(tag).not.toContain('onclick=');
    }

    expect(html).toContain('User-provided link');
    expect(html).toContain('Copy only');
    expect(html).toContain('Copy recipient');
    expect(html).toContain('Copy amount');
    expect(html).toContain('Copy details');
    expect(html).toContain('break-all');
  });

  it('renders Zelle strictly as copy-only with zero <a> anchor', () => {
    const html = render({
      snapshot: {
        recipientDisplayName: 'Alice Organizer',
        methods: [{ method: 'zelle', handle: 'alice@example.com', label: null }],
      },
    });
    expect(html).not.toContain('<a ');
    expect(html).toContain('Copy only');
    expect(html).toContain('alice@example.com');
    expect(html).toContain('$12.50 USD');
    expect(html).toContain('Copy recipient');
    expect(html).toContain('Copy amount');
    expect(html).toContain('Copy details');
  });

  it('renders PayPal Pool without appending unverified query parameters and with user-provided label', () => {
    const html = render({
      snapshot: {
        recipientDisplayName: 'Alice Organizer',
        methods: [{ method: 'paypal_pool', handle: 'https://www.paypal.com/pools/c/8xAbCdEf12', label: null }],
      },
    });
    expect(html).toContain('href="https://www.paypal.com/pools/c/8xAbCdEf12"');
    expect(html).not.toContain('pools/c/8xAbCdEf12?');
    expect(html).toContain('User-provided link');
    expect(html).toContain('cannot be prefilled');
  });

  it('renders unavailable notice with zero payment links for stale, cancelled, expired, revoked, satisfied, or missing-snapshot states', () => {
    const cases: Array<[string, Partial<Parameters<typeof PaymentLinksPanel>[0]>]> = [
      ['stale', { isStaleVersion: true }],
      ['cancelled', { proposalStatus: 'CANCELLED' }],
      ['expired', { proposalStatus: 'EXPIRED' }],
      ['revoked', { isRevoked: true }],
      ['draft', { proposalStatus: 'DRAFT' }],
      ['negotiating', { proposalStatus: 'NEGOTIATING' }],
      ['confirmed', { obligationStatus: 'CONFIRMED', outstandingCents: 0 }],
      ['refunded', { obligationStatus: 'REFUNDED', outstandingCents: 0 }],
      ['zero balance', { outstandingCents: 0 }],
      ['missing snapshot', { snapshot: null }],
      ['explicit disabledReason', { disabledReason: 'Guest reporting is inactive.' }],
    ];

    for (const [label, overrides] of cases) {
      const html = render(overrides);
      expect(html, label).not.toContain('<a ');
      expect(html, label).toContain('Unavailable');
    }
  });

  it('does not render invalid/injected handles from a tampered snapshot', () => {
    const html = render({
      snapshot: {
        recipientDisplayName: 'Alice Organizer',
        methods: [
          { method: 'paypal_pool', handle: 'javascript:alert(1)', label: 'Bad' },
          { method: 'venmo', handle: 'alice/../../evil', label: 'Bad2' },
        ],
      },
    });
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('Unavailable');
  });
});
