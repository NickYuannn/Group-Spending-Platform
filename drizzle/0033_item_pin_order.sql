ALTER TABLE "item_pin" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "item_pin_order_idx" ON "item_pin" USING btree ("groupId","scope","userId","position");