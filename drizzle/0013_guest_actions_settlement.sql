ALTER TABLE "audit_event" ALTER COLUMN "actorId" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "settlement" ALTER COLUMN "createdBy" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_event" ADD COLUMN "actorParticipantId" text;--> statement-breakpoint
ALTER TABLE "settlement" ADD COLUMN "payerParticipantId" text;--> statement-breakpoint
ALTER TABLE "settlement" ADD COLUMN "createdByParticipantId" text;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_actorParticipantId_transaction_participant_id_fk" FOREIGN KEY ("actorParticipantId") REFERENCES "public"."transaction_participant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_payerParticipantId_transaction_participant_id_fk" FOREIGN KEY ("payerParticipantId") REFERENCES "public"."transaction_participant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_createdByParticipantId_transaction_participant_id_fk" FOREIGN KEY ("createdByParticipantId") REFERENCES "public"."transaction_participant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_actor_chk" CHECK ("audit_event"."actorId" IS NOT NULL OR "audit_event"."actorParticipantId" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_creator_chk" CHECK ("settlement"."createdBy" IS NOT NULL OR "settlement"."createdByParticipantId" IS NOT NULL);