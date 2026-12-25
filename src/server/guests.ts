import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { idParamsSchema } from '../shared/contracts.js';
import {
  GUEST_INVITE_TTL_HOURS,
  GUEST_SESSION_COOKIE_NAME,
  GUEST_SESSION_TTL_HOURS,
  buildClearedGuestSessionCookie,
  buildGuestSessionCookie,
  createGuestParticipantSchema,
  createRecoveryInviteSchema,
  guestInviteParamsSchema,
  guestParticipantParamsSchema,
  guestRedeemSchema,
  guestTransactionParamsSchema,
  parseCookieHeader,
  type InvitationPurpose,
  type SubjectType,
} from '../shared/guest.js';
import type { Auth } from './auth.js';

export interface GuestSessionContext {
  sessionId: string;
  participantId: string;
  subjectType: SubjectType;
  subjectId: string;
  displayName: string;
  expiresAt: string;
}

export function generateGuestToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashGuestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function tokenHashesEqual(expectedHex: string, candidateHex: string): boolean {
  const a = Buffer.from(expectedHex, 'utf8');
  const b = Buffer.from(candidateHex, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Ensures a stable registered `transaction_participant` row exists for the
 * given `(subjectType, subjectId, userId)` tuple and returns its ID.
 */
export async function ensureRegisteredParticipant(
  client: PoolClient,
  subjectType: SubjectType,
  subjectId: string,
  userId: string,
  createdBy: string,
): Promise<string> {
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM "transaction_participant"
     WHERE "subjectType" = $1 AND "subjectId" = $2 AND "userId" = $3`,
    [subjectType, subjectId, userId],
  );
  if (existing.rowCount === 1) return existing.rows[0].id;

  const userRow = await client.query<{ name: string }>(
    'SELECT name FROM "user" WHERE id = $1',
    [userId],
  );
  const rawName = userRow.rows[0]?.name?.trim() ?? '';
  const displayName = rawName.length > 0 ? rawName.slice(0, 80) : 'Participant';
  const id = randomUUID();
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO "transaction_participant" (id, "subjectType", "subjectId", kind, "userId", "displayName", status, "createdBy")
     VALUES ($1, $2, $3, 'registered', $4, $5, 'active', $6)
     ON CONFLICT ("subjectType", "subjectId", "userId") WHERE "userId" IS NOT NULL
     DO UPDATE SET "updatedAt" = "transaction_participant"."updatedAt"
     RETURNING id`,
    [id, subjectType, subjectId, userId, displayName, createdBy],
  );
  return inserted.rows[0].id;
}

export async function ensureRegisteredParticipants(
  client: PoolClient,
  subjectType: SubjectType,
  subjectId: string,
  userIds: readonly string[],
  createdBy: string,
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(userIds)];
  const map = new Map<string, string>();
  for (const userId of uniqueIds) {
    map.set(userId, await ensureRegisteredParticipant(client, subjectType, subjectId, userId, createdBy));
  }
  return map;
}

export async function createGuestParticipantSlot(
  client: PoolClient,
  input: {
    subjectType: SubjectType;
    subjectId: string;
    displayName: string;
    createdBy: string;
    ttlHours?: number;
  },
): Promise<{
  participant: { id: string; subjectType: SubjectType; subjectId: string; kind: 'guest'; displayName: string; status: 'invited' };
  invitation: { id: string; purpose: 'initial'; expiresAt: string; token: string };
}> {
  const participantId = randomUUID();
  await client.query(
    `INSERT INTO "transaction_participant" (id, "subjectType", "subjectId", kind, "userId", "displayName", status, "createdBy")
     VALUES ($1, $2, $3, 'guest', NULL, $4, 'invited', $5)`,
    [participantId, input.subjectType, input.subjectId, input.displayName, input.createdBy],
  );
  const invitation = await issueGuestInvitation(client, {
    participantId,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    createdBy: input.createdBy,
    purpose: 'initial',
    ttlHours: input.ttlHours ?? GUEST_INVITE_TTL_HOURS,
  });
  return {
    participant: {
      id: participantId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      kind: 'guest',
      displayName: input.displayName,
      status: 'invited',
    },
    invitation: { ...invitation, purpose: 'initial' },
  };
}

export async function issueGuestInvitation(
  client: PoolClient,
  input: {
    participantId: string;
    subjectType: SubjectType;
    subjectId: string;
    createdBy: string;
    purpose: InvitationPurpose;
    ttlHours?: number;
  },
): Promise<{ id: string; purpose: InvitationPurpose; expiresAt: string; token: string }> {
  const token = generateGuestToken();
  const tokenHash = hashGuestToken(token);
  const ttlHours = input.ttlHours ?? GUEST_INVITE_TTL_HOURS;
  const id = randomUUID();
  const res = await client.query<{ id: string; expiresAt: Date | string }>(
    `INSERT INTO "guest_invitation" (id, "participantId", "subjectType", "subjectId", "tokenHash", purpose, "createdBy", "expiresAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + ($8::integer * INTERVAL '1 hour'))
     RETURNING id, "expiresAt"`,
    [id, input.participantId, input.subjectType, input.subjectId, tokenHash, input.purpose, input.createdBy, ttlHours],
  );
  const rawExpires = res.rows[0].expiresAt;
  return {
    id: res.rows[0].id,
    purpose: input.purpose,
    expiresAt: rawExpires instanceof Date ? rawExpires.toISOString() : new Date(rawExpires).toISOString(),
    token,
  };
}

export async function revokeActiveGuestSessions(
  client: PoolClient,
  participantId: string,
  reason: string,
): Promise<number> {
  const res = await client.query(
    `UPDATE "guest_session"
     SET "revokedAt" = clock_timestamp(), "revokedReason" = $2
     WHERE "participantId" = $1 AND "revokedAt" IS NULL`,
    [participantId, reason],
  );
  return res.rowCount ?? 0;
}

export async function revokeUnredeemedGuestInvitations(
  client: PoolClient,
  participantId: string,
  revokedBy: string,
): Promise<number> {
  const res = await client.query(
    `UPDATE "guest_invitation"
     SET "revokedAt" = clock_timestamp(), "revokedBy" = $2
     WHERE "participantId" = $1 AND "redeemedAt" IS NULL AND "revokedAt" IS NULL`,
    [participantId, revokedBy],
  );
  return res.rowCount ?? 0;
}

export async function getAuthenticatedGuest(
  pool: Pool,
  request: FastifyRequest,
  options?: { touch?: boolean },
): Promise<GuestSessionContext | null> {
  const cookies = parseCookieHeader(request.headers.cookie);
  const rawToken = cookies.get(GUEST_SESSION_COOKIE_NAME);
  if (!rawToken || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) return null;
  const candidateHash = hashGuestToken(rawToken);
  const res = await pool.query<{
    id: string;
    tokenHash: string;
    participantId: string;
    subjectType: SubjectType;
    subjectId: string;
    displayName: string;
    status: string;
    expiresAt: Date | string;
  }>(
    `SELECT s.id, s."tokenHash", s."participantId", s."subjectType", s."subjectId",
            p."displayName", p.status, s."expiresAt"
     FROM "guest_session" s
     JOIN "transaction_participant" p ON p.id = s."participantId"
     WHERE s."tokenHash" = $1
       AND s."revokedAt" IS NULL
       AND s."expiresAt" > clock_timestamp()
       AND p.kind = 'guest'
       AND p.status IN ('invited', 'active')`,
    [candidateHash],
  );
  if (res.rowCount !== 1) return null;
  const row = res.rows[0];
  if (!tokenHashesEqual(row.tokenHash, candidateHash)) return null;
  if (options?.touch) {
    await pool.query('UPDATE "guest_session" SET "lastSeenAt" = clock_timestamp() WHERE id = $1 AND "revokedAt" IS NULL', [row.id]);
  }
  return {
    sessionId: row.id,
    participantId: row.participantId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    displayName: row.displayName,
    expiresAt: row.expiresAt instanceof Date ? row.expiresAt.toISOString() : new Date(row.expiresAt).toISOString(),
  };
}

function buildGuestInviteLink(baseURL: string, token: string): string {
  const url = new URL('/', baseURL);
  url.hash = `guest=${token}`;
  return url.toString();
}

export function registerGuests(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const secureCookie = new URL(baseURL).protocol === 'https:';

  async function actor(request: FastifyRequest): Promise<string | null> {
    return (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user.id ?? null;
  }

  function invalidOrigin(request: FastifyRequest): boolean {
    return !['GET', 'HEAD'].includes(request.method)
      && !!request.headers.origin
      && request.headers.origin !== new URL(baseURL).origin;
  }

  /**
   * Returns:
   * - `null` if proposal doesn't exist or caller is not a group member (`404` anti-enumeration)
   * - `{ allowed: false, proposal }` if member is not the organizer (`403`)
   * - `{ allowed: true, proposal }` if caller is the group owner or proposal creator
   */
  async function loadProposalOrganizer(
    client: PoolClient,
    proposalId: string,
    userId: string,
  ): Promise<{ allowed: boolean; groupId: string; status: string } | null> {
    const res = await client.query<{ id: string; groupId: string; groupOwnerId: string; createdBy: string; status: string }>(
      `SELECT p.id, p."groupId", g."ownerId" AS "groupOwnerId", p."createdBy", p.status
       FROM "proposal" p
       JOIN "group" g ON g.id = p."groupId"
       WHERE p.id = $1
       FOR UPDATE OF p`,
      [proposalId],
    );
    if (res.rowCount !== 1) return null;
    const row = res.rows[0];
    const member = await client.query(
      'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
      [row.groupId, userId],
    );
    if (member.rowCount !== 1) return null;
    const allowed = row.groupOwnerId === userId || row.createdBy === userId;
    return { allowed, groupId: row.groupId, status: row.status };
  }

  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/guest') || /^\/api\/proposals\/[^/]+\/guests(\/|$|\?)/.test(request.url)) {
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      if (invalidOrigin(request)) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
  });

  // Organizer creates a named guest participant slot and initial participant-scoped invite.
  app.post('/api/proposals/:id/guests', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = createGuestParticipantSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid guest participant request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const authz = await loadProposalOrganizer(client, params.data.id, userId);
      if (!authz) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (!authz.allowed) { await client.query('ROLLBACK'); return reply.code(403).send({ error: 'Only the proposal organizer can manage guest invitations' }); }
      const created = await createGuestParticipantSlot(client, {
        subjectType: 'proposal',
        subjectId: params.data.id,
        displayName: input.data.displayName,
        createdBy: userId,
        ttlHours: input.data.ttlHours,
      });
      await client.query('COMMIT');
      return reply.code(201).send({
        participant: created.participant,
        invitation: {
          id: created.invitation.id,
          purpose: created.invitation.purpose,
          expiresAt: created.invitation.expiresAt,
          link: buildGuestInviteLink(baseURL, created.invitation.token),
        },
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Organizer issues a recovery invitation, immediately revoking prior unredeemed invites & active sessions.
  app.post('/api/proposals/:id/guests/:participantId/invitations', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = guestParticipantParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = createRecoveryInviteSchema.safeParse(request.body ?? {});
    if (!input.success) return reply.code(400).send({ error: 'Invalid recovery invitation request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const authz = await loadProposalOrganizer(client, params.data.id, userId);
      if (!authz) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (!authz.allowed) { await client.query('ROLLBACK'); return reply.code(403).send({ error: 'Only the proposal organizer can manage guest invitations' }); }

      const participant = await client.query<{ id: string; status: string; kind: string }>(
        `SELECT id, status, kind FROM "transaction_participant"
         WHERE id = $1 AND "subjectType" = 'proposal' AND "subjectId" = $2
         FOR UPDATE`,
        [params.data.participantId, params.data.id],
      );
      if (participant.rowCount !== 1 || participant.rows[0].kind !== 'guest') {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (!['invited', 'active'].includes(participant.rows[0].status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Guest participant cannot receive a recovery invitation in current status' });
      }

      await revokeUnredeemedGuestInvitations(client, params.data.participantId, userId);
      await revokeActiveGuestSessions(client, params.data.participantId, 'superseded_by_recovery_invite');
      const invitation = await issueGuestInvitation(client, {
        participantId: params.data.participantId,
        subjectType: 'proposal',
        subjectId: params.data.id,
        createdBy: userId,
        purpose: 'recovery',
        ttlHours: input.data.ttlHours,
      });
      await client.query('COMMIT');
      return reply.code(201).send({
        id: invitation.id,
        purpose: invitation.purpose,
        expiresAt: invitation.expiresAt,
        link: buildGuestInviteLink(baseURL, invitation.token),
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Organizer revokes a specific unredeemed guest invitation immediately.
  app.delete('/api/proposals/:id/guests/:participantId/invitations/:inviteId', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = guestInviteParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const authz = await loadProposalOrganizer(client, params.data.id, userId);
      if (!authz) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (!authz.allowed) { await client.query('ROLLBACK'); return reply.code(403).send({ error: 'Only the proposal organizer can revoke guest invitations' }); }

      const updated = await client.query(
        `UPDATE "guest_invitation"
         SET "revokedAt" = clock_timestamp(), "revokedBy" = $4
         WHERE id = $1 AND "participantId" = $2 AND "subjectType" = 'proposal' AND "subjectId" = $3
           AND "revokedAt" IS NULL AND "redeemedAt" IS NULL
         RETURNING id`,
        [params.data.inviteId, params.data.participantId, params.data.id, userId],
      );
      if (updated.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      await client.query('COMMIT');
      return reply.code(204).send();
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Organizer revokes all active guest sessions for a participant immediately.
  app.delete('/api/proposals/:id/guests/:participantId/sessions', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = guestParticipantParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const authz = await loadProposalOrganizer(client, params.data.id, userId);
      if (!authz) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Not found' }); }
      if (!authz.allowed) { await client.query('ROLLBACK'); return reply.code(403).send({ error: 'Only the proposal organizer can revoke guest sessions' }); }

      const participant = await client.query(
        `SELECT id FROM "transaction_participant"
         WHERE id = $1 AND "subjectType" = 'proposal' AND "subjectId" = $2 AND kind = 'guest'
         FOR UPDATE`,
        [params.data.participantId, params.data.id],
      );
      if (participant.rowCount !== 1) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      await revokeActiveGuestSessions(client, params.data.participantId, 'organizer_revoked');
      await client.query('COMMIT');
      return reply.code(204).send();
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  // Redeem a participant-scoped high-entropy guest invitation into a separate HttpOnly scoped session cookie.
  app.post('/api/guest/redeem', async (request, reply) => {
    const input = guestRedeemSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid guest invitation' });

    const presentedHash = hashGuestToken(input.data.token);
    const existingGuest = await getAuthenticatedGuest(pool, request);
    const signedInUserId = await actor(request);
    const conflictWithSignedInUser = signedInUserId !== null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Look up candidate invitation without locking first so we always acquire
      // locks in canonical order: transaction_participant -> guest_invitation -> guest_session.
      const candidate = await client.query<{ id: string; participantId: string; tokenHash: string }>(
        'SELECT id, "participantId", "tokenHash" FROM "guest_invitation" WHERE "tokenHash" = $1',
        [presentedHash],
      );
      if (candidate.rowCount !== 1 || !tokenHashesEqual(candidate.rows[0].tokenHash, presentedHash)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Invitation unavailable' });
      }

      const partRes = await client.query<{ id: string; kind: string; status: string; displayName: string }>(
        'SELECT id, kind, status, "displayName" FROM "transaction_participant" WHERE id = $1 FOR UPDATE',
        [candidate.rows[0].participantId],
      );
      const participant = partRes.rows[0];
      if (!participant || participant.kind !== 'guest' || !['invited', 'active'].includes(participant.status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Invitation unavailable' });
      }

      // Lock invitation row after participant, then re-read current state in a separate statement.
      await client.query('SELECT id FROM "guest_invitation" WHERE id = $1 FOR UPDATE', [candidate.rows[0].id]);
      const invRes = await client.query<{
        id: string;
        participantId: string;
        subjectType: SubjectType;
        subjectId: string;
        redeemedAt: Date | string | null;
        revokedAt: Date | string | null;
        expired: boolean;
      }>(
        `SELECT id, "participantId", "subjectType", "subjectId", "redeemedAt", "revokedAt",
                ("expiresAt" <= clock_timestamp()) AS expired
         FROM "guest_invitation"
         WHERE id = $1`,
        [candidate.rows[0].id],
      );
      const inv = invRes.rows[0];
      if (!inv || inv.revokedAt !== null) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Invitation unavailable' });
      }

      // Repeat visit from the SAME active guest session resumes cleanly only if
      // the session is still unrevoked and unexpired inside this locked transaction.
      if (inv.redeemedAt !== null) {
        if (existingGuest && existingGuest.participantId === inv.participantId && !inv.expired) {
          const refreshed = await client.query<{ expiresAt: Date | string }>(
            `UPDATE "guest_session"
             SET "lastSeenAt" = clock_timestamp()
             WHERE id = $1 AND "participantId" = $2 AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp()
             RETURNING "expiresAt"`,
            [existingGuest.sessionId, inv.participantId],
          );
          if (refreshed.rowCount === 1) {
            const refreshedExpires = refreshed.rows[0].expiresAt instanceof Date
              ? refreshed.rows[0].expiresAt.toISOString()
              : new Date(refreshed.rows[0].expiresAt).toISOString();
            await client.query('COMMIT');
            return {
              participantId: existingGuest.participantId,
              subjectType: existingGuest.subjectType,
              subjectId: existingGuest.subjectId,
              displayName: participant.displayName,
              expiresAt: refreshedExpires,
              resumed: true,
              conflictWithSignedInUser,
            };
          }
        }
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Invitation has already been redeemed; ask the organizer for a recovery link' });
      }

      if (inv.expired) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Invitation expired' });
      }

      await client.query(
        'UPDATE "guest_invitation" SET "redeemedAt" = clock_timestamp() WHERE id = $1',
        [inv.id],
      );
      await revokeActiveGuestSessions(client, inv.participantId, 'superseded_by_redemption');

      const nextDisplayName = input.data.displayName ?? participant.displayName;
      await client.query(
        `UPDATE "transaction_participant"
         SET status = 'active', "displayName" = $2, "updatedAt" = clock_timestamp()
         WHERE id = $1`,
        [inv.participantId, nextDisplayName],
      );

      const sessionToken = generateGuestToken();
      const sessionTokenHash = hashGuestToken(sessionToken);
      const sessionId = randomUUID();
      const sessionRes = await client.query<{ expiresAt: Date | string }>(
        `INSERT INTO "guest_session" (id, "participantId", "subjectType", "subjectId", "invitationId", "tokenHash", "expiresAt")
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + ($7::integer * INTERVAL '1 hour'))
         RETURNING "expiresAt"`,
        [sessionId, inv.participantId, inv.subjectType, inv.subjectId, inv.id, sessionTokenHash, GUEST_SESSION_TTL_HOURS],
      );
      const expiresAtIso = sessionRes.rows[0].expiresAt instanceof Date
        ? sessionRes.rows[0].expiresAt.toISOString()
        : new Date(sessionRes.rows[0].expiresAt).toISOString();

      await client.query('COMMIT');
      reply.header('set-cookie', buildGuestSessionCookie(sessionToken, { secure: secureCookie }));
      return reply.code(200).send({
        participantId: inv.participantId,
        subjectType: inv.subjectType,
        subjectId: inv.subjectId,
        displayName: nextDisplayName,
        expiresAt: expiresAtIso,
        resumed: false,
        conflictWithSignedInUser,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.get('/api/guest/session', async (request, reply) => {
    const guest = await getAuthenticatedGuest(pool, request, { touch: true });
    if (!guest) return reply.code(401).send({ error: 'Guest session required' });
    const signedInUserId = await actor(request);
    return {
      participantId: guest.participantId,
      subjectType: guest.subjectType,
      subjectId: guest.subjectId,
      displayName: guest.displayName,
      expiresAt: guest.expiresAt,
      conflictWithSignedInUser: signedInUserId !== null,
    };
  });

  app.post('/api/guest/logout', async (request, reply) => {
    const guest = await getAuthenticatedGuest(pool, request);
    if (guest) {
      await pool.query(
        'UPDATE "guest_session" SET "revokedAt" = clock_timestamp(), "revokedReason" = \'guest_logout\' WHERE id = $1 AND "revokedAt" IS NULL',
        [guest.sessionId],
      );
    }
    reply.header('set-cookie', buildClearedGuestSessionCookie({ secure: secureCookie }));
    return reply.code(204).send();
  });

  async function loadScopedTransaction(guest: GuestSessionContext) {
    if (guest.subjectType !== 'proposal') {
      return null;
    }
    const propRes = await pool.query<{
      id: string;
      status: string;
      currentVersion: number;
      versionId: string;
      item: string;
      requirements: string;
      productUrl: string | null;
      totalCents: number | null;
      currency: string;
    }>(
      `SELECT p.id, p.status, p."currentVersion",
              v.id AS "versionId", v.item, v.requirements, v."productUrl", v."totalCents", v.currency
       FROM "proposal" p
       JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
       WHERE p.id = $1`,
      [guest.subjectId],
    );
    if (propRes.rowCount !== 1) return null;
    const row = propRes.rows[0];
    const partsRes = await pool.query<{ participantId: string; displayName: string; kind: string; amountCents: number | null }>(
      `SELECT tp.id AS "participantId", tp."displayName", tp.kind, pp."amountCents"
       FROM "proposal_participant" pp
       JOIN "transaction_participant" tp ON tp.id = pp."participantId"
       WHERE pp."versionId" = $1
       ORDER BY tp.id COLLATE "C"`,
      [row.versionId],
    );
    const ownRow = partsRes.rows.find(p => p.participantId === guest.participantId) ?? null;
    return {
      subjectType: guest.subjectType,
      subjectId: row.id,
      status: row.status,
      currentVersion: row.currentVersion,
      item: row.item,
      requirements: row.requirements,
      productUrl: row.productUrl,
      totalCents: row.totalCents,
      currency: row.currency,
      yourParticipant: {
        participantId: guest.participantId,
        displayName: guest.displayName,
        amountCents: ownRow?.amountCents ?? null,
        includedInCurrentVersion: ownRow !== null,
      },
      participants: partsRes.rows.map(p => ({
        participantId: p.participantId,
        displayName: p.displayName,
        kind: p.kind,
      })),
    };
  }

  // Strictly returns only the single transaction bound to the guest session cookie.
  app.get('/api/guest/transaction', async (request, reply) => {
    const guest = await getAuthenticatedGuest(pool, request, { touch: true });
    if (!guest) return reply.code(401).send({ error: 'Guest session required' });
    const data = await loadScopedTransaction(guest);
    if (!data) return reply.code(404).send({ error: 'Not found' });
    return data;
  });

  // Explicit parameterized route so cross-transaction probing returns 404 without leaking existence.
  app.get('/api/guest/transactions/:subjectType/:id', async (request, reply) => {
    const guest = await getAuthenticatedGuest(pool, request, { touch: true });
    if (!guest) return reply.code(401).send({ error: 'Guest session required' });
    const params = guestTransactionParamsSchema.safeParse(request.params);
    if (!params.success || params.data.subjectType !== guest.subjectType || params.data.id !== guest.subjectId) {
      return reply.code(404).send({ error: 'Not found' });
    }
    const data = await loadScopedTransaction(guest);
    if (!data) return reply.code(404).send({ error: 'Not found' });
    return data;
  });
}
