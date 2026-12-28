CREATE TABLE "proposal_join_request" (
	"id" text PRIMARY KEY NOT NULL,
	"proposalId" text NOT NULL,
	"requesterUserId" text NOT NULL,
	"versionId" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"resolvedByUserId" text,
	"resolvedByParticipantId" text,
	"resolvedVersion" integer,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "proposal_join_request_status_chk" CHECK ("proposal_join_request"."status" IN ('pending', 'withdrawn', 'rejected', 'accepted', 'stale')),
	CONSTRAINT "proposal_join_request_resolved_version_chk" CHECK ("proposal_join_request"."resolvedVersion" IS NULL OR "proposal_join_request"."resolvedVersion" > 0)
);
--> statement-breakpoint
ALTER TABLE "in_app_notification" DROP CONSTRAINT "in_app_notification_type_chk";--> statement-breakpoint
ALTER TABLE "proposal_join_request" ADD CONSTRAINT "proposal_join_request_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_join_request" ADD CONSTRAINT "proposal_join_request_requesterUserId_user_id_fk" FOREIGN KEY ("requesterUserId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_join_request" ADD CONSTRAINT "proposal_join_request_resolvedByUserId_user_id_fk" FOREIGN KEY ("resolvedByUserId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_join_request" ADD CONSTRAINT "proposal_join_request_resolvedByParticipantId_transaction_participant_id_fk" FOREIGN KEY ("resolvedByParticipantId") REFERENCES "public"."transaction_participant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "proposal_version_id_proposal_idx" ON "proposal_version" USING btree ("id","proposalId");--> statement-breakpoint
ALTER TABLE "proposal_join_request" ADD CONSTRAINT "proposal_join_request_version_proposal_fk" FOREIGN KEY ("versionId","proposalId") REFERENCES "public"."proposal_version"("id","proposalId") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "proposal_join_request_pending_idx" ON "proposal_join_request" USING btree ("proposalId","requesterUserId") WHERE "proposal_join_request"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "proposal_join_request_proposal_created_idx" ON "proposal_join_request" USING btree ("proposalId","createdAt","id");--> statement-breakpoint
ALTER TABLE "in_app_notification" ADD CONSTRAINT "in_app_notification_type_chk" CHECK ("in_app_notification"."type" IN ('payment_reported', 'payment_confirmed', 'payment_disputed', 'unreviewed_report_reminder', 'refund_requested', 'refunded', 'proposal_join_requested', 'proposal_join_accepted', 'proposal_join_rejected', 'proposal_join_stale'));