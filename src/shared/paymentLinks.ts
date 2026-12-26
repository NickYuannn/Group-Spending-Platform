import {
  PAYOUT_METHOD_LABELS,
  PAYOUT_NOT_VERIFIED_NOTICE,
  formatPayoutHandle,
  normalizePayoutHandle,
  type PayoutMethod,
  type SnapshotPayoutMethod,
} from './payout.js';
import type { ObligationStatus } from './settlement.js';

export const DEFAULT_PAYMENT_MEMO = 'Group purchase share';
export const MAX_PAYMENT_MEMO_LENGTH = 80;
export const PAYMENT_LINK_WARNING =
  'Confirm the recipient and amount in your payment app before sending. Provider fees may apply. Opening a link does NOT verify or complete payment.';
export const PAYMENT_LINK_RETURN_REMINDER =
  'After sending in your payment app, return to this page and click "I Paid" / Report payment manually so the recipient can confirm it.';

export const ACTIVE_PAYMENT_LINK_STATUSES = [
  'PURCHASE_REPORTED',
  'EXTERNAL_SETTLEMENT_REPORTED',
] as const;

export const SATISFIED_OBLIGATION_STATUSES = [
  'CONFIRMED',
  'REFUNDED',
] as const;

export const PAYMENT_PROVIDER_SHORT_LABELS: Record<PayoutMethod, string> = {
  venmo: 'Venmo',
  paypal: 'PayPal.Me',
  cashapp: 'Cash App',
  zelle: 'Zelle',
  paypal_pool: 'PayPal Pool',
};

export const PAYMENT_PROVIDER_PREFILL_CAVEATS: Record<PayoutMethod, string> = {
  venmo: 'Provider web and app prefill (amount and note) depends on your device, browser, and Venmo client version.',
  paypal: 'PayPal.Me passes amount and USD in the path; app handoff and prefill depend on your device and PayPal client.',
  cashapp: 'Cash App web and app handoff and amount prefill depend on your device and Cash App client version.',
  zelle: 'Zelle has no universal payment deep link; copy the recipient and exact amount into your bank or Zelle app.',
  paypal_pool: 'User-provided link — amount cannot be prefilled automatically. Copy the exact USD amount and verify the pool details before sending.',
};

const EXPLICIT_PORT_RE = /^https?:\/\/[^/?#]+:\d+(?:[/?#]|$)/i;
const SCRIPT_OR_STYLE_BLOCK_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_TAG_RE = /<[^>]*>/g;
const STRAY_BRACKET_RE = /[<>]/g;
const INVITE_OR_TOKEN_PARAM_RE = /(?:[&#?]|(?<![A-Za-z0-9_-]))(?:group-guest|guest|invite|[A-Za-z0-9_-]*token)=[^\s&#?)\]}]+/gi;
const OCTO_TOKEN_RE = /\bocto_[A-Za-z0-9_-]*/gi;
const URL_OR_SCHEME_RE = /\b(?:https?|ftp|file|blob|javascript|data|vbscript):[^\s]*/gi;
const WWW_URL_RE = /\bwww\.[^\s]*/gi;
const EMAIL_RE = /\b[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g;
const PHONE_RE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const LONG_DIGITS_RE = /\b\d{10,}\b/g;
const QUOTES_RE = /["'`]/g;
const WHITESPACE_RE = /\s+/g;

const VENMO_PATH_RE = /^\/[A-Za-z0-9_-]{5,30}$/;
const PAYPAL_ME_PATH_RE = /^\/paypalme\/[A-Za-z0-9]{1,20}\/\d+\.\d{2}USD$/;
const CASHAPP_PATH_RE = /^\/\$[A-Za-z][A-Za-z0-9]{0,19}\/\d+\.\d{2}$/;
const POOL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const DECIMAL_DOLLARS_RE = /^\d+\.\d{2}$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1F || (code >= 0x7F && code <= 0x9F)) return true;
  }
  return false;
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1F || (code >= 0x7F && code <= 0x9F)) {
      out += ' ';
    } else {
      out += value[i];
    }
  }
  return out;
}

/**
 * Formats nonnegative integer cents as an exact two-decimal USD string
 * without using floating-point division (e.g. 1250 -> "12.50", 5 -> "0.05").
 */
export function formatCentsDecimal(amountCents: number): string {
  if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents < 0) {
    throw new Error('Amount must be a nonnegative safe integer number of cents');
  }
  const digits = String(amountCents);
  if (digits.length <= 2) {
    return `0.${digits.padStart(2, '0')}`;
  }
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/**
 * Formats nonnegative integer cents as a display USD string (e.g. 1250 -> "$12.50").
 */
export function formatCentsDisplay(amountCents: number): string {
  return `$${formatCentsDecimal(amountCents)}`;
}

/**
 * Strips control chars, HTML tags/angle brackets, URLs, invite/session tokens,
 * emails, phone numbers, and quotes, then truncates cleanly to <= 80 characters.
 * Returns an empty string when nothing safe remains.
 */
export function sanitizePaymentMemo(rawMemo?: string | null): string {
  if (typeof rawMemo !== 'string') return '';
  let cleaned = stripControlChars(rawMemo);
  cleaned = cleaned.replace(SCRIPT_OR_STYLE_BLOCK_RE, ' ');
  cleaned = cleaned.replace(HTML_TAG_RE, ' ');
  cleaned = cleaned.replace(STRAY_BRACKET_RE, ' ');
  cleaned = cleaned.replace(URL_OR_SCHEME_RE, ' ');
  cleaned = cleaned.replace(WWW_URL_RE, ' ');
  cleaned = cleaned.replace(INVITE_OR_TOKEN_PARAM_RE, ' ');
  cleaned = cleaned.replace(OCTO_TOKEN_RE, ' ');
  cleaned = cleaned.replace(EMAIL_RE, ' ');
  cleaned = cleaned.replace(PHONE_RE, ' ');
  cleaned = cleaned.replace(LONG_DIGITS_RE, ' ');
  cleaned = cleaned.replace(QUOTES_RE, '');
  cleaned = cleaned.replace(WHITESPACE_RE, ' ').trim();

  const codePoints = Array.from(cleaned);
  if (codePoints.length <= MAX_PAYMENT_MEMO_LENGTH) {
    return cleaned;
  }
  const sliced = codePoints.slice(0, MAX_PAYMENT_MEMO_LENGTH).join('');
  const lastSpace = sliced.lastIndexOf(' ');
  if (lastSpace >= Math.floor(MAX_PAYMENT_MEMO_LENGTH / 2)) {
    return sliced.slice(0, lastSpace).trim();
  }
  return sliced.trim();
}

/**
 * Verifies a constructed payment link against exact HTTPS allowlist rules:
 * no userinfo, no explicit/non-default port, no fragment, no control chars,
 * exact hostname, exact path format, and allowlisted query parameters only.
 */
export function verifyAllowedPaymentUrl(
  method: Exclude<PayoutMethod, 'zelle'>,
  candidateUrl: string,
): boolean {
  if (typeof candidateUrl !== 'string' || candidateUrl.length === 0) return false;
  if (hasControlChars(candidateUrl)) return false;
  if (/\s/.test(candidateUrl) || candidateUrl.includes('\\')) return false;
  if (EXPLICIT_PORT_RE.test(candidateUrl)) return false;

  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.port || parsed.hash) return false;
  if (candidateUrl.includes('#')) return false;
  if (method !== 'venmo' && candidateUrl.includes('?')) return false;

  const host = parsed.hostname.toLowerCase();

  if (method === 'venmo') {
    if (host !== 'venmo.com') return false;
    if (!VENMO_PATH_RE.test(parsed.pathname)) return false;
    const seenKeys = new Set<string>();
    for (const key of parsed.searchParams.keys()) {
      if (key !== 'txn' && key !== 'amount' && key !== 'note') return false;
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
    }
    const txn = parsed.searchParams.get('txn');
    const amount = parsed.searchParams.get('amount');
    if (txn !== 'pay') return false;
    if (!amount || !DECIMAL_DOLLARS_RE.test(amount) || Number(amount.replace('.', '')) <= 0) return false;
    const note = parsed.searchParams.get('note');
    if (note !== null && (note.length === 0 || hasControlChars(note) || Array.from(note).length > MAX_PAYMENT_MEMO_LENGTH)) {
      return false;
    }
    return true;
  }

  if (method === 'paypal') {
    if (host !== 'www.paypal.com') return false;
    if (parsed.search !== '') return false;
    if (!PAYPAL_ME_PATH_RE.test(parsed.pathname)) return false;
    const match = parsed.pathname.match(/\/(\d+)\.(\d{2})USD$/);
    return Boolean(match && Number(match[1] + match[2]) > 0);
  }

  if (method === 'cashapp') {
    if (host !== 'cash.app') return false;
    if (parsed.search !== '') return false;
    if (!CASHAPP_PATH_RE.test(parsed.pathname)) return false;
    const match = parsed.pathname.match(/\/(\d+)\.(\d{2})$/);
    return Boolean(match && Number(match[1] + match[2]) > 0);
  }

  // method === 'paypal_pool'
  if (host !== 'www.paypal.com' && host !== 'paypal.com') return false;
  if (parsed.search !== '') return false;
  if (parsed.pathname.includes('%') || parsed.pathname.includes('\\')) return false;
  if (!parsed.pathname.startsWith('/pools/')) return false;
  const segments = parsed.pathname.slice('/pools/'.length).split('/');
  if (segments.length === 0) return false;
  return segments.every(seg => POOL_SEGMENT_RE.test(seg));
}

export type BuildPaymentLinkInput = {
  method: PayoutMethod;
  handle: string;
  label?: string | null;
  amountCents: number;
  currency: 'USD';
  memo?: string | null;
};

export type BuiltPaymentLink = {
  ok: true;
  disabled: false;
  method: PayoutMethod;
  providerLabel: string;
  shortLabel: string;
  label: string | null;
  recipientHandle: string;
  recipientFormatted: string;
  amountCents: number;
  amountDecimal: string;
  amountFormatted: string;
  currency: 'USD';
  memo: string;
  href: string | null;
  copyOnly: boolean;
  isUserProvidedLink: boolean;
  prefillCaveat: string;
  manualInstructions: string;
  warning: string;
  nonVerifiedNotice: string;
  copyRecipientText: string;
  copyAmountText: string;
  copyText: string;
};

export type RejectedPaymentLink = {
  ok: false;
  disabled: true;
  reason: 'invalid_currency' | 'invalid_amount' | 'non_positive_amount' | 'invalid_handle' | 'invalid_url';
  method: PayoutMethod;
  href: null;
  copyOnly: boolean;
  error: string;
};

export type PaymentLinkResult = BuiltPaymentLink | RejectedPaymentLink;

export function buildPaymentLink(input: BuildPaymentLinkInput): PaymentLinkResult {
  const { method, handle, label = null, amountCents, currency, memo } = input;

  if (currency !== 'USD') {
    return {
      ok: false,
      disabled: true,
      reason: 'invalid_currency',
      method,
      href: null,
      copyOnly: method === 'zelle',
      error: 'Only USD payment links are supported.',
    };
  }

  if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents < 0) {
    return {
      ok: false,
      disabled: true,
      reason: 'invalid_amount',
      method,
      href: null,
      copyOnly: method === 'zelle',
      error: 'Amount must be a nonnegative integer number of cents.',
    };
  }

  const normalized = normalizePayoutHandle(method, handle);
  if (!normalized.ok) {
    return {
      ok: false,
      disabled: true,
      reason: 'invalid_handle',
      method,
      href: null,
      copyOnly: method === 'zelle',
      error: normalized.error,
    };
  }

  if (amountCents === 0) {
    return {
      ok: false,
      disabled: true,
      reason: 'non_positive_amount',
      method,
      href: null,
      copyOnly: method === 'zelle',
      error: 'Payment amount must be greater than $0.00.',
    };
  }

  const amountDecimal = formatCentsDecimal(amountCents);
  const amountFormatted = `$${amountDecimal}`;
  const recipientHandle = normalized.handle;
  const recipientFormatted = formatPayoutHandle(method, recipientHandle);
  const sanitizedMemo = sanitizePaymentMemo(memo);
  const memoForCopy = sanitizedMemo || DEFAULT_PAYMENT_MEMO;
  const providerLabel = PAYOUT_METHOD_LABELS[method];
  const shortLabel = PAYMENT_PROVIDER_SHORT_LABELS[method];
  const cleanLabel = typeof label === 'string'
    ? stripControlChars(label).replace(STRAY_BRACKET_RE, '').trim() || null
    : null;

  let href: string | null;
  let copyOnly = false;
  let isUserProvidedLink = false;
  let manualInstructions: string;
  let copyText: string;

  if (method === 'venmo') {
    const query = sanitizedMemo
      ? `txn=pay&amount=${amountDecimal}&note=${encodeURIComponent(sanitizedMemo)}`
      : `txn=pay&amount=${amountDecimal}`;
    href = `https://venmo.com/${encodeURIComponent(recipientHandle)}?${query}`;
    manualInstructions = `Open Venmo, confirm ${recipientFormatted} and ${amountFormatted} USD, then send manually.`;
    copyText = `Pay ${recipientFormatted} ${amountFormatted} via Venmo — ${memoForCopy}`;
  } else if (method === 'paypal') {
    href = `https://www.paypal.com/paypalme/${encodeURIComponent(recipientHandle)}/${amountDecimal}USD`;
    manualInstructions = `Open PayPal.Me, confirm ${recipientFormatted} and ${amountFormatted} USD, then send manually.`;
    copyText = `Pay ${recipientFormatted} ${amountFormatted} via PayPal.Me — ${memoForCopy}`;
  } else if (method === 'cashapp') {
    href = `https://cash.app/$${encodeURIComponent(recipientHandle)}/${amountDecimal}`;
    manualInstructions = `Open Cash App, confirm ${recipientFormatted} and ${amountFormatted} USD, then send manually.`;
    copyText = `Pay ${recipientFormatted} ${amountFormatted} via Cash App — ${memoForCopy}`;
  } else if (method === 'paypal_pool') {
    href = recipientHandle;
    isUserProvidedLink = true;
    manualInstructions = `Open the user-provided PayPal Pool link, copy ${amountFormatted} USD, and confirm the pool recipient before sending.`;
    copyText = `Pay ${amountFormatted} USD via PayPal Pool (user-provided link) ${recipientFormatted} — ${memoForCopy}`;
  } else {
    href = null;
    copyOnly = true;
    manualInstructions = `Open your bank or Zelle app, search for ${recipientFormatted}, enter ${amountFormatted} USD, and verify the recipient name before sending.`;
    copyText = `Pay ${recipientFormatted} ${amountFormatted} via Zelle — ${memoForCopy}`;
  }

  if (method !== 'zelle' && (href === null || !verifyAllowedPaymentUrl(method, href))) {
    return {
      ok: false,
      disabled: true,
      reason: 'invalid_url',
      method,
      href: null,
      copyOnly: false,
      error: 'Constructed payment URL did not satisfy the HTTPS allowlist.',
    };
  }

  return {
    ok: true,
    disabled: false,
    method,
    providerLabel,
    shortLabel,
    label: cleanLabel,
    recipientHandle,
    recipientFormatted,
    amountCents,
    amountDecimal,
    amountFormatted,
    currency: 'USD',
    memo: sanitizedMemo,
    href,
    copyOnly,
    isUserProvidedLink,
    prefillCaveat: PAYMENT_PROVIDER_PREFILL_CAVEATS[method],
    manualInstructions,
    warning: PAYMENT_LINK_WARNING,
    nonVerifiedNotice: PAYOUT_NOT_VERIFIED_NOTICE,
    copyRecipientText: recipientFormatted,
    copyAmountText: amountDecimal,
    copyText,
  };
}

export function buildPaymentLinksForSnapshot(
  methods: readonly SnapshotPayoutMethod[],
  amountCents: number,
  memo?: string | null,
): { links: BuiltPaymentLink[]; rejected: RejectedPaymentLink[] } {
  const links: BuiltPaymentLink[] = [];
  const rejected: RejectedPaymentLink[] = [];
  for (const item of methods) {
    const result = buildPaymentLink({
      method: item.method,
      handle: item.handle,
      label: item.label,
      amountCents,
      currency: 'USD',
      memo,
    });
    if (result.ok) {
      links.push(result);
    } else {
      rejected.push(result);
    }
  }
  return { links, rejected };
}

export type PaymentLinkEligibilityInput = {
  proposalStatus: string;
  obligationStatus?: ObligationStatus | string | null;
  outstandingCents: number;
  isStaleVersion?: boolean;
  isRevoked?: boolean;
  hasRecipientSnapshot: boolean;
};

/**
 * Pure eligibility gate for displaying active external payment links.
 * Returns false for stale, cancelled, expired, revoked, unapproved, or satisfied obligations.
 */
export function canShowPaymentLinks(input: PaymentLinkEligibilityInput): boolean {
  if (!input.hasRecipientSnapshot) return false;
  if (input.isStaleVersion) return false;
  if (input.isRevoked) return false;
  if (!(ACTIVE_PAYMENT_LINK_STATUSES as readonly string[]).includes(input.proposalStatus)) {
    return false;
  }
  if (
    typeof input.outstandingCents !== 'number'
    || !Number.isSafeInteger(input.outstandingCents)
    || input.outstandingCents <= 0
  ) {
    return false;
  }
  if (
    input.obligationStatus
    && (SATISFIED_OBLIGATION_STATUSES as readonly string[]).includes(input.obligationStatus)
  ) {
    return false;
  }
  return true;
}

export function paymentLinksUnavailableReason(input: PaymentLinkEligibilityInput): string {
  if (input.isRevoked) {
    return 'Payment links are unavailable because this link or session has been revoked.';
  }
  if (input.isStaleVersion) {
    return 'Payment links are disabled because this view is from an outdated version. Refresh to view the latest version.';
  }
  if (input.proposalStatus === 'CANCELLED') {
    return 'Payment links are disabled because this proposal was cancelled.';
  }
  if (input.proposalStatus === 'EXPIRED') {
    return 'Payment links are disabled because this proposal has expired.';
  }
  if (
    input.obligationStatus
    && (SATISFIED_OBLIGATION_STATUSES as readonly string[]).includes(input.obligationStatus)
  ) {
    return input.obligationStatus === 'REFUNDED'
      ? 'Payment links are unavailable because this obligation was marked refunded.'
      : 'No payment due — your reimbursement has been confirmed by the recipient.';
  }
  if (typeof input.outstandingCents === 'number' && Number.isSafeInteger(input.outstandingCents) && input.outstandingCents <= 0) {
    return 'No payment due — your outstanding balance is $0.00 USD.';
  }
  if (!(ACTIVE_PAYMENT_LINK_STATUSES as readonly string[]).includes(input.proposalStatus)) {
    return 'Payment links are only available after the purchase has been reported.';
  }
  if (!input.hasRecipientSnapshot) {
    return 'Payment links are unavailable because the recipient has not attached payout methods yet.';
  }
  return 'Payment links are currently unavailable.';
}
