import { fileToBase64 } from './fileToBase64.js';
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import { receiptDraftSchema, type ReceiptDraft } from '../shared/receiptExpenses.js';
import type { OcrReceipt } from '../shared/receiptOcr.js';
import type { ReceiptClaim } from '../shared/receiptClaims.js';
import { REIMBURSEMENT_METHODS, REIMBURSEMENT_METHOD_LABELS, type ReimbursementMethod } from '../shared/settlement.js';
import { createLatestOnly } from './latest.js';
import { formatDollars, parseDollarCents } from './DiscoveryPanel.js';

type Member = { id: string; name: string };
type ReceiptSummary = {
  id: string;
  createdAt: string;
  cancelledAt: string | null;
  version: number;
  merchant: string;
  purchasedOn: string;
  currency: 'USD';
  totalCents: number;
};
type ClaimSummaryLine = {
  lineIndex: number;
  claimedQuantity: number;
  reservedQuantity: number;
  availableQuantity: number;
  remainingCents: number;
  assignments: Array<ReceiptClaim & {
    amountCents: number;
    pendingIds: string[];
    proposedShares: Array<{ userId: string; amountCents: number }>;
    shares: Array<{ userId: string; amountCents: number }>;
  }>;
};
type ReceiptRevision = ReceiptDraft & {
  version: number;
  createdBy: string;
  claims: ReceiptClaim[];
  reconciliation: { calculatedTotalCents: number; errors: string[] };
  claimSummary: ClaimSummaryLine[];
};
type ReceiptDetail = {
  id: string;
  groupId: string;
  createdBy: string;
  hasAttachment: boolean;
  cancelledAt: string | null;
  revision: ReceiptRevision;
};
type SplitParticipant = {
  userId: string;
  itemCents: number;
  discountCents: number;
  taxCents: number;
  feeCents: number;
  tipCents: number;
  totalCents: number;
};
type ReimbursementView = {
  userId: string;
  recipientUserId: string;
  owedCents: number;
  outstandingCents: number;
  pendingReportCents: number;
  netConfirmedCents: number;
  status: string;
  bankVerified: false;
  events: Array<{ id: string; eventType: string; amountCents: number; method: string | null; reference: string | null; note: string | null }>;
};
type ReceiptPreview = {
  id: string;
  version: number;
  payerId: string;
  split: { ready: true; totalCents: number; participants: SplitParticipant[] } | { ready: false; errors: string[] };
  splitKey: string | null;
  confirmations: Array<{ userId: string; acceptedPayerRole: boolean }>;
  cancelled: boolean;
  finalized: boolean;
  reimbursements: ReimbursementView[];
};
type DraftLine = { description: string; quantity: string; unit: string; discount: string };
type DraftForm = {
  merchant: string;
  purchasedOn: string;
  payerId: string;
  participantIds: string[];
  items: DraftLine[];
  discount: string;
  tax: string;
  fee: string;
  tip: string;
  total: string;
};

const blankLine = (): DraftLine => ({ description: '', quantity: '1', unit: '', discount: '0' });
const blankForm = (userId: string): DraftForm => ({
  merchant: '', purchasedOn: new Date().toISOString().slice(0, 10), payerId: userId,
  participantIds: [userId], items: [blankLine()], discount: '', tax: '', fee: '', tip: '', total: '',
});

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init ?? { cache: 'no-store' });
  const body = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (!response.ok) throw new Error(body?.error ?? 'Could not complete the receipt action. Try again.');
  return body as T;
}

const json = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

const money = (cents: number) => '$' + formatDollars(cents);

function toDraftForm(receipt: ReceiptDraft): DraftForm {
  return {
    merchant: receipt.merchant,
    purchasedOn: receipt.purchasedOn,
    payerId: receipt.payerId,
    participantIds: [...receipt.participantIds],
    items: receipt.items.map(item => ({
      description: item.description,
      quantity: String(item.quantity),
      unit: formatDollars(item.unitCents),
      discount: formatDollars(item.discountCents),
    })),
    discount: formatDollars(receipt.discountCents),
    tax: formatDollars(receipt.taxCents),
    fee: formatDollars(receipt.feeCents),
    tip: formatDollars(receipt.tipCents),
    total: formatDollars(receipt.totalCents),
  };
}

function fromOcr(suggestions: OcrReceipt, userId: string): DraftForm {
  const cents = (value: number | null) => value === null ? '' : formatDollars(value);
  return {
    merchant: suggestions.merchant ?? '',
    purchasedOn: suggestions.purchasedOn ?? '',
    payerId: userId,
    participantIds: [userId],
    items: suggestions.items.length ? suggestions.items.map(item => ({
      description: item.description,
      quantity: item.quantity === null ? '' : String(item.quantity),
      unit: cents(item.unitCents),
      discount: cents(item.discountCents),
    })) : [blankLine()],
    discount: cents(suggestions.discountCents),
    tax: cents(suggestions.taxCents),
    fee: cents(suggestions.feeCents),
    tip: cents(suggestions.tipCents),
    total: cents(suggestions.totalCents),
  };
}

function formToDraft(form: DraftForm): ReceiptDraft {
  const amount = (value: string, label: string) => {
    const cents = parseDollarCents(value);
    if (cents === null) throw new Error(`Enter ${label}. Use 0 when that printed amount is absent.`);
    return cents;
  };
  const items = form.items.map((item, index) => {
    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) throw new Error(`Enter a valid quantity for line ${index + 1}.`);
    const unitCents = amount(item.unit, `the unit price for line ${index + 1}`);
    const discountCents = amount(item.discount, `the line discount for line ${index + 1}`);
    const lineCents = quantity * unitCents - discountCents;
    if (!Number.isSafeInteger(lineCents) || lineCents < 0 || lineCents > 2_147_483_647) throw new Error(`Line ${index + 1} amount is out of range.`);
    return { description: item.description, quantity, unitCents, discountCents, lineCents };
  });
  return receiptDraftSchema.parse({
    merchant: form.merchant,
    purchasedOn: form.purchasedOn,
    currency: 'USD',
    payerId: form.payerId,
    participantIds: form.participantIds,
    items,
    discountCents: amount(form.discount, 'the receipt discount'),
    taxCents: amount(form.tax, 'the tax'),
    feeCents: amount(form.fee, 'the fees'),
    tipCents: amount(form.tip, 'the tip'),
    totalCents: amount(form.total, 'the printed receipt total'),
  });
}

export function ReceiptExpensesPanel({ groupId, members, userId, active, historyId, onHistoryOpened }: {
  groupId: string;
  members: Member[];
  userId: string;
  active: boolean;
  historyId?: string | null;
  onHistoryOpened?: () => void;
}) {
  const [expenses, setExpenses] = useState<ReceiptSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ReceiptDetail | null>(null);
  const [preview, setPreview] = useState<ReceiptPreview | null>(null);
  const [mode, setMode] = useState<'list' | 'create' | 'edit' | 'detail'>('list');
  const [form, setForm] = useState<DraftForm>(() => blankForm(userId));
  const [redacted, setRedacted] = useState(false);
  const [image, setImage] = useState<File | null>(null);
  const [attachmentImage, setAttachmentImage] = useState<File | null>(null);
  const [attachmentRedacted, setAttachmentRedacted] = useState(false);
  const [ocrWarnings, setOcrWarnings] = useState<string[]>([]);
  const [printedSubtotal, setPrintedSubtotal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [claimDraft, setClaimDraft] = useState<{
    scope: string;
    quantities: Record<number, string>;
    sharedWith: Record<number, string[]>;
  } | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<ReimbursementMethod | ''>('');
  const reimbursementKeys = useRef(new Map<string, string>());
  const actionPending = useRef(false);
  const [reportAmount, setReportAmount] = useState<Record<string, string>>({});
  const claimScope = detail ? `${detail.id}:${detail.revision.version}` : null;
  const currentClaimDraft = claimDraft?.scope === claimScope ? claimDraft : null;
  function updateClaimDraft(update: (draft: NonNullable<typeof claimDraft>) => NonNullable<typeof claimDraft>) {
    if (!claimScope) return;
    setClaimDraft(current => update(current?.scope === claimScope
      ? current
      : { scope: claimScope, quantities: {}, sharedWith: {} }));
  }

  const latestList = useRef(createLatestOnly());
  const latestDetail = useRef(createLatestOnly());
  const latestPins = useRef(createLatestOnly());
  const selection = useRef<string | null>(null);
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<string>>(new Set());

  async function loadPins() {
    const data = await latestPins.current(() => request<{ pins: Array<{ subjectType: string; subjectId: string; scope: string }> }>(`/api/groups/${groupId}/pins`).catch(() => ({ pins: [] })));
    if (data) {
      setPinnedIds(new Set(data.pins.filter(p => p.subjectType === 'receipt' && p.scope === 'personal').map(p => p.subjectId)));
    }
  }

  async function togglePin(subjectId: string, pinned: boolean) {
    await run(async () => {
      await request(`/api/groups/${groupId}/pins`, json(pinned ? 'POST' : 'DELETE', { subjectType: 'receipt', subjectId, scope: 'personal' }));
      await loadPins();
    });
  }

  async function loadList() {
    const current = await latestList.current(() => request<{ expenses: ReceiptSummary[] }>(`/api/groups/${groupId}/receipt-expenses`));
    if (current) setExpenses(current.expenses);
    await loadPins();
  }

  async function loadDetail(id: string) {
    if (selection.current !== id) return;
    const result = await latestDetail.current(async () => {
      const current = await request<ReceiptDetail>(`/api/receipt-expenses/${id}`);
      let split: ReceiptPreview | null = null;
      if (current.revision.participantIds.includes(userId)) {
        split = await request<ReceiptPreview>(
          `/api/receipt-expenses/${id}/split-preview`,
          json('POST', { expectedVersion: current.revision.version }),
        );
      }
      return { current, split };
    });
    if (!result || selection.current !== id) return;
    setDetail(result.current);
    setPreview(result.split);
  }

  useEffect(() => {
    if (!active) return;
    let listening = true;
    setLoading(true);
    setError('');
    loadList().catch(() => { if (listening) setError('Could not load receipts for this group.'); })
      .finally(() => { if (listening) setLoading(false); });
    return () => { listening = false; };
  }, [active, groupId]);

  async function refresh() {
    await loadList();
    if (selection.current) await loadDetail(selection.current);
  }

  function closeDetail() {
    selection.current = null;
    latestDetail.current.invalidate();
    setSelectedId(null);
    setDetail(null);
    setPreview(null);
    setMode('list');
    setError('');
    setNotice('');
    setClaimDraft(null);
    setReportAmount({});
    setPaymentMethod('');
    setAttachmentImage(null);
    setAttachmentRedacted(false);
  }

  async function openReceipt(id: string) {
    selection.current = id;
    setSelectedId(id);
    setMode('detail');
    setDetail(null);
    setPreview(null);
    setError('');
    try { await loadDetail(id); }
    catch (cause) {
      if (selection.current === id) setError(cause instanceof Error ? cause.message : 'Could not load this receipt. Try again.');
    }
  }

  const openHistoryReceipt = useEffectEvent((id: string) => {
    onHistoryOpened?.();
    void openReceipt(id);
  });

  useEffect(() => {
    if (active && historyId) openHistoryReceipt(historyId);
  }, [active, historyId]);

  async function run(task: () => Promise<void>) {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try { await task(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'The receipt action failed. Try again.'); }
    finally {
      actionPending.current = false;
      setBusy(false);
    }
  }

  function startCreate() {
    selection.current = null;
    setSelectedId(null);
    setDetail(null);
    setPreview(null);
    setForm(blankForm(userId));
    setImage(null);
    setRedacted(false);
    setOcrWarnings([]);
    setPrintedSubtotal(null);
    setMode('create');
    setError('');
    setNotice('');
  }

  function startEdit() {
    if (!detail) return;
    setForm(toDraftForm(detail.revision));
    setMode('edit');
    setError('');
  }

  async function extract() {
    if (!image || image.type !== 'image/png') throw new Error('Choose a PNG image.');
    if (!redacted) throw new Error('Confirm that unnecessary personal information was removed first.');
    if (image.size > 1024 * 1024) throw new Error('Choose a PNG image no larger than 1 MiB.');
    const pngBase64 = await fileToBase64(image);
    const response = await fetch(`/api/groups/${groupId}/receipt-expenses/extract`, json('POST', { redacted: true, pngBase64 }));
    const result = await response.json() as { status: 'review_required' | 'manual_entry'; suggestions?: OcrReceipt; warnings?: {
      missingFields: string[]; missingRows: number[]; uncertainRows: number[]; duplicateRows: number[];
      reconciliationErrors: string[]; unsupportedCurrency: boolean; noItems: boolean;
    }; reason?: string; error?: string };
    if (!response.ok && !(response.status === 503 && result.status === 'manual_entry')) {
      throw new Error(result.error ?? 'Could not get OCR suggestions. Continue with manual entry.');
    }
    if (result.status !== 'review_required' || !result.suggestions || !result.warnings) {
      setNotice('Local OCR is unavailable. Continue with manual entry.');
      return;
    }
    const warnings = result.warnings;
    const suggestions = fromOcr(result.suggestions, userId);
    setForm(current => ({ ...suggestions, payerId: current.payerId, participantIds: current.participantIds }));
    setPrintedSubtotal(result.suggestions.subtotalCents === null ? null : formatDollars(result.suggestions.subtotalCents));
    setOcrWarnings([
      ...(warnings.unsupportedCurrency ? ['This receipt appears to use an unsupported currency. No amounts were imported.'] : []),
      ...(warnings.missingFields.length ? [`Missing values need manual entry: ${warnings.missingFields.join(', ')}.`] : []),
      ...(warnings.missingRows.length ? [`Some receipt lines need quantities or amounts: ${warnings.missingRows.map(row => row + 1).join(', ')}.`] : []),
      ...(warnings.uncertainRows.length ? [`Review uncertain lines: ${warnings.uncertainRows.map(row => row + 1).join(', ')}.`] : []),
      ...(warnings.duplicateRows.length ? [`Check possible duplicate lines: ${warnings.duplicateRows.map(row => row + 1).join(', ')}.`] : []),
      ...warnings.reconciliationErrors,
      'OCR suggestions are not verified. Check every field against the redacted receipt before saving.',
    ]);
    setNotice('Suggestions loaded for review. Correct them before saving.');
  }

  async function uploadAttachment() {
    if (!detail) return;
    await run(async () => {
      if (!attachmentImage || attachmentImage.type !== 'image/png') throw new Error('Choose a PNG image.');
      if (attachmentImage.size > 1024 * 1024) throw new Error('Choose a PNG image no larger than 1 MiB.');
      if (!attachmentRedacted) throw new Error('Confirm that unnecessary personal information was removed first.');
      await request(`/api/receipt-expenses/${detail.id}/attachment`, json('PUT', {
        redacted: true, pngBase64: await fileToBase64(attachmentImage),
      }));
      setAttachmentImage(null);
      setAttachmentRedacted(false);
      await refresh();
      setNotice('Private receipt image uploaded. It is available to this group for 30 days.');
    });
  }

  async function removeAttachment() {
    if (!detail) return;
    await run(async () => {
      await request(`/api/receipt-expenses/${detail.id}/attachment`, { method: 'DELETE' });
      await refresh();
      setNotice('Private receipt image deleted.');
    });
  }

  async function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await run(async () => {
      const receipt = formToDraft(form);
      const saved = mode === 'edit' && detail
        ? await request<{ id: string; revision: ReceiptRevision }>(`/api/receipt-expenses/${detail.id}/revision`, json('PUT', { expectedVersion: detail.revision.version, receipt }))
        : await request<{ id: string; revision: ReceiptRevision }>(`/api/groups/${groupId}/receipt-expenses`, json('POST', receipt));
      selection.current = saved.id;
      setSelectedId(saved.id);
      setMode('detail');
      setNotice(mode === 'edit' ? 'Receipt revision saved. Previous item claims and confirmations need to be reviewed again.' : 'Receipt recorded for review. No reimbursement obligations exist until the split is unanimously confirmed.');
      await refresh();
    });
  }

  async function claimLine(lineIndex: number) {
    if (!detail) return;
    const available = detail.revision.claimSummary[lineIndex]?.availableQuantity ?? 0;
    const quantity = Number(currentClaimDraft?.quantities[lineIndex] ?? available);
    await run(async () => {
      await request(`/api/receipt-expenses/${detail.id}/claims`, json('POST', {
        action: 'claim', expectedVersion: detail.revision.version, claimId: crypto.randomUUID(),
        lineIndex, quantity, shareWith: currentClaimDraft?.sharedWith[lineIndex] ?? [],
      }));
      await refresh();
    });
  }

  async function claimAction(action: 'accept' | 'decline' | 'unclaim', claimId: string) {
    if (!detail) return;
    await run(async () => {
      await request(`/api/receipt-expenses/${detail.id}/claims`, json('POST', {
        action, expectedVersion: detail.revision.version, claimId,
      }));
      await refresh();
    });
  }

  async function confirmSplit() {
    if (!detail || !preview?.splitKey) return;
    await run(async () => {
      await request(`/api/receipt-expenses/${detail.id}/confirm`, json('POST', {
        expectedVersion: detail.revision.version,
        splitKey: preview.splitKey,
        acceptPayerRole: userId === preview.payerId,
      }));
      await refresh();
    });
  }

  async function sendReimbursement(id: string, payload: object) {
    const retryKey = JSON.stringify([id, payload]);
    const idempotencyKey = reimbursementKeys.current.get(retryKey) ?? crypto.randomUUID();
    reimbursementKeys.current.set(retryKey, idempotencyKey);
    await request(`/api/receipt-expenses/${id}/reimbursements`, json('POST', { ...payload, idempotencyKey }));
    return retryKey;
  }

  async function reportPayment(payerId: string) {
    if (!detail) return;
    await run(async () => {
      if (!paymentMethod) throw new Error('Choose the method you used to pay outside the app.');
      const amountCents = parseDollarCents(reportAmount[payerId] ?? '');
      if (amountCents === null || amountCents <= 0) {
        throw new Error('Enter a positive amount you already paid outside the app.');
      }
      const retryKey = await sendReimbursement(detail.id, {
        action: 'report', expectedVersion: detail.revision.version, amountCents, method: paymentMethod,
      });
      setReportAmount(current => ({ ...current, [payerId]: '' }));
      setPaymentMethod('');
      setNotice('Payment reported for the original payer to review. It remains unverified.');
      await refresh();
      reimbursementKeys.current.delete(retryKey);
    });
  }

  async function reviewPayment(obligation: ReimbursementView, action: 'confirm' | 'dispute') {
    if (!detail) return;
    await run(async () => {
      const expectedLastEventId = obligation.events.at(-1)?.id;
      if (!expectedLastEventId) throw new Error('Refresh the receipt to review the payment history.');
      const retryKey = await sendReimbursement(detail.id, {
        action, expectedVersion: detail.revision.version, payerId: obligation.userId, expectedLastEventId,
        ...(action === 'confirm'
          ? { confirmedAmountCents: Math.min(obligation.pendingReportCents, obligation.outstandingCents) }
          : { note: 'Please review this reported amount.' }),
      });
      setNotice(action === 'confirm'
        ? 'Recipient confirmation recorded. This payment remains unverified.'
        : 'Dispute recorded for the reporting participant to review.');
      await refresh();
      reimbursementKeys.current.delete(retryKey);
    });
  }

  async function cancelReceipt() {
    if (!detail) return;
    await run(async () => {
      await request(`/api/receipt-expenses/${detail.id}/cancel`, json('POST', { expectedVersion: detail.revision.version }));
      await refresh();
      setNotice('Receipt cancelled. It has no reimbursement obligations.');
    });
  }

  const memberName = (id: string) => members.find(member => member.id === id)?.name ?? 'Group member';
  const reimbursementActivity = preview?.reimbursements.some(row => row.events.length > 0) ?? false;
  const myConfirmation = preview?.confirmations.find(item => item.userId === userId);

  return <section className="receipt-expenses-panel space-y-3" aria-label="Existing receipt expenses">
    <div className="group-detail-header">
      <div>
        <h4 className="purchase-heading">Existing receipt expenses</h4>
        <p className="prompt-muted">For a purchase someone already paid. Reports are self-reported and unverified; the app does not move money.</p>
      </div>
      {mode === 'list' && <button type="button" className="ghost-button" onClick={startCreate}>Record an existing receipt</button>}
      {mode !== 'list' && <button type="button" className="proposals-back" disabled={busy} onClick={closeDetail}>Receipt list</button>}
      {(mode === 'list' || mode === 'detail') && <button type="button" className="ghost-button"
        disabled={busy || loading} onClick={() => void run(refresh)}>Refresh receipts</button>}
    </div>

    {mode === 'list' && (loading ? <p className="prompt-muted">Loading receipt expenses…</p> : expenses.length ? (
      <ul className="receipt-expense-list">
        {expenses.map(expense => <li key={expense.id} className="receipt-expense-row">
          <button type="button" className="receipt-expense-card" onClick={() => void openReceipt(expense.id)}>
            <span><strong>{expense.merchant}</strong><small>{expense.purchasedOn} · {expense.cancelledAt ? 'Cancelled' : `Version ${expense.version}`}</small></span>
            <span>{money(expense.totalCents)}</span>
          </button>
          {!expense.cancelledAt && (
            <button type="button" className="text-button receipt-expense-pin" disabled={busy}
              aria-pressed={pinnedIds.has(expense.id)}
              onClick={() => void togglePin(expense.id, !pinnedIds.has(expense.id))}>
              {pinnedIds.has(expense.id) ? 'Unpin' : 'Pin'}
            </button>
          )}
        </li>)}
      </ul>
    ) : <p className="prompt-muted">No receipts recorded for this group yet. Planning a future purchase starts with <strong>New proposal</strong> above.</p>)}

    {(mode === 'create' || mode === 'edit') && <form className="receipt-editor space-y-3" onSubmit={event => void submitForm(event)}>
      <h5 className="discovery-heading">{mode === 'edit' ? 'Correct receipt details' : 'Record an existing receipt'}</h5>
      <fieldset className="receipt-form-controls space-y-3" disabled={busy}>
      {mode === 'create' && <fieldset className="receipt-upload-panel space-y-2">
        <legend>Optional local OCR</legend>
        <p className="prompt-muted">Choose a redacted PNG to get editable suggestions. The image is processed by the configured local OCR service and is not used to create a receipt automatically.</p>
        <label>Redacted PNG<input type="file" accept="image/png,.png" onChange={event => setImage(event.currentTarget.files?.[0] ?? null)} /></label>
        <label className="receipt-checkbox"><input type="checkbox" checked={redacted} onChange={event => setRedacted(event.currentTarget.checked)} /> I removed card numbers, names, loyalty IDs, addresses and other unnecessary personal information.</label>
        <button type="button" className="ghost-button" disabled={busy || !image} onClick={() => void run(extract)}>Get local OCR suggestions</button>
        {printedSubtotal !== null && <p>Printed subtotal suggestion: ${printedSubtotal}</p>}
      </fieldset>}
      {ocrWarnings.length > 0 && <div className="status-banner" role="status"><strong>Review OCR suggestions</strong><ul>{ocrWarnings.map(warning => <li key={warning}>{warning}</li>)}</ul></div>}
      <div className="receipt-form-grid">
        <label>Merchant<input required maxLength={160} value={form.merchant} onChange={event => { const value = event.currentTarget.value; setForm(current => ({ ...current, merchant: value })); }} /></label>
        <label>Purchase date<input required type="date" value={form.purchasedOn} onChange={event => { const value = event.currentTarget.value; setForm(current => ({ ...current, purchasedOn: value })); }} /></label>
        <label>Original payer<select value={form.payerId} onChange={event => { const value = event.currentTarget.value; setForm(current => ({ ...current, payerId: value })); }}>{members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
      </div>
      <fieldset className="receipt-participants"><legend>Receipt participants</legend>{members.map(member => <label key={member.id} className="receipt-checkbox"><input type="checkbox" checked={form.participantIds.includes(member.id)} onChange={event => { const checked = event.currentTarget.checked; setForm(current => ({ ...current, participantIds: checked ? [...current.participantIds, member.id] : current.participantIds.filter(id => id !== member.id) })); }} />{member.name}</label>)}</fieldset>
      <fieldset className="receipt-lines"><legend>Items from the receipt</legend>
        {form.items.map((item, index) => <div className="receipt-line-editor" key={index}>
          <label>Item<input required maxLength={160} value={item.description} onChange={event => { const value = event.currentTarget.value; setForm(current => ({ ...current, items: current.items.map((line, i) => i === index ? { ...line, description: value } : line) })); }} /></label>
          <label>Quantity<input required type="number" min="1" max="10000" step="1" value={item.quantity} onChange={event => { const value = event.currentTarget.value; setForm(current => ({ ...current, items: current.items.map((line, i) => i === index ? { ...line, quantity: value } : line) })); }} /></label>
          <label>Unit price ($)<input required inputMode="decimal" value={item.unit} onChange={event => { const value = event.currentTarget.value; setForm(current => ({ ...current, items: current.items.map((line, i) => i === index ? { ...line, unit: value } : line) })); }} /></label>
          <label>Item discount ($)<input required inputMode="decimal" value={item.discount} onChange={event => { const value = event.currentTarget.value; setForm(current => ({ ...current, items: current.items.map((line, i) => i === index ? { ...line, discount: value } : line) })); }} /></label>
          {form.items.length > 1 && <button type="button" className="text-button" onClick={() => setForm(current => ({ ...current, items: current.items.filter((_line, i) => i !== index) }))}>Remove line {index + 1}</button>}
        </div>)}
        <button type="button" className="ghost-button" onClick={() => setForm(current => ({ ...current, items: [...current.items, blankLine()] }))}>Add item</button>
      </fieldset>
      <fieldset className="receipt-adjustments"><legend>Printed receipt amounts (USD)</legend>
        {[['discount', 'Receipt discount'], ['tax', 'Tax'], ['fee', 'Fees'], ['tip', 'Tip'], ['total', 'Printed total']].map(([key, label]) => <label key={key}>{label} ($)<input required inputMode="decimal" value={form[key as keyof Pick<DraftForm, 'discount' | 'tax' | 'fee' | 'tip' | 'total'>]} onChange={event => { const value = event.currentTarget.value; setForm(current => ({ ...current, [key]: value })); }} /></label>)}
      </fieldset>
      <p className="prompt-muted">All amounts stay in USD cents. Enter 0 for a printed component that is absent. Saving a draft creates no reimbursement obligation.</p>
      <div className="row-actions"><button type="submit" className="ink-button-small" disabled={busy}>{mode === 'edit' ? 'Save corrected revision' : 'Save receipt for review'}</button><button type="button" className="ghost-button" disabled={busy} onClick={closeDetail}>Cancel</button></div>
      </fieldset>
    </form>}

    {mode === 'detail' && (detail ? <div className="receipt-detail space-y-3">
      <header className="receipt-detail-header">
        <div><h5 className="discovery-heading">{detail.revision.merchant}</h5><p>{detail.revision.purchasedOn} · Version {detail.revision.version} · External purchase</p></div>
        <span className="receipt-mode-badge">Pilot receipt · unverified</span>
      </header>
      <section className="receipt-attachment" aria-label="Private receipt image">
        <p>{detail.hasAttachment ? 'A private receipt image is attached. It expires 30 days after upload.' : 'No receipt image is attached.'}</p>
        {detail.hasAttachment && <a className="ghost-button" href={`/api/receipt-expenses/${detail.id}/attachment`} download>Download receipt image</a>}
        {detail.hasAttachment && detail.createdBy === userId && <button type="button" className="text-button" disabled={busy}
          onClick={() => void removeAttachment()}>Delete receipt image</button>}
        {!detail.hasAttachment && detail.createdBy === userId && <div className="receipt-upload-panel space-y-2">
          <label>Redacted receipt image<input type="file" accept="image/png,.png" onChange={event => { const file = event.currentTarget.files?.[0] ?? null; setAttachmentImage(file); }} /></label>
          <label className="receipt-checkbox"><input type="checkbox" checked={attachmentRedacted} onChange={event => { const checked = event.currentTarget.checked; setAttachmentRedacted(checked); }} /> I removed card numbers, names, loyalty IDs, addresses and other unnecessary personal information.</label>
          <button type="button" className="ghost-button" disabled={busy || !attachmentImage} onClick={() => void uploadAttachment()}>Upload private receipt image</button>
        </div>}
      </section>
      {detail.cancelledAt && <p className="status-banner" role="status">This receipt is cancelled.</p>}
      {detail.revision.reconciliation.errors.length > 0 && <div className="error-text" role="alert"><strong>Receipt arithmetic needs correction</strong><ul>{detail.revision.reconciliation.errors.map(item => <li key={item}>{item}</li>)}</ul></div>}
      {notice && <p className="status-banner" role="status">{notice}</p>}
      <dl className="proposal-card-meta"><div><dt>Original payer</dt><dd>{memberName(detail.revision.payerId)}</dd></div><div><dt>Printed total</dt><dd>{money(detail.revision.totalCents)}</dd></div><div><dt>Reconciliation</dt><dd>{detail.revision.reconciliation.errors.length ? 'Needs correction' : 'Matches printed total'}</dd></div></dl>
      <div className="receipt-detail-lines"><h6>Claimed items</h6><ul>{detail.revision.items.map((item, index) => {
        const summary = detail.revision.claimSummary[index];
        const ownClaim = summary.assignments.find(claim => claim.ownerId === userId);
        const invitations = summary.assignments.filter(claim => claim.invitedIds.includes(userId) && !claim.acceptedIds.includes(userId));
        const available = summary.availableQuantity;
        return <li key={`${detail.revision.version}-${index}`} className="receipt-line-card">
          <div><strong>{item.description}</strong><p>{item.quantity} × {money(item.unitCents)} · line {money(item.lineCents)} · {summary.claimedQuantity} claimed, {summary.reservedQuantity - summary.claimedQuantity} awaiting consent, {available} available</p></div>
          {ownClaim && <p>You claimed {ownClaim.quantity} unit(s){ownClaim.invitedIds.length ? ` with ${ownClaim.invitedIds.map(memberName).join(', ')}` : ''}.</p>}
          {invitations.map(claim => <div className="row-actions" key={claim.id}><p>You were invited to share {item.description} with {memberName(claim.ownerId)}.</p><button type="button" className="ink-button-small" disabled={busy || detail.cancelledAt !== null} onClick={() => void claimAction('accept', claim.id)}>Accept item share</button><button type="button" className="ghost-button" disabled={busy || detail.cancelledAt !== null} onClick={() => void claimAction('decline', claim.id)}>Decline item share</button></div>)}
          {summary.assignments.map(claim => <p className="prompt-muted" key={`claim-${claim.id}`}>{memberName(claim.ownerId)}: {money(claim.amountCents)}{claim.pendingIds.length ? ` · awaiting ${claim.pendingIds.map(memberName).join(', ')}` : ` · shares: ${claim.shares.map(share => `${memberName(share.userId)} ${money(share.amountCents)}`).join(', ')}`}{claim.ownerId === userId && <button type="button" className="text-button" disabled={busy || detail.cancelledAt !== null} onClick={() => void claimAction('unclaim', claim.id)}>Unclaim</button>}</p>)}
          {available > 0 && detail.revision.participantIds.includes(userId) && !detail.cancelledAt && <div className="receipt-claim-controls">
            <label>Quantity to claim<input type="number" min="1" max={available} value={currentClaimDraft?.quantities[index] ?? String(available)} onChange={event => { const value = event.currentTarget.value; updateClaimDraft(current => ({ ...current, quantities: { ...current.quantities, [index]: value } })); }} /></label>
            <fieldset><legend>Invite group members to share</legend>{detail.revision.participantIds.filter(id => id !== userId).map(id => <label key={id} className="receipt-checkbox"><input type="checkbox" checked={(currentClaimDraft?.sharedWith[index] ?? []).includes(id)} onChange={event => { const checked = event.currentTarget.checked; updateClaimDraft(current => {
              const recipients = current.sharedWith[index] ?? [];
              return { ...current, sharedWith: {
                ...current.sharedWith, [index]: checked ? [...recipients, id] : recipients.filter(other => other !== id),
              } };
            }); }} />{memberName(id)}</label>)}</fieldset>
            <button type="button" className="ghost-button" disabled={busy} onClick={() => void claimLine(index)}>Claim available item</button>
          </div>}
        </li>;
      })}</ul></div>
      {preview && <section className="receipt-split-section" aria-label="Receipt split approval">
        <h6>Split preview and approval</h6>
        {!preview.split.ready ? <><p className="prompt-muted">The split is not ready while items remain unclaimed or receipt arithmetic does not reconcile.</p><ul>{preview.split.errors.map(item => <li key={item}>{item}</li>)}</ul></> : <>
          <p className="prompt-muted">This preview creates no reimbursement obligation. Everyone must confirm the exact split, and the original payer must accept that role.</p>
          <ul className="receipt-split-list">{preview.split.participants.map(participant => <li key={participant.userId}><span>{memberName(participant.userId)}{participant.userId === preview.payerId ? ' (original payer)' : ''}</span><span>{money(participant.totalCents)}</span></li>)}</ul>
          <p className="prompt-muted">Adjustments: discount {money(detail.revision.discountCents)}, tax {money(detail.revision.taxCents)}, fees {money(detail.revision.feeCents)}, tip {money(detail.revision.tipCents)}. Split total: {money(preview.split.totalCents)}.</p>
          <ul aria-label="Receipt split confirmations">{detail.revision.participantIds.map(id => {
            const confirmation = preview.confirmations.find(row => row.userId === id);
            return <li key={id}>{memberName(id)}: {confirmation ? 'Confirmed' : 'Awaiting confirmation'}{id === preview.payerId ? ' · payer role' : ''}</li>;
          })}</ul>
          {detail.revision.participantIds.includes(userId) && !myConfirmation && !preview.cancelled && <button type="button" className="ink-button-small" disabled={busy} onClick={() => void confirmSplit()}>{userId === preview.payerId ? 'Confirm split and accept payer role' : 'Confirm this receipt split'}</button>}
          {myConfirmation && <p className="status-banner" role="status">Your split confirmation is recorded for version {preview.version}.</p>}
          {preview.finalized && <p className="status-banner" role="status">All participants confirmed this split. Reimbursements are self-reported and remain unverified.</p>}
        </>}
      </section>}
      {preview?.finalized && preview.reimbursements.length > 0 && <section className="receipt-reimbursements" aria-label="Unverified reimbursements">
        <h6>Reimbursement reports · unverified</h6><p className="prompt-muted">The app does not send or receive money. Participants report payments made outside the app.</p>
        <ul>{preview.reimbursements.map(obligation => <li key={obligation.userId} className="receipt-reimbursement-card">
          <p><strong>{memberName(obligation.userId)}</strong> owes {money(obligation.owedCents)} to {memberName(obligation.recipientUserId)}.</p>
          <p>Unverified amount confirmed by recipient: {money(obligation.netConfirmedCents)} · outstanding: {money(obligation.outstandingCents)} · pending review: {money(obligation.pendingReportCents)}.</p>
          {obligation.events.map(event => <p className="prompt-muted" key={event.id}>{event.eventType}: {money(event.amountCents)}{event.method ? ` · ${event.method}` : ''}{event.reference ? ` · reference ${event.reference}` : ''} · self-reported, unverified</p>)}
          {userId === obligation.userId && obligation.outstandingCents > obligation.pendingReportCents && <form className="inline-form" onSubmit={event => { event.preventDefault(); void reportPayment(obligation.userId); }}><label>Amount paid outside the app ($)<input required inputMode="decimal" value={reportAmount[obligation.userId] ?? ''} onChange={event => { const value = event.currentTarget.value; setReportAmount(current => ({ ...current, [obligation.userId]: value })); }} /></label><label>Payment method<select required value={paymentMethod}
            onChange={event => setPaymentMethod(event.currentTarget.value as ReimbursementMethod | '')}>
            <option value="">Select method</option>
            {REIMBURSEMENT_METHODS.map(method => <option key={method} value={method}>{REIMBURSEMENT_METHOD_LABELS[method]}</option>)}
          </select></label><button type="submit" className="ghost-button" disabled={busy}>Report payment (unverified)</button></form>}
          {userId === preview.payerId && obligation.pendingReportCents > 0 && <div className="row-actions"><button type="button" className="ghost-button" disabled={busy} onClick={() => void reviewPayment(obligation, 'confirm')}>Confirm reported payment</button><button type="button" className="text-button" disabled={busy} onClick={() => void reviewPayment(obligation, 'dispute')}>Dispute report</button></div>}
        </li>)}</ul>
      </section>}
      {detail.createdBy === userId && !detail.cancelledAt && !reimbursementActivity && <div className="row-actions"><button type="button" className="ghost-button" disabled={busy} onClick={startEdit}>Correct receipt</button><button type="button" className="text-button" disabled={busy} onClick={() => void cancelReceipt()}>Cancel receipt</button></div>}
    </div> : <p className="prompt-muted">Loading receipt details…</p>)}

    {error && <p className="error-text" role="alert">{error}<button type="button" className="ghost-button" disabled={busy} onClick={() => selectedId ? void openReceipt(selectedId) : void run(refresh)}>Try again</button></p>}
    {notice && mode !== 'detail' && <p className="status-banner" role="status">{notice}</p>}
  </section>;
}
