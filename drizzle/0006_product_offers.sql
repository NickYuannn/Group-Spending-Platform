CREATE TABLE "product_offer" (
	"id" text PRIMARY KEY NOT NULL,
	"proposalId" text NOT NULL,
	"externalId" text,
	"title" text NOT NULL,
	"merchant" text NOT NULL,
	"url" text NOT NULL,
	"priceCents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"shippingStatus" text NOT NULL,
	"shippingCents" integer,
	"taxStatus" text NOT NULL,
	"taxCents" integer,
	"observedAt" timestamp with time zone NOT NULL,
	"retrievedAt" timestamp with time zone NOT NULL,
	"provenanceKind" text NOT NULL,
	"sourceName" text NOT NULL,
	"sourceUrl" text NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_offer_currency_chk" CHECK ("product_offer"."currency" = 'USD'),
	CONSTRAINT "product_offer_price_chk" CHECK ("product_offer"."priceCents" >= 0),
	CONSTRAINT "product_offer_shipping_chk" CHECK ("product_offer"."shippingStatus" IN ('known', 'unknown') AND (("product_offer"."shippingStatus" = 'known' AND "product_offer"."shippingCents" IS NOT NULL AND "product_offer"."shippingCents" >= 0) OR ("product_offer"."shippingStatus" = 'unknown' AND "product_offer"."shippingCents" IS NULL))),
	CONSTRAINT "product_offer_tax_chk" CHECK ("product_offer"."taxStatus" IN ('known', 'unknown') AND (("product_offer"."taxStatus" = 'known' AND "product_offer"."taxCents" IS NOT NULL AND "product_offer"."taxCents" >= 0) OR ("product_offer"."taxStatus" = 'unknown' AND "product_offer"."taxCents" IS NULL))),
	CONSTRAINT "product_offer_provenance_chk" CHECK ("product_offer"."provenanceKind" IN ('catalog', 'manual') AND "product_offer"."verified" = false)
);
--> statement-breakpoint
ALTER TABLE "proposal_version" ADD COLUMN "offerId" text;--> statement-breakpoint
ALTER TABLE "product_offer" ADD CONSTRAINT "product_offer_proposalId_proposal_id_fk" FOREIGN KEY ("proposalId") REFERENCES "public"."proposal"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_offer" ADD CONSTRAINT "product_offer_createdBy_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_offer_proposal_idx" ON "product_offer" USING btree ("proposalId");--> statement-breakpoint
ALTER TABLE "proposal_version" ADD CONSTRAINT "proposal_version_offerId_product_offer_id_fk" FOREIGN KEY ("offerId") REFERENCES "public"."product_offer"("id") ON DELETE no action ON UPDATE no action;