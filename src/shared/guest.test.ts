import { describe, expect, it } from 'vitest';
import {
  GUEST_SESSION_COOKIE_NAME,
  GUEST_SESSION_COOKIE_PATH,
  buildClearedGuestSessionCookie,
  buildGuestSessionCookie,
  createGuestParticipantSchema,
  extractHashParam,
  guestRedeemSchema,
  guestTokenSchema,
  isProposalOpenForGuestInvites,
  parseCookieHeader,
  subjectTypeSchema,
} from './guest.js';

const validToken = 'A'.repeat(43);

describe('guest identity shared contracts', () => {
  it('validates 256-bit base64url guest tokens strictly', () => {
    expect(guestTokenSchema.safeParse(validToken).success).toBe(true);
    expect(guestTokenSchema.safeParse('short').success).toBe(false);
    expect(guestTokenSchema.safeParse(`${validToken}A`).success).toBe(false);
    expect(guestTokenSchema.safeParse(`${'A'.repeat(42)}+`).success).toBe(false);
  });

  it('supports proposal and receipt subject types for M7 extensibility', () => {
    expect(subjectTypeSchema.safeParse('proposal').success).toBe(true);
    expect(subjectTypeSchema.safeParse('receipt').success).toBe(true);
    expect(subjectTypeSchema.safeParse('group').success).toBe(false);
  });

  it('rejects unknown fields and blank display names', () => {
    expect(createGuestParticipantSchema.safeParse({ displayName: '  Jordan  ' }).success).toBe(true);
    expect(createGuestParticipantSchema.safeParse({ displayName: '   ' }).success).toBe(false);
    expect(createGuestParticipantSchema.safeParse({ displayName: 'Jordan', role: 'owner' }).success).toBe(false);
    expect(guestRedeemSchema.safeParse({ token: validToken, participantId: 'forged' }).success).toBe(false);
  });

  it('builds scoped HttpOnly SameSite cookies with optional Secure flag', () => {
    const httpCookie = buildGuestSessionCookie(validToken, { secure: false, maxAgeSeconds: 3600 });
    expect(httpCookie).toContain(`${GUEST_SESSION_COOKIE_NAME}=${validToken}`);
    expect(httpCookie).toContain(`Path=${GUEST_SESSION_COOKIE_PATH}`);
    expect(httpCookie).toContain('HttpOnly');
    expect(httpCookie).toContain('SameSite=Lax');
    expect(httpCookie).toContain('Max-Age=3600');
    expect(httpCookie).not.toContain('Secure');

    const httpsCookie = buildGuestSessionCookie(validToken, { secure: true });
    expect(httpsCookie).toContain('Secure');

    const cleared = buildClearedGuestSessionCookie({ secure: true });
    expect(cleared).toContain(`${GUEST_SESSION_COOKIE_NAME}=`);
    expect(cleared).toContain('Max-Age=0');
    expect(cleared).toContain('HttpOnly');
    expect(cleared).toContain('SameSite=Lax');
    expect(cleared).toContain('Secure');
  });

  it('parses cookie headers safely including multiple cookies and encoded values', () => {
    const parsed = parseCookieHeader(`better-auth.session_token=abc%3D1; ${GUEST_SESSION_COOKIE_NAME}=${validToken}; malformed=%E0%A4%A`);
    expect(parsed.get('better-auth.session_token')).toBe('abc=1');
    expect(parsed.get(GUEST_SESSION_COOKIE_NAME)).toBe(validToken);
    expect(parsed.get('malformed')).toBe('%E0%A4%A');
    expect(parseCookieHeader(undefined).size).toBe(0);
  });

  it('extracts hash invite/preview tokens strictly and guards closed proposal statuses', () => {
    expect(extractHashParam(`#guest=${validToken}`, 'guest')).toBe(validToken);
    expect(extractHashParam(`#preview=${validToken}`, 'preview')).toBe(validToken);
    expect(extractHashParam(`#guest=${validToken}`, 'preview')).toBeNull();
    expect(extractHashParam('#guest=too-short', 'guest')).toBeNull();
    expect(extractHashParam('', 'guest')).toBeNull();

    expect(isProposalOpenForGuestInvites('DRAFT')).toBe(true);
    expect(isProposalOpenForGuestInvites('NEGOTIATING')).toBe(true);
    expect(isProposalOpenForGuestInvites('APPROVED')).toBe(true);
    expect(isProposalOpenForGuestInvites('CANCELLED')).toBe(false);
    expect(isProposalOpenForGuestInvites('EXPIRED')).toBe(false);
    expect(isProposalOpenForGuestInvites('PURCHASE_RECORDED')).toBe(false);
    expect(isProposalOpenForGuestInvites('PURCHASE_REPORTED')).toBe(false);
    expect(isProposalOpenForGuestInvites('SETTLED')).toBe(false);
  });
});
