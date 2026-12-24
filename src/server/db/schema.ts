import { type AnyPgColumn, bigint, boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const user = pgTable('user', {
  id: text('id').primaryKey(), name: text('name').notNull(),
  email: text('email').notNull().unique(), emailVerified: boolean('emailVerified').notNull().default(false),
  image: text('image'), createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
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
});
export const membership = pgTable('membership', {
  groupId: text('groupId').notNull().references(() => group.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('membership_group_user_idx').on(table.groupId, table.userId), index('membership_user_idx').on(table.userId)]);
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

export const proposal = pgTable('proposal', {
  id: text('id').primaryKey(),
  groupId: text('groupId').notNull().references(() => group.id),
  createdBy: text('createdBy').notNull().references(() => user.id),
  status: text('status').notNull().default('DRAFT'),
  currentVersion: integer('currentVersion').notNull(),
  fundingVersionId: text('fundingVersionId').references((): AnyPgColumn => proposalVersion.id),
  fundingStartedAt: timestamp('fundingStartedAt', { withTimezone: true }),
  fundingExpiresAt: timestamp('fundingExpiresAt', { withTimezone: true }),
  cancelledAt: timestamp('cancelledAt', { withTimezone: true }),
  expiredAt: timestamp('expiredAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('proposal_group_idx').on(table.groupId)]);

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
  createdBy: text('createdBy').notNull().references(() => user.id),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('proposal_version_number_idx').on(table.proposalId, table.version)]);

export const proposalParticipant = pgTable('proposal_participant', {
  versionId: text('versionId').notNull().references(() => proposalVersion.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull().references(() => user.id),
  amountCents: integer('amountCents'),
}, table => [uniqueIndex('proposal_participant_idx').on(table.versionId, table.userId)]);

export const proposalDecision = pgTable('proposal_decision', {
  versionId: text('versionId').notNull().references(() => proposalVersion.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull().references(() => user.id),
  type: text('type').notNull(),
  amountCents: integer('amountCents'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('proposal_decision_version_user_idx').on(table.versionId, table.userId)]);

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
  actorId: text('actorId').notNull().references(() => user.id),
  action: text('action').notNull(),
  environment: text('environment').notNull().default('sandbox'),
  isSimulated: boolean('isSimulated').notNull().default(true),
  details: text('details'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('audit_event_proposal_idx').on(table.proposalId, table.createdAt, table.id),
  index('audit_event_actor_idx').on(table.actorId),
  check('audit_event_environment_chk', sql`${table.environment} = 'sandbox'`),
  check('audit_event_simulated_chk', sql`${table.isSimulated} = true`),
  check('audit_event_action_chk', sql`char_length(btrim(${table.action})) > 0`),
]);
