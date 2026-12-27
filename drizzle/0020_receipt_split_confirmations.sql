CREATE TABLE "receipt_split" (
	"expenseId" text NOT NULL,
	"version" integer NOT NULL,
	"splitKey" text NOT NULL,
	"allocations" jsonb NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipt_split_expenseId_version_pk" PRIMARY KEY("expenseId","version"),
	CONSTRAINT "receipt_split_allocations_chk" CHECK (jsonb_typeof("receipt_split"."allocations") = 'array')
);
--> statement-breakpoint
CREATE TABLE "receipt_split_confirmation" (
	"expenseId" text NOT NULL,
	"version" integer NOT NULL,
	"userId" text NOT NULL,
	"acceptedPayerRole" boolean NOT NULL,
	"confirmedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipt_split_confirmation_expenseId_version_userId_pk" PRIMARY KEY("expenseId","version","userId")
);
--> statement-breakpoint
ALTER TABLE "receipt_split" ADD CONSTRAINT "receipt_split_revision_fk" FOREIGN KEY ("expenseId","version") REFERENCES "public"."receipt_revision"("expenseId","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_split_confirmation" ADD CONSTRAINT "receipt_split_confirmation_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_split_confirmation" ADD CONSTRAINT "receipt_split_confirmation_split_fk" FOREIGN KEY ("expenseId","version") REFERENCES "public"."receipt_split"("expenseId","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE TRIGGER receipt_split_immutable
BEFORE UPDATE OR DELETE ON receipt_split
FOR EACH ROW EXECUTE FUNCTION reject_receipt_revision_change();
--> statement-breakpoint
CREATE TRIGGER receipt_split_confirmation_immutable
BEFORE UPDATE OR DELETE ON receipt_split_confirmation
FOR EACH ROW EXECUTE FUNCTION reject_receipt_revision_change();
--> statement-breakpoint
CREATE TRIGGER receipt_split_no_truncate
BEFORE TRUNCATE ON receipt_split
FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_mutation();
--> statement-breakpoint
CREATE TRIGGER receipt_split_confirmation_no_truncate
BEFORE TRUNCATE ON receipt_split_confirmation
FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_mutation();
