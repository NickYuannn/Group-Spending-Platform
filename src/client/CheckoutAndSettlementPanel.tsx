import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { CheckoutSummary } from '../shared/checkout.js';
import type { SettlementSummary } from '../shared/settlement.js';
import { formatDollars, parseDollarCents } from './DiscoveryPanel.js';
import { createLatestOnly } from './latest.js';
import { useRevalidate } from './revalidate.js';
import './checkoutPanel.css';

type Member = { id: string; name: string };

export function checkoutModeLabel(mode: 'sandbox' | 'pilot' | null): string {
  if (mode === 'sandbox') return 'Sandbox · Simulated';
  if (mode === 'pilot') return 'Pilot · Unverified funds';
  return 'Choose checkout mode';
}

export function settlementStatusLabel(status: 'settled' | 'self_reported_unverified'): string {
  return status === 'settled'
    ? 'Simulated reimbursement settled'
    : 'Self-reported (UNVERIFIED)';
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

export function CheckoutAndSettlementPanel({
  proposalId,
  proposalStatus,
  proposalVersion,
  members,
  userId,
  isParticipant,
  demoOffer = false,
  active,
  onStatusChange,
}: {
  proposalId: string;
  proposalStatus: string;
  proposalVersion: number;
  members: Member[];
  userId: string;
  isParticipant: boolean;
  demoOffer?: boolean;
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
  const latest = useRef(createLatestOnly());
  const scope = [proposalId, proposalVersion, proposalStatus, visible].join(':');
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

  const keyFor = (slot: string) => {
    if (!keys.current[slot]) keys.current[slot] = makeKey();
    return keys.current[slot];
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
    catch (error) {
      if (committedScope.current === scope) setLoadError(error instanceof Error ? error.message : 'Could not load checkout state.');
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

  const nameOf = (id: string | null) => (id ? (members.find(m => m.id === id)?.name ?? id) : 'Not selected');
  const isBuyer = !!checkout?.buyerId && checkout.buyerId === userId;
  const activeMode = checkout?.mode ?? (proposalStatus === 'READY_FOR_CHECKOUT' ? 'sandbox' : 'pilot');

  async function runAction(slot: string, task: (idempotencyKey: string) => Promise<void>) {
    latest.current.invalidate();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await task(keyFor(slot));
      await onStatusChange?.();
      await refreshCheckout();
    } catch (e) {
      const err = e as Error & { code?: string; finalTotalCents?: number; status?: number };
      if (err.code === 'price_changed' && typeof err.finalTotalCents === 'number') {
        setPriceChangedCents(err.finalTotalCents);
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

  function readAmount(value: FormDataEntryValue | null) {
    try {
      return parseDollarCents(value);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Enter a valid USD amount.');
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
    await runAction(JSON.stringify(['confirm', mode, proposalVersion, finalTotalCents, receiptReference, note]), async idempotencyKey => {
      await fetchJson(`/api/proposals/${proposalId}/checkout/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode, expectedVersion: proposalVersion, finalTotalCents, receiptReference, note, idempotencyKey }),
      });
      setPriceChangedCents(null);
      setNotice(mode === 'sandbox' ? 'Simulated purchase recorded.' : 'Pilot purchase reported (unverified).');
    });
  }

  async function reopenPriceChange() {
    if (priceChangedCents === null) return;
    await runAction(`reopen-${proposalVersion}-${priceChangedCents}`, async idempotencyKey => {
      await fetchJson(`/api/proposals/${proposalId}/checkout/reopen-price-change`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: proposalVersion,
          newTotalCents: priceChangedCents,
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
    const form = new FormData(event.currentTarget);
    const amountCents = readAmount(form.get('extAmount'));
    if (amountCents === null) return;
    if (amountCents <= 0) {
      setError('Enter a positive USD amount.');
      return;
    }
    const reference = String(form.get('extRef') ?? '').trim();
    await runAction(`ext-${proposalVersion}-${amountCents}-${reference}`, async idempotencyKey => {
      await fetchJson(`/api/proposals/${proposalId}/settlement/external`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion: proposalVersion, amountCents, reference, idempotencyKey }),
      });
      setNotice('External reimbursement self-reported (unverified).');
    });
  }

  return (
    <section className="cp-root" aria-labelledby={`cp-heading-${proposalId}`}>
      <div className={activeMode === 'sandbox' ? 'cp-banner cp-banner-sandbox' : 'cp-banner cp-banner-pilot'} role="note">
        <span className={activeMode === 'sandbox' ? 'cp-badge cp-badge-sandbox' : 'cp-badge cp-badge-pilot'}>
          {checkoutModeLabel(checkout?.mode ?? null)}
        </span>
        <span>{checkout?.warning ?? 'Loading checkout mode…'}</span>
      </div>

      <div className="cp-card">
        <div className="cp-header">
          <h6 id={`cp-heading-${proposalId}`} className="cp-heading">Checkout &amp; settlement</h6>
        </div>

        {checkout && (
          <>
            <dl className="cp-meta-grid">
              <div className="cp-meta-item">
                <dt>Mode</dt>
                <dd>{checkoutModeLabel(checkout.mode)}</dd>
              </div>
              <div className="cp-meta-item">
                <dt>Approved total</dt>
                <dd>{checkout.approvedTotalCents === null ? 'Unknown' : `$${formatDollars(checkout.approvedTotalCents)}`}</dd>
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

            {demoOffer && isBuyer && checkout.status === 'APPROVED' && <p className="cp-notice">Demo offer. Use simulated checkout after sandbox funding.</p>}
            {!demoOffer && isBuyer && checkout.canOpenPilot && (
              <div className="cp-actions">
                <button type="button" className="ghost-button" disabled={busy} onClick={() => void openCheckout('pilot')}>
                  Start pilot checkout (unverified funds)
                </button>
              </div>
            )}

            {isBuyer && checkout.canOpenSandbox && !checkout.checkoutOpenedAt && (
              <div className="cp-actions">
                <button type="button" className="ink-button-small" disabled={busy} onClick={() => void openCheckout('sandbox')}>
                  Open sandbox checkout (simulated)
                </button>
              </div>
            )}

            {isBuyer && (!demoOffer || checkout.mode === 'sandbox') && (checkout.status === 'CHECKOUT_OPENED' || (checkout.status === 'READY_FOR_CHECKOUT' && checkout.mode === 'sandbox')) && (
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
                <button type="button" className="ghost-button" disabled={busy} onClick={() => void reopenPriceChange()}>
                  Reopen proposal at ${formatDollars(priceChangedCents)}
                </button>
              </div>
            )}

            {checkout.purchaseRecord && (
              <dl className="cp-meta-grid">
                <div className="cp-meta-item">
                  <dt>Receipt ref</dt>
                  <dd>{checkout.purchaseRecord.receiptReference}</dd>
                </div>
                <div className="cp-meta-item">
                  <dt>Final total</dt>
                  <dd>${formatDollars(checkout.purchaseRecord.finalTotalCents)}</dd>
                </div>
                <div className="cp-meta-item">
                  <dt>Recorded by</dt>
                  <dd>{nameOf(checkout.purchaseRecord.recordedBy)}</dd>
                </div>
              </dl>
            )}
          </>
        )}

        {settlement && (settlement.status === 'PURCHASE_RECORDED' || settlement.status === 'PURCHASE_REPORTED' || settlement.status === 'SETTLED' || settlement.status === 'EXTERNAL_SETTLEMENT_REPORTED') && (
          <div className="cp-form">
            <p className="prompt-label">Settlement ({settlement.mode === 'sandbox' ? 'Simulated' : 'External — UNVERIFIED'})</p>
            <dl className="cp-meta-grid">
              <div className="cp-meta-item">
                <dt>Non-buyer total</dt>
                <dd>${formatDollars(settlement.nonBuyerRequiredCents)}</dd>
              </div>
              <div className="cp-meta-item">
                <dt>{settlement.mode === 'sandbox' ? 'Simulated settled' : 'Self-reported'}</dt>
                <dd>
                  {`$${formatDollars(settlement.mode === 'sandbox' ? settlement.sandboxSettledCents : settlement.externalReportedCents)}`}
                </dd>
              </div>
            </dl>

            {isBuyer && settlement.status === 'PURCHASE_RECORDED' && settlement.mode === 'sandbox' && (
              <div className="cp-actions">
                <button type="button" className="ink-button-small" disabled={busy} onClick={() => void settleSandbox()}>
                  Simulate buyer reimbursement (${formatDollars(settlement.nonBuyerRequiredCents)})
                </button>
              </div>
            )}

            {isParticipant && !isBuyer && settlement.mode === 'pilot' && ['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED'].includes(settlement.status) && (
              <form className="cp-form" onSubmit={e => void reportExternal(e)}>
                <label className="block">
                  External reimbursement amount ($)
                  <input name="extAmount" inputMode="decimal" required placeholder="25.00" />
                </label>
                <label className="block">
                  External payment reference
                  <input name="extRef" maxLength={200} required placeholder="Venmo / cash note" />
                </label>
                <button className="ghost-button" disabled={busy}>
                  Report external reimbursement (unverified)
                </button>
              </form>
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
