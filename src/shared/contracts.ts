import { z } from 'zod';
export const healthResponseSchema = z.object({ status: z.literal('ok') });
export type HealthResponse = z.infer<typeof healthResponseSchema>;
export const createGroupSchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();
export const acceptInviteSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export const idParamsSchema = z.object({ id: z.uuid() });
export const inviteParamsSchema = idParamsSchema.extend({ inviteId: z.uuid() });
