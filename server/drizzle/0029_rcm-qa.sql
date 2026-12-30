DROP INDEX "rcm_entries_call_uq";--> statement-breakpoint
ALTER TABLE "rcm_entries" ADD COLUMN "kind" varchar(8) DEFAULT 'tl' NOT NULL;--> statement-breakpoint
ALTER TABLE "rcm_entries" ADD COLUMN "lead_utilization" varchar(40);--> statement-breakpoint
ALTER TABLE "rcm_entries" ADD COLUMN "qa_status" varchar(40);--> statement-breakpoint
CREATE UNIQUE INDEX "rcm_entries_call_uq" ON "rcm_entries" USING btree ("call_id","kind") WHERE "rcm_entries"."call_id" is not null;--> statement-breakpoint
-- the QA team fills its own monitoring sheet
UPDATE "roles"
   SET "permissions" = "permissions" || '["rcm.qa"]'::jsonb
 WHERE "is_system" = true AND "name" IN ('company_admin', 'qa_manager', 'qa_reviewer', 're_evaluator')
   AND NOT "permissions" ? 'rcm.qa';
