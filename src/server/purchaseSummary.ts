import type { PoolClient } from 'pg';
import type { PurchaseSummaryView } from '../shared/checkout.js';

export async function loadPurchaseSummary(
  client: PoolClient, purchaseRecordId: string, viewerUserId: string | null, viewerParticipantId: string | null,
): Promise<PurchaseSummaryView | undefined> {
  type Row = Omit<PurchaseSummaryView, 'merchant' | 'recordedAt' | 'contributionsCents' | 'offerEstimate'> & {
    merchant: string | null;
    merchantUrl: string | null;
    recordedAt: Date;
    buyerShareCents: number;
    offerPriceCents: number | null;
    offerShippingCents: number | null;
    offerTaxCents: number | null;
  };
  const result = await client.query<Row>(
    `SELECT v.item, COALESCE(r.merchant, o.merchant) AS merchant, r."merchantUrl",
            buyer.name AS "buyerName", r."createdAt" AS "recordedAt", r."purchasedOn"::text, r."finalTotalCents" AS "totalCents", r.mode,
            bp."amountCents" AS "buyerShareCents", viewer."amountCents" AS "ownShareCents",
            o."priceCents" AS "offerPriceCents", o."shippingCents" AS "offerShippingCents", o."taxCents" AS "offerTaxCents",
            EXISTS (SELECT 1 FROM purchase_attachment a
                    WHERE a."purchaseRecordId" = r.id AND a."expiresAt" > clock_timestamp()) AS "hasAttachment"
     FROM purchase_record r JOIN proposal_version v ON v.id = r."versionId"
     JOIN "user" buyer ON buyer.id = r."buyerId"
     JOIN proposal_participant bp ON bp."versionId" = v.id AND bp."userId" = buyer.id
     JOIN proposal_participant viewer ON viewer."versionId" = v.id
       AND (viewer."userId" = $2 OR viewer."participantId" = $3)
     LEFT JOIN product_offer o ON o.id = v."offerId"
     WHERE r.id = $1`,
    [purchaseRecordId, viewerUserId, viewerParticipantId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    item: row.item,
    merchant: row.merchant ?? (row.merchantUrl ? new URL(row.merchantUrl).hostname : 'Manual purchase'),
    buyerName: row.buyerName,
    purchasedOn: row.purchasedOn,
    recordedAt: row.recordedAt.toISOString(),
    totalCents: row.totalCents,
    mode: row.mode,
    ownShareCents: row.ownShareCents,
    contributionsCents: row.totalCents - row.buyerShareCents,
    hasAttachment: row.hasAttachment,
    offerEstimate: row.offerPriceCents === null ? null : {
      priceCents: row.offerPriceCents, shippingCents: row.offerShippingCents, taxCents: row.offerTaxCents,
    },
  };
}
