CREATE TABLE "in_app_notification" (
	"id" text PRIMARY KEY NOT NULL,
	"userId" text NOT NULL,
	"proposalId" text,
	"versionId" text,
	"type" text NOT NULL,
	"dedupeKey" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"readAt" timestamp with time zone,
	CONSTRAINT "in_app_notification_dedupeKey_unique" UNIQUE("dedupeKey"),
	CONSTRAINT "in_app_notification_type_chk" CHECK ("in_app_notification"."type" IN ('payment_reported', 'payment_confirmed', 'payment_disputed', 'unreviewed_report_reminder', 'refund_requested', 'refunded')),
	CONSTRAINT "in_app_notification_title_chk" CHECK (char_length(btrim("in_app_notification"."title")) > 0 AND char_length("in_app_notification"."title") <= 200),
	CONSTRAINT "in_app_notification_body_chk" CHECK (char_length(btrim("in_app_notification"."body")) > 0 AND char_length("in_app_notification"."body") <= 1000)
);
--> statement-breakpoint
CREATE TABLE "notification_preference" (
	"userId" text PRIMARY KEY NOT NULL,
	"paymentActivityEnabled" boolean DEFAULT true NOT NULL,
	"reminderEnabled" boolean DEFAULT true NOT NULL,
	"reminderAfterHours" integer DEFAULT 24 NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_preference_hours_chk" CHECK ("notification_preference"."reminderAfterHours" >= 1 AND "notification_preference"."reminderAfterHours" <= 168)
);
--> statement-breakpoint
CREATE TABLE "purchase_early_ack" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "purchase_early_ack_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"proposalId" text NOT NULL,
	"versionId" text NOT NULL,
	"buyerUserId" text NOT NULL,
	"outstandingCents" integer NOT NULL,
	"unpaidCount" integer NOT NULL,
	"disputedCount" integer NOT NULL,
	"partialCount" integer NOT NULL,
	"reportedUnconfirmedCount" integer NOT NULL,
	"reason" text,
	"acknowledgedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"idempotencyKey" text NOT NULL,
	"requestHash" text NOT NULL,
	CONSTRAINT "purchase_early_ack_seq_unique" UNIQUE("seq"),
	CONSTRAINT "purchase_early_ack_idempotencyKey_unique" UNIQUE("idempotencyKey"),
	CONSTRAINT "purchase_early_ack_outstanding_chk" CHECK ("purchase_early_ack"."outstandingCents" >= 0),
	CONSTRAINT "purchase_early_ack_unpaid_chk" CHECK ("purchase_early_ack"."unpaidCount" >= 0),
	CONSTRAINT "purchase_early_ack_disputed_chk" CHECK ("purchase_early_ack"."disputedCount" >= 0),
	CONSTRAINT "purchase_early_ack_partial_chk" CHECK ("purchase_early_ack"."partialCount" >= 0),
	CONSTRAINT "purchase_early_ack_reported_chk" CHECK ("purchase_early_ack"."reportedUnconfirmedCount" >= 0),
	CONSTRAINT "purchase_early_ack_reason_chk" CHECK ("purchase_early_ack"."reason" IS NULL OR char_length("purchase_early_ack"."reason") <= 300)
);
--> statement-breakpoint
ALTER TABLE "in_app_notification" ADD CONSTRAINT "in_app_notification_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "in_app_notification" ADD CONSTRAINT "in_app_notification_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "in_app_notification" ADD CONSTRAINT "in_app_notification_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_preference" ADD CONSTRAINT "notification_preference_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_early_ack" ADD CONSTRAINT "purchase_early_ack_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_early_ack" ADD CONSTRAINT "purchase_early_ack_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_early_ack" ADD CONSTRAINT "purchase_early_ack_buyerUserId_user_id_fk" FOREIGN KEY ("buyerUserId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "in_app_notification_user_created_idx" ON "in_app_notification" USING btree ("userId","createdAt","id");--> statement-breakpoint
CREATE INDEX "in_app_notification_proposal_idx" ON "in_app_notification" USING btree ("proposalId");--> statement-breakpoint
CREATE INDEX "purchase_early_ack_proposal_version_idx" ON "purchase_early_ack" USING btree ("proposalId","versionId","seq");--> statement-breakpoint
CREATE TRIGGER "purchase_early_ack_append_only" BEFORE UPDATE OR DELETE ON "purchase_early_ack" FOR EACH ROW EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "purchase_early_ack_no_truncate" BEFORE TRUNCATE ON "purchase_early_ack" FOR EACH STATEMENT EXECUTE FUNCTION "reject_append_only_mutation"();