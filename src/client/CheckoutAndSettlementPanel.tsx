import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { CheckoutSummary } from '../shared/checkout.js';
import { PAYOUT_METHOD_LABELS, PAYOUT_NOT_VERIFIED_NOTICE, formatPayoutHandle } from '../shared/payout.js';
import {
  REIMBURSEMENT_METHODS,
  REIMBURSEMENT_METHOD_LABELS,
  obligationStatusLabel,
  type ObligationStatus,
  type ReimbursementMethod,
  type ReimbursementObligationView,
  type SettlementSummary,
} from '../shared/settlement.js';
import { formatDollars, parseDollarCents } from './DiscoveryPanel.js';
import { createLatestOnly } from './latest.js';
import { PaymentLinksPanel } from './PaymentLinksPanel.js';
import { PurchaseSummary, purchaseContributionLabel } from './PurchaseSummary.js';
import { useRevalidate } from './revalidate.js';
import { UnverifiedBadge } from './UnverifiedBadge.js';
import './checkoutPanel.css';

export function checkoutModeLabel(mode: 'sandbox' | 'pilot' | null, sandboxEnabled = true): string {
  if (mode === 'sandbox') return 'Sandbox · Simulated';
  if (mode === 'pilot' || !sandboxEnabled) return 'Pilot · Unverified funds';
  return 'Choose checkout mode';
}

export function settlementStatusLabel(status: 'settled' | 'self_reported_unverified'): string {
  return status === 'settled'
    ? 'Simulated reimbursement settled'
    : 'Self-reported (UNVERIFIED)';
}

export function canShowPurchaseConfirmForm(
  checkout: Pick<CheckoutSummary, 'mode' | 'status'>,
  isBuyer: boolean,
  demoOffer: boolean,
  sandboxEnabled = true,
): boolean {
  if (!isBuyer) return false;
  if (demoOffer && checkout.mode !== 'sandbox') return false;
  if (checkout.mode === 'sandbox' && !sandboxEnabled) return false;
  return checkout.status === 'CHECKOUT_OPENED' || (checkout.status === 'READY_FOR_CHECKOUT' && checkout.mode === 'sandbox');
}

export function canShowCheckoutPanel(status: string): boolean {
  return [
    'APPROVED',
    'READY_FOR_CHECKOUT',
    'CHECKOUT_OPENED',
    'PURCHASE_RECORDED',
    'PURCHASE_REPORTED',
    'SETTLED',
    'EXTERNAL_SETTLEMENT_REPORTED',
  ].includes(status);
}

function makeKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `chk-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options ?? { cache: 'no-store' });
  const body = await response.json().catch(() => null) as (T & { error?: string; code?: string; approvedTotalCents?: number; finalTotalCents?: number }) | null;
  if (!response.ok) {
    const err = new Error(body?.error ?? 'Checkout request failed.') as Error & { code?: string; approvedTotalCents?: number; finalTotalCents?: number; status?: number };
    err.status = response.status;
    err.code = body?.code;
    err.approvedTotalCents = body?.approvedTotalCents;
    err.finalTotalCents = body?.finalTotalCents;
    throw err;
  }
  if (body === null) throw new Error('Checkout response was empty.');
  return body;
}

function obligationPillClass(status: ObligationStatus): string {
  switch (status) {
    case 'CONFIRMED':
      return 'cp-status-pill cp-status-confirmed';
    case 'DISPUTED':
      return 'cp-status-pill cp-status-disputed';
    case 'REPORTED':
      return 'cp-status-pill cp-status-reported';
    case 'PARTIAL':
      return 'cp-status-pill cp-status-partial';
    case 'REFUND_REQUESTED':
      return 'cp-status-pill cp-status-refund_requested';
    default:
      return 'cp-status-pill';
  }
}

export function CheckoutAndSettlementPanel({
  proposalId,
  proposalStatus,
  proposalVersion,
  userId,
  isParticipant,
  demoOffer = false,
  sandboxEnabled = import.meta.env.VITE_ENABLE_SANDBOX === 'true',
  active,
  onStatusChange,
}: {
  proposalId: string;
  proposalStatus: string;
  proposalVersion: number;
  userId: string;
  isParticipant: boolean;
  demoOffer?: boolean;
  sandboxEnabled?: boolean;
  active: boolean;
  onStatusChange?: () => Promise<void> | void;
}) {
  const visible = canShowCheckoutPanel(proposalStatus);
  const [checkout, setCheckout] = useState<CheckoutSummary | null>(null);
  const [settlement, setSettlement] = useState<SettlementSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [priceChangedCents, setPriceChangedCents] = useState<number | null>(null);
  const [confirmedBookingPrice, setConfirmedBookingPrice] = useState<string | null>(null);
  const [reportMethod, setReportMethod] = useState<ReimbursementMethod>('venmo');
  const [reportAmount, setReportAmount] = useState('');
  const [reportRef, setReportRef] = useState('');
  const [reportNote, setReportNote] = useState('');
  const [refundReqAmount, setRefundReqAmount] = useState('');
  const [refundReqNote, setRefundReqNote] = useState('');
  const [receiptCopied, setReceiptCopied] = useState(false);
  const receiptCopyTimer = useRef<number | null>(null);
  const [buyerDrafts, setBuyerDrafts] = useState<Record<string, { amount: string; note: string; method: ReimbursementMethod; reference: string }>>({});
  const latest = useRef(createLatestOnly());

  useEffect(() => {
    setReceiptCopied(false);
    return () => {
      if (receiptCopyTimer.current !== null) {
        window.clearTimeout(receiptCopyTimer.current);
        receiptCopyTimer.current = null;
      }
    };
  }, [proposalId, proposalVersion]);
  const scope = [proposalId, proposalVersion, proposalStatus, visible].join(':');
  const bookingPriceScope = `${scope}:${priceChangedCents}`;
  const bookingTotalConfirmed = confirmedBookingPrice === bookingPriceScope;
  const committedScope = useRef<string | null>(null);
  useLayoutEffect(() => {
    const requests = latest.current;
    committedScope.current = scope;
    return () => {
      committedScope.current = null;
      requests.invalidate();
    };
  }, [scope]);

  const keys = useRef<Record<string, string>>({});
  const reportAmountInputRef = useRef<HTMLInputElement | null>(null);

  const keyFor = (slot: string) => {
    if (!keys.current[slot]) keys.current[slot] = makeKey();
    return keys.current[slot];
  };

  const clearKey = (slot: string) => {
    delete keys.current[slot];
  };

  const loadAll = useCallback(async () => {
    if (!visible || committedScope.current !== scope) return;
    const loaded = await latest.current(async () => {
      const read = async () => {
        const [c, s] = await Promise.all([
          fetchJson<CheckoutSummary>('/api/proposals/' + proposalId + '/checkout'),
          fetchJson<SettlementSummary>('/api/proposals/' + proposalId + '/settlement'),
        ]);
        return { c, s };
      };
      const first = await read();
      return first.c.version !== first.s.version || first.c.status !== first.s.status ? read() : first;
    });
    if (!loaded || committedScope.current !== scope) return;
    if (loaded.c.version !== proposalVersion || loaded.s.version !== proposalVersion ||
        loaded.c.status !== proposalStatus || loaded.s.status !== proposalStatus) {
      setCheckout(null);
      setSettlement(null);
      setLoadError('Checkout details changed. Waiting for the latest proposal.');
      return;
    }
    setCheckout(loaded.c);
    setSettlement(loaded.s);
    setLoadError('');
  }, [proposalId, proposalStatus, proposalVersion, scope, visible]);

  const refreshCheckout = useCallback(async () => {
    try { await loadAll(); }
    catch (err) {
      if (committedScope.current === scope) setLoadError(err instanceof Error ? err.message : 'Could not load checkout state.');
    }
  }, [loadAll, scope]);

  useEffect(() => { if (active) void refreshCheckout(); }, [active, refreshCheckout]);
  useRevalidate(active && visible, refreshCheckout, busy);

  async function retryCheckout() {
    try {
      await onStatusChange?.();
      await refreshCheckout();
    } catch { setLoadError('Could not load the latest checkout details.'); }
  }

  if (!visible) return null;

  const isBuyer = !!checkout?.buyerId && checkout.buyerId === userId;
  const displayMode: 'sandbox' | 'pilot' | null = checkout
    ? (checkout.isSimulated ? 'sandbox' : checkout.mode)
    : (proposalStatus === 'READY_FOR_CHECKOUT' ? 'sandbox' : null);
  const activeMode = displayMode ?? 'pilot';
  const ownObligation: ReimbursementObligationView | null =
    settlement?.obligations?.find(o => o.userId === userId) ?? null;

  const draftFor = (participantId: string, fallbackCents: number) =>
    buyerDrafts[participantId] ?? {
      amount: formatDollars(fallbackCents),
      note: '',
      method: 'venmo' as ReimbursementMethod,
      reference: '',
    };

  const updateDraft = (
    participantId: string,
    fallbackCents: number,
    patch: Partial<{ amount: string; note: string; method: ReimbursementMethod; reference: string }>,
  ) => {
    setBuyerDrafts(prev => ({
      ...prev,
      [participantId]: { ...draftFor(participantId, fallbackCents), ...patch },
    }));
  };

  async function runAction(slot: string, task: (idempotencyKey: string) => Promise<void>) {
    latest.current.invalidate();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await task(keyFor(slot));
      clearKey(slot);
      await onStatusChange?.();
      await refreshCheckout();
    } catch (e) {
      const err = e as Error & { code?: string; finalTotalCents?: number; status?: number };
      if (err.code === 'price_changed' && typeof err.finalTotalCents === 'number') {
        setPriceChangedCents(err.finalTotalCents);
        setConfirmedBookingPrice(null);
      } else if (err.status === 409) {
        await retryCheckout();
      }
      setError(err.message || 'Action failed.');
    } finally {
      setBusy(false);
    }
  }

  async function openCheckout(mode: 'sandbox' | 'pilot') {
    await runAction(`open-${mode}-${proposalVersion}`, async idempotencyKey => {
      await fetchJson(`/api/proposals/${proposalId}/checkout/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode, expectedVersion: proposalVersion, idempotencyKey }),
      });
      setNotice(
        mode === 'sandbox'
          ? 'Sandbox checkout opened (simulated — no real purchase).'
          : 'Pilot checkout opened (manual — funds are NOT verified).',
      );
    });
  }

  function readAmount(value: FormDataEntryValue | string | null) {
    try {
      return parseDollarCents(value);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Enter a valid USD amount.');
      return null;
    }
  }

  function trackAffiliateClick() {
    if (!checkout?.affiliateLink) return;
    void fetch('/api/proposals/' + proposalId + '/affiliate/click', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion: proposalVersion, idempotencyKey: makeKey() }),
      keepalive: true,
    }).catch(() => {
      // The link can still open if recording the click fails.
    });
  }

  async function confirmPurchase(event: FormEvent<HTMLFormElement>, mode: 'sandbox' | 'pilot') {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const finalTotalCents = readAmount(form.get('finalTotal'));
    if (finalTotalCents === null) return;
    const receiptReference = String(form.get('receiptRef') ?? '').trim();
    const note = String(form.get('note') ?? '').trim() || undefined;
    const merchant = String(form.get('merchant') ?? '').trim() || undefined;
    const purchasedOn = String(form.get('purchasedOn') ?? '') || undefined;
    await runAction(JSON.stringify(['confirm', mode, proposalVersion, finalTotalCents, receiptReference, note, merchant, purchasedOn]), async idempotencyKey => {
      await fetchJson(`/api/proposals/${proposalId}/checkout/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode, expectedVersion: proposalVersion, finalTotalCents, receiptReference, note, merchant, purchasedOn, idempotencyKey }),
      });
      setPriceChangedCents(null);
      setNotice(mode === 'sandbox' ? 'Simulated purchase recorded.' : 'Pilot purchase reported (unverified).');
    });
  }

  async function reopenPriceChange() {
    if (priceChangedCents === null) return;
    if (checkout?.isBooking && !bookingTotalConfirmed) return;
    await runAction(`reopen-${proposalVersion}-${priceChangedCents}`, async idempotencyKey => {
      await fetchJson(`/api/proposals/${proposalId}/checkout/reopen-price-change`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: proposalVersion,
          newTotalCents: priceChangedCents,
          ...(checkout?.isBooking ? { bookingTotalConfirmed: true } : {}),
          reason: 'Merchant final total changed during checkout',
          idempotencyKey,
        }),
      });
      setPriceChangedCents(null);
      setNotice('Proposal reopened for renewed approval at the updated total.');
    });
  }

  async function settleSandbox() {
    await runAction(`settle-sandbox-${proposalVersion}`, async idempotencyKey => {
      await fetchJson(`/api/proposals/${proposalId}/settlement/sandbox`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion: proposalVersion, idempotencyKey }),
      });
      setNotice('Simulated buyer reimbursement recorded once.');
    });
  }

  async function reportExternal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const amountCents = readAmount(reportAmount);
    if (amountCents === null) return;
    if (amountCents <= 0) {
      setError('Enter a positive USD amount.');
      return;
    }
    const reference = reportRef.trim() || undefined;
    const note = reportNote.trim() || undefined;
    const slot = JSON.stringify(['report', proposalVersion, amountCents, reportMethod, reference ?? '', note ?? '']);
    await runAction(slot, async idempotencyKey => {
      await fetchJson(`/api/proposals/${proposalId}/settlement/report`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: proposalVersion,
          amountCents,
          method: reportMethod,
          reference,
          note,
          idempotencyKey,
        }),
      });
      setReportAmount('');
      setReportRef('');
      setReportNote('');
      setNotice('External reimbursement self-reported (unverified — not bank-verified).');
    });
  }

  async function submitRefundRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const amountCents = readAmount(refundReqAmount);
    if (amountCents === null || amountCents <= 0) {
      setError('Enter a positive USD refund amount.');
      return;
    }
    const note = refundReqNote.trim();
    if (!note) {
      setError('Enter a reason for the refund request.');
      return;
    }
    const slot = JSON.stringify(['refund-req', proposalVersion, amountCents, note]);
    await runAction(slot, async idempotencyKey => {
      await fetchJson(`/api/proposals/${proposalId}/settlement/refund-request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion: proposalVersion, amountCents, note, idempotencyKey }),
      });
      setRefundReqAmount('');
      setRefundReqNote('');
      setNotice('Manual refund request submitted.');
    });
  }

  async function buyerAction(
    obligation: ReimbursementObligationView,
    action: 'confirm' | 'dispute' | 'record' | 'refund',
  ) {
    const fallbackCents = action === 'refund'
      ? Math.max(0, obligation.netConfirmedCents)
      : Math.max(0, obligation.outstandingCents || obligation.reportedCents || obligation.owedCents);
    const draft = draftFor(obligation.participantId, fallbackCents);
    const reference = draft.reference.trim() || undefined;
    const note = draft.note.trim();

    if (action === 'dispute') {
      if (!note) {
        setError('Enter a dispute reason (up to 500 characters).');
        return;
      }
      const slot = JSON.stringify(['dispute', proposalVersion, obligation.participantId, note]);
      await runAction(slot, async idempotencyKey => {
        await fetchJson(`/api/proposals/${proposalId}/settlement/dispute`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            expectedVersion: proposalVersion,
            payerParticipantId: obligation.participantId,
            note,
            idempotencyKey,
          }),
        });
        updateDraft(obligation.participantId, fallbackCents, { note: '' });
        setNotice(`Marked ${obligation.displayName}'s reimbursement as disputed.`);
      });
      return;
    }

    const amountCents = readAmount(draft.amount);
    if (amountCents === null || amountCents <= 0) {
      setError('Enter a positive USD amount.');
      return;
    }

    if (action === 'confirm') {
      const slot = JSON.stringify(['confirm', proposalVersion, obligation.participantId, amountCents, draft.method, reference ?? '', note]);
      await runAction(slot, async idempotencyKey => {
        await fetchJson(`/api/proposals/${proposalId}/settlement/confirm`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            expectedVersion: proposalVersion,
            payerParticipantId: obligation.participantId,
            confirmedAmountCents: amountCents,
            method: draft.method,
            reference,
            note: note || undefined,
            idempotencyKey,
          }),
        });
        updateDraft(obligation.participantId, fallbackCents, { note: '', reference: '' });
        setNotice(`Confirmed $${formatDollars(amountCents)} received from ${obligation.displayName} (recipient-confirmed, not bank-verified).`);
      });
    } else if (action === 'record') {
      const slot = JSON.stringify(['record', proposalVersion, obligation.participantId, amountCents, draft.method, reference ?? '', note]);
      await runAction(slot, async idempotencyKey => {
        await fetchJson(`/api/proposals/${proposalId}/settlement/record`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            expectedVersion: proposalVersion,
            payerParticipantId: obligation.participantId,
            amountCents,
            method: draft.method,
            reference,
            note: note || undefined,
            idempotencyKey,
          }),
        });
        updateDraft(obligation.participantId, fallbackCents, { note: '', reference: '' });
        setNotice(`Recorded $${formatDollars(amountCents)} directly as recipient-recorded for ${obligation.displayName}.`);
      });
    } else {
      const slot = JSON.stringify(['refund', proposalVersion, obligation.participantId, amountCents, draft.method, reference ?? '', note]);
      await runAction(slot, async idempotencyKey => {
        await fetchJson(`/api/proposals/${proposalId}/settlement/refund`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            expectedVersion: proposalVersion,
            payerParticipantId: obligation.participantId,
            amountCents,
            method: draft.method,
            reference,
            note: note || undefined,
            idempotencyKey,
          }),
        });
        updateDraft(obligation.participantId, fallbackCents, { note: '', reference: '' });
        setNotice(`Recorded manual refund of $${formatDollars(amountCents)} to ${obligation.displayName}.`);
      });
    }
  }

  return (
    <section className="cp-root" aria-labelledby={`cp-heading-${proposalId}`}>
      <div className={activeMode === 'sandbox' ? 'cp-banner cp-banner-sandbox' : 'cp-banner cp-banner-pilot'} role="note">
        <span className={activeMode === 'sandbox' ? 'cp-badge cp-badge-sandbox' : 'cp-badge cp-badge-pilot'}>
          {checkoutModeLabel(displayMode, sandboxEnabled)}
        </span>
        <span>{checkout?.warning ?? 'Loading checkout mode…'}</span>
      </div>

      <div className="cp-card">
        <div className="cp-header">
          <h6 id={`cp-heading-${proposalId}`} className="cp-heading">Checkout &amp; settlement</h6>
        </div>

        {checkout && (
          <>
            <dl className="cp-meta-grid cp-meta-grid-2">
              <div className="cp-meta-item">
                <dt>Mode</dt>
                <dd>{checkoutModeLabel(displayMode, sandboxEnabled)}</dd>
              </div>
              <div className="cp-meta-item">
                <dt>Verified funds</dt>
                <dd>{checkout.mode === 'sandbox' && checkout.verifiedFunds ? 'Yes (simulated)' : 'No (unverified)'}</dd>
              </div>
            </dl>

            {!demoOffer && isBuyer && checkout.mode === 'pilot' && checkout.status === 'CHECKOUT_OPENED' && checkout.merchantUrl && (
              <div className="prompt-muted">
                {checkout.affiliateLink && (
                  <p id={'affiliate-disclosure-' + proposalId}>{checkout.affiliateLink.disclosure}</p>
                )}
                <a
                  className="offer-link underline"
                  href={checkout.affiliateLink?.url ?? checkout.merchantUrl}
                  target="_blank"
                  rel={checkout.affiliateLink ? 'noreferrer sponsored' : 'noreferrer'}
                  aria-describedby={checkout.affiliateLink ? 'affiliate-disclosure-' + proposalId : undefined}
                  onClick={trackAffiliateClick}
                  onAuxClick={event => { if (event.button === 1) trackAffiliateClick(); }}
                >
                  Open merchant page manually
                </a>
              </div>
            )}

            {demoOffer && isBuyer && checkout.status === 'APPROVED' && <p className="cp-notice">{sandboxEnabled ? 'Demo offer. Use simulated checkout after sandbox funding.' : 'Demo offer. Simulated checkout is disabled on this server.'}</p>}
            {!demoOffer && isBuyer && checkout.canOpenPilot && (
              <div className="cp-actions">
                <button type="button" className="ghost-button" disabled={busy} onClick={() => void openCheckout('pilot')}>
                  Start pilot checkout (unverified funds)
                </button>
              </div>
            )}

            {sandboxEnabled && isBuyer && checkout.canOpenSandbox && !checkout.checkoutOpenedAt && (
              <div className="cp-actions">
                <button type="button" className="ink-button-small" disabled={busy} onClick={() => void openCheckout('sandbox')}>
                  Open sandbox checkout (simulated)
                </button>
              </div>
            )}

            {!sandboxEnabled && isBuyer && checkout.isSimulated && !checkout.purchaseRecord && (checkout.status === 'READY_FOR_CHECKOUT' || (checkout.mode === 'sandbox' && checkout.status === 'CHECKOUT_OPENED')) && (
              <p className="cp-notice">Sandbox simulation is disabled on this server. Cancel and refund simulated funding above to unlock this proposal.</p>
            )}

            {canShowPurchaseConfirmForm(checkout, isBuyer, demoOffer, sandboxEnabled) && (
              <form className="cp-form" onSubmit={e => void confirmPurchase(e, checkout.mode ?? 'sandbox')}>
                <p className="prompt-label">Confirm final purchase ({checkout.mode === 'sandbox' ? 'simulated' : 'pilot report'})</p>
                <label className="block">
                  Final total ($)
                  <input
                    name="finalTotal"
                    inputMode="decimal"
                    defaultValue={checkout.approvedTotalCents !== null ? formatDollars(checkout.approvedTotalCents) : ''}
                    required
                  />
                </label>
                {checkout.mode === 'pilot' && <>
                  <label className="block">Actual merchant (optional)<input name="merchant" maxLength={160} /></label>
                  <label className="block">Purchase date (optional)<input name="purchasedOn" type="date" /></label>
                </>}
                <label className="block">
                  Receipt / order reference
                  <input name="receiptRef" maxLength={200} placeholder="ORD-12345" required />
                </label>
                <label className="block">
                  Note (optional)
                  <input name="note" maxLength={1000} placeholder="Optional receipt note" />
                </label>
                <button className="ink-button-small" disabled={busy}>
                  {checkout.mode === 'sandbox' ? 'Record simulated purchase' : 'Report real purchase (unverified)'}
                </button>
              </form>
            )}

            {isBuyer && priceChangedCents !== null && checkout.mode === 'pilot' && (
              <div className="cp-price-warning space-y-2" role="alert">
                <p>
                  Price changed to ${formatDollars(priceChangedCents)}. Renewed group approval is required before completing checkout.
                </p>
                {checkout.isBooking && <label className="flex items-start gap-2">
                  <input type="checkbox" checked={bookingTotalConfirmed}
                    onChange={event => setConfirmedBookingPrice(event.target.checked ? bookingPriceScope : null)} />
                  I confirmed the full revised booking total for these dates and guests, including fees and taxes.
                </label>}
                <button type="button" className="ghost-button" disabled={busy || (checkout.isBooking && !bookingTotalConfirmed)} onClick={() => void reopenPriceChange()}>
                  Reopen proposal at ${formatDollars(priceChangedCents)}
                </button>
              </div>
            )}

            {checkout.purchaseSummary && settlement && <PurchaseSummary
              summary={checkout.purchaseSummary}
              settlementLabel={purchaseContributionLabel(settlement.overallStatus)}
              evidenceUrl={`/api/proposals/${proposalId}/purchase-evidence`}
              editable={isBuyer && checkout.mode === 'pilot'}
              onEvidenceChange={loadAll}
            />}
            {checkout.purchaseRecord && (
              <div className="cp-receipt-ref">
                <span className="cp-receipt-ref-label">Receipt reference</span>
                <code className="cp-receipt-ref-value">{checkout.purchaseRecord.receiptReference}</code>
                <button
                  type="button"
                  className="ghost-button cp-copy-btn"
                  onClick={() => {
                    const ref = checkout.purchaseRecord?.receiptReference;
                    if (!ref) return;
                    if (!navigator.clipboard?.writeText) {
                      setError('Copy is unavailable in this browser. Select the receipt reference text to copy.');
                      return;
                    }
                    void navigator.clipboard.writeText(ref).then(() => {
                      setReceiptCopied(true);
                      if (receiptCopyTimer.current !== null) window.clearTimeout(receiptCopyTimer.current);
                      receiptCopyTimer.current = window.setTimeout(() => {
                        setReceiptCopied(false);
                        receiptCopyTimer.current = null;
                      }, 1800);
                    }).catch(() => {
                      setError('Could not copy receipt reference. Select the text to copy.');
                    });
                  }}
                >
                  {receiptCopied ? 'Copied' : 'Copy'}
                </button>
              </div>
            )}
          </>
        )}

        {settlement && (settlement.status === 'PURCHASE_RECORDED' || settlement.status === 'PURCHASE_REPORTED' || settlement.status === 'SETTLED' || settlement.status === 'EXTERNAL_SETTLEMENT_REPORTED') && (
          <div className="cp-form">
            <div className="cp-header">
              <div className="stats-block-header">
                <p className="prompt-label">Settlement</p>
                <UnverifiedBadge
                  tooltipAlign="right"
                  label={settlement.mode === 'sandbox' ? 'Simulated' : 'External'}
                  note={settlement.mode === 'sandbox'
                    ? 'Simulated sandbox settlement — no real funds moved.'
                    : 'Self-reported external reimbursements. Not bank-verified.'}
                  variant={settlement.mode === 'sandbox' ? 'sandbox' : 'neutral'}
                />
              </div>
              {settlement.mode === 'pilot' && settlement.confirmationLabel && (
                <span className="cp-status-pill">{settlement.confirmationLabel}</span>
              )}
            </div>

            {settlement.mode === 'pilot' && settlement.recipientSnapshot && (!isParticipant || isBuyer) && (
              <div className="cp-snapshot-box" aria-label="Recipient payout snapshot">
                <strong>Pay {settlement.recipientSnapshot.recipientDisplayName}</strong>
                <span>{PAYOUT_NOT_VERIFIED_NOTICE} · Opening a link never marks a payment complete.</span>
                <ul className="cp-list">
                  {settlement.recipientSnapshot.methods.map((m, idx) => (
                    <li key={`${m.method}-${m.handle}-${idx}`} className="cp-list-item">
                      <span>{PAYOUT_METHOD_LABELS[m.method]}{m.label ? ` (${m.label})` : ''}</span>
                      <span>{formatPayoutHandle(m.method, m.handle)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <dl className={`cp-meta-grid ${settlement.mode === 'sandbox'
              ? 'cp-meta-grid-2'
              : (settlement.totals && (settlement.totals.refundedCents > 0 || settlement.totals.overpaidCents > 0))
                ? 'cp-meta-grid-3'
                : 'cp-meta-grid-4'}`}>
              <div className="cp-meta-item">
                <dt>Non-buyer total</dt>
                <dd>${formatDollars(settlement.nonBuyerRequiredCents)}</dd>
              </div>
              <div className="cp-meta-item">
                <dt>{settlement.mode === 'sandbox' ? 'Simulated settled' : 'Self-reported'}</dt>
                <dd>
                  {`$${formatDollars(settlement.mode === 'sandbox' ? settlement.sandboxSettledCents : (settlement.totals?.reportedCents ?? settlement.externalReportedCents))}`}
                </dd>
              </div>
              {settlement.mode === 'pilot' && settlement.totals && (
                <>
                  <div className="cp-meta-item">
                    <dt>Net confirmed</dt>
                    <dd>${formatDollars(settlement.totals.netConfirmedCents)}</dd>
                  </div>
                  <div className="cp-meta-item">
                    <dt>Outstanding</dt>
                    <dd>${formatDollars(settlement.totals.outstandingCents)}</dd>
                  </div>
                  {settlement.totals.refundedCents > 0 && (
                    <div className="cp-meta-item">
                      <dt>Refunded</dt>
                      <dd>${formatDollars(settlement.totals.refundedCents)}</dd>
                    </div>
                  )}
                  {settlement.totals.overpaidCents > 0 && (
                    <div className="cp-meta-item">
                      <dt>Overpaid</dt>
                      <dd>${formatDollars(settlement.totals.overpaidCents)}</dd>
                    </div>
                  )}
                </>
              )}
            </dl>

            {sandboxEnabled && isBuyer && settlement.status === 'PURCHASE_RECORDED' && settlement.mode === 'sandbox' && (
              <div className="cp-actions">
                <button type="button" className="ink-button-small" disabled={busy} onClick={() => void settleSandbox()}>
                  Simulate buyer reimbursement (${formatDollars(settlement.nonBuyerRequiredCents)})
                </button>
              </div>
            )}

            {settlement.mode === 'pilot' && settlement.obligations && settlement.obligations.length > 0 && (
              <div className="cp-obligations" aria-label="Reimbursement obligations">
                {settlement.obligations.map(obligation => {
                  const fallbackCents = Math.max(0, obligation.outstandingCents || obligation.reportedCents || obligation.owedCents);
                  const draft = draftFor(obligation.participantId, fallbackCents);
                  return (
                    <div key={obligation.participantId} className="cp-obligation-card">
                      <div className="cp-obligation-head">
                        <div className="cp-obligation-title">
                          <span>{obligation.displayName}</span>
                          {obligation.kind === 'guest' && <span className="cp-status-pill">Guest</span>}
                        </div>
                        <span className={obligationPillClass(obligation.status)}>
                          {obligationStatusLabel(obligation.status)}
                        </span>
                      </div>
                      <p className="cp-event-note">
                        {`Owed $${formatDollars(obligation.owedCents)} · Reported $${formatDollars(obligation.reportedCents)} · Confirmed $${formatDollars(obligation.netConfirmedCents)} · Outstanding $${formatDollars(obligation.outstandingCents)}`}
                        {obligation.refundedCents > 0 ? ` · Refunded $${formatDollars(obligation.refundedCents)}` : ''}
                        {obligation.overpaidCents > 0 ? ` · Overpaid $${formatDollars(obligation.overpaidCents)}` : ''}
                      </p>
                      {obligation.disputeNote && (
                        <p className="cp-error" role="status">Dispute note: {obligation.disputeNote}</p>
                      )}
                      {obligation.refundRequestNote && (
                        <p className="cp-event-note" role="status">Refund request: {obligation.refundRequestNote}</p>
                      )}
                      {isBuyer && (
                        <div className="cp-form">
                          <div className="cp-inline-controls">
                            <label>
                              Amount ($)
                              <input
                                inputMode="decimal"
                                value={draft.amount}
                                onChange={e => updateDraft(obligation.participantId, fallbackCents, { amount: e.target.value })}
                              />
                            </label>
                            <label>
                              Method
                              <select
                                value={draft.method}
                                onChange={e => updateDraft(obligation.participantId, fallbackCents, { method: e.target.value as ReimbursementMethod })}
                              >
                                {REIMBURSEMENT_METHODS.map(method => (
                                  <option key={method} value={method}>{REIMBURSEMENT_METHOD_LABELS[method]}</option>
                                ))}
                              </select>
                            </label>
                            <label>
                              Reference
                              <input
                                maxLength={200}
                                value={draft.reference}
                                onChange={e => updateDraft(obligation.participantId, fallbackCents, { reference: e.target.value })}
                                placeholder="Optional ref"
                              />
                            </label>
                          </div>
                          <label className="block">
                            Note / dispute reason (optional unless disputing)
                            <input
                              maxLength={500}
                              value={draft.note}
                              onChange={e => updateDraft(obligation.participantId, fallbackCents, { note: e.target.value })}
                              placeholder="Required when disputing"
                            />
                          </label>
                          <div className="cp-actions">
                            <button
                              type="button"
                              className="ink-button-small"
                              disabled={busy}
                              onClick={() => void buyerAction(obligation, 'confirm')}
                            >
                              Confirm received
                            </button>
                            <button
                              type="button"
                              className="ghost-button"
                              disabled={busy}
                              onClick={() => void buyerAction(obligation, 'record')}
                            >
                              Record observed payment
                            </button>
                            <button
                              type="button"
                              className="ghost-button"
                              disabled={busy}
                              onClick={() => void buyerAction(obligation, 'dispute')}
                            >
                              Dispute
                            </button>
                            {obligation.netConfirmedCents > 0 && (
                              <button
                                type="button"
                                className="ghost-button"
                                disabled={busy}
                                onClick={() => void buyerAction(obligation, 'refund')}
                              >
                                Record manual refund
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {isParticipant && !isBuyer && settlement.mode === 'pilot' && (
              <PaymentLinksPanel
                proposalStatus={settlement.status}
                obligationStatus={ownObligation?.status ?? null}
                outstandingCents={ownObligation?.outstandingCents ?? 0}
                isStaleVersion={settlement.version !== proposalVersion}
                snapshot={settlement.recipientSnapshot ?? null}
                onFocusReportForm={
                  ['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED'].includes(settlement.status)
                    ? () => {
                      if (!reportAmount.trim() && ownObligation && ownObligation.outstandingCents > 0) {
                        setReportAmount(formatDollars(ownObligation.outstandingCents));
                      }
                      reportAmountInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                      reportAmountInputRef.current?.focus();
                    }
                    : undefined
                }
              />
            )}

            {isParticipant && !isBuyer && settlement.mode === 'pilot' && ['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED'].includes(settlement.status) && (
              <form className="cp-form" onSubmit={e => void reportExternal(e)}>
                <div className="cp-header">
                  <p className="prompt-label">Report your payment</p>
                  <span className="cp-status-pill">Self-reported · Unverified</span>
                </div>
                <div className="cp-inline-controls">
                  <label>
                    External reimbursement amount ($)
                    <input
                      ref={reportAmountInputRef}
                      name="extAmount"
                      inputMode="decimal"
                      value={reportAmount}
                      onChange={e => setReportAmount(e.target.value)}
                      required
                      placeholder={ownObligation ? formatDollars(ownObligation.outstandingCents || ownObligation.owedCents) : '25.00'}
                    />
                  </label>
                  <label>
                    Method
                    <select value={reportMethod} onChange={e => setReportMethod(e.target.value as ReimbursementMethod)}>
                      {REIMBURSEMENT_METHODS.map(method => (
                        <option key={method} value={method}>{REIMBURSEMENT_METHOD_LABELS[method]}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="block">
                  External payment reference (optional)
                  <input
                    name="extRef"
                    maxLength={200}
                    value={reportRef}
                    onChange={e => setReportRef(e.target.value)}
                    placeholder="Venmo / cash ref"
                  />
                </label>
                <label className="block">
                  Note (optional)
                  <input
                    name="extNote"
                    maxLength={500}
                    value={reportNote}
                    onChange={e => setReportNote(e.target.value)}
                    placeholder="Optional note for the buyer"
                  />
                </label>
                <button className="ghost-button" disabled={busy}>
                  Report external reimbursement (unverified)
                </button>
              </form>
            )}

            {isParticipant && !isBuyer && settlement.mode === 'pilot' && ownObligation && ownObligation.netConfirmedCents > 0 && (
              <form className="cp-form" onSubmit={e => void submitRefundRequest(e)}>
                <p className="prompt-label">Request manual refund</p>
                <div className="cp-inline-controls">
                  <label>
                    Refund amount ($)
                    <input
                      inputMode="decimal"
                      value={refundReqAmount}
                      onChange={e => setRefundReqAmount(e.target.value)}
                      placeholder={formatDollars(ownObligation.netConfirmedCents)}
                      required
                    />
                  </label>
                  <label>
                    Reason
                    <input
                      maxLength={500}
                      value={refundReqNote}
                      onChange={e => setRefundReqNote(e.target.value)}
                      placeholder="Overpaid or cancelled"
                      required
                    />
                  </label>
                </div>
                <button className="ghost-button" disabled={busy}>Request refund</button>
              </form>
            )}

            {settlement.mode === 'pilot' && settlement.events && settlement.events.length > 0 && (
              <ul className="cp-list" aria-label="Reimbursement timeline">
                {settlement.events.map(ev => (
                  <li key={ev.id} className="cp-list-item">
                    <span>
                      {ev.eventType} ({ev.attribution}){ev.method ? ` · ${REIMBURSEMENT_METHOD_LABELS[ev.method]}` : ''}{ev.reference ? ` · ${ev.reference}` : ''}{ev.note ? ` · ${ev.note}` : ''}
                    </span>
                    <strong>${formatDollars(ev.amountCents)}</strong>
                  </li>
                ))}
              </ul>
            )}

            {settlement.settlements.length > 0 && (
              <ul className="cp-list" aria-label="Settlement history">
                {settlement.settlements.map(s => (
                  <li key={s.id} className="cp-list-item">
                    <span>
                      {settlementStatusLabel(s.status)} · {s.reference ?? 'No reference'}
                    </span>
                    <strong>${formatDollars(s.amountCents)}</strong>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {notice && <p className="cp-notice" role="status">{notice}</p>}
        {loadError && <p className="cp-error" role="status">{loadError} <button type="button" className="ghost-button" onClick={() => void retryCheckout()}>Try again</button></p>}
        {error && <p className="cp-error" role="alert">{error}</p>}
      </div>
    </section>
  );
}
