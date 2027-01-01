import { verifyPassword } from 'better-auth/crypto';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { deleteAccountSchema, exportAccountDataSchema, idParamsSchema, transferOwnershipSchema } from '../shared/contracts.js';
import type { Auth } from './auth.js';
import { deleteEligibleGroupContents, evaluateGroupDeletionStatus, lockGroup } from './deletionGuards.js';

const ACCOUNT_DATA_PATHS = ['/api/account/export', '/api/account/delete', '/api/account/deletion-status'];

function isAccountDataPath(url: string): boolean {
  return ACCOUNT_DATA_PATHS.some(path => url.startsWith(path)) || url.includes('/transfer-ownership');
}

function clearSessionCookies(reply: FastifyReply, isHttps: boolean) {
  const secure = isHttps ? '; Secure' : '';
  reply.header('set-cookie', [
    `better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`,
    `__Secure-better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
  ]);
}

async function verifyAccountPassword(client: PoolClient | Pool, userId: string, password: string): Promise<boolean> {
  const res = await client.query<{ password: string | null }>(
    `SELECT password FROM "account"
     WHERE "userId" = $1 AND "providerId" = 'credential' AND password IS NOT NULL
     LIMIT 1`,
    [userId],
  );
  const hash = res.rows[0]?.password;
  if (!hash) return false;
  return verifyPassword({ hash, password });
}

export function registerAccountData(app: FastifyInstance, auth: Auth, pool: Pool, baseURL: string) {
  const allowedOrigin = new URL(baseURL).origin;
  const isHttps = baseURL.startsWith('https:');

  async function actor(request: FastifyRequest): Promise<string | null> {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return null;
    const active = await pool.query('SELECT 1 FROM "user" WHERE id = $1 AND "deletedAt" IS NULL', [session.user.id]);
    return active.rowCount ? session.user.id : null;
  }

  app.addHook('onRequest', async (request, reply) => {
    if (isAccountDataPath(request.url)) {
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin && request.headers.origin !== allowedOrigin) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
  });

  app.post('/api/groups/:id/transfer-ownership', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'Not found' });
    const input = transferOwnershipSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid ownership transfer request' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await lockGroup(client, params.data.id, 'FOR UPDATE');
      if (!locked) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const callerMember = await client.query(
        'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2',
        [params.data.id, userId],
      );
      if (!callerMember.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      if (locked.ownerId !== userId) {
        await client.query('ROLLBACK');
        return reply.code(403).send({ error: 'Only the group owner can transfer ownership' });
      }
      if (input.data.newOwnerId === userId) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Choose a different group member as the new owner' });
      }
      const targetUser = await client.query(
        'SELECT id FROM "user" WHERE id = $1 AND "deletedAt" IS NULL FOR SHARE',
        [input.data.newOwnerId],
      );
      if (!targetUser.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'New owner must be an active member of this group' });
      }
      const targetMember = await client.query(
        'SELECT 1 FROM "membership" WHERE "groupId" = $1 AND "userId" = $2 FOR SHARE',
        [params.data.id, input.data.newOwnerId],
      );
      if (!targetMember.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'New owner must be an active member of this group' });
      }
      await client.query(
        'UPDATE "group" SET "ownerId" = $2 WHERE id = $1',
        [params.data.id, input.data.newOwnerId],
      );
      await client.query('COMMIT');
      return { groupId: params.data.id, ownerId: input.data.newOwnerId };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.get('/api/account/deletion-status', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });

    const owned = await pool.query<{ id: string; name: string; archivedAt: Date | null }>(
      'SELECT id, name, "archivedAt" FROM "group" WHERE "ownerId" = $1 ORDER BY "createdAt", id',
      [userId],
    );
    const blockers: Array<{
      groupId: string;
      groupName: string;
      memberCount: number;
      members: Array<{ id: string; name: string }>;
      reason: string;
    }> = [];
    const soloGroups: Array<{
      groupId: string;
      groupName: string;
      action: 'delete' | 'archive';
      reasons: string[];
    }> = [];

    for (const grp of owned.rows) {
      const members = await pool.query<{ id: string; name: string }>(
        `SELECT u.id, u.name
         FROM "membership" m
         JOIN "user" u ON u.id = m."userId"
         WHERE m."groupId" = $1 AND u."deletedAt" IS NULL
         ORDER BY u.name, u.id`,
        [grp.id],
      );
      const otherMembers = members.rows.filter(m => m.id !== userId);
      if (grp.archivedAt === null && otherMembers.length > 0) {
        blockers.push({
          groupId: grp.id,
          groupName: grp.name,
          memberCount: members.rows.length,
          members: otherMembers,
          reason: 'Transfer ownership to another active member before deleting your account.',
        });
      } else if (grp.archivedAt === null) {
        const status = await evaluateGroupDeletionStatus(pool, grp.id);
        soloGroups.push({
          groupId: grp.id,
          groupName: grp.name,
          action: status?.canDelete ? 'delete' : 'archive',
          reasons: status?.reasons ?? [],
        });
      }
    }

    return {
      canDelete: blockers.length === 0,
      blockers,
      soloGroups,
    };
  });

  app.post('/api/account/export', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const parsed = exportAccountDataSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Current password is required' });
    }
    const valid = await verifyAccountPassword(pool, userId, parsed.data.password);
    if (!valid) {
      return reply.code(401).send({ error: 'Current password is incorrect' });
    }

    const [
      profileRes,
      groupsRes,
      payoutMethodsRes,
      prefRes,
      notificationsRes,
      friendsRes,
      incomingFriendsRes,
      directInvitesRes,
      proposalsRes,
      decisionsRes,
      joinRequestsRes,
      receiptsRes,
      receiptConfirmationsRes,
      fundingRes,
      ledgerRes,
      purchasesRes,
      settlementsRes,
      convertedRes,
      recurringRes,
      recurringConsentsRes,
    ] = await Promise.all([
      pool.query(
        'SELECT id, name, email, "emailVerified", "createdAt", "updatedAt" FROM "user" WHERE id = $1',
        [userId],
      ),
      pool.query(
        `SELECT g.id, g.name, (g."ownerId" = $1) AS "isOwner", g."createdAt", g."archivedAt"
         FROM "membership" m
         JOIN "group" g ON g.id = m."groupId"
         WHERE m."userId" = $1
         ORDER BY g."createdAt", g.id`,
        [userId],
      ),
      pool.query(
        `SELECT id, method, handle, label, "isDefault", "createdAt", "updatedAt"
         FROM "user_payout_method"
         WHERE "userId" = $1
         ORDER BY "createdAt", id`,
        [userId],
      ),
      pool.query(
        `SELECT "paymentActivityEnabled", "reminderEnabled", "reminderAfterHours", "updatedAt"
         FROM "notification_preference"
         WHERE "userId" = $1`,
        [userId],
      ),
      pool.query(
        `SELECT id, type, title, body, "proposalId", "versionId", "readAt", "createdAt"
         FROM "in_app_notification"
         WHERE "userId" = $1
         ORDER BY "createdAt" DESC, id`,
        [userId],
      ),
      // Accepted friendships only (no outgoing pending friend requests, preserving social privacy).
      pool.query(
        `SELECT f.id, u.id AS "friendId", u.name AS "friendName", f."updatedAt" AS "since"
         FROM "friendship" f
         JOIN "user" u ON u.id = CASE WHEN f."requesterId" = $1 THEN f."addresseeId" ELSE f."requesterId" END
         WHERE f.status = 'ACCEPTED' AND (f."requesterId" = $1 OR f."addresseeId" = $1)
         ORDER BY u.name, u.id`,
        [userId],
      ),
      pool.query(
        `SELECT f.id, u.id AS "requesterId", u.name AS "requesterName", f."createdAt"
         FROM "friendship" f
         JOIN "user" u ON u.id = f."requesterId"
         WHERE f.status = 'PENDING' AND f."addresseeId" = $1
         ORDER BY f."createdAt", f.id`,
        [userId],
      ),
      pool.query(
        `SELECT id, "groupId", CASE WHEN "inviterId" = $1 THEN 'sent' ELSE 'received' END AS direction,
                status, "createdAt", "expiresAt"
         FROM "direct_group_invite"
         WHERE "inviterId" = $1 OR "inviteeId" = $1
         ORDER BY "createdAt", id`,
        [userId],
      ),
      pool.query(
        `SELECT DISTINCT p.id, p."groupId", p.status, p.mode, p."currentVersion", p."createdAt",
                v.item, v."budgetCents", v."totalCents", v."allocationMode", pp."amountCents" AS "yourShareCents"
         FROM "proposal" p
         JOIN "proposal_version" v ON v."proposalId" = p.id AND v.version = p."currentVersion"
         LEFT JOIN "proposal_participant" pp ON pp."versionId" = v.id AND pp."userId" = $1
         WHERE p."createdBy" = $1 OR pp."userId" = $1
         ORDER BY p."createdAt", p.id`,
        [userId],
      ),
      pool.query(
        `SELECT pd."versionId", pv."proposalId", pv.version, pd.type, pd."amountCents", pd."createdAt"
         FROM "proposal_decision" pd
         JOIN "proposal_version" pv ON pv.id = pd."versionId"
         WHERE pd."userId" = $1
         ORDER BY pd."createdAt", pd."versionId"`,
        [userId],
      ),
      pool.query(
        `SELECT id, "proposalId", "versionId", status, "createdAt", "updatedAt"
         FROM "proposal_join_request"
         WHERE "requesterUserId" = $1
         ORDER BY "createdAt", id`,
        [userId],
      ),
      pool.query(
        `SELECT DISTINCT re.id, re."groupId", rv.version AS "currentVersion", re."createdAt",
                rv.merchant, rv."purchasedOn", rv.currency, rv."totalCents",
                (
                  SELECT (elem->>'totalCents')::int
                  FROM jsonb_array_elements(COALESCE(rs.allocations, '[]'::jsonb)) elem
                  WHERE elem->>'userId' = $1
                  LIMIT 1
                ) AS "yourShareCents"
         FROM "receipt_expense" re
         JOIN LATERAL (
           SELECT * FROM "receipt_revision"
           WHERE "expenseId" = re.id
           ORDER BY version DESC
           LIMIT 1
         ) rv ON true
         LEFT JOIN "receipt_split" rs ON rs."expenseId" = re.id AND rs.version = rv.version
         WHERE re."createdBy" = $1 OR rv."payerId" = $1 OR $1 = ANY(rv."participantIds")
         ORDER BY re."createdAt", re.id`,
        [userId],
      ),
      pool.query(
        `SELECT rsc."expenseId", rsc.version, rsc."acceptedPayerRole", rsc."confirmedAt"
         FROM "receipt_split_confirmation" rsc
         WHERE rsc."userId" = $1
         ORDER BY rsc."confirmedAt", rsc."expenseId", rsc.version`,
        [userId],
      ),
      pool.query(
        `SELECT id, "proposalId", "versionId", "eventType", "amountCents", currency, "isSimulated", "createdAt"
         FROM "funding_event"
         WHERE "userId" = $1
         ORDER BY "createdAt", id`,
        [userId],
      ),
      pool.query(
        `SELECT id, "proposalId", "versionId", "entryKind", direction, "amountCents", currency, "isSimulated", "createdAt"
         FROM "ledger_entry"
         WHERE "userId" = $1
         ORDER BY "createdAt", id`,
        [userId],
      ),
      pool.query(
        `SELECT DISTINCT pr.id, pr."proposalId", pr."versionId", pr.mode, pr."approvedTotalCents", pr."finalTotalCents",
                pr.currency, pr."merchantUrl", pr."isSimulated", pr."verifiedFunds", pr."createdAt"
         FROM "purchase_record" pr
         LEFT JOIN "proposal_participant" pp ON pp."versionId" = pr."versionId" AND pp."userId" = $1
         WHERE pr."buyerId" = $1 OR pr."recordedBy" = $1 OR pp."userId" = $1
         ORDER BY pr."createdAt", pr.id`,
        [userId],
      ),
      pool.query(
        `SELECT id, "proposalId", "versionId", mode, "amountCents", currency, status, "isSimulated", verified, "createdAt"
         FROM "settlement"
         WHERE "recipientId" = $1 OR "payerId" = $1 OR "createdBy" = $1
            OR "payerParticipantId" IN (SELECT id FROM transaction_participant
                WHERE "userId" = $1 AND status = 'converted' AND "groupGuestMemberId" IS NOT NULL)
         ORDER BY "createdAt", id`,
        [userId],
      ),
      pool.query(
        `SELECT id, "subjectType", "subjectId", "displayName", status, "updatedAt"
         FROM "transaction_participant"
         WHERE kind = 'guest' AND status = 'converted' AND "userId" = $1
         ORDER BY "updatedAt", id`,
        [userId],
      ),
      pool.query(
        `SELECT DISTINCT rt.id, rt."groupId", rt.state, rt."currentVersion", rt."createdAt",
                rr.currency,
                rr.terms->>'title' AS title,
                rr.terms->>'dayOfMonth' AS "dayOfMonth",
                rr.terms->>'timeZone' AS "timeZone",
                rr.terms->>'amountMode' AS "amountMode"
         FROM "recurring_template" rt
         JOIN "recurring_revision" rr ON rr."templateId" = rt.id AND rr.version = rt."currentVersion"
         WHERE rt."createdBy" = $1 OR rr."payerId" = $1 OR (rr.enrollment ? ('u:' || $1))
            OR EXISTS (SELECT 1 FROM group_guest_member gm
              WHERE gm."convertedToUserId" = $1 AND gm."groupId" = rt."groupId" AND rr.enrollment ? ('g:' || gm.id))
         ORDER BY rt."createdAt", rt.id`,
        [userId],
      ),
      pool.query(
        `SELECT "templateId", version, action, "createdAt"
         FROM "recurring_consent" rc
         WHERE "participantKey" = 'u:' || $1 OR EXISTS (
           SELECT 1 FROM group_guest_member gm JOIN recurring_template rt ON rt."groupId" = gm."groupId"
           WHERE gm."convertedToUserId" = $1 AND rt.id = rc."templateId" AND rc."participantKey" = 'g:' || gm.id
         )
         ORDER BY "createdAt", "templateId", version`,
        [userId],
      ),
    ]);

    const today = new Date().toISOString().slice(0, 10);
    reply.header('content-disposition', `attachment; filename="account-export-${today}.json"`);
    return {
      exportedAt: new Date().toISOString(),
      formatVersion: 1,
      profile: profileRes.rows[0] ?? null,
      groups: groupsRes.rows,
      payoutMethods: payoutMethodsRes.rows,
      notificationPreferences: prefRes.rows[0] ?? {
        paymentActivityEnabled: true,
        reminderEnabled: true,
        reminderAfterHours: 24,
      },
      notifications: notificationsRes.rows,
      friends: {
        accepted: friendsRes.rows,
        incomingRequests: incomingFriendsRes.rows,
      },
      directGroupInvites: directInvitesRes.rows,
      proposals: proposalsRes.rows,
      proposalDecisions: decisionsRes.rows,
      proposalJoinRequests: joinRequestsRes.rows,
      receiptExpenses: receiptsRes.rows,
      receiptSplitConfirmations: receiptConfirmationsRes.rows,
      fundingEvents: fundingRes.rows,
      ledgerEntries: ledgerRes.rows,
      purchaseRecords: purchasesRes.rows,
      settlements: settlementsRes.rows,
      convertedGuestActivity: convertedRes.rows,
      recurringTemplates: recurringRes.rows,
      recurringConsents: recurringConsentsRes.rows,
      exclusions: [
        'Password hashes, session tokens, invite token hashes, codes, and salts are excluded.',
        'Other users\' emails, payout handles, and outgoing pending friend requests are excluded.',
        'Binary PNG attachments are excluded; shared attachments expire after 30 days.',
      ],
    };
  });

  app.post('/api/account/delete', async (request, reply) => {
    const userId = await actor(request);
    if (!userId) return reply.code(401).send({ error: 'Unauthorized' });
    const parsed = deleteAccountSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Enter your current password and type DELETE to confirm.' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Canonical lock order: user row first, then owned groups ordered by id.
      const userRes = await client.query<{ id: string; email: string; deletedAt: Date | null }>(
        'SELECT id, email, "deletedAt" FROM "user" WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!userRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Not found' });
      }
      const currentUser = userRes.rows[0];
      if (currentUser.deletedAt !== null) {
        await client.query('COMMIT');
        clearSessionCookies(reply, isHttps);
        return { deleted: true, alreadyDeleted: true };
      }

      const passwordValid = await verifyAccountPassword(client, userId, parsed.data.password);
      if (!passwordValid) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Current password is incorrect' });
      }

      const ownedGroups = await client.query<{ id: string; name: string; archivedAt: Date | null }>(
        'SELECT id, name, "archivedAt" FROM "group" WHERE "ownerId" = $1 ORDER BY id FOR UPDATE',
        [userId],
      );

      const blockers: string[] = [];
      for (const grp of ownedGroups.rows) {
        if (grp.archivedAt !== null) continue;
        const otherMembers = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM "membership" m
           JOIN "user" u ON u.id = m."userId"
           WHERE m."groupId" = $1 AND m."userId" <> $2 AND u."deletedAt" IS NULL`,
          [grp.id, userId],
        );
        if (Number(otherMembers.rows[0]?.count ?? 0) > 0) {
          blockers.push(grp.name);
        }
      }
      if (blockers.length > 0) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: `Transfer ownership of active shared groups before deleting your account: ${blockers.join(', ')}.`,
          blockingGroups: blockers,
        });
      }

      for (const grp of ownedGroups.rows) {
        if (grp.archivedAt !== null) {
          await client.query(
            'UPDATE "invitation" SET "revokedAt" = COALESCE("revokedAt", clock_timestamp()) WHERE "groupId" = $1 AND "createdBy" = $2 AND "acceptedAt" IS NULL',
            [grp.id, userId],
          );
          await client.query(
            'UPDATE "private_group_invite" SET "revokedAt" = COALESCE("revokedAt", clock_timestamp()) WHERE "groupId" = $1 AND "createdBy" = $2',
            [grp.id, userId],
          );
          await client.query(
            `UPDATE "transaction_preview_link" tpl
             SET "revokedAt" = COALESCE(tpl."revokedAt", clock_timestamp())
             WHERE tpl."createdBy" = $2
               AND tpl."subjectType" = 'proposal'
               AND EXISTS (SELECT 1 FROM "proposal" p WHERE p.id = tpl."subjectId" AND p."groupId" = $1)`,
            [grp.id, userId],
          );
          continue;
        }
        const status = await evaluateGroupDeletionStatus(client, grp.id);
        if (status?.canDelete) {
          await deleteEligibleGroupContents(client, grp.id);
        } else {
          await client.query(
            'UPDATE "group" SET "archivedAt" = COALESCE("archivedAt", clock_timestamp()) WHERE id = $1',
            [grp.id],
          );
          await client.query(
            'UPDATE "invitation" SET "revokedAt" = COALESCE("revokedAt", clock_timestamp()) WHERE "groupId" = $1 AND "createdBy" = $2 AND "acceptedAt" IS NULL',
            [grp.id, userId],
          );
          await client.query(
            'UPDATE "private_group_invite" SET "revokedAt" = COALESCE("revokedAt", clock_timestamp()) WHERE "groupId" = $1 AND "createdBy" = $2',
            [grp.id, userId],
          );
          await client.query(
            `UPDATE "transaction_preview_link" tpl
             SET "revokedAt" = COALESCE(tpl."revokedAt", clock_timestamp())
             WHERE tpl."createdBy" = $2
               AND tpl."subjectType" = 'proposal'
               AND EXISTS (SELECT 1 FROM "proposal" p WHERE p.id = tpl."subjectId" AND p."groupId" = $1)`,
            [grp.id, userId],
          );
        }
      }

      // Purge private auth, social, notification, payout profile, and membership records.
      await client.query('DELETE FROM "session" WHERE "userId" = $1', [userId]);
      await client.query('DELETE FROM "account" WHERE "userId" = $1', [userId]);
      await client.query('DELETE FROM "verification" WHERE lower(identifier) = $1', [currentUser.email.toLowerCase()]);
      await client.query('DELETE FROM "in_app_notification" WHERE "userId" = $1', [userId]);
      await client.query('DELETE FROM "notification_preference" WHERE "userId" = $1', [userId]);
      await client.query('DELETE FROM "friendship" WHERE "requesterId" = $1 OR "addresseeId" = $1', [userId]);
      await client.query('DELETE FROM "direct_group_invite" WHERE "inviterId" = $1 OR "inviteeId" = $1', [userId]);
      await client.query('DELETE FROM "proposal_join_request" WHERE "requesterUserId" = $1', [userId]);
      await client.query('DELETE FROM "user_payout_method" WHERE "userId" = $1', [userId]);
      await client.query('DELETE FROM "private_group_account_request" WHERE "userId" = $1', [userId]);
      await client.query('DELETE FROM "membership" WHERE "userId" = $1', [userId]);

      // Replace personal identifiers with a non-identifying tombstone so append-only history stays intact.
      await client.query(
        `UPDATE "transaction_participant"
         SET "displayName" = 'Deleted user', "updatedAt" = clock_timestamp()
         WHERE "userId" = $1`,
        [userId],
      );
      await client.query(
        `UPDATE "user"
         SET name = 'Deleted user',
             email = $2,
             "emailVerified" = false,
             image = NULL,
             "deletedAt" = clock_timestamp(),
             "updatedAt" = clock_timestamp()
         WHERE id = $1`,
        [userId, `deleted+${userId}@deleted.invalid`],
      );

      await client.query('COMMIT');
      clearSessionCookies(reply, isHttps);
      return { deleted: true, alreadyDeleted: false };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}
