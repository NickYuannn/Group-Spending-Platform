import { z } from 'zod';
import { expectedVersionSchema } from './sandbox.js';

export const PAYOUT_METHODS = ['venmo', 'paypal', 'cashapp', 'zelle', 'paypal_pool'] as const;
export type PayoutMethod = (typeof PAYOUT_METHODS)[number];

export const payoutMethodSchema = z.enum(PAYOUT_METHODS);

export const PAYOUT_METHOD_LABELS: Record<PayoutMethod, string> = {
  venmo: 'Venmo',
  paypal: 'PayPal.Me',
  cashapp: 'Cash App',
  zelle: 'Zelle',
  paypal_pool: 'PayPal Pool (user-provided link)',
};

export const PAYOUT_METHOD_PLACEHOLDERS: Record<PayoutMethod, string> = {
  venmo: '@your-handle',
  paypal: 'yourhandle or https://paypal.me/yourhandle',
  cashapp: '$yourcashtag',
  zelle: 'you@example.com or (555) 123-4567',
  paypal_pool: 'https://www.paypal.com/pools/c/your-pool-id',
};

export const PAYOUT_NOT_VERIFIED_NOTICE = 'Not verified by provider · No bank/card credentials stored';

export const MAX_PAYOUT_LABEL_LENGTH = 80;
export const MAX_PAYOUT_HANDLE_LENGTH = 254;
export const MAX_SNAPSHOT_METHODS = 10;

const EXPLICIT_PORT_RE = /^https?:\/\/[^/?#]+:\d+(?:[/?#]|$)/i;
const HTML_OR_QUOTE_RE = /[<>"'`]/;
const UNSAFE_SCHEME_RE = /^\s*(?:javascript|data|vbscript|file|blob|ftp)\s*:/i;
const API_KEY_PATTERN_RE = /(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{16,}/i;
const CARD_OR_ACCOUNT_DIGITS_RE = /(?:^|[^A-Za-z0-9])(?:\d[\s-]?){13,19}(?:$|[^A-Za-z0-9])/;
const NUMERIC_ONLY_RE = /^[0-9\s-]+$/;
const VENMO_HANDLE_RE = /^[A-Za-z0-9_-]{5,30}$/;
const PAYPAL_HANDLE_RE = /^[A-Za-z0-9]{1,20}$/;
const CASHAPP_HANDLE_RE = /^[A-Za-z][A-Za-z0-9]{0,19}$/;
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const POOL_PATH_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const US_PHONE_INPUT_RE = /^\+?[\d\s().-]+$/;

function isLuhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1F || (code >= 0x7F && code <= 0x9F)) return true;
  }
  return false;
}

function containsSensitiveOrUnsafeText(value: string): string | null {
  if (hasControlChars(value)) return 'Control characters are not allowed';
  if (HTML_OR_QUOTE_RE.test(value)) return 'HTML and quote characters are not allowed';
  if (UNSAFE_SCHEME_RE.test(value)) return 'Unsupported URL scheme';
  if (API_KEY_PATTERN_RE.test(value)) return 'API keys or secrets are not allowed';
  const matches = value.match(CARD_OR_ACCOUNT_DIGITS_RE);
  if (matches) {
    const digits = matches[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19) {
      return 'Card or bank account numbers are not allowed';
    }
  }
  return null;
}

export function normalizePayoutHandle(method: PayoutMethod, rawHandle: string): { ok: true; handle: string } | { ok: false; error: string } {
  if (typeof rawHandle !== 'string') {
    return { ok: false, error: 'Handle must be a string' };
  }
  if (hasControlChars(rawHandle)) {
    return { ok: false, error: 'Control characters are not allowed' };
  }
  const trimmed = rawHandle.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Handle is required' };
  }
  if (trimmed.length > MAX_PAYOUT_HANDLE_LENGTH) {
    return { ok: false, error: `Handle must be at most ${MAX_PAYOUT_HANDLE_LENGTH} characters` };
  }
  const unsafeReason = containsSensitiveOrUnsafeText(trimmed);
  if (unsafeReason) {
    return { ok: false, error: unsafeReason };
  }

  if (method === 'venmo') {
    const normalized = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
    if (NUMERIC_ONLY_RE.test(normalized) && normalized.replace(/\D/g, '').length >= 8) {
      return { ok: false, error: 'Bank account, routing, or card numbers are not allowed' };
    }
    if (!VENMO_HANDLE_RE.test(normalized)) {
      return { ok: false, error: 'Venmo username must be 5–30 letters, numbers, underscores, or hyphens' };
    }
    return { ok: true, handle: normalized };
  }

  if (method === 'paypal') {
    let candidate = trimmed;
    if (/^https?:\/\//i.test(trimmed)) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, error: 'Invalid PayPal.Me URL' };
      }
      if (parsed.protocol !== 'https:') {
        return { ok: false, error: 'PayPal.Me URL must use HTTPS' };
      }
      const host = parsed.hostname.toLowerCase();
      if (host !== 'paypal.me' && host !== 'www.paypal.me') {
        return { ok: false, error: 'PayPal.Me URL must use paypal.me host' };
      }
      if (parsed.username || parsed.password || parsed.port || EXPLICIT_PORT_RE.test(trimmed) || parsed.search || parsed.hash) {
        return { ok: false, error: 'PayPal.Me URL must not contain credentials, port, query, or fragment' };
      }
      const path = parsed.pathname.replace(/\/+$/, '');
      if (!path.startsWith('/') || path.slice(1).includes('/')) {
        return { ok: false, error: 'PayPal.Me URL must point directly to a single handle' };
      }
      candidate = path.slice(1);
    } else if (/[:/]/.test(trimmed)) {
      return { ok: false, error: 'Enter a PayPal.Me handle or an https://paypal.me/<handle> URL' };
    }
    if (NUMERIC_ONLY_RE.test(candidate) && candidate.replace(/\D/g, '').length >= 8) {
      return { ok: false, error: 'Bank account, routing, or card numbers are not allowed' };
    }
    if (!PAYPAL_HANDLE_RE.test(candidate)) {
      return { ok: false, error: 'PayPal.Me handle must be 1–20 letters or numbers' };
    }
    return { ok: true, handle: candidate };
  }

  if (method === 'cashapp') {
    const normalized = trimmed.startsWith('$') ? trimmed.slice(1) : trimmed;
    if (!CASHAPP_HANDLE_RE.test(normalized)) {
      return { ok: false, error: 'Cash App cashtag must start with a letter and be 1–20 letters or numbers' };
    }
    return { ok: true, handle: normalized };
  }

  if (method === 'zelle') {
    if (trimmed.includes('@')) {
      if (trimmed.length > MAX_PAYOUT_HANDLE_LENGTH) {
        return { ok: false, error: 'Zelle email must be at most 254 characters' };
      }
      const [local, domain, ...rest] = trimmed.split('@');
      if (rest.length > 0 || !local || !domain || local.length > 64) {
        return { ok: false, error: 'Enter a valid Zelle email address' };
      }
      if (local.startsWith('.') || local.endsWith('.') || local.includes('..') || domain.includes('..')) {
        return { ok: false, error: 'Enter a valid Zelle email address' };
      }
      if (!EMAIL_RE.test(trimmed)) {
        return { ok: false, error: 'Enter a valid Zelle email address' };
      }
      return { ok: true, handle: trimmed.toLowerCase() };
    }

    if (!US_PHONE_INPUT_RE.test(trimmed)) {
      return { ok: false, error: 'Zelle must be a valid email address or 10-digit US phone number' };
    }
    const digits = trimmed.replace(/\D/g, '');
    if (isLuhnValid(digits)) {
      return { ok: false, error: 'Card numbers are not allowed' };
    }
    if (digits.length === 10) {
      if (/^(\d)\1{9}$/.test(digits)) {
        return { ok: false, error: 'Enter a valid US phone number for Zelle' };
      }
      return { ok: true, handle: digits };
    }
    if (digits.length === 11 && digits.startsWith('1')) {
      const localDigits = digits.slice(1);
      if (/^(\d)\1{9}$/.test(localDigits)) {
        return { ok: false, error: 'Enter a valid US phone number for Zelle' };
      }
      return { ok: true, handle: localDigits };
    }
    return { ok: false, error: 'Zelle phone number must be a valid 10-digit US number (not a bank routing or card number)' };
  }

  // method === 'paypal_pool'
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'PayPal Pool must be a valid https://www.paypal.com/pools/... URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'PayPal Pool URL must use HTTPS' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'www.paypal.com' && host !== 'paypal.com') {
    return { ok: false, error: 'PayPal Pool URL must use paypal.com or www.paypal.com' };
  }
  if (parsed.username || parsed.password || parsed.port || EXPLICIT_PORT_RE.test(trimmed) || parsed.search || parsed.hash) {
    return { ok: false, error: 'PayPal Pool URL must not contain credentials, port, query, or fragment' };
  }
  if (parsed.pathname.includes('%') || parsed.pathname.includes('\\')) {
    return { ok: false, error: 'PayPal Pool URL path contains invalid characters' };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (!cleanPath.startsWith('/pools/')) {
    return { ok: false, error: 'PayPal Pool URL path must start with /pools/' };
  }
  const segments = cleanPath.slice('/pools/'.length).split('/');
  if (segments.length === 0 || segments.some(seg => !POOL_PATH_SEGMENT_RE.test(seg))) {
    return { ok: false, error: 'PayPal Pool URL must include a valid pool path segment' };
  }
  return { ok: true, handle: `https://${host}${cleanPath}` };
}

export function formatPayoutHandle(method: PayoutMethod, handle: string): string {
  switch (method) {
    case 'venmo':
      return handle.startsWith('@') ? handle : `@${handle}`;
    case 'paypal':
      return `paypal.me/${handle}`;
    case 'cashapp':
      return handle.startsWith('$') ? handle : `$${handle}`;
    case 'zelle':
      if (/^\d{10}$/.test(handle)) {
        return `(${handle.slice(0, 3)}) ${handle.slice(3, 6)}-${handle.slice(6)}`;
      }
      return handle;
    case 'paypal_pool':
      return handle;
  }
}

export const payoutLabelSchema = z
  .string()
  .superRefine((value, ctx) => {
    if (hasControlChars(value)) {
      ctx.addIssue({ code: 'custom', message: 'Control characters are not allowed in label' });
      return;
    }
    const trimmed = value.trim();
    if (trimmed.length > MAX_PAYOUT_LABEL_LENGTH) {
      ctx.addIssue({ code: 'custom', message: `Label must be at most ${MAX_PAYOUT_LABEL_LENGTH} characters` });
      return;
    }
    const unsafe = containsSensitiveOrUnsafeText(trimmed);
    if (unsafe) {
      ctx.addIssue({ code: 'custom', message: unsafe });
      return;
    }
    if (NUMERIC_ONLY_RE.test(trimmed) && trimmed.replace(/\D/g, '').length >= 8) {
      ctx.addIssue({ code: 'custom', message: 'Bank account, routing, or card numbers are not allowed in label' });
    }
  })
  .transform(value => {
    const trimmed = value.trim();
    return trimmed.length === 0 ? null : trimmed;
  });

export const payoutSnapshotMethodSchema = z
  .object({
    method: payoutMethodSchema,
    handle: z.string(),
    label: payoutLabelSchema.nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const result = normalizePayoutHandle(value.method, value.handle);
    if (!result.ok) {
      ctx.addIssue({ code: 'custom', path: ['handle'], message: result.error });
    }
  })
  .transform(value => {
    const normalized = normalizePayoutHandle(value.method, value.handle);
    if (!normalized.ok) {
      throw new Error(normalized.error);
    }
    return {
      method: value.method,
      handle: normalized.handle,
      label: value.label ?? null,
    };
  });

export const createPayoutMethodSchema = z
  .object({
    method: payoutMethodSchema,
    handle: z.string(),
    label: payoutLabelSchema.nullable().optional(),
    isDefault: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const result = normalizePayoutHandle(value.method, value.handle);
    if (!result.ok) {
      ctx.addIssue({ code: 'custom', path: ['handle'], message: result.error });
    }
  })
  .transform(value => {
    const normalized = normalizePayoutHandle(value.method, value.handle);
    if (!normalized.ok) {
      throw new Error(normalized.error);
    }
    return {
      method: value.method,
      handle: normalized.handle,
      label: value.label ?? null,
      isDefault: value.isDefault ?? false,
    };
  });

export const updatePayoutMethodSchema = z
  .object({
    method: payoutMethodSchema.optional(),
    handle: z.string().optional(),
    label: payoutLabelSchema.nullable().optional(),
    isDefault: z.boolean().optional(),
  })
  .strict()
  .refine(
    value =>
      value.method !== undefined
      || value.handle !== undefined
      || value.label !== undefined
      || value.isDefault !== undefined,
    'At least one field is required to update a payout method',
  );

export const createRecipientSnapshotSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    methodIds: z.array(z.uuid()).max(MAX_SNAPSHOT_METHODS).optional(),
    overrideMethods: z.array(payoutSnapshotMethodSchema).max(MAX_SNAPSHOT_METHODS).optional(),
  })
  .strict()
  .refine(
    value => (value.methodIds?.length ?? 0) + (value.overrideMethods?.length ?? 0) >= 1,
    'Select at least one payout method or provide a validated override method',
  )
  .refine(
    value => (value.methodIds?.length ?? 0) + (value.overrideMethods?.length ?? 0) <= MAX_SNAPSHOT_METHODS,
    `At most ${MAX_SNAPSHOT_METHODS} payout methods may be attached to a recipient snapshot`,
  );

export type SnapshotPayoutMethod = {
  method: PayoutMethod;
  handle: string;
  label: string | null;
};

export type UserPayoutMethodView = {
  id: string;
  method: PayoutMethod;
  handle: string;
  label: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};

export type PaymentRecipientSnapshotView = {
  id: string;
  subjectType: 'proposal' | 'receipt';
  subjectId: string;
  versionId: string | null;
  recipientUserId: string;
  recipientDisplayName: string;
  methods: SnapshotPayoutMethod[];
  createdBy: string;
  createdAt: string;
};

export type GuestRecipientSnapshotView = {
  id: string;
  recipientDisplayName: string;
  methods: SnapshotPayoutMethod[];
  createdAt: string;
};

function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a, ch => ch.codePointAt(0)!);
  const right = Array.from(b, ch => ch.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}

export function canonicalizeSnapshotMethods(methods: readonly SnapshotPayoutMethod[]): SnapshotPayoutMethod[] {
  const seen = new Set<string>();
  const deduped: SnapshotPayoutMethod[] = [];
  for (const item of methods) {
    const key = `${item.method}\0${item.handle}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      method: item.method,
      handle: item.handle,
      label: item.label ?? null,
    });
  }
  deduped.sort((a, b) => {
    const methodCmp = compareCodePoints(a.method, b.method);
    if (methodCmp !== 0) return methodCmp;
    const handleCmp = compareCodePoints(a.handle, b.handle);
    if (handleCmp !== 0) return handleCmp;
    return compareCodePoints(a.label ?? '', b.label ?? '');
  });
  return deduped;
}
