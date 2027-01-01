import { type AnyPgColumn, bigint, boolean, check, customType, date, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const user = pgTable('user', {
  id: text('id').primaryKey(), name: text('name').notNull(),
  email: text('email').notNull().unique(), emailVerified: boolean('emailVerified').notNull().default(false),
  image: text('image'), deletedAt: timestamp('deletedAt', { withTimezone: true }), createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
});
export const session = pgTable('session', {
  id: text('id').primaryKey(), expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(), token: text('token').notNull().unique(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  ipAddress: text('ipAddress'), userAgent: text('userAgent'),
  userId: text('userId').notNull().references(() => user.id, { onDelete: 'cascade' }),
}, table => [index('session_userId_idx').on(table.userId)]);
export const account = pgTable('account', {
  id: text('id').primaryKey(), accountId: text('accountId').notNull(), providerId: text('providerId').notNull(),
  userId: text('userId').notNull().references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('accessToken'), refreshToken: text('refreshToken'), idToken: text('idToken'),
  accessTokenExpiresAt: timestamp('accessTokenExpiresAt', { withTimezone: true }), refreshTokenExpiresAt: timestamp('refreshTokenExpiresAt', { withTimezone: true }),
  scope: text('scope'), password: text('password'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('account_userId_idx').on(table.userId)]);
export const verification = pgTable('verification', {
  id: text('id').primaryKey(), identifier: text('identifier').notNull(), value: text('value').notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(), createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('verification_identifier_idx').on(table.identifier)]);

export const group = pgTable('group', {
  id: text('id').primaryKey(), name: text('name').notNull(),
  ownerId: text('ownerId').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  archivedAt: timestamp('archivedAt', { withTimezone: true }),
});
export const membership = pgTable('membership', {
  groupId: text('groupId').notNull().references(() => group.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('membership_group_user_idx').on(table.groupId, table.userId), index('membership_user_idx').on(table.userId)]);

export const receiptExpense = pgTable('receipt_expense', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id, { onDelete: 'cascade' }),
  createdBy: text('createdBy').notNull().references(() => user.id),
  cancelledAt: timestamp('cancelledAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('receipt_expense_group_idx').on(table.groupId, table.createdAt, table.id)]);

export const receiptRevision = pgTable('receipt_revision', {
  expenseId: text('expenseId').notNull().references(() => receiptExpense.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  merchant: text('merchant').notNull(),
  purchasedOn: date('purchasedOn').notNull(),
  currency: text('currency').notNull(),
  payerId: text('payerId').notNull().references(() => user.id),
  participantIds: text('participantIds').array().notNull(),
  items: jsonb('items').notNull(),
  claims: jsonb('claims').notNull().default(sql`'[]'::jsonb`),
  discountCents: integer('discountCents').notNull(),
  taxCents: integer('taxCents').notNull(),
  feeCents: integer('feeCents').notNull(),
  tipCents: integer('tipCents').notNull(),
  totalCents: integer('totalCents').notNull(),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.expenseId, table.version] }),
  check('receipt_revision_version_chk', sql`${table.version} > 0`),
  check('receipt_revision_usd_chk', sql`${table.currency} = 'USD'`),
  check('receipt_revision_amounts_chk', sql`least(${table.discountCents}, ${table.taxCents}, ${table.feeCents}, ${table.tipCents}, ${table.totalCents}) >= 0`),
  check('receipt_revision_items_chk', sql`jsonb_typeof(${table.items}) = 'array'`),
  check('receipt_revision_claims_chk', sql`jsonb_typeof(${table.claims}) = 'array'`),
  check('receipt_revision_participants_chk', sql`cardinality(${table.participantIds}) BETWEEN 1 AND 100 AND ${table.payerId} = ANY(${table.participantIds})`),
]);

export const receiptSplit = pgTable('receipt_split', {
  expenseId: text('expenseId').notNull(),
  version: integer('version').notNull(),
  splitKey: text('splitKey').notNull(),
  allocations: jsonb('allocations').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.expenseId, table.version] }),
  foreignKey({
    name: 'receipt_split_revision_fk',
    columns: [table.expenseId, table.version],
    foreignColumns: [receiptRevision.expenseId, receiptRevision.version],
  }).onDelete('cascade'),
  check('receipt_split_allocations_chk', sql`jsonb_typeof(${table.allocations}) = 'array'`),
]);

export const receiptSplitConfirmation = pgTable('receipt_split_confirmation', {
  expenseId: text('expenseId').notNull(),
  version: integer('version').notNull(),
  userId: text('userId').notNull().references(() => user.id),
  acceptedPayerRole: boolean('acceptedPayerRole').notNull(),
  confirmedAt: timestamp('confirmedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.expenseId, table.version, table.userId] }),
  foreignKey({
    name: 'receipt_split_confirmation_split_fk',
    columns: [table.expenseId, table.version],
    foreignColumns: [receiptSplit.expenseId, receiptSplit.version],
  }).onDelete('cascade'),
]);

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
export const receiptAttachment = pgTable('receipt_attachment', {
  expenseId: text('expenseId').primaryKey().references(() => receiptExpense.id, { onDelete: 'cascade' }),
  image: bytea('image').notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
}, table => [
  check('receipt_attachment_size_chk', sql`octet_length(${table.image}) BETWEEN 1 AND 1048576`),
  index('receipt_attachment_expiry_idx').on(table.expiresAt),
]);
export const invitation = pgTable('invitation', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id, { onDelete: 'cascade' }),
  tokenHash: text('tokenHash').notNull().unique(),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  acceptedAt: timestamp('acceptedAt', { withTimezone: true }),
  acceptedBy: text('acceptedBy').references(() => user.id),
}, table => [index('invitation_group_idx').on(table.groupId)]);

export const privateGroupInvite = pgTable('private_group_invite', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id, { onDelete: 'cascade' }),
  tokenHash: text('tokenHash').notNull().unique(),
  mode: text('mode').notNull(),
  codeHash: text('codeHash'),
  codeSalt: text('codeSalt'),
  maxUses: integer('maxUses'),
  useCount: integer('useCount').notNull().default(0),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  revokedBy: text('revokedBy').references(() => user.id),
}, table => [
  index('private_group_invite_group_idx').on(table.groupId),
  check('private_group_invite_mode_chk', sql`${table.mode} IN ('link_only', 'code_required', 'approval_required', 'code_and_approval')`),
  check(
    'private_group_invite_code_chk',
    sql`(${table.mode} IN ('code_required', 'code_and_approval') AND ${table.codeHash} IS NOT NULL AND ${table.codeSalt} IS NOT NULL) OR (${table.mode} IN ('link_only', 'approval_required') AND ${table.codeHash} IS NULL AND ${table.codeSalt} IS NULL)`,
  ),
  check('private_group_invite_max_uses_chk', sql`${table.maxUses} IS NULL OR ${table.maxUses} >= 1`),
  check('private_group_invite_use_count_chk', sql`${table.useCount} >= 0 AND (${table.maxUses} IS NULL OR ${table.useCount} <= ${table.maxUses})`),
  check('private_group_invite_expiry_chk', sql`${table.expiresAt} > ${table.createdAt}`),
]);

export const groupGuestMember = pgTable('group_guest_member', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id, { onDelete: 'cascade' }),
  inviteId: text('inviteId').notNull().references(() => privateGroupInvite.id),
  displayName: text('displayName').notNull(),
  username: text('username'),
  passwordHash: text('passwordHash'),
  recoveryKeyHash: text('recoveryKeyHash'),
  convertedToUserId: text('convertedToUserId').references(() => user.id),
  status: text('status').notNull(),
  sessionTokenHash: text('sessionTokenHash').notNull().unique(),
  sessionExpiresAt: timestamp('sessionExpiresAt', { withTimezone: true }).notNull(),
  sessionRevokedAt: timestamp('sessionRevokedAt', { withTimezone: true }),
  approvedBy: text('approvedBy').references(() => user.id),
  approvedAt: timestamp('approvedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('group_guest_member_group_idx').on(table.groupId),
  index('group_guest_member_invite_idx').on(table.inviteId),
  uniqueIndex('group_guest_member_group_username_uidx').on(table.groupId, table.username),
  uniqueIndex('group_guest_member_group_conversion_uidx').on(table.groupId, table.convertedToUserId),
  check('group_guest_member_conversion_revoked_chk', sql`${table.convertedToUserId} IS NULL OR (${table.status} = 'removed' AND ${table.sessionRevokedAt} IS NOT NULL)`),
  check('group_guest_member_credentials_chk', sql`
    (${table.username} IS NULL AND ${table.passwordHash} IS NULL AND ${table.recoveryKeyHash} IS NULL)
    OR (${table.username} IS NOT NULL AND ${table.username} ~ '^[a-z0-9][a-z0-9_.-]{2,31}$'
        AND ((${table.convertedToUserId} IS NULL AND ${table.passwordHash} IS NOT NULL AND ${table.recoveryKeyHash} IS NOT NULL)
          OR (${table.convertedToUserId} IS NOT NULL AND ${table.passwordHash} IS NULL AND ${table.recoveryKeyHash} IS NULL)))
  `),
  check('group_guest_member_name_chk', sql`char_length(btrim(${table.displayName})) > 0`),
  check('group_guest_member_status_chk', sql`${table.status} IN ('pending_approval', 'active', 'rejected', 'removed')`),
  check('group_guest_member_session_expiry_chk', sql`${table.sessionExpiresAt} > ${table.createdAt}`),
]);

export const privateGroupAccountRequest = pgTable('private_group_account_request', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id, { onDelete: 'cascade' }),
  inviteId: text('inviteId').notNull().references(() => privateGroupInvite.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull().references(() => user.id, { onDelete: 'cascade' }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('private_group_account_request_group_user_uidx').on(table.groupId, table.userId),
]);

export const groupGuestThrottle = pgTable('group_guest_throttle', {
  key: text('key').primaryKey(),
  attempts: integer('attempts').notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
}, table => [
  index('group_guest_throttle_expiry_idx').on(table.expiresAt),
]);

export const groupInviteAttempt = pgTable('group_invite_attempt', {
  id: text('id').primaryKey(),
  inviteId: text('inviteId').notNull().references(() => privateGroupInvite.id, { onDelete: 'cascade' }),
  clientIpHash: text('clientIpHash').notNull(),
  failed: boolean('failed').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('group_invite_attempt_invite_ip_idx').on(table.inviteId, table.clientIpHash, table.createdAt),
  index('group_invite_attempt_invite_time_idx').on(table.inviteId, table.createdAt),
]);

export const proposal = pgTable('proposal', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id),
  createdBy: text('createdBy').references(() => user.id),
  createdByGroupGuestId: text('createdByGroupGuestId').references(() => groupGuestMember.id),
  status: text('status').notNull().default('DRAFT'),
  currentVersion: integer('currentVersion').notNull(),
  fundingVersionId: text('fundingVersionId').references((): AnyPgColumn => proposalVersion.id),
  fundingStartedAt: timestamp('fundingStartedAt', { withTimezone: true }),
  fundingExpiresAt: timestamp('fundingExpiresAt', { withTimezone: true }),
  cancelledAt: timestamp('cancelledAt', { withTimezone: true }),
  cancelledBy: text('cancelledBy').references(() => user.id),
  cancellationReason: text('cancellationReason'),
  expiredAt: timestamp('expiredAt', { withTimezone: true }),
  archivedAt: timestamp('archivedAt', { withTimezone: true }),
  archivedBy: text('archivedBy').references(() => user.id),
  mode: text('mode'),
  claimedBy: text('claimedBy').references(() => user.id),
  checkoutOpenedAt: timestamp('checkoutOpenedAt', { withTimezone: true }),
  purchaseRecordedAt: timestamp('purchaseRecordedAt', { withTimezone: true }),
  settledAt: timestamp('settledAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('proposal_group_idx').on(table.groupId),
  check('proposal_creator_chk', sql`(${table.createdBy} IS NULL) <> (${table.createdByGroupGuestId} IS NULL)`),
  check('proposal_mode_chk', sql`${table.mode} IS NULL OR ${table.mode} IN ('sandbox', 'pilot')`),
  check('proposal_cancellation_reason_chk', sql`${table.cancellationReason} IS NULL OR char_length(${table.cancellationReason}) <= 500`),
]);

export const productOffer = pgTable('product_offer', {
  id: text('id').primaryKey(),
  proposalId: text('proposalId').notNull().references(() => proposal.id, { onDelete: 'cascade' }),
  externalId: text('externalId'),
  title: text('title').notNull(),
  merchant: text('merchant').notNull(),
  url: text('url').notNull(),
  priceCents: integer('priceCents').notNull(),
  currency: text('currency').notNull().default('USD'),
  shippingStatus: text('shippingStatus').notNull(),
  shippingCents: integer('shippingCents'),
  taxStatus: text('taxStatus').notNull(),
  taxCents: integer('taxCents'),
  observedAt: timestamp('observedAt', { withTimezone: true }).notNull(),
  retrievedAt: timestamp('retrievedAt', { withTimezone: true }).notNull(),
  provenanceKind: text('provenanceKind').notNull(),
  sourceName: text('sourceName').notNull(),
  sourceUrl: text('sourceUrl').notNull(),
  verified: boolean('verified').notNull().default(false),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('product_offer_proposal_idx').on(table.proposalId),
  check('product_offer_currency_chk', sql`${table.currency} = 'USD'`),
  check('product_offer_price_chk', sql`${table.priceCents} >= 0`),
  check('product_offer_shipping_chk', sql`${table.shippingStatus} IN ('known', 'unknown') AND ((${table.shippingStatus} = 'known' AND ${table.shippingCents} IS NOT NULL AND ${table.shippingCents} >= 0) OR (${table.shippingStatus} = 'unknown' AND ${table.shippingCents} IS NULL))`),
  check('product_offer_tax_chk', sql`${table.taxStatus} IN ('known', 'unknown') AND ((${table.taxStatus} = 'known' AND ${table.taxCents} IS NOT NULL AND ${table.taxCents} >= 0) OR (${table.taxStatus} = 'unknown' AND ${table.taxCents} IS NULL))`),
  check('product_offer_provenance_chk', sql`${table.provenanceKind} IN ('catalog', 'manual') AND ${table.verified} = false`),
]);

export const proposalVersion = pgTable('proposal_version', {
  id: text('id').primaryKey(),
  proposalId: text('proposalId').notNull().references(() => proposal.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  item: text('item').notNull(),
  budgetCents: integer('budgetCents').notNull(),
  requirements: text('requirements').notNull(),
  productUrl: text('productUrl'),
  totalCents: integer('totalCents'),
  currency: text('currency').notNull().default('USD'),
  allocationMode: text('allocationMode'),
  buyerId: text('buyerId').references(() => user.id),
  offerId: text('offerId').references(() => productOffer.id),
  createdBy: text('createdBy').references(() => user.id),
  revisionGuestActorId: text('revisionGuestActorId'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('proposal_version_number_idx').on(table.proposalId, table.version),
  uniqueIndex('proposal_version_id_proposal_idx').on(table.id, table.proposalId),
  check('proposal_version_creator_chk', sql`${table.createdBy} IS NOT NULL OR ${table.revisionGuestActorId} IS NOT NULL`),
]);

export const transactionParticipant = pgTable('transaction_participant', {
  id: text('id').primaryKey(),
  subjectType: text('subjectType').notNull(),
  subjectId: text('subjectId').notNull(),
  kind: text('kind').notNull(),
  userId: text('userId').references(() => user.id),
  displayName: text('displayName').notNull(),
  status: text('status').notNull().default('active'),
  createdBy: text('createdBy').references(() => user.id),
  groupGuestMemberId: text('groupGuestMemberId').references(() => groupGuestMember.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('transaction_participant_subject_user_idx').on(table.subjectType, table.subjectId, table.userId).where(sql`${table.userId} IS NOT NULL`),
  uniqueIndex('transaction_participant_subject_group_guest_uidx').on(table.subjectType, table.subjectId, table.groupGuestMemberId),
  check('transaction_participant_group_guest_chk', sql`
    (${table.groupGuestMemberId} IS NOT NULL OR ${table.createdBy} IS NOT NULL)
    AND (${table.groupGuestMemberId} IS NULL OR (${table.kind} = 'guest' AND ${table.subjectType} = 'proposal'))
  `),
  index('transaction_participant_subject_idx').on(table.subjectType, table.subjectId),
  index('transaction_participant_user_idx').on(table.userId).where(sql`${table.userId} IS NOT NULL`),
  check('transaction_participant_subject_type_chk', sql`${table.subjectType} IN ('proposal', 'receipt')`),
  check('transaction_participant_kind_chk', sql`${table.kind} IN ('registered', 'guest')`),
  check('transaction_participant_status_chk', sql`${table.status} IN ('invited', 'active', 'removed', 'converted')`),
  check('transaction_participant_name_chk', sql`char_length(btrim(${table.displayName})) > 0`),
  check(
    'transaction_participant_identity_chk',
    sql`(${table.kind} = 'registered' AND ${table.userId} IS NOT NULL) OR (${table.kind} = 'guest' AND ${table.userId} IS NULL AND ${table.status} <> 'converted') OR (${table.kind} = 'guest' AND ${table.userId} IS NOT NULL AND ${table.status} = 'converted')`,
  ),
]);

// Personal and group pins for dashboard items (#131). A pin references a stable logical item
// (proposal or receipt) by subjectId, never a revision, so it survives version updates. Scope is
// 'personal' (userId set, private to the actor) or 'group' (userId NULL, visible to all members,
// set by owner/organizer). The unique index makes toggles idempotent: at most one row per
// (subjectId, scope, personal actor). Pins carry no money, approval, or allocation state.
export const itemPin = pgTable('item_pin', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id),
  subjectType: text('subjectType').notNull(),
  subjectId: text('subjectId').notNull(),
  scope: text('scope').notNull(),
  userId: text('userId').references(() => user.id),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  // Explicit display order within a (groupId, scope, userId) pin list, set by drag-and-drop
  // reordering (#131 follow-up). New pins append after the current maximum; reads fall back to
  // createdAt then subjectId so rows that predate ordering stay stable.
  position: integer('position').notNull().default(0),
}, table => [
  uniqueIndex('item_pin_group_scope_user_idx')
    .on(table.subjectType, table.subjectId, table.scope, table.userId)
    .where(sql`${table.scope} = 'personal'`),
  uniqueIndex('item_pin_group_idx')
    .on(table.subjectType, table.subjectId, table.scope)
    .where(sql`${table.scope} = 'group'`),
  index('item_pin_lookup_idx').on(table.groupId, table.scope),
  index('item_pin_order_idx').on(table.groupId, table.scope, table.userId, table.position),
  check('item_pin_subject_type_chk', sql`${table.subjectType} IN ('proposal', 'receipt')`),
  check(
    'item_pin_scope_chk',
    sql`(${table.scope} = 'personal' AND ${table.userId} IS NOT NULL) OR (${table.scope} = 'group' AND ${table.userId} IS NULL)`,
  ),
]);

export const guestInvitation = pgTable('guest_invitation', {
  id: text('id').primaryKey(),
  participantId: text('participantId').notNull().references(() => transactionParticipant.id, { onDelete: 'cascade' }),
  subjectType: text('subjectType').notNull(),
  subjectId: text('subjectId').notNull(),
  tokenHash: text('tokenHash').notNull().unique(),
  purpose: text('purpose').notNull().default('initial'),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  redeemedAt: timestamp('redeemedAt', { withTimezone: true }),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  revokedBy: text('revokedBy').references(() => user.id),
}, table => [
  uniqueIndex('guest_invitation_active_participant_idx').on(table.participantId).where(sql`${table.redeemedAt} IS NULL AND ${table.revokedAt} IS NULL`),
  index('guest_invitation_participant_idx').on(table.participantId),
  index('guest_invitation_subject_idx').on(table.subjectType, table.subjectId),
  check('guest_invitation_subject_type_chk', sql`${table.subjectType} IN ('proposal', 'receipt')`),
  check('guest_invitation_purpose_chk', sql`${table.purpose} IN ('initial', 'recovery')`),
  check('guest_invitation_expiry_chk', sql`${table.expiresAt} > ${table.createdAt}`),
]);

export const guestSession = pgTable('guest_session', {
  id: text('id').primaryKey(),
  participantId: text('participantId').notNull().references(() => transactionParticipant.id, { onDelete: 'cascade' }),
  subjectType: text('subjectType').notNull(),
  subjectId: text('subjectId').notNull(),
  invitationId: text('invitationId').notNull().references(() => guestInvitation.id),
  tokenHash: text('tokenHash').notNull().unique(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('lastSeenAt', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  revokedReason: text('revokedReason'),
}, table => [
  uniqueIndex('guest_session_active_participant_idx').on(table.participantId).where(sql`${table.revokedAt} IS NULL`),
  index('guest_session_participant_idx').on(table.participantId),
  index('guest_session_subject_idx').on(table.subjectType, table.subjectId),
  check('guest_session_subject_type_chk', sql`${table.subjectType} IN ('proposal', 'receipt')`),
  check('guest_session_expiry_chk', sql`${table.expiresAt} > ${table.createdAt}`),
]);

export const transactionPreviewLink = pgTable('transaction_preview_link', {
  id: text('id').primaryKey(),
  subjectType: text('subjectType').notNull(),
  subjectId: text('subjectId').notNull(),
  tokenHash: text('tokenHash').notNull().unique(),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  revokedBy: text('revokedBy').references(() => user.id),
}, table => [
  uniqueIndex('transaction_preview_link_active_subject_idx').on(table.subjectType, table.subjectId).where(sql`${table.revokedAt} IS NULL`),
  index('transaction_preview_link_subject_idx').on(table.subjectType, table.subjectId),
  check('transaction_preview_link_subject_type_chk', sql`${table.subjectType} IN ('proposal', 'receipt')`),
  check('transaction_preview_link_expiry_chk', sql`${table.expiresAt} > ${table.createdAt}`),
]);

export const proposalParticipant = pgTable('proposal_participant', {
  versionId: text('versionId').notNull().references(() => proposalVersion.id, { onDelete: 'cascade' }),
  participantId: text('participantId').notNull().references(() => transactionParticipant.id),
  userId: text('userId').references(() => user.id),
  amountCents: integer('amountCents'),
}, table => [
  uniqueIndex('proposal_participant_idx').on(table.versionId, table.userId),
  uniqueIndex('proposal_participant_version_participant_idx').on(table.versionId, table.participantId),
  check('proposal_participant_identity_chk', sql`${table.userId} IS NOT NULL OR ${table.participantId} IS NOT NULL`),
]);

export const proposalDecision = pgTable('proposal_decision', {
  versionId: text('versionId').notNull().references(() => proposalVersion.id, { onDelete: 'cascade' }),
  participantId: text('participantId').notNull().references(() => transactionParticipant.id),
  userId: text('userId').references(() => user.id),
  type: text('type').notNull(),
  amountCents: integer('amountCents'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('proposal_decision_version_user_idx').on(table.versionId, table.userId),
  uniqueIndex('proposal_decision_version_participant_idx').on(table.versionId, table.participantId),
  check('proposal_decision_identity_chk', sql`${table.userId} IS NOT NULL OR ${table.participantId} IS NOT NULL`),
]);

export const proposalJoinRequest = pgTable('proposal_join_request', {
  id: text('id').primaryKey(),
  proposalId: text('proposalId').notNull().references(() => proposal.id, { onDelete: 'cascade' }),
  requesterUserId: text('requesterUserId').notNull().references(() => user.id, { onDelete: 'cascade' }),
  versionId: text('versionId').notNull(),
  status: text('status').notNull().default('pending'),
  resolvedByUserId: text('resolvedByUserId').references(() => user.id),
  resolvedByParticipantId: text('resolvedByParticipantId').references(() => transactionParticipant.id),
  resolvedVersion: integer('resolvedVersion'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  foreignKey({
    name: 'proposal_join_request_version_proposal_fk',
    columns: [table.versionId, table.proposalId],
    foreignColumns: [proposalVersion.id, proposalVersion.proposalId],
  }).onDelete('cascade'),
  uniqueIndex('proposal_join_request_pending_idx').on(table.proposalId, table.requesterUserId).where(sql`${table.status} = 'pending'`),
  index('proposal_join_request_proposal_created_idx').on(table.proposalId, table.createdAt, table.id),
  check('proposal_join_request_status_chk', sql`${table.status} IN ('pending', 'withdrawn', 'rejected', 'accepted', 'stale')`),
  check('proposal_join_request_resolved_version_chk', sql`${table.resolvedVersion} IS NULL OR ${table.resolvedVersion} > 0`),
]);

export const friendship = pgTable('friendship', {
  id: text('id').primaryKey(),
  requesterId: text('requesterId').notNull().references(() => user.id, { onDelete: 'cascade' }),
  addresseeId: text('addresseeId').notNull().references(() => user.id, { onDelete: 'cascade' }),
  pairLow: text('pairLow').notNull(),
  pairHigh: text('pairHigh').notNull(),
  status: text('status').notNull().default('PENDING'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('friendship_pair_idx').on(table.pairLow, table.pairHigh),
  index('friendship_requester_idx').on(table.requesterId),
  index('friendship_addressee_idx').on(table.addresseeId),
  check('friendship_distinct_users_chk', sql`${table.requesterId} <> ${table.addresseeId}`),
  check('friendship_pair_order_chk', sql`${table.pairLow} COLLATE "C" < ${table.pairHigh} COLLATE "C"`),
  check('friendship_status_chk', sql`${table.status} IN ('PENDING', 'ACCEPTED')`),
]);

export const directGroupInvite = pgTable('direct_group_invite', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id, { onDelete: 'cascade' }),
  inviterId: text('inviterId').notNull().references(() => user.id, { onDelete: 'cascade' }),
  inviteeId: text('inviteeId').notNull().references(() => user.id, { onDelete: 'cascade' }),
  status: text('status').notNull().default('PENDING'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  respondedAt: timestamp('respondedAt', { withTimezone: true }),
}, table => [
  uniqueIndex('direct_group_invite_pending_idx').on(table.groupId, table.inviteeId).where(sql`${table.status} = 'PENDING'`),
  index('direct_group_invite_invitee_idx').on(table.inviteeId),
  check('direct_group_invite_distinct_users_chk', sql`${table.inviterId} <> ${table.inviteeId}`),
  check('direct_group_invite_status_chk', sql`${table.status} IN ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED')`),
]);

export const fundingEvent = pgTable('funding_event', {
  id: text('id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
  proposalId: text('proposalId').notNull().references(() => proposal.id),
  versionId: text('versionId').notNull().references(() => proposalVersion.id),
  contributionId: text('contributionId').notNull(),
  userId: text('userId').notNull().references(() => user.id),
  idempotencyKey: text('idempotencyKey').notNull().unique(),
  requestHash: text('requestHash').notNull(),
  providerRef: text('providerRef').notNull(),
  eventType: text('eventType').notNull(),
  amountCents: integer('amountCents').notNull(),
  currency: text('currency').notNull().default('USD'),
  environment: text('environment').notNull().default('sandbox'),
  isSimulated: boolean('isSimulated').notNull().default(true),
  reason: text('reason'),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('funding_event_proposal_version_idx').on(table.proposalId, table.versionId, table.seq),
  index('funding_event_contribution_idx').on(table.contributionId),
  index('funding_event_user_idx').on(table.userId),
  check('funding_event_currency_chk', sql`${table.currency} = 'USD'`),
  check('funding_event_amount_chk', sql`${table.amountCents} > 0`),
  check('funding_event_environment_chk', sql`${table.environment} = 'sandbox'`),
  check('funding_event_simulated_chk', sql`${table.isSimulated} = true`),
  check('funding_event_type_chk', sql`${table.eventType} IN ('pending', 'succeeded', 'failed', 'refund_pending', 'refunded')`),
]);

export const ledgerEntry = pgTable('ledger_entry', {
  id: text('id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
  proposalId: text('proposalId').notNull().references(() => proposal.id),
  versionId: text('versionId').notNull().references(() => proposalVersion.id),
  contributionId: text('contributionId').notNull(),
  eventId: text('eventId').notNull().unique().references(() => fundingEvent.id),
  userId: text('userId').notNull().references(() => user.id),
  entryKind: text('entryKind').notNull(),
  direction: text('direction').notNull(),
  amountCents: integer('amountCents').notNull(),
  currency: text('currency').notNull().default('USD'),
  environment: text('environment').notNull().default('sandbox'),
  isSimulated: boolean('isSimulated').notNull().default(true),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('ledger_entry_proposal_version_idx').on(table.proposalId, table.versionId, table.seq),
  index('ledger_entry_contribution_idx').on(table.contributionId),
  index('ledger_entry_user_idx').on(table.userId),
  check('ledger_entry_currency_chk', sql`${table.currency} = 'USD'`),
  check('ledger_entry_amount_chk', sql`${table.amountCents} > 0`),
  check('ledger_entry_environment_chk', sql`${table.environment} = 'sandbox'`),
  check('ledger_entry_simulated_chk', sql`${table.isSimulated} = true`),
  check('ledger_entry_kind_chk', sql`${table.entryKind} IN ('deposit_pending', 'deposit_succeeded', 'deposit_failed', 'refund_pending', 'refund_succeeded')`),
  check('ledger_entry_direction_chk', sql`${table.direction} IN ('credit', 'debit', 'memo')`),
  check(
    'ledger_entry_kind_direction_chk',
    sql`(${table.entryKind} = 'deposit_pending' AND ${table.direction} = 'memo') OR (${table.entryKind} = 'deposit_succeeded' AND ${table.direction} = 'credit') OR (${table.entryKind} = 'deposit_failed' AND ${table.direction} = 'memo') OR (${table.entryKind} = 'refund_pending' AND ${table.direction} = 'memo') OR (${table.entryKind} = 'refund_succeeded' AND ${table.direction} = 'debit')`,
  ),
]);

export const auditEvent = pgTable('audit_event', {
  id: text('id').primaryKey(),
  proposalId: text('proposalId').notNull().references(() => proposal.id),
  versionId: text('versionId').references(() => proposalVersion.id),
  actorId: text('actorId').references(() => user.id),
  actorParticipantId: text('actorParticipantId').references(() => transactionParticipant.id),
  action: text('action').notNull(),
  environment: text('environment').notNull().default('sandbox'),
  isSimulated: boolean('isSimulated').notNull().default(true),
  details: text('details'),
  statusTransition: jsonb('statusTransition'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('audit_event_proposal_idx').on(table.proposalId, table.createdAt, table.id),
  index('audit_event_actor_idx').on(table.actorId),
  check('audit_event_environment_chk', sql`${table.environment} IN ('sandbox', 'pilot')`),
  check('audit_event_simulated_chk', sql`(${table.environment} = 'sandbox' AND ${table.isSimulated} = true) OR (${table.environment} = 'pilot' AND ${table.isSimulated} = false)`),
  check('audit_event_action_chk', sql`char_length(btrim(${table.action})) > 0`),
  check('audit_event_actor_chk', sql`${table.actorId} IS NOT NULL OR ${table.actorParticipantId} IS NOT NULL`),
]);

export const purchaseRecord = pgTable('purchase_record', {
  id: text('id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
  proposalId: text('proposalId').notNull().references(() => proposal.id),
  versionId: text('versionId').notNull().references(() => proposalVersion.id),
  mode: text('mode').notNull(),
  buyerId: text('buyerId').notNull().references(() => user.id),
  idempotencyKey: text('idempotencyKey').notNull().unique(),
  requestHash: text('requestHash').notNull(),
  approvedTotalCents: integer('approvedTotalCents').notNull(),
  finalTotalCents: integer('finalTotalCents').notNull(),
  currency: text('currency').notNull().default('USD'),
  merchantUrl: text('merchantUrl').notNull(),
  receiptReference: text('receiptReference').notNull(),
  merchant: text('merchant'),
  purchasedOn: date('purchasedOn'),
  isSimulated: boolean('isSimulated').notNull(),
  verifiedFunds: boolean('verifiedFunds').notNull(),
  note: text('note'),
  recordedBy: text('recordedBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('purchase_record_proposal_version_idx').on(table.proposalId, table.versionId),
  index('purchase_record_buyer_idx').on(table.buyerId),
  check('purchase_record_mode_chk', sql`${table.mode} IN ('sandbox', 'pilot')`),
  check('purchase_record_currency_chk', sql`${table.currency} = 'USD'`),
  check('purchase_record_approved_chk', sql`${table.approvedTotalCents} >= 0`),
  check('purchase_record_final_chk', sql`${table.finalTotalCents} >= 0`),
  check('purchase_record_exact_price_chk', sql`${table.finalTotalCents} = ${table.approvedTotalCents}`),
  check('purchase_record_mode_flags_chk', sql`(${table.mode} = 'sandbox' AND ${table.isSimulated} = true AND ${table.verifiedFunds} = true) OR (${table.mode} = 'pilot' AND ${table.isSimulated} = false AND ${table.verifiedFunds} = false)`),
  check('purchase_record_merchant_chk', sql`${table.merchant} IS NULL OR char_length(btrim(${table.merchant})) BETWEEN 1 AND 200`),
  check('purchase_record_receipt_chk', sql`char_length(btrim(${table.receiptReference})) > 0`),
]);

export const purchaseActivity = pgTable('purchase_activity', {
  seq: bigint('seq', { mode: 'bigint' }).generatedAlwaysAsIdentity().primaryKey(),
  proposalId: text('proposalId').notNull().references(() => proposal.id),
  versionId: text('versionId').notNull().references(() => proposalVersion.id),
  actorId: text('actorId').notNull(),
  actorRole: text('actorRole').notNull(),
  action: text('action').notNull(),
  mode: text('mode'),
  payerParticipantId: text('payerParticipantId').references(() => transactionParticipant.id),
  previousStatus: text('previousStatus'),
  nextStatus: text('nextStatus'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => [
  index('purchase_activity_proposal_seq_idx').on(table.proposalId, table.seq),
  check('purchase_activity_mode_chk', sql`${table.mode} IS NULL OR ${table.mode} IN ('sandbox', 'pilot')`),
  check('purchase_activity_role_chk', sql`${table.actorRole} IN ('organizer', 'buyer', 'participant', 'guest', 'system')`),
]);

export const purchaseAttachment = pgTable('purchase_attachment', {
  purchaseRecordId: text('purchaseRecordId').primaryKey().references(() => purchaseRecord.id),
  image: bytea('image').notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
}, table => [
  check('purchase_attachment_size_chk', sql`octet_length(${table.image}) BETWEEN 1 AND 1048576`),
  index('purchase_attachment_expiry_idx').on(table.expiresAt),
]);

export const settlement = pgTable('settlement', {
  id: text('id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
  proposalId: text('proposalId').notNull().references(() => proposal.id),
  versionId: text('versionId').notNull().references(() => proposalVersion.id),
  purchaseRecordId: text('purchaseRecordId').notNull().references(() => purchaseRecord.id),
  mode: text('mode').notNull(),
  recipientId: text('recipientId').notNull().references(() => user.id),
  payerId: text('payerId').references(() => user.id),
  payerParticipantId: text('payerParticipantId').references(() => transactionParticipant.id),
  idempotencyKey: text('idempotencyKey').notNull().unique(),
  requestHash: text('requestHash').notNull(),
  amountCents: integer('amountCents').notNull(),
  currency: text('currency').notNull().default('USD'),
  status: text('status').notNull(),
  isSimulated: boolean('isSimulated').notNull(),
  verified: boolean('verified').notNull(),
  reference: text('reference'),
  createdBy: text('createdBy').references(() => user.id),
  createdByParticipantId: text('createdByParticipantId').references(() => transactionParticipant.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('settlement_sandbox_once_idx').on(table.proposalId, table.versionId).where(sql`${table.mode} = 'sandbox'`),
  index('settlement_proposal_version_idx').on(table.proposalId, table.versionId, table.seq),
  check('settlement_mode_chk', sql`${table.mode} IN ('sandbox', 'pilot')`),
  check('settlement_currency_chk', sql`${table.currency} = 'USD'`),
  check('settlement_amount_chk', sql`${table.amountCents} > 0 OR (${table.mode} = 'sandbox' AND ${table.amountCents} = 0)`),
  check('settlement_mode_flags_chk', sql`(${table.mode} = 'sandbox' AND ${table.status} = 'settled' AND ${table.isSimulated} = true AND ${table.verified} = true) OR (${table.mode} = 'pilot' AND ${table.status} = 'self_reported_unverified' AND ${table.isSimulated} = false AND ${table.verified} = false)`),
  check('settlement_creator_chk', sql`${table.createdBy} IS NOT NULL OR ${table.createdByParticipantId} IS NOT NULL`),
]);

export const settlementEvent = pgTable('settlement_event', {
  id: text('id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
  subjectType: text('subjectType').notNull().default('proposal'),
  subjectId: text('subjectId').notNull(),
  proposalId: text('proposalId').references(() => proposal.id),
  versionId: text('versionId').references(() => proposalVersion.id),
  receiptVersion: integer('receiptVersion'),
  settlementId: text('settlementId').references(() => settlement.id),
  recipientSnapshotId: text('recipientSnapshotId').references(() => paymentRecipientSnapshot.id),
  payerParticipantId: text('payerParticipantId').notNull().references(() => transactionParticipant.id),
  recipientUserId: text('recipientUserId').notNull().references(() => user.id),
  eventType: text('eventType').notNull(),
  attribution: text('attribution').notNull(),
  direction: text('direction').notNull(),
  amountCents: integer('amountCents').notNull(),
  currency: text('currency').notNull().default('USD'),
  mode: text('mode').notNull().default('pilot'),
  isSimulated: boolean('isSimulated').notNull().default(false),
  bankVerified: boolean('bankVerified').notNull().default(false),
  method: text('method'),
  reference: text('reference'),
  note: text('note'),
  occurredAt: timestamp('occurredAt', { withTimezone: true }),
  actorUserId: text('actorUserId').references(() => user.id),
  actorParticipantId: text('actorParticipantId').references(() => transactionParticipant.id),
  idempotencyKey: text('idempotencyKey').notNull().unique(),
  requestHash: text('requestHash').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  foreignKey({
    name: 'settlement_event_receipt_split_fk',
    columns: [table.subjectId, table.receiptVersion],
    foreignColumns: [receiptSplit.expenseId, receiptSplit.version],
  }),
  index('settlement_event_proposal_version_idx').on(table.proposalId, table.versionId, table.seq),
  index('settlement_event_subject_idx').on(table.subjectType, table.subjectId, table.seq),
  index('settlement_event_payer_idx').on(table.payerParticipantId, table.seq),
  index('settlement_event_settlement_idx').on(table.settlementId),
  check('settlement_event_subject_type_chk', sql`${table.subjectType} IN ('proposal', 'receipt')`),
  check(
    'settlement_event_subject_proposal_chk',
    sql`(${table.subjectType} = 'proposal' AND ${table.receiptVersion} IS NULL AND ${table.proposalId} IS NOT NULL AND ${table.versionId} IS NOT NULL AND ${table.proposalId} = ${table.subjectId}) OR (${table.subjectType} = 'receipt' AND ${table.proposalId} IS NULL AND ${table.versionId} IS NULL AND ${table.receiptVersion} IS NOT NULL)`,
  ),
  check('settlement_event_mode_chk', sql`${table.mode} = 'pilot' AND ${table.isSimulated} = false AND ${table.bankVerified} = false`),
  check('settlement_event_currency_chk', sql`${table.currency} = 'USD'`),
  check(
    'settlement_event_type_chk',
    sql`${table.eventType} IN ('reported', 'confirmed', 'disputed', 'recipient_recorded', 'corrected', 'refund_requested', 'refunded')`,
  ),
  check(
    'settlement_event_attribution_chk',
    sql`${table.attribution} IN ('participant_reported', 'recipient_recorded', 'recipient_confirmed', 'recipient_disputed', 'recipient_correction', 'participant_refund_requested', 'recipient_refund_requested', 'recipient_refunded')`,
  ),
  check(
    'settlement_event_direction_chk',
    sql`(${table.eventType} = 'reported' AND ${table.direction} = 'memo') OR (${table.eventType} IN ('confirmed', 'recipient_recorded') AND ${table.direction} = 'credit') OR (${table.eventType} = 'corrected' AND ${table.direction} IN ('credit', 'debit')) OR (${table.eventType} = 'refunded' AND ${table.direction} = 'debit') OR (${table.eventType} IN ('disputed', 'refund_requested') AND ${table.direction} = 'memo')`,
  ),
  check(
    'settlement_event_amount_chk',
    sql`(${table.eventType} IN ('reported', 'confirmed', 'recipient_recorded', 'corrected', 'refund_requested', 'refunded') AND ${table.amountCents} > 0) OR (${table.eventType} = 'disputed' AND ${table.amountCents} >= 0)`,
  ),
  check(
    'settlement_event_method_chk',
    sql`${table.method} IS NULL OR ${table.method} IN ('venmo', 'paypal', 'cashapp', 'zelle', 'paypal_pool', 'cash', 'other')`,
  ),
  check('settlement_event_reference_chk', sql`${table.reference} IS NULL OR char_length(${table.reference}) <= 200`),
  check('settlement_event_note_chk', sql`${table.note} IS NULL OR char_length(${table.note}) <= 500`),
  check(
    'settlement_event_actor_chk',
    sql`${table.actorUserId} IS NOT NULL OR ${table.actorParticipantId} IS NOT NULL`,
  ),
  check(
    'settlement_event_recipient_actor_chk',
    sql`${table.eventType} IN ('reported', 'refund_requested') OR (${table.actorUserId} IS NOT NULL AND ${table.actorUserId} = ${table.recipientUserId})`,
  ),
  check(
    'settlement_event_type_attribution_chk',
    sql`(${table.eventType} = 'reported' AND ${table.attribution} = 'participant_reported') OR (${table.eventType} = 'confirmed' AND ${table.attribution} = 'recipient_confirmed') OR (${table.eventType} = 'disputed' AND ${table.attribution} = 'recipient_disputed') OR (${table.eventType} = 'recipient_recorded' AND ${table.attribution} = 'recipient_recorded') OR (${table.eventType} = 'corrected' AND ${table.attribution} = 'recipient_correction') OR (${table.eventType} = 'refund_requested' AND ${table.attribution} IN ('participant_refund_requested', 'recipient_refund_requested')) OR (${table.eventType} = 'refunded' AND ${table.attribution} = 'recipient_refunded')`,
  ),
]);

export const analyticsEvent = pgTable('analytics_event', {
  id: text('id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
  eventKey: text('eventKey').notNull().unique(),
  eventName: text('eventName').notNull(),
  mode: text('mode').notNull().default('none'),
  isSimulated: boolean('isSimulated').notNull().default(false),
  groupId: text('groupId').references(() => group.id, { onDelete: 'set null' }),
  proposalId: text('proposalId').references(() => proposal.id, { onDelete: 'set null' }),
  versionId: text('versionId').references(() => proposalVersion.id, { onDelete: 'set null' }),
  receiptId: text('receiptId').references(() => receiptExpense.id, { onDelete: 'set null' }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('analytics_event_name_mode_idx').on(table.eventName, table.mode, table.createdAt),
  check('analytics_event_name_chk', sql`${table.eventName} IN ('group_activated', 'proposal_created', 'proposal_approved', 'checkout_opened', 'purchase_reported', 'sandbox_settled', 'receipt_created', 'receipt_claims_completed', 'receipt_split_confirmed', 'receipt_reimbursement_reported')`),
  check('analytics_event_mode_chk', sql`${table.mode} IN ('none', 'sandbox', 'pilot')`),
  check('analytics_event_sim_chk', sql`(${table.mode} = 'sandbox' AND ${table.isSimulated} = true) OR (${table.mode} <> 'sandbox' AND ${table.isSimulated} = false)`),
]);

export const affiliateLinkEvent = pgTable('affiliate_link_event', {
  id: text('id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
  eventKind: text('eventKind').notNull(),
  offerId: text('offerId').references(() => productOffer.id, { onDelete: 'set null' }),
  proposalId: text('proposalId').references(() => proposal.id, { onDelete: 'set null' }),
  merchant: text('merchant').notNull(),
  programId: text('programId'),
  isAffiliate: boolean('isAffiliate').notNull().default(false),
  destinationUrl: text('destinationUrl').notNull(),
  commissionCents: integer('commissionCents'),
  currency: text('currency').notNull().default('USD'),
  idempotencyKey: text('idempotencyKey').notNull().unique(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('affiliate_link_event_kind_idx').on(table.eventKind, table.createdAt),
  check('affiliate_event_kind_chk', sql`${table.eventKind} IN ('click', 'confirmed_commission')`),
  check('affiliate_event_currency_chk', sql`${table.currency} = 'USD'`),
  check('affiliate_event_commission_chk', sql`(${table.eventKind} = 'click' AND ${table.commissionCents} IS NULL) OR (${table.eventKind} = 'confirmed_commission' AND ${table.commissionCents} IS NOT NULL AND ${table.commissionCents} >= 0 AND ${table.isAffiliate} = true)`),
]);

export const userPayoutMethod = pgTable('user_payout_method', {
  id: text('id').primaryKey(),
  userId: text('userId').notNull().references(() => user.id),
  method: text('method').notNull(),
  handle: text('handle').notNull(),
  label: text('label'),
  isDefault: boolean('isDefault').notNull().default(false),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deletedAt', { withTimezone: true }),
}, table => [
  index('user_payout_method_user_idx').on(table.userId),
  uniqueIndex('user_payout_method_active_default_idx').on(table.userId).where(sql`${table.deletedAt} IS NULL AND ${table.isDefault} = true`),
  check('user_payout_method_method_chk', sql`${table.method} IN ('venmo', 'paypal', 'cashapp', 'zelle', 'paypal_pool')`),
  check('user_payout_method_handle_chk', sql`char_length(btrim(${table.handle})) > 0 AND char_length(${table.handle}) <= 254`),
  check('user_payout_method_label_chk', sql`${table.label} IS NULL OR char_length(${table.label}) <= 80`),
]);

export const paymentRecipientSnapshot = pgTable('payment_recipient_snapshot', {
  id: text('id').primaryKey(),
  subjectType: text('subjectType').notNull(),
  subjectId: text('subjectId').notNull(),
  versionId: text('versionId').references(() => proposalVersion.id),
  recipientUserId: text('recipientUserId').notNull().references(() => user.id),
  recipientDisplayName: text('recipientDisplayName').notNull(),
  methodsJson: text('methodsJson').notNull(),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('payment_recipient_snapshot_subject_version_idx').on(table.subjectType, table.subjectId, table.versionId).where(sql`${table.versionId} IS NOT NULL`),
  index('payment_recipient_snapshot_subject_idx').on(table.subjectType, table.subjectId),
  index('payment_recipient_snapshot_recipient_idx').on(table.recipientUserId),
  check('payment_recipient_snapshot_subject_type_chk', sql`${table.subjectType} IN ('proposal', 'receipt')`),
  check('payment_recipient_snapshot_name_chk', sql`char_length(btrim(${table.recipientDisplayName})) > 0`),
  check('payment_recipient_snapshot_methods_chk', sql`char_length(btrim(${table.methodsJson})) > 0`),
]);

export const inAppNotification = pgTable('in_app_notification', {
  id: text('id').primaryKey(),
  userId: text('userId').notNull().references(() => user.id, { onDelete: 'cascade' }),
  proposalId: text('proposalId').references(() => proposal.id, { onDelete: 'cascade' }),
  versionId: text('versionId').references(() => proposalVersion.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  dedupeKey: text('dedupeKey').notNull().unique(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  readAt: timestamp('readAt', { withTimezone: true }),
}, table => [
  index('in_app_notification_user_created_idx').on(table.userId, table.createdAt, table.id),
  index('in_app_notification_proposal_idx').on(table.proposalId),
  check(
    'in_app_notification_type_chk',
    sql`${table.type} IN ('payment_reported', 'payment_confirmed', 'payment_disputed', 'unreviewed_report_reminder', 'refund_requested', 'refunded', 'proposal_join_requested', 'proposal_join_accepted', 'proposal_join_rejected', 'proposal_join_stale', 'proposal_cancelled')`,
  ),
  check('in_app_notification_title_chk', sql`char_length(btrim(${table.title})) > 0 AND char_length(${table.title}) <= 200`),
  check('in_app_notification_body_chk', sql`char_length(btrim(${table.body})) > 0 AND char_length(${table.body}) <= 1000`),
]);

export const purchaseEarlyAck = pgTable('purchase_early_ack', {
  id: text('id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
  proposalId: text('proposalId').notNull().references(() => proposal.id),
  versionId: text('versionId').notNull().references(() => proposalVersion.id),
  buyerUserId: text('buyerUserId').notNull().references(() => user.id),
  outstandingCents: integer('outstandingCents').notNull(),
  unpaidCount: integer('unpaidCount').notNull(),
  disputedCount: integer('disputedCount').notNull(),
  partialCount: integer('partialCount').notNull(),
  reportedUnconfirmedCount: integer('reportedUnconfirmedCount').notNull(),
  reason: text('reason'),
  acknowledgedAt: timestamp('acknowledgedAt', { withTimezone: true }).notNull().defaultNow(),
  idempotencyKey: text('idempotencyKey').notNull().unique(),
  requestHash: text('requestHash').notNull(),
}, table => [
  index('purchase_early_ack_proposal_version_idx').on(table.proposalId, table.versionId, table.seq),
  check('purchase_early_ack_outstanding_chk', sql`${table.outstandingCents} >= 0`),
  check('purchase_early_ack_unpaid_chk', sql`${table.unpaidCount} >= 0`),
  check('purchase_early_ack_disputed_chk', sql`${table.disputedCount} >= 0`),
  check('purchase_early_ack_partial_chk', sql`${table.partialCount} >= 0`),
  check('purchase_early_ack_reported_chk', sql`${table.reportedUnconfirmedCount} >= 0`),
  check('purchase_early_ack_reason_chk', sql`${table.reason} IS NULL OR char_length(${table.reason}) <= 300`),
]);

export const recurringTemplate = pgTable('recurring_template', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id, { onDelete: 'cascade' }),
  createdBy: text('createdBy').notNull().references(() => user.id),
  currentVersion: integer('currentVersion').notNull().default(1),
  state: text('state').notNull().default('pending'),
  firstActivatedAt: timestamp('firstActivatedAt', { withTimezone: true }),
  lastActivatedAt: timestamp('lastActivatedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('recurring_template_group_idx').on(table.groupId),
  check('recurring_template_current_version_chk', sql`${table.currentVersion} > 0`),
  check('recurring_template_state_chk', sql`${table.state} IN ('pending', 'active', 'paused', 'ended')`),
  check('recurring_template_activation_chk', sql`${table.state} <> 'active' OR ${table.firstActivatedAt} IS NOT NULL`),
]);

export const recurringRevision = pgTable('recurring_revision', {
  templateId: text('templateId').notNull().references(() => recurringTemplate.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  payerId: text('payerId').notNull().references(() => user.id),
  currency: text('currency').notNull().default('USD'),
  terms: jsonb('terms').notNull(),
  enrollment: jsonb('enrollment').notNull(),
  payoutSnapshot: jsonb('payoutSnapshot'),
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.templateId, table.version] }),
  check('recurring_revision_version_chk', sql`${table.version} > 0`),
  check('recurring_revision_currency_chk', sql`${table.currency} = 'USD'`),
  check('recurring_revision_terms_chk', sql`jsonb_typeof(${table.terms}) = 'object'`),
  check('recurring_revision_enrollment_chk', sql`jsonb_typeof(${table.enrollment}) = 'object'`),
  check('recurring_revision_payout_chk', sql`${table.payoutSnapshot} IS NULL OR jsonb_typeof(${table.payoutSnapshot}) = 'object'`),
]);

export const recurringConsent = pgTable('recurring_consent', {
  seq: bigint('seq', { mode: 'bigint' }).generatedAlwaysAsIdentity().primaryKey(),
  templateId: text('templateId').notNull(),
  version: integer('version').notNull(),
  participantKey: text('participantKey').notNull(),
  action: text('action').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => [
  foreignKey({
    name: 'recurring_consent_revision_fk',
    columns: [table.templateId, table.version],
    foreignColumns: [recurringRevision.templateId, recurringRevision.version],
  }).onDelete('cascade'),
  index('recurring_consent_lookup_idx').on(table.templateId, table.version, table.participantKey, table.seq),
  check('recurring_consent_action_chk', sql`${table.action} IN ('accept', 'decline', 'withdraw')`),
]);

export const recurringInstance = pgTable('recurring_instance', {
  id: text('id').primaryKey(),
  templateId: text('templateId').notNull().references(() => recurringTemplate.id, { onDelete: 'restrict' }),
  templateVersion: integer('templateVersion').notNull(),
  billingPeriod: text('billingPeriod').notNull(),
  scheduledDate: date('scheduledDate').notNull(),
  status: text('status').notNull(),
  expenseId: text('expenseId').references(() => receiptExpense.id, { onDelete: 'restrict' }),
  recordedTotalCents: integer('recordedTotalCents'),
  billReference: text('billReference'),
  alreadyPaid: boolean('alreadyPaid').notNull().default(false),
  payoutSnapshot: jsonb('payoutSnapshot'),
  createdBy: text('createdBy').references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => [
  uniqueIndex('recurring_instance_template_period_uidx').on(table.templateId, table.billingPeriod),
  uniqueIndex('recurring_instance_expense_uidx').on(table.expenseId).where(sql`${table.expenseId} IS NOT NULL`),
  foreignKey({
    name: 'recurring_instance_revision_fk',
    columns: [table.templateId, table.templateVersion],
    foreignColumns: [recurringRevision.templateId, recurringRevision.version],
  }).onDelete('restrict'),
  check('recurring_instance_period_chk', sql`${table.billingPeriod} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  check('recurring_instance_status_chk', sql`${table.status} IN ('NEEDS_AMOUNT', 'NEEDS_APPROVAL', 'LOCKED', 'DECLINED', 'MISSED_REVIEW', 'SKIPPED')`),
  check('recurring_instance_amount_chk', sql`${table.recordedTotalCents} IS NULL OR ${table.recordedTotalCents} > 0`),
  check('recurring_instance_recorded_total_chk', sql`${table.recordedTotalCents} IS NOT NULL OR ${table.status} IN ('NEEDS_AMOUNT', 'MISSED_REVIEW', 'SKIPPED')`),
  check('recurring_instance_expense_chk', sql`(${table.expenseId} IS NULL AND ${table.status} <> 'LOCKED') OR (${table.expenseId} IS NOT NULL AND ${table.status} = 'LOCKED')`),
  check('recurring_instance_bill_ref_chk', sql`${table.billReference} IS NULL OR char_length(${table.billReference}) <= 300`),
  check('recurring_instance_payout_chk', sql`${table.payoutSnapshot} IS NULL OR jsonb_typeof(${table.payoutSnapshot}) = 'object'`),
]);

export const recurringInstanceApproval = pgTable('recurring_instance_approval', {
  instanceId: text('instanceId').notNull().references(() => recurringInstance.id, { onDelete: 'cascade' }),
  participantKey: text('participantKey').notNull(),
  decision: text('decision').notNull(),
  decidedAt: timestamp('decidedAt', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => [
  primaryKey({ columns: [table.instanceId, table.participantKey] }),
  check('recurring_instance_approval_decision_chk', sql`${table.decision} IN ('approve', 'decline')`),
]);

export const recurringInstanceAttachment = pgTable('recurring_instance_attachment', {
  instanceId: text('instanceId').primaryKey().references(() => recurringInstance.id, { onDelete: 'cascade' }),
  image: bytea('image').notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
}, table => [
  check('recurring_instance_attachment_size_chk', sql`octet_length(${table.image}) BETWEEN 1 AND 1048576`),
  index('recurring_instance_attachment_expiry_idx').on(table.expiresAt),
]);

export const notificationPreference = pgTable('notification_preference', {
  userId: text('userId').primaryKey().references(() => user.id, { onDelete: 'cascade' }),
  paymentActivityEnabled: boolean('paymentActivityEnabled').notNull().default(true),
  reminderEnabled: boolean('reminderEnabled').notNull().default(true),
  reminderAfterHours: integer('reminderAfterHours').notNull().default(24),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('notification_preference_hours_chk', sql`${table.reminderAfterHours} >= 1 AND ${table.reminderAfterHours} <= 168`),
]);

export const passwordResetTokens = pgTable('password_reset_tokens', {
  id: text('id').primaryKey(),
  userId: text('userId').notNull().references(() => user.id, { onDelete: 'cascade' }),
  tokenHash: text('tokenHash').notNull().unique(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  usedAt: timestamp('usedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('password_reset_tokens_userId_idx').on(table.userId),
]);
