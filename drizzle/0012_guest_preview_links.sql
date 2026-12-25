CREATE TABLE "transaction_preview_link" (
	"id" text PRIMARY KEY NOT NULL,
	"subjectType" text NOT NULL,
	"subjectId" text NOT NULL,
	"tokenHash" text NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"revokedAt" timestamp with time zone,
	"revokedBy" text,
	CONSTRAINT "transaction_preview_link_tokenHash_unique" UNIQUE("tokenHash"),
	CONSTRAINT "transaction_preview_link_subject_type_chk" CHECK ("transaction_preview_link"."subjectType" IN ('proposal', 'receipt')),
	CONSTRAINT "transaction_preview_link_expiry_chk" CHECK ("transaction_preview_link"."expiresAt" > "transaction_preview_link"."createdAt")
);
--> statement-breakpoint
ALTER TABLE "transaction_preview_link" ADD CONSTRAINT "transaction_preview_link_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_preview_link" ADD CONSTRAINT "transaction_preview_link_revokedBy_user_id_fk" FOREIGN KEY ("revokedBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "transaction_preview_link_active_subject_idx" ON "transaction_preview_link" USING btree ("subjectType","subjectId") WHERE "transaction_preview_link"."revokedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "transaction_preview_link_subject_idx" ON "transaction_preview_link" USING btree ("subjectType","subjectId");