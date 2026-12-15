ALTER TABLE "evaluations" ADD COLUMN "re_evaluated_by" uuid;--> statement-breakpoint
ALTER TABLE "evaluations" ADD COLUMN "re_evaluated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "evaluations" ADD CONSTRAINT "evaluations_re_evaluated_by_users_id_fk" FOREIGN KEY ("re_evaluated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- the Re-evaluator role, for every company and as a platform template
INSERT INTO "roles" ("company_id", "name", "description", "permissions", "is_system")
SELECT c."id", 're_evaluator', 'Re-scores completed evaluations; the original reviewer stays on record',
       '["dashboard.view","queues.view","calls.view","recordings.play","qa.view","qa.reevaluate"]'::jsonb, true
  FROM (SELECT "id" FROM "companies" UNION ALL SELECT NULL::uuid) c
 WHERE NOT EXISTS (SELECT 1 FROM "roles" r WHERE r."name" = 're_evaluator' AND r."company_id" IS NOT DISTINCT FROM c."id");
