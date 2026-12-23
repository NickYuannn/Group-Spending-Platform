CREATE TABLE "proposal_decision" (
	"versionId" text NOT NULL,
	"userId" text NOT NULL,
	"type" text NOT NULL,
	"amountCents" integer,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "proposal_version" ADD COLUMN "buyerId" text;--> statement-breakpoint
ALTER TABLE "proposal_decision" ADD CONSTRAINT "proposal_decision_versionId_proposal_version_id_fk" FOREIGN KEY ("versionId") REFERENCES "public"."proposal_version"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_decision" ADD CONSTRAINT "proposal_decision_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "proposal_decision_version_user_idx" ON "proposal_decision" USING btree ("versionId","userId");--> statement-breakpoint
ALTER TABLE "proposal_version" ADD CONSTRAINT "proposal_version_buyerId_user_id_fk" FOREIGN KEY ("buyerId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;