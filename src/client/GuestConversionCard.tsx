import { useRef, useState } from 'react';

export const GUEST_CONVERSION_HEADING = 'Save this purchase to an account?';
export const GUEST_CONVERSION_ISOLATION_NOTICE =
  'Saving this purchase links only your participation in this shared transaction to your account. It does not grant group membership or access to unrelated transactions.';
export const GUEST_CONVERSION_OPTIONAL_NOTICE =
  'Optional — you never need an account to finish participating as a guest.';

export type GuestConversionResult = {
  participantId: string;
  subjectType: 'proposal' | 'receipt';
  subjectId: string;
  status: 'converted';
  convertedToUserId: string;
  groupMembershipGranted: false;
};

export type GuestConversionCardVisibility = {
  hasCompletedAction: boolean;
  dismissed: boolean;
  converted: boolean;
};

export function shouldShowGuestConversionCard(state: GuestConversionCardVisibility): boolean {
  return state.hasCompletedAction && !state.dismissed && !state.converted;
}

export function buildGuestConversionPayload(): { confirm: true } {
  return { confirm: true };
}

export function guestConversionErrorMessage(
  status: number,
  code?: string,
  fallback?: string,
): string {
  if (status === 401) {
    return 'Sign in to your account with an active guest session to save this purchase.';
  }
  if (status === 409 && code === 'already_participant') {
    return 'Your account is already a participant in this transaction, so this guest slot was not linked.';
  }
  if (status === 409 && code === 'already_converted') {
    return 'This guest participation has already been saved to an account.';
  }
  if (status === 409 && code === 'participant_removed') {
    return 'This guest participation is no longer active.';
  }
  if (fallback && fallback.trim().length > 0) {
    return fallback;
  }
  return 'Could not save this purchase to your account.';
}

export function GuestConversionCard({
  hasCompletedAction,
  hasSignedInUser,
  onConverted,
  onDismiss,
  onRequestSignIn,
}: {
  hasCompletedAction: boolean;
  hasSignedInUser: boolean;
  onConverted?: (result: GuestConversionResult) => void;
  onDismiss?: () => void;
  onRequestSignIn?: () => void;
}) {
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [converted, setConverted] = useState<GuestConversionResult | null>(null);
  const inFlight = useRef(false);

  if (converted) {
    return (
      <aside className="rounded-xl border border-stone-200 bg-stone-50 p-4 space-y-2" aria-live="polite">
        <p className="font-medium text-stone-900">Saved to your account</p>
        <p className="text-sm text-stone-600">
          Your participation history for this transaction is now available on your Account page.
          No group membership was granted.
        </p>
      </aside>
    );
  }

  if (!shouldShowGuestConversionCard({ hasCompletedAction, dismissed, converted: false })) {
    return null;
  }

  function handleDismiss() {
    setDismissed(true);
    setError('');
    onDismiss?.();
  }

  async function handleConfirm() {
    if (inFlight.current || busy) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/guest/convert', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildGuestConversionPayload()),
      });
      const body = await response.json().catch(() => ({})) as {
        error?: string;
        code?: string;
        participantId?: string;
        subjectType?: 'proposal' | 'receipt';
        subjectId?: string;
        status?: 'converted';
        convertedToUserId?: string;
        groupMembershipGranted?: false;
      };
      if (!response.ok) {
        setError(guestConversionErrorMessage(response.status, body.code, body.error));
        return;
      }
      const result: GuestConversionResult = {
        participantId: String(body.participantId ?? ''),
        subjectType: body.subjectType === 'receipt' ? 'receipt' : 'proposal',
        subjectId: String(body.subjectId ?? ''),
        status: 'converted',
        convertedToUserId: String(body.convertedToUserId ?? ''),
        groupMembershipGranted: false,
      };
      setConverted(result);
      onConverted?.(result);
    } catch {
      setError('Could not save this purchase to your account. Please try again.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <aside
      className="rounded-xl border border-stone-200 bg-white p-4 space-y-3"
      aria-labelledby="guest-conversion-heading"
    >
      <div className="space-y-1">
        <h3 id="guest-conversion-heading" className="text-base font-medium text-stone-900">
          {GUEST_CONVERSION_HEADING}
        </h3>
        <p className="text-sm text-stone-700">{GUEST_CONVERSION_OPTIONAL_NOTICE}</p>
        <p className="text-xs text-stone-600">{GUEST_CONVERSION_ISOLATION_NOTICE}</p>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {hasSignedInUser ? (
          <button
            type="button"
            className="primary-button"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {busy ? 'Saving...' : 'Save to my account'}
          </button>
        ) : (
          onRequestSignIn && (
            <button
              type="button"
              className="primary-button"
              disabled={busy}
              onClick={onRequestSignIn}
            >
              Sign in to save
            </button>
          )
        )}
        <button
          type="button"
          className="header-button"
          disabled={busy}
          onClick={handleDismiss}
        >
          Maybe later
        </button>
      </div>
    </aside>
  );
}
