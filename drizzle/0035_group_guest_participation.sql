CREATE TABLE "private_group_account_request" (
	"id" text PRIMARY KEY NOT NULL,
	"groupId" text NOT NULL,
	"inviteId" text NOT NULL,
	"userId" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "group_guest_member" DROP CONSTRAINT "group_guest_member_credentials_chk";--> statement-breakpoint
ALTER TABLE "proposal" ALTER COLUMN "createdBy" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "proposal_version" ALTER COLUMN "createdBy" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "transaction_participant" ALTER COLUMN "createdBy" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD COLUMN "convertedToUserId" text;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "createdByGroupGuestId" text;--> statement-breakpoint
ALTER TABLE "transaction_participant" ADD COLUMN "groupGuestMemberId" text;--> statement-breakpoint
ALTER TABLE "private_group_account_request" ADD CONSTRAINT "private_group_account_request_groupId_group_id_fk" FOREIGN KEY ("groupId") REFERENCES "public"."group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_group_account_request" ADD CONSTRAINT "private_group_account_request_inviteId_private_group_invite_id_fk" FOREIGN KEY ("inviteId") REFERENCES "public"."private_group_invite"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_group_account_request" ADD CONSTRAINT "private_group_account_request_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "private_group_account_request_group_user_uidx" ON "private_group_account_request" USING btree ("groupId","userId");--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD CONSTRAINT "group_guest_member_convertedToUserId_user_id_fk" FOREIGN KEY ("convertedToUserId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_createdByGroupGuestId_group_guest_member_id_fk" FOREIGN KEY ("createdByGroupGuestId") REFERENCES "public"."group_guest_member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_participant" ADD CONSTRAINT "transaction_participant_groupGuestMemberId_group_guest_member_id_fk" FOREIGN KEY ("groupGuestMemberId") REFERENCES "public"."group_guest_member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "group_guest_member_group_conversion_uidx" ON "group_guest_member" USING btree ("groupId","convertedToUserId");--> statement-breakpoint
CREATE UNIQUE INDEX "transaction_participant_subject_group_guest_uidx" ON "transaction_participant" USING btree ("subjectType","subjectId","groupGuestMemberId");--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD CONSTRAINT "group_guest_member_conversion_revoked_chk" CHECK ("group_guest_member"."convertedToUserId" IS NULL OR ("group_guest_member"."status" = 'removed' AND "group_guest_member"."sessionRevokedAt" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD CONSTRAINT "group_guest_member_credentials_chk" CHECK (
    ("group_guest_member"."username" IS NULL AND "group_guest_member"."passwordHash" IS NULL AND "group_guest_member"."recoveryKeyHash" IS NULL)
    OR ("group_guest_member"."username" IS NOT NULL AND "group_guest_member"."username" ~ '^[a-z0-9][a-z0-9_.-]{2,31}$'
        AND (("group_guest_member"."convertedToUserId" IS NULL AND "group_guest_member"."passwordHash" IS NOT NULL AND "group_guest_member"."recoveryKeyHash" IS NOT NULL)
          OR ("group_guest_member"."convertedToUserId" IS NOT NULL AND "group_guest_member"."passwordHash" IS NULL AND "group_guest_member"."recoveryKeyHash" IS NULL)))
  );--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_creator_chk" CHECK (("proposal"."createdBy" IS NULL) <> ("proposal"."createdByGroupGuestId" IS NULL));--> statement-breakpoint
ALTER TABLE "proposal_version" ADD CONSTRAINT "proposal_version_creator_chk" CHECK ("proposal_version"."createdBy" IS NOT NULL OR "proposal_version"."revisionGuestActorId" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "transaction_participant" ADD CONSTRAINT "transaction_participant_group_guest_chk" CHECK (
    ("transaction_participant"."groupGuestMemberId" IS NOT NULL OR "transaction_participant"."createdBy" IS NOT NULL)
    AND ("transaction_participant"."groupGuestMemberId" IS NULL OR ("transaction_participant"."kind" = 'guest' AND "transaction_participant"."subjectType" = 'proposal'))
  );