import { describe, expect, it } from 'vitest';
import {
  GROUP_GUEST_SESSION_COOKIE_NAME,
  GROUP_GUEST_SESSION_COOKIE_PATH,
  GROUP_INVITE_MAX_FAILED_PER_CLIENT,
  GROUP_INVITE_MAX_FAILED_PER_INVITE,
  GROUP_INVITE_THROTTLE_WINDOW_MINUTES,
  buildClearedGroupGuestSessionCookie,
  buildGroupGuestSessionCookie,
  createPrivateGroupInviteSchema,
  extractGroupGuestHashToken,
  groupGuestJoinSchema,
  groupGuestPreviewSchema,
  groupGuestStatusSchema,
  groupInviteTokenSchema,
  groupJoinCodeSchema,
  modeRequiresApproval,
  modeRequiresCode,
  privateGroupInviteModeSchema,
} from './groupInvites.js';

const validToken = 'B'.repeat(43);

describe('private group invites shared contracts', () => {
  it('validates all four private invite modes and helper predicates', () => {
    expect(privateGroupInviteModeSchema.safeParse('link_only').success).toBe(true);
    expect(privateGroupInviteModeSchema.safeParse('code_required').success).toBe(true);
    expect(privateGroupInviteModeSchema.safeParse('approval_required').success).toBe(true);
    expect(privateGroupInviteModeSchema.safeParse('code_and_approval').success).toBe(true);
    expect(privateGroupInviteModeSchema.safeParse('code_only').success).toBe(false);

    expect(modeRequiresCode('link_only')).toBe(false);
    expect(modeRequiresCode('approval_required')).toBe(false);
    expect(modeRequiresCode('code_required')).toBe(true);
    expect(modeRequiresCode('code_and_approval')).toBe(true);

    expect(modeRequiresApproval('link_only')).toBe(false);
    expect(modeRequiresApproval('code_required')).toBe(false);
    expect(modeRequiresApproval('approval_required')).toBe(true);
    expect(modeRequiresApproval('code_and_approval')).toBe(true);
  });

  it('validates group guest statuses strictly', () => {
    for (const status of ['pending_approval', 'active', 'rejected', 'removed']) {
      expect(groupGuestStatusSchema.safeParse(status).success).toBe(true);
    }
    expect(groupGuestStatusSchema.safeParse('invited').success).toBe(false);
    expect(groupGuestStatusSchema.safeParse('converted').success).toBe(false);
  });

  it('validates 256-bit base64url tokens and 6-digit joining codes strictly', () => {
    expect(groupInviteTokenSchema.safeParse(validToken).success).toBe(true);
    expect(groupInviteTokenSchema.safeParse('short').success).toBe(false);
    expect(groupInviteTokenSchema.safeParse(`${validToken}B`).success).toBe(false);
    expect(groupInviteTokenSchema.safeParse(`${'B'.repeat(42)}+`).success).toBe(false);

    expect(groupJoinCodeSchema.safeParse('000000').success).toBe(true);
    expect(groupJoinCodeSchema.safeParse('042819').success).toBe(true);
    expect(groupJoinCodeSchema.safeParse('999999').success).toBe(true);
    expect(groupJoinCodeSchema.safeParse('12345').success).toBe(false);
    expect(groupJoinCodeSchema.safeParse('1234567').success).toBe(false);
    expect(groupJoinCodeSchema.safeParse('12345a').success).toBe(false);
    expect(groupJoinCodeSchema.safeParse(' 123456 ').success).toBe(false);
  });

  it('rejects unknown fields and invalid bounds on request schemas', () => {
    expect(createPrivateGroupInviteSchema.safeParse({ mode: 'code_and_approval', maxUses: 5, ttlHours: 48 }).success).toBe(true);
    expect(createPrivateGroupInviteSchema.safeParse({ mode: 'link_only', maxUses: null }).success).toBe(true);
    expect(createPrivateGroupInviteSchema.safeParse({ mode: 'link_only', maxUses: 0 }).success).toBe(false);
    expect(createPrivateGroupInviteSchema.safeParse({ mode: 'link_only', ttlHours: 0 }).success).toBe(false);
    expect(createPrivateGroupInviteSchema.safeParse({ mode: 'link_only', ttlHours: 24 * 31 }).success).toBe(false);
    expect(createPrivateGroupInviteSchema.safeParse({ mode: 'link_only', joinCode: '123456' }).success).toBe(false);

    expect(groupGuestPreviewSchema.safeParse({ token: validToken }).success).toBe(true);
    expect(groupGuestPreviewSchema.safeParse({ token: validToken, extra: true }).success).toBe(false);

    expect(groupGuestJoinSchema.safeParse({ token: validToken, displayName: '  Alex  ' }).success).toBe(true);
    expect(groupGuestJoinSchema.safeParse({ token: validToken, displayName: 'Alex', code: '007123' }).success).toBe(true);
    expect(groupGuestJoinSchema.safeParse({ token: validToken, displayName: '   ' }).success).toBe(false);
    expect(groupGuestJoinSchema.safeParse({ displayName: 'Alex', code: '007123' }).success).toBe(false);
    expect(groupGuestJoinSchema.safeParse({ token: validToken, displayName: 'Alex', role: 'owner' }).success).toBe(false);
  });

  it('keeps throttle thresholds positive and deterministic', () => {
    expect(GROUP_INVITE_MAX_FAILED_PER_CLIENT).toBe(5);
    expect(GROUP_INVITE_MAX_FAILED_PER_INVITE).toBe(20);
    expect(GROUP_INVITE_THROTTLE_WINDOW_MINUTES).toBe(15);
  });

  it('extracts group-guest hash tokens without confusing transaction guest links', () => {
    expect(extractGroupGuestHashToken(`#group-guest=${validToken}`)).toBe(validToken);
    expect(extractGroupGuestHashToken(`#guest=${validToken}`)).toBeNull();
    expect(extractGroupGuestHashToken(`#invite=${validToken}`)).toBeNull();
    expect(extractGroupGuestHashToken('#group-guest=too-short')).toBeNull();
    expect(extractGroupGuestHashToken('')).toBeNull();
  });

  it('builds isolated HttpOnly SameSite session cookies scoped to /api/group-guest', () => {
    const httpCookie = buildGroupGuestSessionCookie(validToken, { secure: false, maxAgeSeconds: 7200 });
    expect(httpCookie).toContain(`${GROUP_GUEST_SESSION_COOKIE_NAME}=${validToken}`);
    expect(httpCookie).toContain(`Path=${GROUP_GUEST_SESSION_COOKIE_PATH}`);
    expect(httpCookie).toContain('HttpOnly');
    expect(httpCookie).toContain('SameSite=Lax');
    expect(httpCookie).toContain('Max-Age=7200');
    expect(httpCookie).not.toContain('Secure');

    const httpsCookie = buildGroupGuestSessionCookie(validToken, { secure: true });
    expect(httpsCookie).toContain('Secure');

    const cleared = buildClearedGroupGuestSessionCookie({ secure: true });
    expect(cleared).toContain(`${GROUP_GUEST_SESSION_COOKIE_NAME}=`);
    expect(cleared).toContain(`Path=${GROUP_GUEST_SESSION_COOKIE_PATH}`);
    expect(cleared).toContain('Max-Age=0');
    expect(cleared).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    expect(cleared).toContain('HttpOnly');
    expect(cleared).toContain('SameSite=Lax');
    expect(cleared).toContain('Secure');
  });
});
