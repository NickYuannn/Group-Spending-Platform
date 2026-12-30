CREATE TABLE "recurring_instance" (
	"id" text PRIMARY KEY NOT NULL,
	"templateId" text NOT NULL,
	"templateVersion" integer NOT NULL,
	"billingPeriod" text NOT NULL,
	"scheduledDate" date NOT NULL,
	"status" text NOT NULL,
	"expenseId" text,
	"recordedTotalCents" integer,
	"billReference" text,
	"alreadyPaid" boolean DEFAULT false NOT NULL,
	"payoutSnapshot" jsonb,
	"createdBy" text,
	"createdAt" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "recurring_instance_period_chk" CHECK ("recurring_instance"."billingPeriod" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "recurring_instance_status_chk" CHECK ("recurring_instance"."status" IN ('NEEDS_AMOUNT', 'NEEDS_APPROVAL', 'LOCKED', 'DECLINED', 'MISSED_REVIEW', 'SKIPPED')),
	CONSTRAINT "recurring_instance_amount_chk" CHECK ("recurring_instance"."recordedTotalCents" IS NULL OR "recurring_instance"."recordedTotalCents" > 0),
	CONSTRAINT "recurring_instance_recorded_total_chk" CHECK ("recurring_instance"."recordedTotalCents" IS NOT NULL OR "recurring_instance"."status" IN ('NEEDS_AMOUNT', 'MISSED_REVIEW', 'SKIPPED')),
	CONSTRAINT "recurring_instance_expense_chk" CHECK (("recurring_instance"."expenseId" IS NULL AND "recurring_instance"."status" <> 'LOCKED') OR ("recurring_instance"."expenseId" IS NOT NULL AND "recurring_instance"."status" = 'LOCKED')),
	CONSTRAINT "recurring_instance_bill_ref_chk" CHECK ("recurring_instance"."billReference" IS NULL OR char_length("recurring_instance"."billReference") <= 300),
	CONSTRAINT "recurring_instance_payout_chk" CHECK ("recurring_instance"."payoutSnapshot" IS NULL OR jsonb_typeof("recurring_instance"."payoutSnapshot") = 'object')
);
--> statement-breakpoint
CREATE TABLE "recurring_instance_approval" (
	"instanceId" text NOT NULL,
	"participantKey" text NOT NULL,
	"decision" text NOT NULL,
	"decidedAt" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "recurring_instance_approval_instanceId_participantKey_pk" PRIMARY KEY("instanceId","participantKey"),
	CONSTRAINT "recurring_instance_approval_decision_chk" CHECK ("recurring_instance_approval"."decision" IN ('approve', 'decline'))
);
--> statement-breakpoint
CREATE TABLE "recurring_instance_attachment" (
	"instanceId" text PRIMARY KEY NOT NULL,
	"image" "bytea" NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	CONSTRAINT "recurring_instance_attachment_size_chk" CHECK (octet_length("recurring_instance_attachment"."image") BETWEEN 1 AND 1048576)
);
--> statement-breakpoint
ALTER TABLE "recurring_template" ADD COLUMN "lastActivatedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recurring_instance" ADD CONSTRAINT "recurring_instance_templateId_recurring_template_id_fk" FOREIGN KEY ("templateId") REFERENCES "public"."recurring_template"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_instance" ADD CONSTRAINT "recurring_instance_expenseId_receipt_expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES "public"."receipt_expense"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_instance" ADD CONSTRAINT "recurring_instance_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_instance" ADD CONSTRAINT "recurring_instance_revision_fk" FOREIGN KEY ("templateId","templateVersion") REFERENCES "public"."recurring_revision"("templateId","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_instance_approval" ADD CONSTRAINT "recurring_instance_approval_instanceId_recurring_instance_id_fk" FOREIGN KEY ("instanceId") REFERENCES "public"."recurring_instance"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_instance_attachment" ADD CONSTRAINT "recurring_instance_attachment_instanceId_recurring_instance_id_fk" FOREIGN KEY ("instanceId") REFERENCES "public"."recurring_instance"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "recurring_instance_template_period_uidx" ON "recurring_instance" USING btree ("templateId","billingPeriod");--> statement-breakpoint
CREATE UNIQUE INDEX "recurring_instance_expense_uidx" ON "recurring_instance" USING btree ("expenseId") WHERE "recurring_instance"."expenseId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "recurring_instance_attachment_expiry_idx" ON "recurring_instance_attachment" USING btree ("expiresAt");