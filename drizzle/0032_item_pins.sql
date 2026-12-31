CREATE TABLE "item_pin" (
	"id" text PRIMARY KEY NOT NULL,
	"groupId" text NOT NULL,
	"subjectType" text NOT NULL,
	"subjectId" text NOT NULL,
	"scope" text NOT NULL,
	"userId" text,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_pin_subject_type_chk" CHECK ("item_pin"."subjectType" IN ('proposal', 'receipt')),
	CONSTRAINT "item_pin_scope_chk" CHECK (("item_pin"."scope" = 'personal' AND "item_pin"."userId" IS NOT NULL) OR ("item_pin"."scope" = 'group' AND "item_pin"."userId" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "item_pin" ADD CONSTRAINT "item_pin_groupId_group_id_fk" FOREIGN KEY ("groupId") REFERENCES "public"."group"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_pin" ADD CONSTRAINT "item_pin_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_pin" ADD CONSTRAINT "item_pin_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "item_pin_group_scope_user_idx" ON "item_pin" USING btree ("subjectType","subjectId","scope","userId") WHERE "item_pin"."scope" = 'personal';--> statement-breakpoint
CREATE UNIQUE INDEX "item_pin_group_idx" ON "item_pin" USING btree ("subjectType","subjectId","scope") WHERE "item_pin"."scope" = 'group';--> statement-breakpoint
CREATE INDEX "item_pin_lookup_idx" ON "item_pin" USING btree ("groupId","scope");