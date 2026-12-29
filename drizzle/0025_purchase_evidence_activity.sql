CREATE TABLE "purchase_activity" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "purchase_activity_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"proposalId" text NOT NULL,
	"versionId" text NOT NULL,
	"actorId" text NOT NULL,
	"actorRole" text NOT NULL,
	"action" text NOT NULL,
	"mode" text,
	"payerParticipantId" text,
	"previousStatus" text,
	"nextStatus" text,
	"createdAt" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "purchase_activity_mode_chk" CHECK ("purchase_activity"."mode" IS NULL OR "purchase_activity"."mode" IN ('sandbox', 'pilot')),
	CONSTRAINT "purchase_activity_role_chk" CHECK ("purchase_activity"."actorRole" IN ('organizer', 'buyer', 'participant', 'guest', 'system'))
);
--> statement-breakpoint
CREATE TABLE "purchase_attachment" (
	"purchaseRecordId" text PRIMARY KEY NOT NULL,
	"image" "bytea" NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	CONSTRAINT "purchase_attachment_size_chk" CHECK (octet_length("purchase_attachment"."image") BETWEEN 1 AND 1048576)
);
--> statement-breakpoint
ALTER TABLE "proposal_version" ADD COLUMN "revisionGuestActorId" text;--> statement-breakpoint
ALTER TABLE "purchase_record" ADD COLUMN "merchant" text;--> statement-breakpoint
ALTER TABLE "purchase_record" ADD COLUMN "purchasedOn" date;--> statement-breakpoint
ALTER TABLE "audit_event" ADD COLUMN "statusTransition" jsonb;--> statement-breakpoint
ALTER TABLE "purchase_activity" ADD CONSTRAINT "purchase_activity_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_activity" ADD CONSTRAINT "purchase_activity_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_activity" ADD CONSTRAINT "purchase_activity_payerParticipantId_transaction_participant_id_fk" FOREIGN KEY ("payerParticipantId") REFERENCES "public"."transaction_participant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_attachment" ADD CONSTRAINT "purchase_attachment_purchaseRecordId_purchase_record_id_fk" FOREIGN KEY ("purchaseRecordId") REFERENCES "public"."purchase_record"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "purchase_activity_proposal_seq_idx" ON "purchase_activity" USING btree ("proposalId","seq");--> statement-breakpoint
CREATE INDEX "purchase_attachment_expiry_idx" ON "purchase_attachment" USING btree ("expiresAt");--> statement-breakpoint
ALTER TABLE "purchase_record" ADD CONSTRAINT "purchase_record_merchant_chk" CHECK ("purchase_record"."merchant" IS NULL OR char_length(btrim("purchase_record"."merchant")) BETWEEN 1 AND 200);
--> statement-breakpoint
CREATE FUNCTION purchase_activity_actor_role(actor text, guest boolean, buyer text, organizer text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN guest THEN 'guest' WHEN actor = buyer THEN 'buyer'
              WHEN actor = organizer THEN 'organizer' ELSE 'participant' END;
$$;
--> statement-breakpoint
CREATE FUNCTION purchase_activity_visible_audit(action text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT action IN (
    'checkout.opened', 'checkout.purchase_recorded', 'checkout.purchase_reported',
    'readiness.early_purchase_acknowledged', 'funding.started', 'funding.ready_for_checkout',
    'funding.cancelled', 'funding.expired',
    'funding.refunds_all_completed', 'settlement.sandbox_settled', 'proposal.cancelled'
  );
$$;
--> statement-breakpoint
-- Copy only events the application actually persisted. Old overwritten decisions
-- and legacy revisions without reliable actor attribution cannot be reconstructed.
INSERT INTO purchase_activity (
  "proposalId", "versionId", "actorId", "actorRole", action, mode, "payerParticipantId", "createdAt"
)
SELECT events."proposalId", events."versionId", events."actorId", events."actorRole",
       events.action, events.mode, events."payerParticipantId", events."createdAt"
FROM (
  SELECT p.id AS "proposalId", v.id AS "versionId",
         CASE WHEN a.action = 'funding.expired' THEN 'system:funding_expiry'
              ELSE COALESCE(a."actorId", a."actorParticipantId") END AS "actorId",
         CASE WHEN a.action = 'funding.expired' THEN 'system'
              ELSE purchase_activity_actor_role(a."actorId", a."actorId" IS NULL, v."buyerId", p."createdBy") END AS "actorRole",
         a.action, a.environment AS mode, NULL::text AS "payerParticipantId", a."createdAt",
         0 AS source, NULL::bigint AS seq, a.id AS tie
  FROM audit_event a JOIN proposal p ON p.id = a."proposalId"
  JOIN proposal_version v ON v.id = a."versionId"
  WHERE purchase_activity_visible_audit(a.action)
  UNION ALL
  SELECT p.id, v.id, COALESCE(e."actorUserId", e."actorParticipantId"),
         purchase_activity_actor_role(e."actorUserId", e."actorUserId" IS NULL, v."buyerId", p."createdBy"),
         'payment.' || e."eventType", e.mode, e."payerParticipantId", e."createdAt", 1, e.seq, e.id
  FROM settlement_event e JOIN proposal p ON p.id = e."proposalId"
  JOIN proposal_version v ON v.id = e."versionId" WHERE e."subjectType" = 'proposal'
  UNION ALL
  SELECT p.id, v.id, COALESCE(d."userId", d."participantId"),
         purchase_activity_actor_role(d."userId", d."userId" IS NULL, v."buyerId", p."createdBy"),
         'decision.' || d.type, NULL, NULL, d."createdAt", 2, NULL, d."participantId"
  FROM proposal_decision d JOIN proposal_version v ON v.id = d."versionId"
  JOIN proposal p ON p.id = v."proposalId" WHERE p.status <> 'DRAFT'
) events
ORDER BY events."createdAt", events.source, events.seq, events.tie;
--> statement-breakpoint
CREATE FUNCTION capture_purchase_activity()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  proposal_id text;
  version_id text;
  actor_user text;
  actor_guest text;
  activity text;
  activity_mode text;
  system_actor boolean := false;
  payer_id text;
  previous_status text;
  next_status text;
BEGIN
  IF TG_TABLE_NAME = 'proposal' THEN
    proposal_id := NEW.id;
    previous_status := OLD.status;
    next_status := NEW.status;
    SELECT v.id, v."createdBy", v."revisionGuestActorId"
      INTO version_id, actor_user, actor_guest
      FROM proposal_version v WHERE v."proposalId" = NEW.id AND v.version = NEW."currentVersion";
    IF OLD.status = 'DRAFT' THEN
      activity := 'proposal.submitted';
    ELSIF OLD."currentVersion" <> NEW."currentVersion" THEN
      activity := 'proposal.revised';
    ELSE
      SELECT CASE WHEN a."actorRole" = 'guest' THEN NULL ELSE a."actorId" END,
             CASE WHEN a."actorRole" = 'guest' THEN a."actorId" END
        INTO actor_user, actor_guest FROM purchase_activity a
        WHERE a."proposalId" = NEW.id AND a."versionId" = version_id AND a.action LIKE 'decision.%'
        ORDER BY a.seq DESC LIMIT 1;
      activity := 'proposal.approval_status';
    END IF;
  ELSIF TG_TABLE_NAME = 'proposal_decision' THEN
    SELECT p.id INTO proposal_id FROM proposal_version v JOIN proposal p ON p.id = v."proposalId"
      WHERE v.id = NEW."versionId" AND p.status <> 'DRAFT';
    version_id := NEW."versionId";
    actor_user := NEW."userId";
    IF actor_user IS NULL THEN actor_guest := NEW."participantId"; END IF;
    activity := 'decision.' || NEW.type;
  ELSIF TG_TABLE_NAME = 'settlement_event' THEN
    proposal_id := NEW."proposalId";
    version_id := NEW."versionId";
    actor_user := NEW."actorUserId";
    IF actor_user IS NULL THEN actor_guest := NEW."actorParticipantId"; END IF;
    activity := 'payment.' || NEW."eventType";
    activity_mode := NEW.mode;
    payer_id := NEW."payerParticipantId";
  ELSE
    proposal_id := NEW."proposalId";
    version_id := NEW."versionId";
    actor_user := NEW."actorId";
    IF actor_user IS NULL THEN actor_guest := NEW."actorParticipantId"; END IF;
    system_actor := NEW.action = 'funding.expired';
    IF system_actor THEN actor_user := 'system:funding_expiry'; actor_guest := NULL; END IF;
    activity := CASE WHEN purchase_activity_visible_audit(NEW.action) THEN NEW.action ELSE 'proposal.status_changed' END;
    activity_mode := NEW.environment;
    previous_status := NEW."statusTransition" ->> 'previous';
    next_status := NEW."statusTransition" ->> 'next';
    payer_id := NEW."statusTransition" ->> 'payerParticipantId';
  END IF;

  INSERT INTO purchase_activity (
    "proposalId", "versionId", "actorId", "actorRole", action, mode, "payerParticipantId", "previousStatus", "nextStatus"
  )
  SELECT p.id, v.id, COALESCE(actor_guest, actor_user),
         CASE WHEN system_actor THEN 'system'
              ELSE purchase_activity_actor_role(actor_user, actor_guest IS NOT NULL, v."buyerId", p."createdBy") END,
         activity, activity_mode, payer_id, previous_status, next_status
  FROM proposal p JOIN proposal_version v ON v."proposalId" = p.id
  WHERE p.id = proposal_id AND v.id = version_id AND COALESCE(actor_guest, actor_user) IS NOT NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER purchase_activity_revision_capture AFTER UPDATE OF status, "currentVersion" ON proposal
FOR EACH ROW WHEN (
  NEW.status <> 'DRAFT' AND (
    NEW."currentVersion" IS DISTINCT FROM OLD."currentVersion"
    OR (NEW.status IS DISTINCT FROM OLD.status AND (OLD.status = 'DRAFT' OR NEW.status = 'APPROVED'
        OR (OLD.status = 'APPROVED' AND NEW.status = 'NEGOTIATING')))
  )
) EXECUTE FUNCTION capture_purchase_activity();
--> statement-breakpoint
CREATE TRIGGER purchase_activity_decision_capture AFTER INSERT OR UPDATE ON proposal_decision
FOR EACH ROW EXECUTE FUNCTION capture_purchase_activity();
--> statement-breakpoint
CREATE TRIGGER purchase_activity_payment_capture AFTER INSERT ON settlement_event
FOR EACH ROW WHEN (NEW."subjectType" = 'proposal') EXECUTE FUNCTION capture_purchase_activity();
--> statement-breakpoint
CREATE TRIGGER purchase_activity_audit_capture AFTER INSERT ON audit_event
FOR EACH ROW WHEN (NEW."versionId" IS NOT NULL AND (
  purchase_activity_visible_audit(NEW.action)
  OR (NEW."statusTransition" IS NOT NULL AND
      (NEW."statusTransition" ->> 'previous') IS DISTINCT FROM (NEW."statusTransition" ->> 'next'))
))
EXECUTE FUNCTION capture_purchase_activity();
--> statement-breakpoint
CREATE TRIGGER purchase_activity_append_only BEFORE UPDATE OR DELETE ON purchase_activity
FOR EACH ROW EXECUTE FUNCTION reject_append_only_mutation();
--> statement-breakpoint
CREATE TRIGGER purchase_activity_no_truncate BEFORE TRUNCATE ON purchase_activity
FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_mutation();
