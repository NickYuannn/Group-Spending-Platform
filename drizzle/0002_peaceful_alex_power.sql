CREATE TABLE "proposal" (
	"id" text PRIMARY KEY NOT NULL,
	"groupId" text NOT NULL,
	"createdBy" text NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"currentVersion" integer NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "proposal_participant" (
	"versionId" text NOT NULL,
	"userId" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "proposal_version" (
	"id" text PRIMARY KEY NOT NULL,
	"proposalId" text NOT NULL,
	"version" integer NOT NULL,
	"item" text NOT NULL,
	"budgetCents" integer NOT NULL,
	"requirements" text NOT NULL,
	"productUrl" text,
	"totalCents" integer,
	"currency" text DEFAULT 'USD' NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_groupId_group_id_fk" FOREIGN KEY ("groupId") REFERENCES "public"."group"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_participant" ADD CONSTRAINT "proposal_participant_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_participant" ADD CONSTRAINT "proposal_participant_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_version" ADD CONSTRAINT "proposal_version_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_version" ADD CONSTRAINT "proposal_version_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "proposal_group_idx" ON "proposal" USING btree ("groupId");--> statement-breakpoint
CREATE UNIQUE INDEX "proposal_participant_idx" ON "proposal_participant" USING btree ("versionId","userId");--> statement-breakpoint
CREATE UNIQUE INDEX "proposal_version_number_idx" ON "proposal_version" USING btree ("proposalId","version");