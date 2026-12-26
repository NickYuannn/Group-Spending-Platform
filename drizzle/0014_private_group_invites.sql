CREATE TABLE "group_guest_member" (
	"id" text PRIMARY KEY NOT NULL,
	"groupId" text NOT NULL,
	"inviteId" text NOT NULL,
	"displayName" text NOT NULL,
	"status" text NOT NULL,
	"sessionTokenHash" text NOT NULL,
	"sessionExpiresAt" timestamp with time zone NOT NULL,
	"sessionRevokedAt" timestamp with time zone,
	"approvedBy" text,
	"approvedAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_guest_member_sessionTokenHash_unique" UNIQUE("sessionTokenHash"),
	CONSTRAINT "group_guest_member_name_chk" CHECK (char_length(btrim("group_guest_member"."displayName")) > 0),
	CONSTRAINT "group_guest_member_status_chk" CHECK ("group_guest_member"."status" IN ('pending_approval', 'active', 'rejected', 'removed')),
	CONSTRAINT "group_guest_member_session_expiry_chk" CHECK ("group_guest_member"."sessionExpiresAt" > "group_guest_member"."createdAt")
);
--> statement-breakpoint
CREATE TABLE "group_invite_attempt" (
	"id" text PRIMARY KEY NOT NULL,
	"inviteId" text NOT NULL,
	"clientIpHash" text NOT NULL,
	"failed" boolean NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "private_group_invite" (
	"id" text PRIMARY KEY NOT NULL,
	"groupId" text NOT NULL,
	"tokenHash" text NOT NULL,
	"mode" text NOT NULL,
	"codeHash" text,
	"codeSalt" text,
	"maxUses" integer,
	"useCount" integer DEFAULT 0 NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"revokedAt" timestamp with time zone,
	"revokedBy" text,
	CONSTRAINT "private_group_invite_tokenHash_unique" UNIQUE("tokenHash"),
	CONSTRAINT "private_group_invite_mode_chk" CHECK ("private_group_invite"."mode" IN ('link_only', 'code_required', 'approval_required', 'code_and_approval')),
	CONSTRAINT "private_group_invite_code_chk" CHECK (("private_group_invite"."mode" IN ('code_required', 'code_and_approval') AND "private_group_invite"."codeHash" IS NOT NULL AND "private_group_invite"."codeSalt" IS NOT NULL) OR ("private_group_invite"."mode" IN ('link_only', 'approval_required') AND "private_group_invite"."codeHash" IS NULL AND "private_group_invite"."codeSalt" IS NULL)),
	CONSTRAINT "private_group_invite_max_uses_chk" CHECK ("private_group_invite"."maxUses" IS NULL OR "private_group_invite"."maxUses" >= 1),
	CONSTRAINT "private_group_invite_use_count_chk" CHECK ("private_group_invite"."useCount" >= 0 AND ("private_group_invite"."maxUses" IS NULL OR "private_group_invite"."useCount" <= "private_group_invite"."maxUses")),
	CONSTRAINT "private_group_invite_expiry_chk" CHECK ("private_group_invite"."expiresAt" > "private_group_invite"."createdAt")
);
--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD CONSTRAINT "group_guest_member_groupId_group_id_fk" FOREIGN KEY ("groupId") REFERENCES "public"."group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD CONSTRAINT "group_guest_member_inviteId_private_group_invite_id_fk" FOREIGN KEY ("inviteId") REFERENCES "public"."private_group_invite"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_guest_member" ADD CONSTRAINT "group_guest_member_approvedBy_user_id_fk" FOREIGN KEY ("approvedBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_invite_attempt" ADD CONSTRAINT "group_invite_attempt_inviteId_private_group_invite_id_fk" FOREIGN KEY ("inviteId") REFERENCES "public"."private_group_invite"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_group_invite" ADD CONSTRAINT "private_group_invite_groupId_group_id_fk" FOREIGN KEY ("groupId") REFERENCES "public"."group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_group_invite" ADD CONSTRAINT "private_group_invite_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_group_invite" ADD CONSTRAINT "private_group_invite_revokedBy_user_id_fk" FOREIGN KEY ("revokedBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "group_guest_member_group_idx" ON "group_guest_member" USING btree ("groupId");--> statement-breakpoint
CREATE INDEX "group_guest_member_invite_idx" ON "group_guest_member" USING btree ("inviteId");--> statement-breakpoint
CREATE INDEX "group_invite_attempt_invite_ip_idx" ON "group_invite_attempt" USING btree ("inviteId","clientIpHash","createdAt");--> statement-breakpoint
CREATE INDEX "group_invite_attempt_invite_time_idx" ON "group_invite_attempt" USING btree ("inviteId","createdAt");--> statement-breakpoint
CREATE INDEX "private_group_invite_group_idx" ON "private_group_invite" USING btree ("groupId");