ALTER TABLE "proposal_participant" ADD COLUMN "amountCents" integer;--> statement-breakpoint
ALTER TABLE "proposal_version" ADD COLUMN "allocationMode" text;
--> statement-breakpoint
UPDATE "proposal_version" SET "allocationMode" = 'equal' WHERE "totalCents" IS NOT NULL;
--> statement-breakpoint
WITH ranked AS (
  SELECT p."versionId", p."userId", v."totalCents",
    row_number() OVER (PARTITION BY p."versionId" ORDER BY p."userId" COLLATE "C") AS position,
    count(*) OVER (PARTITION BY p."versionId") AS participants
  FROM "proposal_participant" p JOIN "proposal_version" v ON v.id = p."versionId"
  WHERE v."totalCents" IS NOT NULL
)
UPDATE "proposal_participant" p
SET "amountCents" = (r."totalCents" / r.participants + CASE WHEN r.position <= r."totalCents" % r.participants THEN 1 ELSE 0 END)::integer
FROM ranked r WHERE p."versionId" = r."versionId" AND p."userId" = r."userId";
