CREATE TABLE "payment_recipient_snapshot" (
	"id" text PRIMARY KEY NOT NULL,
	"subjectType" text NOT NULL,
	"subjectId" text NOT NULL,
	"versionId" text,
	"recipientUserId" text NOT NULL,
	"recipientDisplayName" text NOT NULL,
	"methodsJson" text NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_recipient_snapshot_subject_type_chk" CHECK ("payment_recipient_snapshot"."subjectType" IN ('proposal', 'receipt')),
	CONSTRAINT "payment_recipient_snapshot_name_chk" CHECK (char_length(btrim("payment_recipient_snapshot"."recipientDisplayName")) > 0),
	CONSTRAINT "payment_recipient_snapshot_methods_chk" CHECK (char_length(btrim("payment_recipient_snapshot"."methodsJson")) > 0)
);
--> statement-breakpoint
CREATE TABLE "user_payout_method" (
	"id" text PRIMARY KEY NOT NULL,
	"userId" text NOT NULL,
	"method" text NOT NULL,
	"handle" text NOT NULL,
	"label" text,
	"isDefault" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"deletedAt" timestamp with time zone,
	CONSTRAINT "user_payout_method_method_chk" CHECK ("user_payout_method"."method" IN ('venmo', 'paypal', 'cashapp', 'zelle', 'paypal_pool')),
	CONSTRAINT "user_payout_method_handle_chk" CHECK (char_length(btrim("user_payout_method"."handle")) > 0 AND char_length("user_payout_method"."handle") <= 254),
	CONSTRAINT "user_payout_method_label_chk" CHECK ("user_payout_method"."label" IS NULL OR char_length("user_payout_method"."label") <= 80)
);
--> statement-breakpoint
ALTER TABLE "payment_recipient_snapshot" ADD CONSTRAINT "payment_recipient_snapshot_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_recipient_snapshot" ADD CONSTRAINT "payment_recipient_snapshot_recipientUserId_user_id_fk" FOREIGN KEY ("recipientUserId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_recipient_snapshot" ADD CONSTRAINT "payment_recipient_snapshot_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_payout_method" ADD CONSTRAINT "user_payout_method_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_recipient_snapshot_subject_version_idx" ON "payment_recipient_snapshot" USING btree ("subjectType","subjectId","versionId") WHERE "payment_recipient_snapshot"."versionId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "payment_recipient_snapshot_subject_idx" ON "payment_recipient_snapshot" USING btree ("subjectType","subjectId");--> statement-breakpoint
CREATE INDEX "payment_recipient_snapshot_recipient_idx" ON "payment_recipient_snapshot" USING btree ("recipientUserId");--> statement-breakpoint
CREATE INDEX "user_payout_method_user_idx" ON "user_payout_method" USING btree ("userId");--> statement-breakpoint
CREATE UNIQUE INDEX "user_payout_method_active_default_idx" ON "user_payout_method" USING btree ("userId") WHERE "user_payout_method"."deletedAt" IS NULL AND "user_payout_method"."isDefault" = true;--> statement-breakpoint
CREATE TRIGGER "payment_recipient_snapshot_append_only" BEFORE UPDATE OR DELETE ON "payment_recipient_snapshot" FOR EACH ROW EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "payment_recipient_snapshot_no_truncate" BEFORE TRUNCATE ON "payment_recipient_snapshot" FOR EACH STATEMENT EXECUTE FUNCTION "reject_append_only_mutation"();