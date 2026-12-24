CREATE TABLE "audit_event" (
	"id" text PRIMARY KEY NOT NULL,
	"proposalId" text NOT NULL,
	"versionId" text,
	"actorId" text NOT NULL,
	"action" text NOT NULL,
	"environment" text DEFAULT 'sandbox' NOT NULL,
	"isSimulated" boolean DEFAULT true NOT NULL,
	"details" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_event_environment_chk" CHECK ("audit_event"."environment" = 'sandbox'),
	CONSTRAINT "audit_event_simulated_chk" CHECK ("audit_event"."isSimulated" = true),
	CONSTRAINT "audit_event_action_chk" CHECK (char_length(btrim("audit_event"."action")) > 0)
);
--> statement-breakpoint
CREATE TABLE "funding_event" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "funding_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"proposalId" text NOT NULL,
	"versionId" text NOT NULL,
	"contributionId" text NOT NULL,
	"userId" text NOT NULL,
	"idempotencyKey" text NOT NULL,
	"requestHash" text NOT NULL,
	"providerRef" text NOT NULL,
	"eventType" text NOT NULL,
	"amountCents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"environment" text DEFAULT 'sandbox' NOT NULL,
	"isSimulated" boolean DEFAULT true NOT NULL,
	"reason" text,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "funding_event_seq_unique" UNIQUE("seq"),
	CONSTRAINT "funding_event_idempotencyKey_unique" UNIQUE("idempotencyKey"),
	CONSTRAINT "funding_event_currency_chk" CHECK ("funding_event"."currency" = 'USD'),
	CONSTRAINT "funding_event_amount_chk" CHECK ("funding_event"."amountCents" > 0),
	CONSTRAINT "funding_event_environment_chk" CHECK ("funding_event"."environment" = 'sandbox'),
	CONSTRAINT "funding_event_simulated_chk" CHECK ("funding_event"."isSimulated" = true),
	CONSTRAINT "funding_event_type_chk" CHECK ("funding_event"."eventType" IN ('pending', 'succeeded', 'failed', 'refund_pending', 'refunded'))
);
--> statement-breakpoint
CREATE TABLE "ledger_entry" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "ledger_entry_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"proposalId" text NOT NULL,
	"versionId" text NOT NULL,
	"contributionId" text NOT NULL,
	"eventId" text NOT NULL,
	"userId" text NOT NULL,
	"entryKind" text NOT NULL,
	"direction" text NOT NULL,
	"amountCents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"environment" text DEFAULT 'sandbox' NOT NULL,
	"isSimulated" boolean DEFAULT true NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entry_seq_unique" UNIQUE("seq"),
	CONSTRAINT "ledger_entry_eventId_unique" UNIQUE("eventId"),
	CONSTRAINT "ledger_entry_currency_chk" CHECK ("ledger_entry"."currency" = 'USD'),
	CONSTRAINT "ledger_entry_amount_chk" CHECK ("ledger_entry"."amountCents" > 0),
	CONSTRAINT "ledger_entry_environment_chk" CHECK ("ledger_entry"."environment" = 'sandbox'),
	CONSTRAINT "ledger_entry_simulated_chk" CHECK ("ledger_entry"."isSimulated" = true),
	CONSTRAINT "ledger_entry_kind_chk" CHECK ("ledger_entry"."entryKind" IN ('deposit_pending', 'deposit_succeeded', 'deposit_failed', 'refund_pending', 'refund_succeeded')),
	CONSTRAINT "ledger_entry_direction_chk" CHECK ("ledger_entry"."direction" IN ('credit', 'debit', 'memo')),
	CONSTRAINT "ledger_entry_kind_direction_chk" CHECK (("ledger_entry"."entryKind" = 'deposit_pending' AND "ledger_entry"."direction" = 'memo') OR ("ledger_entry"."entryKind" = 'deposit_succeeded' AND "ledger_entry"."direction" = 'credit') OR ("ledger_entry"."entryKind" = 'deposit_failed' AND "ledger_entry"."direction" = 'memo') OR ("ledger_entry"."entryKind" = 'refund_pending' AND "ledger_entry"."direction" = 'memo') OR ("ledger_entry"."entryKind" = 'refund_succeeded' AND "ledger_entry"."direction" = 'debit'))
);
--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "fundingVersionId" text;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "fundingStartedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "fundingExpiresAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "cancelledAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "expiredAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_actorId_user_id_fk" FOREIGN KEY ("actorId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funding_event" ADD CONSTRAINT "funding_event_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funding_event" ADD CONSTRAINT "funding_event_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funding_event" ADD CONSTRAINT "funding_event_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funding_event" ADD CONSTRAINT "funding_event_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_eventId_funding_event_id_fk" FOREIGN KEY ("eventId") REFERENCES "public"."funding_event"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_event_proposal_idx" ON "audit_event" USING btree ("proposalId","createdAt","id");--> statement-breakpoint
CREATE INDEX "audit_event_actor_idx" ON "audit_event" USING btree ("actorId");--> statement-breakpoint
CREATE INDEX "funding_event_proposal_version_idx" ON "funding_event" USING btree ("proposalId","versionId","seq");--> statement-breakpoint
CREATE INDEX "funding_event_contribution_idx" ON "funding_event" USING btree ("contributionId");--> statement-breakpoint
CREATE INDEX "funding_event_user_idx" ON "funding_event" USING btree ("userId");--> statement-breakpoint
CREATE INDEX "ledger_entry_proposal_version_idx" ON "ledger_entry" USING btree ("proposalId","versionId","seq");--> statement-breakpoint
CREATE INDEX "ledger_entry_contribution_idx" ON "ledger_entry" USING btree ("contributionId");--> statement-breakpoint
CREATE INDEX "ledger_entry_user_idx" ON "ledger_entry" USING btree ("userId");--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_fundingVersionId_proposal_version_id_fk" FOREIGN KEY ("fundingVersionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "reject_append_only_mutation"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "funding_event_append_only" BEFORE UPDATE OR DELETE ON "funding_event" FOR EACH ROW EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "ledger_entry_append_only" BEFORE UPDATE OR DELETE ON "ledger_entry" FOR EACH ROW EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "audit_event_append_only" BEFORE UPDATE OR DELETE ON "audit_event" FOR EACH ROW EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "funding_event_no_truncate" BEFORE TRUNCATE ON "funding_event" FOR EACH STATEMENT EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "ledger_entry_no_truncate" BEFORE TRUNCATE ON "ledger_entry" FOR EACH STATEMENT EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "audit_event_no_truncate" BEFORE TRUNCATE ON "audit_event" FOR EACH STATEMENT EXECUTE FUNCTION "reject_append_only_mutation"();