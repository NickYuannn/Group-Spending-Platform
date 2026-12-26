import { describe, expect, it } from 'vitest';
import {
  PAYOUT_METHOD_LABELS,
  PAYOUT_NOT_VERIFIED_NOTICE,
  canonicalizeSnapshotMethods,
  createPayoutMethodSchema,
  createRecipientSnapshotSchema,
  formatPayoutHandle,
  normalizePayoutHandle,
  payoutLabelSchema,
  updatePayoutMethodSchema,
} from './payout.js';

describe('payout method validation and normalization (#98)', () => {
  it('labels PayPal Pool clearly as user-provided and states non-verification notice', () => {
    expect(PAYOUT_METHOD_LABELS.paypal_pool.toLowerCase()).toContain('user-provided');
    expect(PAYOUT_NOT_VERIFIED_NOTICE).toContain('Not verified by provider');
    expect(PAYOUT_NOT_VERIFIED_NOTICE).toContain('No bank/card credentials stored');
  });

  describe('venmo', () => {
    it('normalizes valid usernames with or without leading @', () => {
      expect(normalizePayoutHandle('venmo', '@alice_smith-1')).toEqual({ ok: true, handle: 'alice_smith-1' });
      expect(normalizePayoutHandle('venmo', '  alice_smith-1  ')).toEqual({ ok: true, handle: 'alice_smith-1' });
      expect(formatPayoutHandle('venmo', 'alice_smith-1')).toBe('@alice_smith-1');
    });

    it('rejects too-short, too-long, double-@, invalid chars, and numeric routing/card numbers', () => {
      for (const value of ['abcd', 'a'.repeat(31), '@@alice', 'alice smith', 'alice.smith', '123456789', '4111111111111111', 'alice<script>']) {
        expect(normalizePayoutHandle('venmo', value).ok).toBe(false);
      }
    });
  });

  describe('paypal', () => {
    it('normalizes bare handles and valid https://paypal.me/<handle> URLs', () => {
      expect(normalizePayoutHandle('paypal', 'Alice123')).toEqual({ ok: true, handle: 'Alice123' });
      expect(normalizePayoutHandle('paypal', 'https://paypal.me/Alice123')).toEqual({ ok: true, handle: 'Alice123' });
      expect(normalizePayoutHandle('paypal', 'https://www.paypal.me/Alice123/')).toEqual({ ok: true, handle: 'Alice123' });
      expect(formatPayoutHandle('paypal', 'Alice123')).toBe('paypal.me/Alice123');
    });

    it('rejects http:, lookalike hosts, query/hash/userinfo/ports, extra segments, and invalid handles', () => {
      for (const value of [
        'http://paypal.me/Alice123',
        'https://evil.com/Alice123',
        'https://paypal.me.evil.com/Alice123',
        'https://user:pass@paypal.me/Alice123',
        'https://paypal.me:443/Alice123',
        'https://paypal.me/Alice123?locale.x=en_US',
        'https://paypal.me/Alice123#frag',
        'https://paypal.me/Alice123/25',
        'paypal.me/Alice123',
        'alice_smith',
        'a'.repeat(21),
        '123456789',
        'javascript:alert(1)',
        'data:text/html,hi',
      ]) {
        expect(normalizePayoutHandle('paypal', value).ok).toBe(false);
      }
    });
  });

  describe('cashapp', () => {
    it('normalizes cashtags with or without leading $', () => {
      expect(normalizePayoutHandle('cashapp', '$Alice99')).toEqual({ ok: true, handle: 'Alice99' });
      expect(normalizePayoutHandle('cashapp', 'Alice99')).toEqual({ ok: true, handle: 'Alice99' });
      expect(formatPayoutHandle('cashapp', 'Alice99')).toBe('$Alice99');
    });

    it('rejects leading digits, symbols, double-$, and too-long tags', () => {
      for (const value of ['$$Alice', '$12345', '12345', '$Alice_99', '$Alice-99', '$' + 'A'.repeat(21), '']) {
        expect(normalizePayoutHandle('cashapp', value).ok).toBe(false);
      }
    });
  });

  describe('zelle', () => {
    it('normalizes valid emails and US phone numbers', () => {
      expect(normalizePayoutHandle('zelle', 'Alice.Smith@Example.COM')).toEqual({ ok: true, handle: 'alice.smith@example.com' });
      expect(normalizePayoutHandle('zelle', '(555) 123-4567')).toEqual({ ok: true, handle: '5551234567' });
      expect(normalizePayoutHandle('zelle', '+1 555-123-4567')).toEqual({ ok: true, handle: '5551234567' });
      expect(normalizePayoutHandle('zelle', '15551234567')).toEqual({ ok: true, handle: '5551234567' });
      expect(formatPayoutHandle('zelle', '5551234567')).toBe('(555) 123-4567');
    });

    it('rejects invalid emails, routing/card numbers, repeated-digit fakes, and over-254-char values', () => {
      for (const value of [
        'not-an-email',
        '.alice@example.com',
        'alice.@example.com',
        'alice..bob@example.com',
        'alice@example..com',
        'a'.repeat(245) + '@example.com',
        '021000021',
        '4111111111111111',
        '4111 1111 1111 1111',
        '123456789012',
        '0000000000',
        '11111111111',
        '555-123-4567<script>',
        'javascript:alert(1)',
      ]) {
        expect(normalizePayoutHandle('zelle', value).ok).toBe(false);
      }
    });
  });

  describe('paypal_pool', () => {
    it('accepts strict HTTPS paypal.com / www.paypal.com /pools/ URLs', () => {
      expect(normalizePayoutHandle('paypal_pool', 'https://www.paypal.com/pools/c/8xAbCdEf12')).toEqual({
        ok: true,
        handle: 'https://www.paypal.com/pools/c/8xAbCdEf12',
      });
      expect(normalizePayoutHandle('paypal_pool', 'https://PAYPAL.COM/pools/c/pool-123/')).toEqual({
        ok: true,
        handle: 'https://paypal.com/pools/c/pool-123',
      });
    });

    it('rejects non-HTTPS, wrong hosts, missing pool path, traversal, encoding, query, hash, and userinfo', () => {
      for (const value of [
        'http://www.paypal.com/pools/c/123',
        'https://paypal.com.evil.com/pools/c/123',
        'https://evil.com/pools/c/123',
        'https://www.paypal.com/myaccount/money',
        'https://www.paypal.com/pools/',
        'https://www.paypal.com/pools/../evil',
        'https://www.paypal.com/pools/%2e%2e/evil',
        'https://user:pass@www.paypal.com/pools/c/123',
        'https://www.paypal.com:8443/pools/c/123',
        'https://www.paypal.com:443/pools/c/123',
        'https://www.paypal.com/pools/c/123?utm=evil',
        'https://www.paypal.com/pools/c/123#frag',
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
      ]) {
        expect(normalizePayoutHandle('paypal_pool', value).ok).toBe(false);
      }
    });
  });

  describe('security rejections and schemas', () => {
    it('rejects control characters, HTML tags, API keys, and card numbers in handles and labels', () => {
      expect(normalizePayoutHandle('venmo', 'alice\n_bob').ok).toBe(false);
      expect(normalizePayoutHandle('venmo', 'alice\u0000bob').ok).toBe(false);
      expect(payoutLabelSchema.safeParse('Primary\nlabel').success).toBe(false);
      expect(payoutLabelSchema.safeParse('<b>Main</b>').success).toBe(false);
      expect(payoutLabelSchema.safeParse('sk_live_1234567890abcdef').success).toBe(false);
      expect(payoutLabelSchema.safeParse('4111 1111 1111 1111').success).toBe(false);
      expect(payoutLabelSchema.safeParse('021000021').success).toBe(false);
      expect(payoutLabelSchema.safeParse('a'.repeat(81)).success).toBe(false);
      expect(payoutLabelSchema.safeParse('  Main personal  ').data).toBe('Main personal');
      expect(payoutLabelSchema.safeParse('   ').data).toBeNull();
    });

    it('rejects unknown fields on strict schemas', () => {
      expect(createPayoutMethodSchema.safeParse({ method: 'venmo', handle: '@alice_1', verified: true }).success).toBe(false);
      expect(updatePayoutMethodSchema.safeParse({}).success).toBe(false);
      expect(updatePayoutMethodSchema.safeParse({ isDefault: true, extra: 1 }).success).toBe(false);
      expect(createRecipientSnapshotSchema.safeParse({ expectedVersion: 1 }).success).toBe(false);
    });

    it('deduplicates and canonically orders snapshot methods', () => {
      const canonical = canonicalizeSnapshotMethods([
        { method: 'venmo', handle: 'alice_1', label: 'Primary' },
        { method: 'cashapp', handle: 'Alice1', label: null },
        { method: 'venmo', handle: 'alice_1', label: 'Duplicate ignored' },
      ]);
      expect(canonical).toEqual([
        { method: 'cashapp', handle: 'Alice1', label: null },
        { method: 'venmo', handle: 'alice_1', label: 'Primary' },
      ]);
    });
  });
});
