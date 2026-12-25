import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  GUEST_CONVERSION_HEADING,
  GUEST_CONVERSION_ISOLATION_NOTICE,
  GUEST_CONVERSION_OPTIONAL_NOTICE,
  GuestConversionCard,
  buildGuestConversionPayload,
  guestConversionErrorMessage,
  shouldShowGuestConversionCard,
} from './GuestConversionCard.js';

describe('GuestConversionCard helpers', () => {
  it('only shows after a completed action and hides when dismissed or converted', () => {
    expect(shouldShowGuestConversionCard({ hasCompletedAction: false, dismissed: false, converted: false })).toBe(false);
    expect(shouldShowGuestConversionCard({ hasCompletedAction: true, dismissed: false, converted: false })).toBe(true);
    expect(shouldShowGuestConversionCard({ hasCompletedAction: true, dismissed: true, converted: false })).toBe(false);
    expect(shouldShowGuestConversionCard({ hasCompletedAction: true, dismissed: false, converted: true })).toBe(false);
  });

  it('always builds an explicit confirm: true payload', () => {
    expect(buildGuestConversionPayload()).toEqual({ confirm: true });
  });

  it('returns clear user-facing messages for conflict and auth errors', () => {
    expect(guestConversionErrorMessage(401)).toContain('Sign in');
    expect(guestConversionErrorMessage(409, 'already_participant')).toContain('already a participant');
    expect(guestConversionErrorMessage(409, 'already_converted')).toContain('already been saved');
    expect(guestConversionErrorMessage(409, 'participant_removed')).toContain('no longer active');
    expect(guestConversionErrorMessage(500, undefined, 'Custom fallback')).toBe('Custom fallback');
  });
});

describe('GuestConversionCard rendering', () => {
  it('renders nothing before a guest action completes', () => {
    const html = renderToStaticMarkup(createElement(GuestConversionCard, {
      hasCompletedAction: false,
      hasSignedInUser: true,
    }));
    expect(html).toBe('');
  });

  it('renders optional confirm and dismiss actions with group-isolation notice when signed in', () => {
    const html = renderToStaticMarkup(createElement(GuestConversionCard, {
      hasCompletedAction: true,
      hasSignedInUser: true,
    }));
    expect(html).toContain(GUEST_CONVERSION_HEADING);
    expect(html).toContain(GUEST_CONVERSION_OPTIONAL_NOTICE);
    expect(html).toContain(GUEST_CONVERSION_ISOLATION_NOTICE);
    expect(html).toContain('Save to my account');
    expect(html).toContain('Maybe later');
  });

  it('never requires an account when signed out and supports dismiss', () => {
    const html = renderToStaticMarkup(createElement(GuestConversionCard, {
      hasCompletedAction: true,
      hasSignedInUser: false,
      onRequestSignIn: () => {},
    }));
    expect(html).toContain(GUEST_CONVERSION_OPTIONAL_NOTICE);
    expect(html).toContain('Sign in to save');
    expect(html).toContain('Maybe later');
    expect(html).not.toContain('Save to my account');
  });
});
