import { z } from 'zod';

export { parseCookieHeader } from './guest.js';

export const GROUP_GUEST_SESSION_COOKIE_NAME = 'octo_group_guest_session';
export const GROUP_GUEST_SESSION_COOKIE_PATH = '/api/group-guest';
export const GROUP_INVITE_TTL_HOURS = 24 * 7;
export const GROUP_GUEST_SESSION_TTL_HOURS = 24 * 14;
export const GROUP_INVITE_MAX_FAILED_PER_CLIENT = 5;
export const GROUP_INVITE_MAX_FAILED_PER_INVITE = 20;
export const GROUP_INVITE_THROTTLE_WINDOW_MINUTES = 15;

export const privateGroupInviteModeSchema = z.enum([
  'link_only',
  'code_required',
  'approval_required',
  'code_and_approval',
]);
export type PrivateGroupInviteMode = z.infer<typeof privateGroupInviteModeSchema>;

export const groupGuestStatusSchema = z.enum([
  'pending_approval',
  'active',
  'rejected',
  'removed',
]);
export type GroupGuestStatus = z.infer<typeof groupGuestStatusSchema>;

export const groupInviteTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const groupJoinCodeSchema = z.string().regex(/^\d{6}$/);
export const groupGuestDisplayNameSchema = z.string().trim().min(1).max(80);
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
const guestUsernameSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_.-]{2,31}$/);
const guestPasswordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);
const guestIdentityFields = {
  groupLocator: z.uuid().transform(value => value.toLowerCase()),
  username: guestUsernameSchema,
};

export const groupGuestSignInSchema = z.object({
  ...guestIdentityFields,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
}).strict();

export const groupGuestRecoverSchema = z.object({
  ...guestIdentityFields,
  recoveryKey: groupInviteTokenSchema,
  password: guestPasswordSchema,
}).strict();

export function modeRequiresCode(mode: PrivateGroupInviteMode): boolean {
  return mode === 'code_required' || mode === 'code_and_approval';
}

export function modeRequiresApproval(mode: PrivateGroupInviteMode): boolean {
  return mode === 'approval_required' || mode === 'code_and_approval';
}

export const createPrivateGroupInviteSchema = z.object({
  mode: privateGroupInviteModeSchema,
  maxUses: z.number().int().min(1).max(10_000).nullable().optional(),
  ttlHours: z.number().int().min(1).max(24 * 30).optional(),
}).strict();

export const groupGuestPreviewSchema = z.object({
  token: groupInviteTokenSchema,
}).strict();

const guestJoinFields = {
  token: groupInviteTokenSchema,
  displayName: groupGuestDisplayNameSchema,
  code: groupJoinCodeSchema.optional(),
};
export const groupGuestJoinSchema = z.union([
  z.object({ ...guestJoinFields, username: guestUsernameSchema, password: guestPasswordSchema }).strict(),
  z.object({ ...guestJoinFields, username: z.undefined().optional(), password: z.undefined().optional() }).strict(),
  z.object({
    token: groupInviteTokenSchema, code: groupJoinCodeSchema.optional(), useAccount: z.literal(true),
    destinationAccountId: z.string().min(1).max(255),
  }).strict(),
]);

export const privateGroupInviteParamsSchema = z.object({
  id: z.uuid(),
  inviteId: z.uuid(),
});

export const groupGuestMemberParamsSchema = z.object({
  id: z.uuid(),
  guestMemberId: z.uuid(),
});

export function extractGroupGuestHashToken(hash: string): string | null {
  if (!hash || !hash.startsWith('#')) return null;
  const params = new URLSearchParams(hash.slice(1));
  const value = params.get('group-guest');
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

export function buildGroupGuestSessionCookie(
  token: string,
  options: { secure: boolean; maxAgeSeconds?: number },
): string {
  const maxAge = Math.max(0, Math.floor(options.maxAgeSeconds ?? GROUP_GUEST_SESSION_TTL_HOURS * 3600));
  const parts = [
    `${GROUP_GUEST_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Path=${GROUP_GUEST_SESSION_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearedGroupGuestSessionCookie(options: { secure: boolean }): string {
  const parts = [
    `${GROUP_GUEST_SESSION_COOKIE_NAME}=`,
    `Path=${GROUP_GUEST_SESSION_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}
