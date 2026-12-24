CREATE TABLE "affiliate_link_event" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "affiliate_link_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"eventKind" text NOT NULL,
	"offerId" text,
	"proposalId" text,
	"merchant" text NOT NULL,
	"programId" text,
	"isAffiliate" boolean DEFAULT false NOT NULL,
	"destinationUrl" text NOT NULL,
	"commissionCents" integer,
	"currency" text DEFAULT 'USD' NOT NULL,
	"idempotencyKey" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "affiliate_link_event_seq_unique" UNIQUE("seq"),
	CONSTRAINT "affiliate_link_event_idempotencyKey_unique" UNIQUE("idempotencyKey"),
	CONSTRAINT "affiliate_event_kind_chk" CHECK ("affiliate_link_event"."eventKind" IN ('click', 'confirmed_commission')),
	CONSTRAINT "affiliate_event_currency_chk" CHECK ("affiliate_link_event"."currency" = 'USD'),
	CONSTRAINT "affiliate_event_commission_chk" CHECK (("affiliate_link_event"."eventKind" = 'click' AND "affiliate_link_event"."commissionCents" IS NULL) OR ("affiliate_link_event"."eventKind" = 'confirmed_commission' AND "affiliate_link_event"."commissionCents" IS NOT NULL AND "affiliate_link_event"."commissionCents" >= 0 AND "affiliate_link_event"."isAffiliate" = true))
);
--> statement-breakpoint
CREATE TABLE "analytics_event" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "analytics_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"eventKey" text NOT NULL,
	"eventName" text NOT NULL,
	"mode" text DEFAULT 'none' NOT NULL,
	"isSimulated" boolean DEFAULT false NOT NULL,
	"groupId" text,
	"proposalId" text,
	"versionId" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_event_seq_unique" UNIQUE("seq"),
	CONSTRAINT "analytics_event_eventKey_unique" UNIQUE("eventKey"),
	CONSTRAINT "analytics_event_name_chk" CHECK ("analytics_event"."eventName" IN ('group_activated', 'proposal_created', 'proposal_approved', 'checkout_opened', 'purchase_reported', 'sandbox_settled')),
	CONSTRAINT "analytics_event_mode_chk" CHECK ("analytics_event"."mode" IN ('none', 'sandbox', 'pilot')),
	CONSTRAINT "analytics_event_sim_chk" CHECK (("analytics_event"."mode" = 'sandbox' AND "analytics_event"."isSimulated" = true) OR ("analytics_event"."mode" <> 'sandbox' AND "analytics_event"."isSimulated" = false))
);
--> statement-breakpoint
CREATE TABLE "purchase_record" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "purchase_record_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"proposalId" text NOT NULL,
	"versionId" text NOT NULL,
	"mode" text NOT NULL,
	"buyerId" text NOT NULL,
	"idempotencyKey" text NOT NULL,
	"requestHash" text NOT NULL,
	"approvedTotalCents" integer NOT NULL,
	"finalTotalCents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"merchantUrl" text NOT NULL,
	"receiptReference" text NOT NULL,
	"isSimulated" boolean NOT NULL,
	"verifiedFunds" boolean NOT NULL,
	"note" text,
	"recordedBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_record_seq_unique" UNIQUE("seq"),
	CONSTRAINT "purchase_record_idempotencyKey_unique" UNIQUE("idempotencyKey"),
	CONSTRAINT "purchase_record_mode_chk" CHECK ("purchase_record"."mode" IN ('sandbox', 'pilot')),
	CONSTRAINT "purchase_record_currency_chk" CHECK ("purchase_record"."currency" = 'USD'),
	CONSTRAINT "purchase_record_approved_chk" CHECK ("purchase_record"."approvedTotalCents" >= 0),
	CONSTRAINT "purchase_record_final_chk" CHECK ("purchase_record"."finalTotalCents" >= 0),
	CONSTRAINT "purchase_record_exact_price_chk" CHECK ("purchase_record"."finalTotalCents" = "purchase_record"."approvedTotalCents"),
	CONSTRAINT "purchase_record_mode_flags_chk" CHECK (("purchase_record"."mode" = 'sandbox' AND "purchase_record"."isSimulated" = true AND "purchase_record"."verifiedFunds" = true) OR ("purchase_record"."mode" = 'pilot' AND "purchase_record"."isSimulated" = false AND "purchase_record"."verifiedFunds" = false)),
	CONSTRAINT "purchase_record_receipt_chk" CHECK (char_length(btrim("purchase_record"."receiptReference")) > 0)
);
--> statement-breakpoint
CREATE TABLE "settlement" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "settlement_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"proposalId" text NOT NULL,
	"versionId" text NOT NULL,
	"purchaseRecordId" text NOT NULL,
	"mode" text NOT NULL,
	"recipientId" text NOT NULL,
	"payerId" text,
	"idempotencyKey" text NOT NULL,
	"requestHash" text NOT NULL,
	"amountCents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"status" text NOT NULL,
	"isSimulated" boolean NOT NULL,
	"verified" boolean NOT NULL,
	"reference" text,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlement_seq_unique" UNIQUE("seq"),
	CONSTRAINT "settlement_idempotencyKey_unique" UNIQUE("idempotencyKey"),
	CONSTRAINT "settlement_mode_chk" CHECK ("settlement"."mode" IN ('sandbox', 'pilot')),
	CONSTRAINT "settlement_currency_chk" CHECK ("settlement"."currency" = 'USD'),
	CONSTRAINT "settlement_amount_chk" CHECK ("settlement"."amountCents" > 0),
	CONSTRAINT "settlement_mode_flags_chk" CHECK (("settlement"."mode" = 'sandbox' AND "settlement"."status" = 'settled' AND "settlement"."isSimulated" = true AND "settlement"."verified" = true) OR ("settlement"."mode" = 'pilot' AND "settlement"."status" = 'self_reported_unverified' AND "settlement"."isSimulated" = false AND "settlement"."verified" = false))
);
--> statement-breakpoint
ALTER TABLE "audit_event" DROP CONSTRAINT "audit_event_environment_chk";--> statement-breakpoint
ALTER TABLE "audit_event" DROP CONSTRAINT "audit_event_simulated_chk";--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "mode" text;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "checkoutOpenedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "purchaseRecordedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "proposal" ADD COLUMN "settledAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "affiliate_link_event" ADD CONSTRAINT "affiliate_link_event_offerId_product_offer_id_fk" FOREIGN KEY ("offerId") REFERENCES "public"."product_offer"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "affiliate_link_event" ADD CONSTRAINT "affiliate_link_event_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_event" ADD CONSTRAINT "analytics_event_groupId_group_id_fk" FOREIGN KEY ("groupId") REFERENCES "public"."group"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_event" ADD CONSTRAINT "analytics_event_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_event" ADD CONSTRAINT "analytics_event_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_record" ADD CONSTRAINT "purchase_record_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_record" ADD CONSTRAINT "purchase_record_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_record" ADD CONSTRAINT "purchase_record_buyerId_user_id_fk" FOREIGN KEY ("buyerId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_record" ADD CONSTRAINT "purchase_record_recordedBy_user_id_fk" FOREIGN KEY ("recordedBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_purchaseRecordId_purchase_record_id_fk" FOREIGN KEY ("purchaseRecordId") REFERENCES "public"."purchase_record"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_recipientId_user_id_fk" FOREIGN KEY ("recipientId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_payerId_user_id_fk" FOREIGN KEY ("payerId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "affiliate_link_event_kind_idx" ON "affiliate_link_event" USING btree ("eventKind","createdAt");--> statement-breakpoint
CREATE INDEX "analytics_event_name_mode_idx" ON "analytics_event" USING btree ("eventName","mode","createdAt");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_record_proposal_version_idx" ON "purchase_record" USING btree ("proposalId","versionId");--> statement-breakpoint
CREATE INDEX "purchase_record_buyer_idx" ON "purchase_record" USING btree ("buyerId");--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_sandbox_once_idx" ON "settlement" USING btree ("proposalId","versionId") WHERE "settlement"."mode" = 'sandbox';--> statement-breakpoint
CREATE INDEX "settlement_proposal_version_idx" ON "settlement" USING btree ("proposalId","versionId","seq");--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_environment_chk" CHECK ("audit_event"."environment" IN ('sandbox', 'pilot'));--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_simulated_chk" CHECK (("audit_event"."environment" = 'sandbox' AND "audit_event"."isSimulated" = true) OR ("audit_event"."environment" = 'pilot' AND "audit_event"."isSimulated" = false));--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_mode_chk" CHECK ("proposal"."mode" IS NULL OR "proposal"."mode" IN ('sandbox', 'pilot'));--> statement-breakpoint
CREATE TRIGGER "purchase_record_append_only" BEFORE UPDATE OR DELETE ON "purchase_record" FOR EACH ROW EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "purchase_record_no_truncate" BEFORE TRUNCATE ON "purchase_record" FOR EACH STATEMENT EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "settlement_append_only" BEFORE UPDATE OR DELETE ON "settlement" FOR EACH ROW EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "settlement_no_truncate" BEFORE TRUNCATE ON "settlement" FOR EACH STATEMENT EXECUTE FUNCTION "reject_append_only_mutation"();