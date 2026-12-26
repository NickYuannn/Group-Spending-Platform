CREATE TABLE "settlement_event" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "settlement_event_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"subjectType" text DEFAULT 'proposal' NOT NULL,
	"subjectId" text NOT NULL,
	"proposalId" text,
	"versionId" text,
	"settlementId" text,
	"recipientSnapshotId" text,
	"payerParticipantId" text NOT NULL,
	"recipientUserId" text NOT NULL,
	"eventType" text NOT NULL,
	"attribution" text NOT NULL,
	"direction" text NOT NULL,
	"amountCents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"mode" text DEFAULT 'pilot' NOT NULL,
	"isSimulated" boolean DEFAULT false NOT NULL,
	"bankVerified" boolean DEFAULT false NOT NULL,
	"method" text,
	"reference" text,
	"note" text,
	"occurredAt" timestamp with time zone,
	"actorUserId" text,
	"actorParticipantId" text,
	"idempotencyKey" text NOT NULL,
	"requestHash" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlement_event_seq_unique" UNIQUE("seq"),
	CONSTRAINT "settlement_event_idempotencyKey_unique" UNIQUE("idempotencyKey"),
	CONSTRAINT "settlement_event_subject_type_chk" CHECK ("settlement_event"."subjectType" IN ('proposal', 'receipt')),
	CONSTRAINT "settlement_event_subject_proposal_chk" CHECK (("settlement_event"."subjectType" = 'proposal' AND "settlement_event"."proposalId" IS NOT NULL AND "settlement_event"."versionId" IS NOT NULL AND "settlement_event"."proposalId" = "settlement_event"."subjectId") OR ("settlement_event"."subjectType" = 'receipt' AND "settlement_event"."proposalId" IS NULL)),
	CONSTRAINT "settlement_event_mode_chk" CHECK ("settlement_event"."mode" = 'pilot' AND "settlement_event"."isSimulated" = false AND "settlement_event"."bankVerified" = false),
	CONSTRAINT "settlement_event_currency_chk" CHECK ("settlement_event"."currency" = 'USD'),
	CONSTRAINT "settlement_event_type_chk" CHECK ("settlement_event"."eventType" IN ('reported', 'confirmed', 'disputed', 'recipient_recorded', 'corrected', 'refund_requested', 'refunded')),
	CONSTRAINT "settlement_event_attribution_chk" CHECK ("settlement_event"."attribution" IN ('participant_reported', 'recipient_recorded', 'recipient_confirmed', 'recipient_disputed', 'recipient_correction', 'participant_refund_requested', 'recipient_refund_requested', 'recipient_refunded')),
	CONSTRAINT "settlement_event_direction_chk" CHECK (("settlement_event"."eventType" = 'reported' AND "settlement_event"."direction" = 'memo') OR ("settlement_event"."eventType" IN ('confirmed', 'recipient_recorded') AND "settlement_event"."direction" = 'credit') OR ("settlement_event"."eventType" = 'corrected' AND "settlement_event"."direction" IN ('credit', 'debit')) OR ("settlement_event"."eventType" = 'refunded' AND "settlement_event"."direction" = 'debit') OR ("settlement_event"."eventType" IN ('disputed', 'refund_requested') AND "settlement_event"."direction" = 'memo')),
	CONSTRAINT "settlement_event_amount_chk" CHECK (("settlement_event"."eventType" IN ('reported', 'confirmed', 'recipient_recorded', 'corrected', 'refund_requested', 'refunded') AND "settlement_event"."amountCents" > 0) OR ("settlement_event"."eventType" = 'disputed' AND "settlement_event"."amountCents" >= 0)),
	CONSTRAINT "settlement_event_method_chk" CHECK ("settlement_event"."method" IS NULL OR "settlement_event"."method" IN ('venmo', 'paypal', 'cashapp', 'zelle', 'paypal_pool', 'cash', 'other')),
	CONSTRAINT "settlement_event_reference_chk" CHECK ("settlement_event"."reference" IS NULL OR char_length("settlement_event"."reference") <= 200),
	CONSTRAINT "settlement_event_note_chk" CHECK ("settlement_event"."note" IS NULL OR char_length("settlement_event"."note") <= 500),
	CONSTRAINT "settlement_event_actor_chk" CHECK ("settlement_event"."actorUserId" IS NOT NULL OR "settlement_event"."actorParticipantId" IS NOT NULL),
	CONSTRAINT "settlement_event_recipient_actor_chk" CHECK ("settlement_event"."eventType" IN ('reported', 'refund_requested') OR ("settlement_event"."actorUserId" IS NOT NULL AND "settlement_event"."actorUserId" = "settlement_event"."recipientUserId")),
	CONSTRAINT "settlement_event_type_attribution_chk" CHECK (("settlement_event"."eventType" = 'reported' AND "settlement_event"."attribution" = 'participant_reported') OR ("settlement_event"."eventType" = 'confirmed' AND "settlement_event"."attribution" = 'recipient_confirmed') OR ("settlement_event"."eventType" = 'disputed' AND "settlement_event"."attribution" = 'recipient_disputed') OR ("settlement_event"."eventType" = 'recipient_recorded' AND "settlement_event"."attribution" = 'recipient_recorded') OR ("settlement_event"."eventType" = 'corrected' AND "settlement_event"."attribution" = 'recipient_correction') OR ("settlement_event"."eventType" = 'refund_requested' AND "settlement_event"."attribution" IN ('participant_refund_requested', 'recipient_refund_requested')) OR ("settlement_event"."eventType" = 'refunded' AND "settlement_event"."attribution" = 'recipient_refunded'))
);
--> statement-breakpoint
ALTER TABLE "settlement_event" ADD CONSTRAINT "settlement_event_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_event" ADD CONSTRAINT "settlement_event_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_event" ADD CONSTRAINT "settlement_event_settlementId_settlement_id_fk" FOREIGN KEY ("settlementId") REFERENCES "public"."settlement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_event" ADD CONSTRAINT "settlement_event_recipientSnapshotId_payment_recipient_snapshot_id_fk" FOREIGN KEY ("recipientSnapshotId") REFERENCES "public"."payment_recipient_snapshot"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_event" ADD CONSTRAINT "settlement_event_payerParticipantId_transaction_participant_id_fk" FOREIGN KEY ("payerParticipantId") REFERENCES "public"."transaction_participant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_event" ADD CONSTRAINT "settlement_event_recipientUserId_user_id_fk" FOREIGN KEY ("recipientUserId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_event" ADD CONSTRAINT "settlement_event_actorUserId_user_id_fk" FOREIGN KEY ("actorUserId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_event" ADD CONSTRAINT "settlement_event_actorParticipantId_transaction_participant_id_fk" FOREIGN KEY ("actorParticipantId") REFERENCES "public"."transaction_participant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "settlement_event_proposal_version_idx" ON "settlement_event" USING btree ("proposalId","versionId","seq");--> statement-breakpoint
CREATE INDEX "settlement_event_subject_idx" ON "settlement_event" USING btree ("subjectType","subjectId","seq");--> statement-breakpoint
CREATE INDEX "settlement_event_payer_idx" ON "settlement_event" USING btree ("payerParticipantId","seq");--> statement-breakpoint
CREATE INDEX "settlement_event_settlement_idx" ON "settlement_event" USING btree ("settlementId");--> statement-breakpoint
CREATE TRIGGER "settlement_event_append_only" BEFORE UPDATE OR DELETE ON "settlement_event" FOR EACH ROW EXECUTE FUNCTION "reject_append_only_mutation"();--> statement-breakpoint
CREATE TRIGGER "settlement_event_no_truncate" BEFORE TRUNCATE ON "settlement_event" FOR EACH STATEMENT EXECUTE FUNCTION "reject_append_only_mutation"();