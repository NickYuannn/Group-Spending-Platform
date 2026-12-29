import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { isDemoMerchantUrl } from '../shared/discovery.js';
import { personalHistoryCursorSchema, personalHistoryQuery, type PersonalHistoryEntry } from '../shared/personalHistory.js';
import type { Auth } from './auth.js';

type HistoryRow = Omit<PersonalHistoryEntry, 'mode'> & {
  productUrl: string | null;
  provenanceKind: string | null;
  simulated: boolean;
  recorded: boolean;
};

const pageSize = 20;

function decodeCursor(value: string) {
  try {
    return personalHistoryCursorSchema.safeParse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    return null;
  }
}

function modeOf(row: Pick<HistoryRow, 'simulated' | 'recorded' | 'productUrl' | 'provenanceKind'>): PersonalHistoryEntry['mode'] {
  if (row.simulated) return 'sandbox';
  if (isDemoMerchantUrl(row.productUrl, row.provenanceKind)) return 'demo';
  return row.recorded ? 'reported' : 'planned';
}

export function registerPersonalHistory(app: FastifyInstance, auth: Auth, pool: Pool) {
  app.get('/api/account/personal-history', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });
    const query = personalHistoryQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid history filters' });
    const input = query.data;
    const decoded = input.before ? decodeCursor(input.before) : null;
    if (input.before && !decoded?.success) return reply.code(400).send({ error: 'Invalid history page' });
    const cursor = decoded?.success ? decoded.data : null;

    const result = await pool.query<HistoryRow>(
      `WITH personal AS (
        SELECT 'purchase' AS kind, p.id, p."groupId",
          CASE WHEN v.version = p."currentVersion" AND p.status = 'CANCELLED' THEN 'cancelled'
               WHEN v.version = p."currentVersion" AND p.status = 'REFUNDED' THEN 'refunded'
               WHEN r.id IS NOT NULL THEN 'completed'
               WHEN v.version <> p."currentVersion" THEN 'revised'
               WHEN p.status IN ('EXPIRED', 'FAILED') THEN 'failed'
               WHEN p.status = 'CHECKOUT_OPENED' THEN 'checkout'
               WHEN p.status IN ('APPROVED', 'AWAITING_FUNDING', 'READY_FOR_CHECKOUT', 'REFUND_PENDING') THEN 'approved'
               ELSE 'pending' END AS status,
          COALESCE(r."purchasedOn", (COALESCE(r."createdAt", v."createdAt") AT TIME ZONE 'UTC')::date) AS day,
          v.item, COALESCE(r.merchant, o.merchant) AS merchant, v."productUrl", o."provenanceKind",
          COALESCE(r.mode = 'sandbox' OR (p.mode = 'sandbox' AND p."currentVersion" = v.version) OR p."fundingVersionId" = v.id, false) AS simulated,
          r.id IS NOT NULL AS recorded,
          CASE WHEN v."buyerId" = $1 THEN 'buyer' WHEN p."createdBy" = $1 THEN 'organizer' ELSE 'participant' END AS role,
          v."amountCents" AS "ownShareCents", COALESCE(r."finalTotalCents", v."totalCents") AS "groupTotalCents",
          EXISTS (SELECT 1 FROM proposal_decision d WHERE d."versionId" = v.id AND d."participantId" = v."participantId"
                  AND d.type = 'approve') AS agreed,
          v.version, v.id AS "versionId", v."participantId"
        FROM proposal p
        JOIN LATERAL (
          SELECT v.*, pp."amountCents", pp."participantId" FROM proposal_version v
          JOIN proposal_participant pp ON pp."versionId" = v.id AND pp."userId" = $1
          WHERE v."proposalId" = p.id ORDER BY v.version DESC LIMIT 1
        ) v ON true
        LEFT JOIN purchase_record r ON r."versionId" = v.id AND r."proposalId" = p.id
        LEFT JOIN product_offer o ON o.id = v."offerId"
        WHERE ($2::text IS NULL OR p."groupId" = $2)
        UNION ALL
        SELECT 'receipt', e.id, e."groupId",
          CASE WHEN e."cancelledAt" IS NOT NULL THEN 'cancelled'
               WHEN latest.version <> r.version THEN 'revised'
               WHEN paid.accepted THEN 'completed'
               ELSE 'pending' END,
          r."purchasedOn", r.merchant, r.merchant, NULL, NULL, false, true,
          CASE WHEN r."payerId" = $1 THEN 'payer' WHEN $1 = ANY(r."participantIds") THEN 'participant' ELSE 'organizer' END,
          (share.value ->> 'totalCents')::integer, r."totalCents", confirmed."userId" IS NOT NULL,
          r.version, NULL, tp.id
        FROM receipt_expense e
        JOIN LATERAL (
          SELECT r.* FROM receipt_revision r WHERE r."expenseId" = e.id
            AND ($1 = ANY(r."participantIds") OR r."createdBy" = $1)
          ORDER BY r.version DESC LIMIT 1
        ) r ON true
        JOIN LATERAL (SELECT max(version) AS version FROM receipt_revision WHERE "expenseId" = e.id) latest ON true
        LEFT JOIN receipt_split s ON s."expenseId" = r."expenseId" AND s.version = r.version
        LEFT JOIN LATERAL (
          SELECT value FROM jsonb_array_elements(s.allocations) a WHERE a.value ->> 'userId' = $1
        ) share ON true
        LEFT JOIN receipt_split_confirmation confirmed
          ON confirmed."expenseId" = r."expenseId" AND confirmed.version = r.version AND confirmed."userId" = $1
        LEFT JOIN transaction_participant tp ON tp."subjectType" = 'receipt' AND tp."subjectId" = e.id AND tp."userId" = $1
        CROSS JOIN LATERAL (
          SELECT NOT EXISTS (
            SELECT 1 FROM unnest(r."participantIds") person(id)
            LEFT JOIN receipt_split_confirmation c
              ON c."expenseId" = r."expenseId" AND c.version = r.version AND c."userId" = person.id
            WHERE c."userId" IS NULL OR (person.id = r."payerId" AND NOT c."acceptedPayerRole")
          ) AS accepted
        ) paid
        WHERE ($2::text IS NULL OR e."groupId" = $2)
      ), page AS (
        SELECT p.*, g.name AS group_name, m."groupId" AS visible_group
        FROM personal p JOIN "group" g ON g.id = p."groupId"
        LEFT JOIN membership m ON m."groupId" = g.id AND m."userId" = $1
        WHERE ($2::text IS NULL OR m."groupId" IS NOT NULL)
          AND ($3::text IS NULL OR p.kind = $3) AND ($4::text IS NULL OR p.status = $4)
          AND ($5::date IS NULL OR p.day >= $5) AND ($6::date IS NULL OR p.day <= $6)
          AND ($7::text IS NULL OR strpos(lower(p.item), lower($7)) > 0
               OR strpos(lower(COALESCE(p.merchant, '')), lower($7)) > 0
               OR (m."groupId" IS NOT NULL AND strpos(lower(g.name), lower($7)) > 0))
          AND ($8::date IS NULL OR (p.day, p.kind, p.id) < ($8::date, $9::text, $10::text))
        ORDER BY p.day DESC, p.kind DESC, p.id DESC LIMIT $11
      )
      SELECT p.id, p.kind, p.status, p.day::text AS date, p.visible_group AS "groupId",
             CASE WHEN p.visible_group IS NOT NULL THEN p.group_name END AS "groupName",
             p.item, p.merchant, p."productUrl", p."provenanceKind", p.simulated, p.recorded,
             p.role, p."ownShareCents", p."groupTotalCents", p.agreed, p.version,
             COALESCE(event."eventType", CASE WHEN p.kind = 'purchase' AND EXISTS (
               SELECT 1 FROM settlement s WHERE s."proposalId" = p.id AND s."versionId" = p."versionId" AND s.mode = 'pilot'
                 AND (s."payerId" = $1 OR s."recipientId" = $1)
             ) THEN 'reported' END) AS "paymentActivity"
      FROM page p LEFT JOIN LATERAL (
        SELECT e."eventType" FROM settlement_event e
        WHERE ((p.kind = 'purchase' AND e."proposalId" = p.id AND e."versionId" = p."versionId")
            OR (p.kind = 'receipt' AND e."subjectType" = 'receipt' AND e."subjectId" = p.id AND e."receiptVersion" = p.version))
          AND (e."payerParticipantId" = p."participantId" OR e."recipientUserId" = $1)
        ORDER BY e.seq DESC LIMIT 1
      ) event ON true
      ORDER BY p.day DESC, p.kind DESC, p.id DESC`,
      [session.user.id, input.group ?? null, input.kind ?? null, input.status ?? null, input.from ?? null,
        input.to ?? null, input.search || null, cursor?.date ?? null, cursor?.kind ?? null, cursor?.id ?? null, pageSize + 1],
    );
    const entries = result.rows.slice(0, pageSize).map(row => {
      const { simulated, recorded, productUrl, provenanceKind, ...publicFields } = row;
      return { ...publicFields, mode: modeOf({ simulated, recorded, productUrl, provenanceKind }) };
    });
    const last = entries.at(-1);
    return {
      entries,
      before: last && result.rows.length > pageSize
        ? Buffer.from(JSON.stringify({ date: last.date, kind: last.kind, id: last.id })).toString('base64url')
        : null,
    };
  });
}
