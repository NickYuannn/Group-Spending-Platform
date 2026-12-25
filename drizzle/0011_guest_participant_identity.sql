CREATE TABLE "guest_invitation" (
	"id" text PRIMARY KEY NOT NULL,
	"participantId" text NOT NULL,
	"subjectType" text NOT NULL,
	"subjectId" text NOT NULL,
	"tokenHash" text NOT NULL,
	"purpose" text DEFAULT 'initial' NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"redeemedAt" timestamp with time zone,
	"revokedAt" timestamp with time zone,
	"revokedBy" text,
	CONSTRAINT "guest_invitation_tokenHash_unique" UNIQUE("tokenHash"),
	CONSTRAINT "guest_invitation_subject_type_chk" CHECK ("guest_invitation"."subjectType" IN ('proposal', 'receipt')),
	CONSTRAINT "guest_invitation_purpose_chk" CHECK ("guest_invitation"."purpose" IN ('initial', 'recovery')),
	CONSTRAINT "guest_invitation_expiry_chk" CHECK ("guest_invitation"."expiresAt" > "guest_invitation"."createdAt")
);
--> statement-breakpoint
CREATE TABLE "guest_session" (
	"id" text PRIMARY KEY NOT NULL,
	"participantId" text NOT NULL,
	"subjectType" text NOT NULL,
	"subjectId" text NOT NULL,
	"invitationId" text NOT NULL,
	"tokenHash" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"lastSeenAt" timestamp with time zone DEFAULT now() NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"revokedAt" timestamp with time zone,
	"revokedReason" text,
	CONSTRAINT "guest_session_tokenHash_unique" UNIQUE("tokenHash"),
	CONSTRAINT "guest_session_subject_type_chk" CHECK ("guest_session"."subjectType" IN ('proposal', 'receipt')),
	CONSTRAINT "guest_session_expiry_chk" CHECK ("guest_session"."expiresAt" > "guest_session"."createdAt")
);
--> statement-breakpoint
CREATE TABLE "transaction_participant" (
	"id" text PRIMARY KEY NOT NULL,
	"subjectType" text NOT NULL,
	"subjectId" text NOT NULL,
	"kind" text NOT NULL,
	"userId" text,
	"displayName" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "transaction_participant_subject_type_chk" CHECK ("transaction_participant"."subjectType" IN ('proposal', 'receipt')),
	CONSTRAINT "transaction_participant_kind_chk" CHECK ("transaction_participant"."kind" IN ('registered', 'guest')),
	CONSTRAINT "transaction_participant_status_chk" CHECK ("transaction_participant"."status" IN ('invited', 'active', 'removed', 'converted')),
	CONSTRAINT "transaction_participant_name_chk" CHECK (char_length(btrim("transaction_participant"."displayName")) > 0),
	CONSTRAINT "transaction_participant_identity_chk" CHECK (("transaction_participant"."kind" = 'registered' AND "transaction_participant"."userId" IS NOT NULL) OR ("transaction_participant"."kind" = 'guest' AND "transaction_participant"."userId" IS NULL AND "transaction_participant"."status" <> 'converted') OR ("transaction_participant"."kind" = 'guest' AND "transaction_participant"."userId" IS NOT NULL AND "transaction_participant"."status" = 'converted'))
);
--> statement-breakpoint
ALTER TABLE "proposal_decision" ALTER COLUMN "userId" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "proposal_participant" ALTER COLUMN "userId" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "proposal_decision" ADD COLUMN "participantId" text;--> statement-breakpoint
ALTER TABLE "proposal_participant" ADD COLUMN "participantId" text;--> statement-breakpoint
CREATE UNIQUE INDEX "transaction_participant_subject_user_idx" ON "transaction_participant" USING btree ("subjectType","subjectId","userId") WHERE "transaction_participant"."userId" IS NOT NULL;--> statement-breakpoint
INSERT INTO "transaction_participant" ("id", "subjectType", "subjectId", "kind", "userId", "displayName", "status", "createdBy", "createdAt", "updatedAt")
SELECT
	gen_random_uuid()::text,
	'proposal',
	pairs."proposalId",
	'registered',
	pairs."userId",
	COALESCE(NULLIF(btrim(u.name), ''), 'Participant'),
	'active',
	p."createdBy",
	p."createdAt",
	p."createdAt"
FROM (
	SELECT DISTINCT pv."proposalId", pp."userId"
	FROM "proposal_participant" pp
	JOIN "proposal_version" pv ON pv.id = pp."versionId"
	WHERE pp."userId" IS NOT NULL
	UNION
	SELECT DISTINCT pv."proposalId", pd."userId"
	FROM "proposal_decision" pd
	JOIN "proposal_version" pv ON pv.id = pd."versionId"
	WHERE pd."userId" IS NOT NULL
) AS pairs
JOIN "proposal" p ON p.id = pairs."proposalId"
JOIN "user" u ON u.id = pairs."userId"
ON CONFLICT ("subjectType", "subjectId", "userId") WHERE "userId" IS NOT NULL DO NOTHING;--> statement-breakpoint
UPDATE "proposal_participant" pp
SET "participantId" = tp.id
FROM "proposal_version" pv
JOIN "transaction_participant" tp
	ON tp."subjectType" = 'proposal'
	AND tp."subjectId" = pv."proposalId"
	AND tp.kind = 'registered'
WHERE pp."versionId" = pv.id
	AND tp."userId" = pp."userId"
	AND pp."participantId" IS NULL;--> statement-breakpoint
UPDATE "proposal_decision" pd
SET "participantId" = tp.id
FROM "proposal_version" pv
JOIN "transaction_participant" tp
	ON tp."subjectType" = 'proposal'
	AND tp."subjectId" = pv."proposalId"
	AND tp.kind = 'registered'
WHERE pd."versionId" = pv.id
	AND tp."userId" = pd."userId"
	AND pd."participantId" IS NULL;--> statement-breakpoint
ALTER TABLE "proposal_decision" ALTER COLUMN "participantId" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "proposal_participant" ALTER COLUMN "participantId" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "guest_invitation" ADD CONSTRAINT "guest_invitation_participantId_transaction_participant_id_fk" FOREIGN KEY ("participantId") REFERENCES "public"."transaction_participant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_invitation" ADD CONSTRAINT "guest_invitation_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_invitation" ADD CONSTRAINT "guest_invitation_revokedBy_user_id_fk" FOREIGN KEY ("revokedBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_session" ADD CONSTRAINT "guest_session_participantId_transaction_participant_id_fk" FOREIGN KEY ("participantId") REFERENCES "public"."transaction_participant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_session" ADD CONSTRAINT "guest_session_invitationId_guest_invitation_id_fk" FOREIGN KEY ("invitationId") REFERENCES "public"."guest_invitation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_participant" ADD CONSTRAINT "transaction_participant_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_participant" ADD CONSTRAINT "transaction_participant_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "guest_invitation_active_participant_idx" ON "guest_invitation" USING btree ("participantId") WHERE "guest_invitation"."redeemedAt" IS NULL AND "guest_invitation"."revokedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "guest_invitation_participant_idx" ON "guest_invitation" USING btree ("participantId");--> statement-breakpoint
CREATE INDEX "guest_invitation_subject_idx" ON "guest_invitation" USING btree ("subjectType","subjectId");--> statement-breakpoint
CREATE UNIQUE INDEX "guest_session_active_participant_idx" ON "guest_session" USING btree ("participantId") WHERE "guest_session"."revokedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "guest_session_participant_idx" ON "guest_session" USING btree ("participantId");--> statement-breakpoint
CREATE INDEX "guest_session_subject_idx" ON "guest_session" USING btree ("subjectType","subjectId");--> statement-breakpoint
CREATE INDEX "transaction_participant_subject_idx" ON "transaction_participant" USING btree ("subjectType","subjectId");--> statement-breakpoint
CREATE INDEX "transaction_participant_user_idx" ON "transaction_participant" USING btree ("userId") WHERE "transaction_participant"."userId" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "proposal_decision" ADD CONSTRAINT "proposal_decision_participantId_transaction_participant_id_fk" FOREIGN KEY ("participantId") REFERENCES "public"."transaction_participant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_participant" ADD CONSTRAINT "proposal_participant_participantId_transaction_participant_id_fk" FOREIGN KEY ("participantId") REFERENCES "public"."transaction_participant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "proposal_decision_version_participant_idx" ON "proposal_decision" USING btree ("versionId","participantId");--> statement-breakpoint
CREATE UNIQUE INDEX "proposal_participant_version_participant_idx" ON "proposal_participant" USING btree ("versionId","participantId");--> statement-breakpoint
ALTER TABLE "proposal_decision" ADD CONSTRAINT "proposal_decision_identity_chk" CHECK ("proposal_decision"."userId" IS NOT NULL OR "proposal_decision"."participantId" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "proposal_participant" ADD CONSTRAINT "proposal_participant_identity_chk" CHECK ("proposal_participant"."userId" IS NOT NULL OR "proposal_participant"."participantId" IS NOT NULL);