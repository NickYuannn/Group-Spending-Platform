ALTER TABLE "in_app_notification" DROP CONSTRAINT "in_app_notification_type_chk";--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "cancelledBy" text;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "cancellationReason" text;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "archivedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "archivedBy" text;--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_cancelledBy_user_id_fk" FOREIGN KEY ("cancelledBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_archivedBy_user_id_fk" FOREIGN KEY ("archivedBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "in_app_notification" ADD CONSTRAINT "in_app_notification_type_chk" CHECK ("in_app_notification"."type" IN ('payment_reported', 'payment_confirmed', 'payment_disputed', 'unreviewed_report_reminder', 'refund_requested', 'refunded', 'proposal_join_requested', 'proposal_join_accepted', 'proposal_join_rejected', 'proposal_join_stale', 'proposal_cancelled'));--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_cancellation_reason_chk" CHECK ("proposal"."cancellationReason" IS NULL OR char_length("proposal"."cancellationReason") <= 500);