CREATE TABLE "receipt_attachment" (
	"expenseId" text PRIMARY KEY NOT NULL,
	"image" "bytea" NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	CONSTRAINT "receipt_attachment_size_chk" CHECK (octet_length("receipt_attachment"."image") BETWEEN 1 AND 1048576)
);
--> statement-breakpoint
CREATE TABLE "receipt_expense" (
	"id" text PRIMARY KEY NOT NULL,
	"groupId" text NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "receipt_revision" (
	"expenseId" text NOT NULL,
	"version" integer NOT NULL,
	"merchant" text NOT NULL,
	"purchasedOn" date NOT NULL,
	"currency" text NOT NULL,
	"payerId" text NOT NULL,
	"participantIds" text[] NOT NULL,
	"items" jsonb NOT NULL,
	"discountCents" integer NOT NULL,
	"taxCents" integer NOT NULL,
	"feeCents" integer NOT NULL,
	"tipCents" integer NOT NULL,
	"totalCents" integer NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipt_revision_expenseId_version_pk" PRIMARY KEY("expenseId","version"),
	CONSTRAINT "receipt_revision_version_chk" CHECK ("receipt_revision"."version" > 0),
	CONSTRAINT "receipt_revision_usd_chk" CHECK ("receipt_revision"."currency" = 'USD'),
	CONSTRAINT "receipt_revision_amounts_chk" CHECK (least("receipt_revision"."discountCents", "receipt_revision"."taxCents", "receipt_revision"."feeCents", "receipt_revision"."tipCents", "receipt_revision"."totalCents") >= 0),
	CONSTRAINT "receipt_revision_items_chk" CHECK (jsonb_typeof("receipt_revision"."items") = 'array'),
	CONSTRAINT "receipt_revision_participants_chk" CHECK (cardinality("receipt_revision"."participantIds") BETWEEN 1 AND 100 AND "receipt_revision"."payerId" = ANY("receipt_revision"."participantIds"))
);
--> statement-breakpoint
ALTER TABLE "receipt_attachment" ADD CONSTRAINT "receipt_attachment_expenseId_receipt_expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES "public"."receipt_expense"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_expense" ADD CONSTRAINT "receipt_expense_groupId_group_id_fk" FOREIGN KEY ("groupId") REFERENCES "public"."group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_expense" ADD CONSTRAINT "receipt_expense_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_revision" ADD CONSTRAINT "receipt_revision_expenseId_receipt_expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES "public"."receipt_expense"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_revision" ADD CONSTRAINT "receipt_revision_payerId_user_id_fk" FOREIGN KEY ("payerId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_revision" ADD CONSTRAINT "receipt_revision_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receipt_attachment_expiry_idx" ON "receipt_attachment" USING btree ("expiresAt");--> statement-breakpoint
CREATE INDEX "receipt_expense_group_idx" ON "receipt_expense" USING btree ("groupId","createdAt","id");
-- Revisions are append-only. A group deletion can still cascade through its
-- expenses, which allows the receipt history to follow the group's lifecycle.
--> statement-breakpoint
CREATE FUNCTION reject_receipt_revision_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM receipt_expense WHERE id = OLD."expenseId") THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Receipt revisions are immutable' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER receipt_revision_immutable
BEFORE UPDATE OR DELETE ON receipt_revision
FOR EACH ROW EXECUTE FUNCTION reject_receipt_revision_change();
