CREATE TABLE "direct_group_invite" (
	"id" text PRIMARY KEY NOT NULL,
	"groupId" text NOT NULL,
	"inviterId" text NOT NULL,
	"inviteeId" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"respondedAt" timestamp with time zone,
	CONSTRAINT "direct_group_invite_distinct_users_chk" CHECK ("direct_group_invite"."inviterId" <> "direct_group_invite"."inviteeId"),
	CONSTRAINT "direct_group_invite_status_chk" CHECK ("direct_group_invite"."status" IN ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE "friendship" (
	"id" text PRIMARY KEY NOT NULL,
	"requesterId" text NOT NULL,
	"addresseeId" text NOT NULL,
	"pairLow" text NOT NULL,
	"pairHigh" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "friendship_distinct_users_chk" CHECK ("friendship"."requesterId" <> "friendship"."addresseeId"),
	CONSTRAINT "friendship_pair_order_chk" CHECK ("friendship"."pairLow" COLLATE "C" < "friendship"."pairHigh" COLLATE "C"),
	CONSTRAINT "friendship_status_chk" CHECK ("friendship"."status" IN ('PENDING', 'ACCEPTED'))
);
--> statement-breakpoint
ALTER TABLE "direct_group_invite" ADD CONSTRAINT "direct_group_invite_groupId_group_id_fk" FOREIGN KEY ("groupId") REFERENCES "public"."group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_group_invite" ADD CONSTRAINT "direct_group_invite_inviterId_user_id_fk" FOREIGN KEY ("inviterId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_group_invite" ADD CONSTRAINT "direct_group_invite_inviteeId_user_id_fk" FOREIGN KEY ("inviteeId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "friendship" ADD CONSTRAINT "friendship_requesterId_user_id_fk" FOREIGN KEY ("requesterId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "friendship" ADD CONSTRAINT "friendship_addresseeId_user_id_fk" FOREIGN KEY ("addresseeId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "direct_group_invite_pending_idx" ON "direct_group_invite" USING btree ("groupId","inviteeId") WHERE "direct_group_invite"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "direct_group_invite_invitee_idx" ON "direct_group_invite" USING btree ("inviteeId");--> statement-breakpoint
CREATE UNIQUE INDEX "friendship_pair_idx" ON "friendship" USING btree ("pairLow","pairHigh");--> statement-breakpoint
CREATE INDEX "friendship_requester_idx" ON "friendship" USING btree ("requesterId");--> statement-breakpoint
CREATE INDEX "friendship_addressee_idx" ON "friendship" USING btree ("addresseeId");