import { z } from 'zod';
import { allocateNegotiation, allocationSchema, centsSchema, participantIdsSchema } from './allocation.js';
import { offerSelectionSchema } from './discovery.js';
import { isDatabaseText } from './receiptExpenses.js';
export const healthResponseSchema = z.object({ status: z.literal('ok') });
export type HealthResponse = z.infer<typeof healthResponseSchema>;
export const createGroupSchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();
export const deleteGroupSchema = z.object({ confirmName: z.string().min(1).max(80) }).strict();
export const listGroupsQuerySchema = z.object({ includeArchived: z.enum(['true', 'false']).optional() }).strict();
export const listProposalsQuerySchema = z.object({ includeArchived: z.enum(['true', 'false']).optional() }).strict();
export const deleteProposalSchema = z.object({ expectedVersion: z.number().int().min(1).max(2147483646) }).strict();
export const cancelProposalSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  reason: z.string().trim().max(500).refine(isDatabaseText, 'Invalid cancellation reason').optional(),
}).strict();
export const archiveProposalSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646).optional(),
}).strict();
export const acceptInviteSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export const idParamsSchema = z.object({ id: z.uuid() });
export const inviteParamsSchema = idParamsSchema.extend({ inviteId: z.uuid() });
const cents = centsSchema;
const productUrl = z.url().max(2048).refine(value => {
  const parsed = URL.parse(value);
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
}, 'Expected an HTTP(S) link');
const proposalContentSchema = z.object({
  item: z.string().trim().min(1).max(200),
  budgetCents: cents,
  requirements: z.string().trim().max(4000),
  productUrl: productUrl.nullable(),
  totalCents: cents.nullable(),
}).strict();
export const groupGuestProposalDraftSchema = proposalContentSchema;
export const groupGuestShareSchema = z.object({
  groupGuestMemberId: z.uuid(),
  amountCents: centsSchema,
}).strict();
export const guestParticipantShareSchema = z.object({
  participantId: z.string().min(1).max(128),
  amountCents: centsSchema,
}).strict();
const proposalDraftFields = proposalContentSchema.extend({
  participantIds: participantIdsSchema,
  allocation: allocationSchema.optional(),
  offer: offerSelectionSchema.nullable().optional(),
});
export const proposalDraftSchema = proposalDraftFields.strict().superRefine((draft, context) => {
  if (draft.totalCents === null) {
    if (draft.allocation) context.addIssue({ code: 'custom', message: 'Allocation requires a total', path: ['allocation'] });
    return;
  }
  try { allocateNegotiation(draft.totalCents, draft.participantIds, draft.allocation); }
  catch { context.addIssue({ code: 'custom', message: 'Invalid contribution allocation', path: ['allocation'] }); }
});
export const createProposalSchema = proposalDraftFields.extend({
  groupGuestMemberIds: z.array(z.uuid()).max(100)
    .refine(ids => new Set(ids).size === ids.length, 'Group guests must be unique')
    .optional(),
  guestShares: z.array(groupGuestShareSchema).min(1).max(100).optional(),
}).strict().superRefine((draft, context) => {
  const guestIds = draft.groupGuestMemberIds ?? [];
  if (draft.participantIds.length + guestIds.length > 100) {
    context.addIssue({ code: 'custom', message: 'Too many participants', path: ['groupGuestMemberIds'] });
    return;
  }
  if (draft.totalCents === null) {
    if (draft.allocation) context.addIssue({ code: 'custom', message: 'Allocation requires a total', path: ['allocation'] });
    if (draft.guestShares) context.addIssue({ code: 'custom', message: 'Guest shares require a total', path: ['guestShares'] });
    return;
  }
  if (guestIds.length === 0) {
    if (draft.guestShares) context.addIssue({ code: 'custom', message: 'Guest shares require selected guests', path: ['guestShares'] });
    try { allocateNegotiation(draft.totalCents, draft.participantIds, draft.allocation); }
    catch { context.addIssue({ code: 'custom', message: 'Invalid contribution allocation', path: ['allocation'] }); }
    return;
  }
  // Use short index-based keys so 128-character user IDs never overflow allocation key limits.
  const memberKeys = new Map(draft.participantIds.map((id, index) => [id, `m:${index}`]));
  const guestKeys = new Map(guestIds.map((id, index) => [id, `g:${index}`]));
  const combinedIds = [...memberKeys.values(), ...guestKeys.values()];
  if (draft.allocation?.mode === 'custom') {
    const guestShares = draft.guestShares ?? [];
    if (guestShares.length !== guestIds.length || new Set(guestShares.map(s => s.groupGuestMemberId)).size !== guestIds.length
      || guestIds.some(id => !guestShares.some(s => s.groupGuestMemberId === id))) {
      context.addIssue({ code: 'custom', message: 'Guest shares must match selected guests', path: ['guestShares'] });
      return;
    }
    try {
      allocateNegotiation(draft.totalCents, combinedIds, {
        mode: 'custom',
        shares: [
          ...draft.allocation.shares.map(s => ({ userId: memberKeys.get(s.userId) ?? `u:${s.userId}`, amountCents: s.amountCents })),
          ...guestShares.map(s => ({ userId: guestKeys.get(s.groupGuestMemberId) ?? `x:${s.groupGuestMemberId}`, amountCents: s.amountCents })),
        ],
      });
    } catch {
      context.addIssue({ code: 'custom', message: 'Invalid contribution allocation', path: ['allocation'] });
    }
    return;
  }
  if (draft.guestShares) {
    context.addIssue({ code: 'custom', message: 'Guest shares require custom allocation', path: ['guestShares'] });
    return;
  }
  try { allocateNegotiation(draft.totalCents, combinedIds, { mode: 'equal' }); }
  catch { context.addIssue({ code: 'custom', message: 'Invalid contribution allocation', path: ['allocation'] }); }
});
export const editProposalSchema = proposalDraftSchema.safeExtend({ expectedVersion: z.number().int().min(1).max(2147483646) }).strict();
export const editDraftProposalSchema = proposalDraftFields.extend({
  expectedVersion: z.number().int().min(1).max(2147483646),
  preserveGuests: z.literal(true).optional(),
  guestParticipantShares: z.array(guestParticipantShareSchema).min(1).max(100).optional(),
}).strict().superRefine((draft, context) => {
  if (draft.preserveGuests && draft.guestParticipantShares) {
    context.addIssue({ code: 'custom', message: 'Provide either preserveGuests or guestParticipantShares', path: ['preserveGuests'] });
    return;
  }
  if (draft.totalCents === null) {
    if (draft.allocation) context.addIssue({ code: 'custom', message: 'Allocation requires a total', path: ['allocation'] });
    if (draft.guestParticipantShares) context.addIssue({ code: 'custom', message: 'Guest shares require a total', path: ['guestParticipantShares'] });
    return;
  }
  if (draft.guestParticipantShares) {
    const guestIds = draft.guestParticipantShares.map(s => s.participantId);
    if (new Set(guestIds).size !== guestIds.length || draft.participantIds.length + guestIds.length > 100) {
      context.addIssue({ code: 'custom', message: 'Invalid guest participants', path: ['guestParticipantShares'] });
      return;
    }
    if (draft.allocation?.mode !== 'custom') {
      context.addIssue({ code: 'custom', message: 'Guest shares require custom allocation', path: ['guestParticipantShares'] });
      return;
    }
    const memberKeys = new Map(draft.participantIds.map((id, index) => [id, `m:${index}`]));
    const guestKeys = new Map(guestIds.map((id, index) => [id, `g:${index}`]));
    try {
      allocateNegotiation(draft.totalCents, [...memberKeys.values(), ...guestKeys.values()], {
        mode: 'custom',
        shares: [
          ...draft.allocation.shares.map(s => ({ userId: memberKeys.get(s.userId) ?? `u:${s.userId}`, amountCents: s.amountCents })),
          ...draft.guestParticipantShares.map(s => ({ userId: guestKeys.get(s.participantId) ?? `x:${s.participantId}`, amountCents: s.amountCents })),
        ],
      });
    } catch {
      context.addIssue({ code: 'custom', message: 'Invalid contribution allocation', path: ['allocation'] });
    }
    return;
  }
  if (draft.preserveGuests) {
    if (draft.allocation?.mode === 'custom') {
      context.addIssue({ code: 'custom', message: 'Guest shares are required for custom allocation', path: ['guestParticipantShares'] });
      return;
    }
    try { allocateNegotiation(draft.totalCents, draft.participantIds, { mode: 'equal' }); }
    catch { context.addIssue({ code: 'custom', message: 'Invalid contribution allocation', path: ['allocation'] }); }
    return;
  }
  try { allocateNegotiation(draft.totalCents, draft.participantIds, draft.allocation); }
  catch { context.addIssue({ code: 'custom', message: 'Invalid contribution allocation', path: ['allocation'] }); }
});
export const submitProposalSchema = z.object({ expectedVersion: z.number().int().min(1).max(2147483646) }).strict();

// "Looking to Buy" planning needs (#109): a lightweight, title-only shared item a group wants
// before choosing a product, price, buyer, or splitters. It is the same logical proposal in a
// NEEDED planning status — not a parallel shopping-list model — so claiming it later reuses the
// existing negotiation, allocation, and consent flow. Rough budget is a single optional amount
// (matching mainstream shared-list apps), never an obligation at this stage.
export const needDraftSchema = z.object({
  item: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(4000).refine(isDatabaseText, 'Invalid notes').optional(),
  budgetCents: cents.min(1).nullable().optional(),
}).strict();
export const editNeedSchema = needDraftSchema.safeExtend({
  expectedVersion: z.number().int().min(1).max(2147483646),
}).strict();
export const claimNeedSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
}).strict();
export const releaseNeedSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
}).strict();

// Personal and group pins for dashboard items (#131). subjectId is a stable logical item id
// (proposal or receipt), not a revision. Personal pins are private to the actor; group pins are
// set only by the group owner or an authorized organizer and seen by all members.
export const PIN_SUBJECT_TYPES = ['proposal', 'receipt'] as const;
export const PIN_SCOPES = ['personal', 'group'] as const;
export type PinScope = (typeof PIN_SCOPES)[number];
export const pinSchema = z.object({
  subjectType: z.enum(PIN_SUBJECT_TYPES),
  subjectId: z.string().min(1).max(128),
  scope: z.enum(PIN_SCOPES),
}).strict();
export type PinRequest = z.infer<typeof pinSchema>;
export type PinView = {
  subjectType: (typeof PIN_SUBJECT_TYPES)[number];
  subjectId: string;
  scope: PinScope;
  pinnedAt: string;
  position: number;
};
// Reorder a single pin list (one scope) to the given subjectId sequence. subjectType stays with
// each pin, so the client sends compound keys to disambiguate a proposal and a receipt sharing an id.
export const pinOrderSchema = z.object({
  scope: z.enum(PIN_SCOPES),
  order: z.array(z.object({
    subjectType: z.enum(PIN_SUBJECT_TYPES),
    subjectId: z.string().min(1).max(128),
  }).strict()).max(500),
}).strict();
export type PinOrderRequest = z.infer<typeof pinOrderSchema>;
export const reviseProposalSchema = editProposalSchema.safeExtend({ buyerId: z.string().min(1), allocation: allocationSchema }).strict().superRefine((value, context) => {
  if (!value.participantIds.includes(value.buyerId)) context.addIssue({ code: 'custom', message: 'Buyer must be a participant', path: ['buyerId'] });
  if (value.totalCents === null) context.addIssue({ code: 'custom', message: 'Total required' });
});
export const decisionSchema = z.discriminatedUnion('type', [
  z.object({ expectedVersion: z.number().int().min(1), type: z.literal('counteroffer'), amountCents: cents }).strict(),
  z.object({ expectedVersion: z.number().int().min(1), type: z.literal('decline') }).strict(),
]);
export const claimRemainingSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  amountCents: cents.min(1).optional(),
}).strict();
export const acceptCounterofferSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  userId: z.string().min(1).max(128).optional(),
  participantId: z.string().min(1).max(128).optional(),
}).strict().refine(
  value => (value.userId !== undefined) !== (value.participantId !== undefined),
  'Provide exactly one of userId or participantId',
);
export const friendRequestSchema = z.object({ email: z.email().trim().toLowerCase().max(254) }).strict();
export const directInviteSchema = z.object({ inviteeId: z.string().min(1).max(128) }).strict();
export const respondInviteSchema = z.object({ action: z.enum(['accept', 'decline']) }).strict();
export const updateProfileSchema = z.object({
  name: z.string().trim().min(1, 'Display name is required').max(80, 'Display name must be 80 characters or fewer')
    .refine(isDatabaseText, 'Invalid display name'),
}).strict();
export const transferOwnershipSchema = z.object({
  newOwnerId: z.string().min(1).max(128),
}).strict();
export const exportAccountDataSchema = z.object({
  password: z.string().min(1, 'Current password is required').max(1024),
}).strict();
export const deleteAccountSchema = z.object({
  password: z.string().min(1, 'Current password is required').max(1024),
  confirm: z.literal('DELETE'),
}).strict();

/** Canonical ordering for symmetric user pairs so uniqueness holds independent of direction. */
export function canonicalPair(first: string, second: string): [string, string] {
  const left = Array.from(first, ch => ch.codePointAt(0)!);
  const right = Array.from(second, ch => ch.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? [first, second] : [second, first];
  }
  return left.length <= right.length ? [first, second] : [second, first];
}
