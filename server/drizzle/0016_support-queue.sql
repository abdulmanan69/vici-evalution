-- Support queue: answered calls of customer-support in-groups, with the
-- customer's own number (forwarded calls all arrive from one number).
-- Additive: new enum values, new columns, one index narrowed to the sale
-- kinds it always meant. The new enum value is not used as a literal here
-- (same transaction), so the support index is "none of the older kinds".
ALTER TYPE "public"."queue_status" ADD VALUE IF NOT EXISTS 'support';--> statement-breakpoint
ALTER TYPE "public"."transfer_kind" ADD VALUE IF NOT EXISTS 'support';--> statement-breakpoint
DROP INDEX "transfers_sale_only_uq";--> statement-breakpoint
ALTER TABLE "ingroups" ADD COLUMN "is_support" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "customer_phone" varchar(24);--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "customer_phone_source" varchar(12);--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "support_notes" text;--> statement-breakpoint
CREATE UNIQUE INDEX "transfers_support_call_uq" ON "transfers" USING btree ("closer_call_id") WHERE "transfers"."kind" not in ('transfer', 'callback_sale', 'inbound_sale');--> statement-breakpoint
CREATE INDEX "transfers_customer_phone_idx" ON "transfers" USING btree ("customer_phone") WHERE "transfers"."customer_phone" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "transfers_sale_only_uq" ON "transfers" USING btree ("closer_call_id") WHERE "transfers"."kind" in ('callback_sale', 'inbound_sale');