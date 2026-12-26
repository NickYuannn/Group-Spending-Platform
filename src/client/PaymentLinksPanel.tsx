import { useEffect, useRef, useState } from 'react';
import { PAYOUT_NOT_VERIFIED_NOTICE, type SnapshotPayoutMethod } from '../shared/payout.js';
import './checkoutPanel.css';
import type { ObligationStatus } from '../shared/settlement.js';
import {
  DEFAULT_PAYMENT_MEMO,
  PAYMENT_LINK_RETURN_REMINDER,
  PAYMENT_LINK_WARNING,
  buildPaymentLinksForSnapshot,
  canShowPaymentLinks,
  formatCentsDisplay,
  paymentLinksUnavailableReason,
  type BuiltPaymentLink,
} from '../shared/paymentLinks.js';

type CopyField = 'recipient' | 'amount' | 'details';
type CopyState = 'idle' | 'copied' | 'failed';

export type PaymentLinksSnapshot = {
  recipientDisplayName: string;
  methods: readonly SnapshotPayoutMethod[];
};

export type PaymentLinksPanelProps = {
  proposalStatus: string;
  obligationStatus?: ObligationStatus | string | null;
  outstandingCents: number;
  isStaleVersion?: boolean;
  isRevoked?: boolean;
  snapshot: PaymentLinksSnapshot | null;
  memo?: string | null;
  disabledReason?: string | null;
  onFocusReportForm?: () => void;
};

const COPY_LABELS: Record<CopyField, { idle: string; copied: string; failed: string }> = {
  recipient: {
    idle: 'Copy recipient',
    copied: 'Copied!',
    failed: 'Copy failed — select manually',
  },
  amount: {
    idle: 'Copy amount',
    copied: 'Copied!',
    failed: 'Copy failed — select manually',
  },
  details: {
    idle: 'Copy details',
    copied: 'Copied!',
    failed: 'Copy failed — select manually',
  },
};

function copyValueFor(link: BuiltPaymentLink, field: CopyField): string {
  switch (field) {
    case 'recipient':
      return link.copyRecipientText;
    case 'amount':
      return link.copyAmountText;
    case 'details':
      return link.copyText;
  }
}

export function PaymentLinksPanel({
  proposalStatus,
  obligationStatus,
  outstandingCents,
  isStaleVersion = false,
  isRevoked = false,
  snapshot,
  memo = DEFAULT_PAYMENT_MEMO,
  disabledReason = null,
  onFocusReportForm,
}: PaymentLinksPanelProps) {
  const [copyStates, setCopyStates] = useState<Record<string, CopyState>>({});
  const timersRef = useRef<Record<string, number>>({});
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    const timers = timersRef.current;
    return () => {
      isMountedRef.current = false;
      for (const timer of Object.values(timers)) {
        window.clearTimeout(timer);
      }
    };
  }, []);

  const hasRecipientSnapshot = Boolean(snapshot && snapshot.methods.length > 0);
  const eligibility = {
    proposalStatus,
    obligationStatus,
    outstandingCents,
    isStaleVersion,
    isRevoked,
    hasRecipientSnapshot,
  };
  const eligible = !disabledReason && canShowPaymentLinks(eligibility);

  if (!eligible || !snapshot) {
    const reason = disabledReason ?? paymentLinksUnavailableReason(eligibility);
    return (
      <section className="cp-snapshot-box min-w-0 max-w-full" aria-label="External payment links unavailable">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <strong>Pay externally</strong>
          <span className="cp-status-pill">Unavailable</span>
        </div>
        <p className="cp-event-note break-words">{reason}</p>
      </section>
    );
  }

  const { links, rejected } = buildPaymentLinksForSnapshot(snapshot.methods, outstandingCents, memo);

  if (links.length === 0) {
    return (
      <section className="cp-snapshot-box min-w-0 max-w-full" aria-label="External payment links unavailable">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <strong>Pay externally</strong>
          <span className="cp-status-pill">Unavailable</span>
        </div>
        <p className="cp-event-note break-words">
          No valid payment methods are available for this recipient snapshot.
        </p>
      </section>
    );
  }

  async function handleCopy(key: string, text: string) {
    const clearExisting = () => {
      if (timersRef.current[key] !== undefined) {
        window.clearTimeout(timersRef.current[key]);
        delete timersRef.current[key];
      }
    };

    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(text);
      if (!isMountedRef.current) return;
      clearExisting();
      setCopyStates(prev => ({ ...prev, [key]: 'copied' }));
      timersRef.current[key] = window.setTimeout(() => {
        if (!isMountedRef.current) return;
        setCopyStates(prev => ({ ...prev, [key]: 'idle' }));
        delete timersRef.current[key];
      }, 2500);
    } catch {
      if (!isMountedRef.current) return;
      clearExisting();
      setCopyStates(prev => ({ ...prev, [key]: 'failed' }));
    }
  }

  const displayAmount = `${formatCentsDisplay(outstandingCents)} USD`;

  return (
    <section
      className="cp-snapshot-box min-w-0 max-w-full gap-3"
      aria-label={`Pay ${snapshot.recipientDisplayName}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 min-w-0">
        <strong className="break-words">
          Pay {snapshot.recipientDisplayName}
        </strong>
        <span className="cp-status-pill tabular-nums">{displayAmount}</span>
      </div>

      <p className="cp-event-note break-words">{PAYOUT_NOT_VERIFIED_NOTICE}</p>
      <p className="cp-event-note break-words" role="note">{PAYMENT_LINK_WARNING}</p>

      <ul className="cp-list min-w-0 max-w-full">
        {links.map((link, idx) => {
          const itemKey = `${link.method}-${link.recipientHandle}-${idx}`;
          const recipientKey = `${itemKey}:recipient`;
          const amountKey = `${itemKey}:amount`;
          const detailsKey = `${itemKey}:details`;
          const failedField: CopyField | null = copyStates[recipientKey] === 'failed'
            ? 'recipient'
            : copyStates[amountKey] === 'failed'
              ? 'amount'
              : copyStates[detailsKey] === 'failed'
                ? 'details'
                : null;

          return (
            <li
              key={itemKey}
              className="grid gap-2 pb-3 border-b border-[var(--line)] last:border-b-0 last:pb-0 min-w-0 max-w-full"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="font-semibold break-words">
                    {link.providerLabel}
                    {link.label ? ` (${link.label})` : ''}
                  </span>
                  {link.copyOnly && <span className="cp-status-pill">Copy only</span>}
                  {link.isUserProvidedLink && <span className="cp-status-pill">User-provided link</span>}
                </div>
                <span className="tabular-nums font-semibold whitespace-nowrap">{link.amountFormatted} USD</span>
              </div>

              <div className="text-[13px] min-w-0 max-w-full break-all">
                <span>Recipient: </span>
                <code className="break-all">{link.recipientFormatted}</code>
              </div>

              <p className="cp-event-note break-words">{link.manualInstructions}</p>
              <p className="cp-event-note break-words">{link.prefillCaveat}</p>

              <div className="flex flex-wrap items-center gap-2 min-w-0">
                {link.href && !link.copyOnly && (
                  <a
                    className="ink-button-small inline-flex items-center no-underline"
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Open ${link.shortLabel} to pay ${link.amountFormatted} USD`}
                  >
                    Open {link.shortLabel} ({link.amountFormatted} USD)
                  </a>
                )}

                {(['recipient', 'amount', 'details'] as const).map(field => {
                  const fieldKey = `${itemKey}:${field}`;
                  const state = copyStates[fieldKey] ?? 'idle';
                  const ariaAction = state === 'copied'
                    ? `Copied ${field} for ${link.shortLabel}`
                    : state === 'failed'
                      ? `Copy failed for ${link.shortLabel} ${field} — select manually`
                      : `Copy ${field} for ${link.shortLabel}`;
                  return (
                    <button
                      key={field}
                      type="button"
                      className="ghost-button"
                      aria-label={ariaAction}
                      onClick={() => void handleCopy(fieldKey, copyValueFor(link, field))}
                    >
                      {COPY_LABELS[field][state]}
                    </button>
                  );
                })}
              </div>

              {failedField && (
                <div className="grid gap-1 min-w-0 max-w-full" role="status">
                  <label className="cp-event-note">
                    Select and copy manually ({failedField}):
                    <input
                      type="text"
                      readOnly
                      value={copyValueFor(link, failedField)}
                      onFocus={e => e.currentTarget.select()}
                      className="w-full min-w-0 break-all"
                    />
                  </label>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {rejected.length > 0 && (
        <p className="cp-event-note break-words" role="note">
          {rejected.length === 1
            ? '1 recipient method could not be rendered because it failed validation.'
            : `${rejected.length} recipient methods could not be rendered because they failed validation.`}
        </p>
      )}

      <div className="cp-notice grid gap-2 min-w-0 max-w-full" role="note">
        <p className="m-0 break-words">{PAYMENT_LINK_RETURN_REMINDER}</p>
        {onFocusReportForm && (
          <div>
            <button
              type="button"
              className="ghost-button"
              onClick={onFocusReportForm}
            >
              I Paid — go to report form
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
