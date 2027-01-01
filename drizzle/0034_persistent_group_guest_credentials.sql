CREATE TABLE "group_guest_throttle" (
	"key" text PRIMARY KEY NOT NULL,
	"attempts" integer NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD COLUMN "username" text;--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD COLUMN "passwordHash" text;--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD COLUMN "recoveryKeyHash" text;--> statement-breakpoint
CREATE INDEX "group_guest_throttle_expiry_idx" ON "group_guest_throttle" USING btree ("expiresAt");--> statement-breakpoint
CREATE UNIQUE INDEX "group_guest_member_group_username_uidx" ON "group_guest_member" USING btree ("groupId","username");--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD CONSTRAINT "group_guest_member_credentials_chk" CHECK (
    ("group_guest_member"."username" IS NULL AND "group_guest_member"."passwordHash" IS NULL AND "group_guest_member"."recoveryKeyHash" IS NULL)
    OR ("group_guest_member"."username" IS NOT NULL AND "group_guest_member"."username" ~ '^[a-z0-9][a-z0-9_.-]{2,31}$'
        AND "group_guest_member"."passwordHash" IS NOT NULL AND "group_guest_member"."recoveryKeyHash" IS NOT NULL)
  );