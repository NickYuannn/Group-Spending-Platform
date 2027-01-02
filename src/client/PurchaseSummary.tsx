import { useState, type FormEvent } from 'react';
import type { PurchaseSummaryView } from '../shared/checkout.js';
import { overallConfirmationLabel, type OverallReimbursementStatus } from '../shared/settlement.js';
import { formatDollars } from './DiscoveryPanel.js';
import { fileToBase64 } from './fileToBase64.js';
import { UnverifiedBadge } from './UnverifiedBadge.js';

const money = (cents: number) => '$' + formatDollars(cents);
const purchaseDate = (summary: PurchaseSummaryView) => summary.purchasedOn
  ? new Date(summary.purchasedOn + 'T00:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC' })
  : new Date(summary.recordedAt).toLocaleDateString();

export function purchaseContributionLabel(status?: OverallReimbursementStatus, fallback = 'Settlement pending') {
  if (status === 'RECIPIENT_CONFIRMED' || status === 'SIMULATED_SETTLED') return 'All contributions settled';
  return status && status !== 'NOT_APPLICABLE' ? overallConfirmationLabel(status) : fallback;
}

export function confirmationText(summary: PurchaseSummaryView, settlementLabel: string, generatedAt: Date) {
  return [
    'Group Spending Platform · Purchase confirmation',
    summary.mode === 'sandbox' ? 'Sandbox simulation' : 'App-generated · Buyer- and participant-reported · Unverified',
    (summary.purchasedOn ? 'Purchase date: ' : 'Recorded date: ') + purchaseDate(summary),
    'Recorded total: ' + money(summary.totalCents) + ' USD',
    'Approved contributions: ' + money(summary.contributionsCents) + ' USD',
    'Contribution status: ' + settlementLabel,
    'Generated ' + generatedAt.toLocaleString(),
  ].join('\n');
}

export function PurchaseSummary({
  summary, settlementLabel, evidenceUrl, editable = false, onEvidenceChange,
}: {
  summary: PurchaseSummaryView;
  settlementLabel: string;
  evidenceUrl: string;
  editable?: boolean;
  onEvidenceChange?: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState('');

  async function updateEvidence(form?: HTMLFormElement) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      let options: RequestInit = { method: 'DELETE' };
      if (form) {
        const fields = new FormData(form);
        const image = fields.get('purchaseEvidence');
        if (!(image instanceof File) || !image.size || image.size > 1024 * 1024 ||
            fields.get('redacted') !== 'on') throw new Error('Choose a redacted PNG up to 1 MiB.');
        options = {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ redacted: true, pngBase64: await fileToBase64(image) }),
        };
      }
      const response = await fetch(evidenceUrl, options);
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? 'Could not update purchase evidence.');
      }
      form?.reset();
      await onEvidenceChange?.();
      setNotice(form ? 'Private evidence saved.' : 'Private evidence removed.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update purchase evidence.');
    } finally {
      setBusy(false);
    }
  }

  function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void updateEvidence(event.currentTarget);
  }

  function printConfirmation() {
    setError('');
    const printWindow = window.open('', '_blank', 'popup');
    if (!printWindow) {
      setError('Allow the print window or copy the confirmation text below.');
      return;
    }
    printWindow.opener = null;
    printWindow.document.title = 'Purchase confirmation';
    const content = printWindow.document.createElement('pre');
    content.style.whiteSpace = 'pre-wrap';
    content.style.overflowWrap = 'anywhere';
    content.style.font = '16px/1.6 system-ui';
    content.textContent = preview;
    printWindow.document.body.append(content);
    printWindow.focus();
    printWindow.print();
  }

  async function copyConfirmation() {
    setError('');
    setNotice('');
    try {
      await navigator.clipboard.writeText(preview);
      setNotice('Confirmation copied.');
    } catch {
      setError('Select and copy the confirmation text below.');
    }
  }

  async function shareConfirmation() {
    setError('');
    try {
      await navigator.share({ title: 'Purchase confirmation', text: preview });
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      setError('Sharing failed. Copy the confirmation text or print it.');
    }
  }

  return (
    <section className="cp-form" aria-label="Purchase summary">
      <div className="cp-header">
        <div className="stats-block-header">
          <h6 className="cp-heading">Purchase summary</h6>
          <UnverifiedBadge
            label={summary.mode === 'sandbox' ? 'Simulated' : 'Unverified'}
            note={summary.mode === 'sandbox'
              ? 'Sandbox simulation — no real purchase occurred.'
              : 'App-generated summary from buyer and participant reports. Not bank-verified.'}
            variant={summary.mode === 'sandbox' ? 'sandbox' : 'neutral'}
          />
        </div>
        <span className="cp-status-pill">{summary.mode === 'sandbox' ? 'Simulated purchase complete' : 'Purchase complete'}</span>
      </div>
      <dl className="cp-meta-grid">
        <div className="cp-meta-item"><dt>Item</dt><dd>{summary.item}</dd></div>
        <div className="cp-meta-item"><dt>Merchant</dt><dd>{summary.merchant}</dd></div>
        <div className="cp-meta-item"><dt>{summary.purchasedOn ? 'Purchase date' : 'Recorded date'}</dt><dd>{purchaseDate(summary)}</dd></div>
        <div className="cp-meta-item"><dt>Buyer</dt><dd>{summary.buyerName}</dd></div>
        <div className="cp-meta-item"><dt>Recorded total</dt><dd>{money(summary.totalCents)}</dd></div>
        <div className="cp-meta-item"><dt>Your approved share</dt><dd>{money(summary.ownShareCents)}</dd></div>
        <div className="cp-meta-item"><dt>Approved contributions</dt><dd>{money(summary.contributionsCents)}</dd></div>
        <div className="cp-meta-item"><dt>Contribution status</dt><dd>{settlementLabel}</dd></div>
      </dl>
      {summary.offerEstimate && <dl className="cp-meta-grid" aria-label="Approved offer estimates">
        <div className="cp-meta-item"><dt>Estimated item price</dt><dd>{money(summary.offerEstimate.priceCents)}</dd></div>
        <div className="cp-meta-item"><dt>Estimated shipping</dt><dd>{summary.offerEstimate.shippingCents === null ? 'Unknown' : money(summary.offerEstimate.shippingCents)}</dd></div>
        <div className="cp-meta-item"><dt>Estimated tax</dt><dd>{summary.offerEstimate.taxCents === null ? 'Unknown' : money(summary.offerEstimate.taxCents)}</dd></div>
      </dl>}
      {summary.hasAttachment && <a href={evidenceUrl} download="purchase-evidence.png">Download private merchant evidence (buyer-provided)</a>}
      {editable && (
        <details className="cp-disclosure">
          <summary className="cp-disclosure-summary">Manage private merchant evidence</summary>
          <form className="cp-form" onSubmit={upload}>
            <p className="prompt-muted">Remove addresses, order identifiers, card numbers and unrelated details before uploading. Participants can download this image for 30 days.</p>
            <label>Redacted merchant evidence (PNG, up to 1 MiB) <input type="file" accept="image/png" name="purchaseEvidence" required /></label>
            <label><input type="checkbox" name="redacted" required /> I removed sensitive details.</label>
            <div className="cp-actions">
              <button type="submit" className="ghost-button" disabled={busy}>{summary.hasAttachment ? 'Replace evidence' : 'Upload evidence'}</button>
              {summary.hasAttachment && <button type="button" className="ghost-button" disabled={busy} onClick={() => void updateEvidence()}>Remove evidence</button>}
            </div>
          </form>
        </details>
      )}
      <div className="cp-actions">
        <button type="button" className="ghost-button" aria-expanded={!!preview}
          onClick={() => setPreview(preview ? '' : confirmationText(summary, settlementLabel, new Date()))}>Share confirmation</button>
      </div>
      {preview && (
        <div className="cp-form">
          <p className="prompt-muted">Recipients can forward this snapshot. It reflects the details as of the time shown.</p>
          <label>Share preview<textarea className="purchase-share-preview" value={preview} readOnly rows={10} /></label>
          <div className="cp-actions">
            {typeof navigator.share === 'function' && <button type="button" className="ghost-button" onClick={() => void shareConfirmation()}>Share</button>}
            <button type="button" className="ghost-button" onClick={() => void copyConfirmation()}>Copy confirmation</button>
            <button type="button" className="ghost-button" onClick={printConfirmation}>Print or save as PDF</button>
          </div>
        </div>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
