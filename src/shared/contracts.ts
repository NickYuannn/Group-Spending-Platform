import { z } from 'zod';
export const healthResponseSchema = z.object({ status: z.literal('ok') });
export type HealthResponse = z.infer<typeof healthResponseSchema>;
export const createGroupSchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();
export const acceptInviteSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export const idParamsSchema = z.object({ id: z.uuid() });
export const inviteParamsSchema = idParamsSchema.extend({ inviteId: z.uuid() });
const cents = z.number().int().min(0).max(2147483647);
const productUrl = z.url().max(2048).refine(value => ['http:', 'https:'].includes(new URL(value).protocol), 'Expected an HTTP(S) link');
export const proposalDraftSchema = z.object({
  item: z.string().trim().min(1).max(200),
  budgetCents: cents,
  requirements: z.string().trim().max(4000),
  productUrl: productUrl.nullable(),
  totalCents: cents.nullable(),
  participantIds: z.array(z.string().min(1).max(128)).min(1).max(100).refine(ids => new Set(ids).size === ids.length, 'Participants must be unique'),
}).strict();
export const editProposalSchema = proposalDraftSchema.extend({ expectedVersion: z.number().int().min(1).max(2147483646) }).strict();
export const submitProposalSchema = z.object({ expectedVersion: z.number().int().min(1).max(2147483646) }).strict();
