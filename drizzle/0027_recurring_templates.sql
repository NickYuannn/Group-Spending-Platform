CREATE TABLE "recurring_consent" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "recurring_consent_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"templateId" text NOT NULL,
	"version" integer NOT NULL,
	"participantKey" text NOT NULL,
	"action" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "recurring_consent_action_chk" CHECK ("recurring_consent"."action" IN ('accept', 'decline', 'withdraw'))
);
--> statement-breakpoint
CREATE TABLE "recurring_revision" (
	"templateId" text NOT NULL,
	"version" integer NOT NULL,
	"payerId" text NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"terms" jsonb NOT NULL,
	"enrollment" jsonb NOT NULL,
	"payoutSnapshot" jsonb,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recurring_revision_templateId_version_pk" PRIMARY KEY("templateId","version"),
	CONSTRAINT "recurring_revision_version_chk" CHECK ("recurring_revision"."version" > 0),
	CONSTRAINT "recurring_revision_currency_chk" CHECK ("recurring_revision"."currency" = 'USD'),
	CONSTRAINT "recurring_revision_terms_chk" CHECK (jsonb_typeof("recurring_revision"."terms") = 'object'),
	CONSTRAINT "recurring_revision_enrollment_chk" CHECK (jsonb_typeof("recurring_revision"."enrollment") = 'object'),
	CONSTRAINT "recurring_revision_payout_chk" CHECK ("recurring_revision"."payoutSnapshot" IS NULL OR jsonb_typeof("recurring_revision"."payoutSnapshot") = 'object')
);
--> statement-breakpoint
CREATE TABLE "recurring_template" (
	"id" text PRIMARY KEY NOT NULL,
	"groupId" text NOT NULL,
	"createdBy" text NOT NULL,
	"currentVersion" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"firstActivatedAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recurring_template_current_version_chk" CHECK ("recurring_template"."currentVersion" > 0),
	CONSTRAINT "recurring_template_state_chk" CHECK ("recurring_template"."state" IN ('pending', 'active', 'paused', 'ended')),
	CONSTRAINT "recurring_template_activation_chk" CHECK ("recurring_template"."state" <> 'active' OR "recurring_template"."firstActivatedAt" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "recurring_consent" ADD CONSTRAINT "recurring_consent_revision_fk" FOREIGN KEY ("templateId","version") REFERENCES "public"."recurring_revision"("templateId","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_revision" ADD CONSTRAINT "recurring_revision_templateId_recurring_template_id_fk" FOREIGN KEY ("templateId") REFERENCES "public"."recurring_template"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_revision" ADD CONSTRAINT "recurring_revision_payerId_user_id_fk" FOREIGN KEY ("payerId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_revision" ADD CONSTRAINT "recurring_revision_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_template" ADD CONSTRAINT "recurring_template_groupId_group_id_fk" FOREIGN KEY ("groupId") REFERENCES "public"."group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_template" ADD CONSTRAINT "recurring_template_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recurring_consent_lookup_idx" ON "recurring_consent" USING btree ("templateId","version","participantKey","seq");--> statement-breakpoint
CREATE INDEX "recurring_template_group_idx" ON "recurring_template" USING btree ("groupId");
--> statement-breakpoint
CREATE FUNCTION guard_recurring_template_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."firstActivatedAt" IS NULL THEN RETURN OLD; END IF;
  ELSIF OLD."firstActivatedAt" IS NULL OR NEW."firstActivatedAt" IS NOT DISTINCT FROM OLD."firstActivatedAt" THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Approved recurring template history is protected' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER recurring_template_history BEFORE UPDATE OR DELETE ON recurring_template
FOR EACH ROW EXECUTE FUNCTION guard_recurring_template_history();
--> statement-breakpoint
CREATE TRIGGER recurring_template_no_truncate BEFORE TRUNCATE ON recurring_template
FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION guard_recurring_revision_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM recurring_template WHERE id = OLD."templateId") THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Recurring revisions and consent are append-only' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER recurring_revision_append_only BEFORE UPDATE OR DELETE ON recurring_revision
FOR EACH ROW EXECUTE FUNCTION guard_recurring_revision_history();
--> statement-breakpoint
CREATE TRIGGER recurring_revision_no_truncate BEFORE TRUNCATE ON recurring_revision
FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_mutation();
--> statement-breakpoint
CREATE TRIGGER recurring_consent_append_only BEFORE UPDATE OR DELETE ON recurring_consent
FOR EACH ROW EXECUTE FUNCTION guard_recurring_revision_history();
--> statement-breakpoint
CREATE TRIGGER recurring_consent_no_truncate BEFORE TRUNCATE ON recurring_consent
FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_mutation();