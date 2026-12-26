import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PAYMENT_MEMO,
  MAX_PAYMENT_MEMO_LENGTH,
  PAYMENT_LINK_WARNING,
  buildPaymentLink,
  buildPaymentLinksForSnapshot,
  canShowPaymentLinks,
  formatCentsDecimal,
  formatCentsDisplay,
  paymentLinksUnavailableReason,
  sanitizePaymentMemo,
  verifyAllowedPaymentUrl,
} from './paymentLinks.js';

describe('payment link integer-cent formatting (#103)', () => {
  it('formats nonnegative integer cents strictly without floating-point arithmetic', () => {
    expect(formatCentsDecimal(0)).toBe('0.00');
    expect(formatCentsDecimal(5)).toBe('0.05');
    expect(formatCentsDecimal(10)).toBe('0.10');
    expect(formatCentsDecimal(100)).toBe('1.00');
    expect(formatCentsDecimal(1250)).toBe('12.50');
    expect(formatCentsDecimal(999999)).toBe('9999.99');
    expect(formatCentsDisplay(1250)).toBe('$12.50');
  });

  it('rejects negative, fractional, NaN, and infinite amounts', () => {
    for (const bad of [-1, -100, 12.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => formatCentsDecimal(bad)).toThrow();
    }
  });
});

describe('payment memo sanitization (#103)', () => {
  it('strips control chars, HTML/script blocks, URLs, invite/session tokens, emails, phones, and quotes', () => {
    expect(sanitizePaymentMemo('Dinner\n\tshare\u0000!')).toBe('Dinner share !');
    expect(sanitizePaymentMemo('<b>Grill</b> <script>alert(1)</script> split')).toBe('Grill split');
    expect(sanitizePaymentMemo('See https://evil.test/phish and www.bad.example now')).toBe('See and now');
    expect(sanitizePaymentMemo('Item #guest=secret123 #group-guest=abc #invite=xyz token=tok_999 octo_sess_42 ok')).toBe('Item ok');
    expect(sanitizePaymentMemo('Ping alice@example.com or (555) 123-4567 for coffee')).toBe('Ping or for coffee');
    expect(sanitizePaymentMemo('auth_token=supersecret "shared" `item`')).toBe('shared item');
  });

  it('returns empty string when nothing safe remains and truncates cleanly to <= 80 chars', () => {
    expect(sanitizePaymentMemo(undefined)).toBe('');
    expect(sanitizePaymentMemo('   ')).toBe('');
    expect(sanitizePaymentMemo('#guest=abc123 <script>alert(1)</script>')).toBe('');
    expect(sanitizePaymentMemo('Dinner (token=secret123) and /auth_token=xyz')).toBe('Dinner ( ) and /');
    expect(sanitizePaymentMemo('Link (invite=abc) (#guest=xyz)')).toBe('Link ( ) ( )');
    expect(verifyAllowedPaymentUrl('venmo', 'https://venmo.com/alice_1?txn=pay&amount=0.00')).toBe(false);
    expect(verifyAllowedPaymentUrl('paypal', 'https://www.paypal.com/paypalme/Alice/0.00USD')).toBe(false);
    expect(verifyAllowedPaymentUrl('cashapp', 'https://cash.app/$Alice/0.00')).toBe(false);
    expect(verifyAllowedPaymentUrl('paypal', 'https://www.paypal.com/paypalme/Alice/5.00USD?')).toBe(false);
    expect(verifyAllowedPaymentUrl('cashapp', 'https://cash.app/$Alice/5.00#')).toBe(false);
    const longMemo = 'Shared camping grill cookware propane lantern folding chairs cooler ice packs utensils';
    const sanitized = sanitizePaymentMemo(longMemo);
    expect(Array.from(sanitized).length).toBeLessThanOrEqual(MAX_PAYMENT_MEMO_LENGTH);
    expect(sanitized.length).toBeGreaterThan(0);
  });
});

describe('buildPaymentLink provider formats and allowlist (#103)', () => {
  it('builds exact allowlisted Venmo URL with encoded note and omits note when empty', () => {
    const withMemo = buildPaymentLink({
      method: 'venmo',
      handle: '@alice_smith-1',
      label: 'Primary',
      amountCents: 1250,
      currency: 'USD',
      memo: 'Grill share #guest=secret',
    });
    expect(withMemo.ok).toBe(true);
    if (!withMemo.ok) return;
    expect(withMemo.href).toBe('https://venmo.com/alice_smith-1?txn=pay&amount=12.50&note=Grill%20share');
    expect(withMemo.copyOnly).toBe(false);
    expect(withMemo.isUserProvidedLink).toBe(false);
    expect(withMemo.amountFormatted).toBe('$12.50');
    expect(withMemo.amountDecimal).toBe('12.50');
    expect(withMemo.copyAmountText).toBe('12.50');
    expect(withMemo.copyRecipientText).toBe('@alice_smith-1');
    expect(withMemo.copyText).toBe('Pay @alice_smith-1 $12.50 via Venmo — Grill share');
    expect(withMemo.warning).toBe(PAYMENT_LINK_WARNING);
    expect(withMemo.prefillCaveat.toLowerCase()).toContain('venmo');

    const emptyMemo = buildPaymentLink({
      method: 'venmo',
      handle: 'alice_smith-1',
      amountCents: 5,
      currency: 'USD',
      memo: '#invite=secret-token',
    });
    expect(emptyMemo.ok).toBe(true);
    if (!emptyMemo.ok) return;
    expect(emptyMemo.href).toBe('https://venmo.com/alice_smith-1?txn=pay&amount=0.05');
    expect(emptyMemo.copyText).toBe(`Pay @alice_smith-1 $0.05 via Venmo — ${DEFAULT_PAYMENT_MEMO}`);
  });

  it('builds exact PayPal.Me path format with USD suffix and no query params', () => {
    const res = buildPaymentLink({
      method: 'paypal',
      handle: 'https://paypal.me/Alice123',
      amountCents: 999999,
      currency: 'USD',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.href).toBe('https://www.paypal.com/paypalme/Alice123/9999.99USD');
    expect(res.copyText).toContain('$9999.99');
    expect(res.copyText).toContain('PayPal.Me');
  });

  it('builds exact Cash App web format with leading $ and decimal dollars', () => {
    const res = buildPaymentLink({
      method: 'cashapp',
      handle: '$Alice99',
      amountCents: 100,
      currency: 'USD',
      memo: 'Trip supplies',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.href).toBe('https://cash.app/$Alice99/1.00');
    expect(res.copyRecipientText).toBe('$Alice99');
    expect(res.copyText).toBe('Pay $Alice99 $1.00 via Cash App — Trip supplies');
  });

  it('preserves user-provided PayPal Pool URL without appending query params', () => {
    const poolUrl = 'https://www.paypal.com/pools/c/8xAbCdEf12';
    const res = buildPaymentLink({
      method: 'paypal_pool',
      handle: poolUrl,
      amountCents: 2500,
      currency: 'USD',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.href).toBe(poolUrl);
    expect(res.isUserProvidedLink).toBe(true);
    expect(res.providerLabel.toLowerCase()).toContain('user-provided link');
    expect(res.copyAmountText).toBe('25.00');
    expect(res.prefillCaveat.toLowerCase()).toContain('cannot be prefilled');
  });

  it('returns copy-only with href: null for Zelle emails and phones', () => {
    const emailRes = buildPaymentLink({
      method: 'zelle',
      handle: 'Alice.Smith@Example.COM',
      amountCents: 4205,
      currency: 'USD',
      memo: 'Groceries',
    });
    expect(emailRes.ok).toBe(true);
    if (!emailRes.ok) return;
    expect(emailRes.href).toBeNull();
    expect(emailRes.copyOnly).toBe(true);
    expect(emailRes.recipientFormatted).toBe('alice.smith@example.com');
    expect(emailRes.manualInstructions.toLowerCase()).toContain('zelle');
    expect(emailRes.copyText).toBe('Pay alice.smith@example.com $42.05 via Zelle — Groceries');

    const phoneRes = buildPaymentLink({
      method: 'zelle',
      handle: '+1 (555) 123-4567',
      amountCents: 1500,
      currency: 'USD',
    });
    expect(phoneRes.ok).toBe(true);
    if (!phoneRes.ok) return;
    expect(phoneRes.href).toBeNull();
    expect(phoneRes.copyOnly).toBe(true);
    expect(phoneRes.recipientFormatted).toBe('(555) 123-4567');
  });

  it('returns disabled/no-href state for zero amount and rejects negative/non-USD amounts', () => {
    const zero = buildPaymentLink({ method: 'venmo', handle: '@alice_1', amountCents: 0, currency: 'USD' });
    expect(zero.ok).toBe(false);
    expect(zero.disabled).toBe(true);
    expect(zero.href).toBeNull();
    if (!zero.ok) expect(zero.reason).toBe('non_positive_amount');

    const neg = buildPaymentLink({ method: 'venmo', handle: '@alice_1', amountCents: -50, currency: 'USD' });
    expect(neg.ok).toBe(false);
    expect(neg.href).toBeNull();
    if (!neg.ok) expect(neg.reason).toBe('invalid_amount');

    const eur = buildPaymentLink({
      method: 'venmo',
      handle: '@alice_1',
      amountCents: 500,
      currency: 'EUR' as 'USD',
    });
    expect(eur.ok).toBe(false);
    expect(eur.href).toBeNull();
    if (!eur.ok) expect(eur.reason).toBe('invalid_currency');
  });

  it('rejects injected handles, unsafe schemes, lookalike hosts, ports, and query/fragment injection', () => {
    const badHandles: Array<['venmo' | 'paypal' | 'cashapp' | 'zelle' | 'paypal_pool', string]> = [
      ['venmo', 'alice/../../evil'],
      ['venmo', 'alice?txn=charge'],
      ['venmo', 'alice\n_bob'],
      ['venmo', 'javascript:alert(1)'],
      ['paypal', 'http://paypal.me/Alice123'],
      ['paypal', 'https://paypal.me.evil.com/Alice123'],
      ['paypal', 'https://user:pass@paypal.me/Alice123'],
      ['paypal', 'https://paypal.me:443/Alice123'],
      ['paypal', 'https://paypal.me/Alice123?amount=1'],
      ['paypal', 'data:text/html,<script>alert(1)</script>'],
      ['cashapp', '$Alice/100'],
      ['cashapp', '$12345'],
      ['cashapp', '$Alice?x=1'],
      ['zelle', 'javascript:alert(1)'],
      ['zelle', '4111111111111111'],
      ['paypal_pool', 'http://www.paypal.com/pools/c/abc'],
      ['paypal_pool', 'https://paypal.com.evil.com/pools/c/abc'],
      ['paypal_pool', 'https://www.paypal.com:8443/pools/c/abc'],
      ['paypal_pool', 'https://user:pass@www.paypal.com/pools/c/abc'],
      ['paypal_pool', 'https://www.paypal.com/pools/c/abc?utm=bad'],
      ['paypal_pool', 'https://www.paypal.com/pools/c/abc#frag'],
      ['paypal_pool', 'https://www.paypal.com/pools/../evil'],
    ];

    for (const [method, handle] of badHandles) {
      const res = buildPaymentLink({ method, handle, amountCents: 1000, currency: 'USD' });
      expect(res.ok, `${method}:${handle}`).toBe(false);
      expect(res.href, `${method}:${handle}`).toBeNull();
    }
  });

  it('verifies final HTTPS allowlist strictly against lookalikes, ports, userinfo, and extra query params', () => {
    expect(verifyAllowedPaymentUrl('venmo', 'https://venmo.com/alice_1?txn=pay&amount=12.50')).toBe(true);
    expect(verifyAllowedPaymentUrl('venmo', 'http://venmo.com/alice_1?txn=pay&amount=12.50')).toBe(false);
    expect(verifyAllowedPaymentUrl('venmo', 'https://venmo.com.evil.com/alice_1?txn=pay&amount=12.50')).toBe(false);
    expect(verifyAllowedPaymentUrl('venmo', 'https://venmo.com:443/alice_1?txn=pay&amount=12.50')).toBe(false);
    expect(verifyAllowedPaymentUrl('venmo', 'https://u:p@venmo.com/alice_1?txn=pay&amount=12.50')).toBe(false);
    expect(verifyAllowedPaymentUrl('venmo', 'https://venmo.com/alice_1?txn=pay&amount=12.50&extra=1')).toBe(false);
    expect(verifyAllowedPaymentUrl('venmo', 'https://venmo.com/alice_1?txn=charge&amount=12.50')).toBe(false);
    expect(verifyAllowedPaymentUrl('paypal', 'https://www.paypal.com/paypalme/Alice1/12.50USD?x=1')).toBe(false);
    expect(verifyAllowedPaymentUrl('cashapp', 'https://cash.app/$Alice1/12.50#frag')).toBe(false);
    expect(verifyAllowedPaymentUrl('paypal_pool', 'https://www.paypal.com/pools/c/pool1?x=1')).toBe(false);
    expect(verifyAllowedPaymentUrl('paypal_pool', 'https://www.paypal.com/pools/c/pool1')).toBe(true);
  });

  it('separates valid and rejected methods in buildPaymentLinksForSnapshot', () => {
    const { links, rejected } = buildPaymentLinksForSnapshot(
      [
        { method: 'venmo', handle: '@alice_1', label: 'Main' },
        { method: 'paypal_pool', handle: 'https://evil.example/pools/c/1', label: 'Bad' },
        { method: 'zelle', handle: 'alice@example.com', label: null },
      ],
      1500,
    );
    expect(links).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBe('invalid_handle');
  });
});

describe('canShowPaymentLinks eligibility (#103)', () => {
  const base = {
    proposalStatus: 'PURCHASE_REPORTED',
    obligationStatus: 'UNPAID',
    outstandingCents: 2500,
    isStaleVersion: false,
    isRevoked: false,
    hasRecipientSnapshot: true,
  };

  it('allows active pilot settlement states with positive outstanding balance and snapshot', () => {
    expect(canShowPaymentLinks(base)).toBe(true);
    expect(canShowPaymentLinks({ ...base, proposalStatus: 'EXTERNAL_SETTLEMENT_REPORTED', obligationStatus: 'PARTIAL' })).toBe(true);
    expect(canShowPaymentLinks({ ...base, obligationStatus: 'REPORTED' })).toBe(true);
    expect(canShowPaymentLinks({ ...base, obligationStatus: 'DISPUTED' })).toBe(true);
  });

  it('hides links when stale, cancelled, expired, revoked, unapproved, missing snapshot, or satisfied/overpaid', () => {
    expect(canShowPaymentLinks({ ...base, isStaleVersion: true })).toBe(false);
    expect(canShowPaymentLinks({ ...base, isRevoked: true })).toBe(false);
    expect(canShowPaymentLinks({ ...base, hasRecipientSnapshot: false })).toBe(false);
    expect(canShowPaymentLinks({ ...base, outstandingCents: 0 })).toBe(false);
    expect(canShowPaymentLinks({ ...base, outstandingCents: -100 })).toBe(false);
    expect(canShowPaymentLinks({ ...base, obligationStatus: 'CONFIRMED' })).toBe(false);
    expect(canShowPaymentLinks({ ...base, obligationStatus: 'REFUNDED' })).toBe(false);
    for (const status of ['DRAFT', 'NEGOTIATING', 'APPROVED', 'AWAITING_FUNDING', 'READY_FOR_CHECKOUT', 'CHECKOUT_OPENED', 'PURCHASE_RECORDED', 'SETTLED', 'CANCELLED', 'EXPIRED']) {
      expect(canShowPaymentLinks({ ...base, proposalStatus: status }), status).toBe(false);
    }

    expect(paymentLinksUnavailableReason({ ...base, isRevoked: true })).toContain('revoked');
    expect(paymentLinksUnavailableReason({ ...base, isStaleVersion: true })).toContain('outdated');
    expect(paymentLinksUnavailableReason({ ...base, proposalStatus: 'CANCELLED' })).toContain('cancelled');
    expect(paymentLinksUnavailableReason({ ...base, proposalStatus: 'EXPIRED' })).toContain('expired');
    expect(paymentLinksUnavailableReason({ ...base, obligationStatus: 'CONFIRMED' })).toContain('confirmed');
    expect(paymentLinksUnavailableReason({ ...base, outstandingCents: 0 })).toContain('$0.00');
  });
});
