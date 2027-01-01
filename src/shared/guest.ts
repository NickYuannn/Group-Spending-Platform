import { z } from 'zod';

export const GUEST_SESSION_COOKIE_NAME = 'octo_guest_session';
export const GUEST_SESSION_COOKIE_PATH = '/api/guest';
export const GUEST_INVITE_TTL_HOURS = 24 * 7;
export const GUEST_SESSION_TTL_HOURS = 24 * 14;
export const GUEST_PREVIEW_TTL_HOURS = 24 * 7;

const GUEST_CLOSED_PROPOSAL_STATUSES = new Set([
  'CANCELLED',
  'EXPIRED',
  'PURCHASE_RECORDED',
  'PURCHASE_REPORTED',
  'EXTERNAL_SETTLEMENT_REPORTED',
  'SETTLED',
]);

export function isProposalOpenForGuestInvites(status: string): boolean {
  return !GUEST_CLOSED_PROPOSAL_STATUSES.has(status);
}

export const subjectTypeSchema = z.enum(['proposal', 'receipt']);
export type SubjectType = z.infer<typeof subjectTypeSchema>;

export const participantKindSchema = z.enum(['registered', 'guest']);
export type ParticipantKind = z.infer<typeof participantKindSchema>;

export const participantStatusSchema = z.enum(['invited', 'active', 'removed', 'converted']);
export type ParticipantStatus = z.infer<typeof participantStatusSchema>;

export const invitationPurposeSchema = z.enum(['initial', 'recovery']);
export type InvitationPurpose = z.infer<typeof invitationPurposeSchema>;

export const guestDisplayNameSchema = z.string().trim().min(1).max(80);
export const guestTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const createGuestParticipantSchema = z.union([
  z.object({ displayName: guestDisplayNameSchema, ttlHours: z.number().int().min(1).max(24 * 30).optional() }).strict(),
  z.object({ groupGuestMemberId: z.uuid() }).strict(),
]);

export const createRecoveryInviteSchema = z.object({
  ttlHours: z.number().int().min(1).max(24 * 30).optional(),
}).strict();

export const guestRedeemSchema = z.object({
  token: guestTokenSchema,
  displayName: guestDisplayNameSchema.optional(),
}).strict();

export const guestTokenBodySchema = z.object({
  token: guestTokenSchema,
}).strict();

export const createPreviewLinkSchema = z.object({
  ttlHours: z.number().int().min(1).max(24 * 30).optional(),
}).strict();

export function extractHashParam(hash: string, key: 'guest' | 'preview' | 'invite'): string | null {
  if (!hash || !hash.startsWith('#')) return null;
  const params = new URLSearchParams(hash.slice(1));
  const value = params.get(key);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

export const guestTransactionParamsSchema = z.object({
  subjectType: subjectTypeSchema,
  id: z.uuid(),
});

export const guestParticipantParamsSchema = z.object({
  id: z.uuid(),
  participantId: z.uuid(),
});

export const guestInviteParamsSchema = z.object({
  id: z.uuid(),
  participantId: z.uuid(),
  inviteId: z.uuid(),
});

export function parseCookieHeader(header: string | undefined): Map<string, string> {
  const result = new Map<string, string>();
  if (!header) return result;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const rawValue = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      result.set(key, decodeURIComponent(rawValue));
    } catch {
      result.set(key, rawValue);
    }
  }
  return result;
}

export function buildGuestSessionCookie(
  token: string,
  options: { secure: boolean; maxAgeSeconds?: number },
): string {
  const maxAge = Math.max(0, Math.floor(options.maxAgeSeconds ?? GUEST_SESSION_TTL_HOURS * 3600));
  const parts = [
    `${GUEST_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Path=${GUEST_SESSION_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearedGuestSessionCookie(options: { secure: boolean }): string {
  const parts = [
    `${GUEST_SESSION_COOKIE_NAME}=`,
    `Path=${GUEST_SESSION_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}
