CREATE TABLE "rcm_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"call_id" uuid,
	"team_lead_user_id" uuid,
	"team_lead_name" text NOT NULL,
	"vici_agent_id" uuid,
	"agent_user" varchar(50),
	"agent_name" text,
	"phone_number" varchar(24),
	"call_date" timestamp with time zone NOT NULL,
	"length_sec" integer,
	"agent_disposition" varchar(20),
	"actual_disposition" varchar(20),
	"comments" text,
	"session_done" boolean DEFAULT false NOT NULL,
	"tl_feedback" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rcm_team_lead_agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"team_lead_user_id" uuid NOT NULL,
	"vici_agent_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rcm_entries" ADD CONSTRAINT "rcm_entries_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rcm_entries" ADD CONSTRAINT "rcm_entries_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rcm_entries" ADD CONSTRAINT "rcm_entries_team_lead_user_id_users_id_fk" FOREIGN KEY ("team_lead_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rcm_entries" ADD CONSTRAINT "rcm_entries_vici_agent_id_vici_agents_id_fk" FOREIGN KEY ("vici_agent_id") REFERENCES "public"."vici_agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rcm_team_lead_agents" ADD CONSTRAINT "rcm_team_lead_agents_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rcm_team_lead_agents" ADD CONSTRAINT "rcm_team_lead_agents_team_lead_user_id_users_id_fk" FOREIGN KEY ("team_lead_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rcm_team_lead_agents" ADD CONSTRAINT "rcm_team_lead_agents_vici_agent_id_vici_agents_id_fk" FOREIGN KEY ("vici_agent_id") REFERENCES "public"."vici_agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rcm_team_lead_agents" ADD CONSTRAINT "rcm_team_lead_agents_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rcm_entries_call_uq" ON "rcm_entries" USING btree ("call_id") WHERE "rcm_entries"."call_id" is not null;--> statement-breakpoint
CREATE INDEX "rcm_entries_company_created_idx" ON "rcm_entries" USING btree ("company_id","created_at");--> statement-breakpoint
CREATE INDEX "rcm_entries_team_lead_idx" ON "rcm_entries" USING btree ("team_lead_user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "rcm_team_lead_agent_uq" ON "rcm_team_lead_agents" USING btree ("company_id","team_lead_user_id","vici_agent_id");--> statement-breakpoint
CREATE INDEX "rcm_team_lead_agents_user_idx" ON "rcm_team_lead_agents" USING btree ("team_lead_user_id");--> statement-breakpoint
-- the Team lead role, for every company and as a platform template
INSERT INTO "roles" ("company_id", "name", "description", "permissions", "is_system")
SELECT c."id", 'team_lead', 'Listens to random calls of their agents and fills the call monitoring sheet',
       '["recordings.play","rcm.review"]'::jsonb, true
  FROM (SELECT "id" FROM "companies" UNION ALL SELECT NULL::uuid) c
 WHERE NOT EXISTS (SELECT 1 FROM "roles" r WHERE r."name" = 'team_lead' AND r."company_id" IS NOT DISTINCT FROM c."id");
--> statement-breakpoint
-- managers set which agents a team lead covers and read every sheet
UPDATE "roles"
   SET "permissions" = "permissions" || '["rcm.manage"]'::jsonb
 WHERE "is_system" = true AND "name" IN ('company_admin', 'qa_manager', 're_evaluator')
   AND NOT "permissions" ? 'rcm.manage';
--> statement-breakpoint
UPDATE "roles"
   SET "permissions" = "permissions" || '["rcm.review"]'::jsonb
 WHERE "is_system" = true AND "name" = 'company_admin'
   AND NOT "permissions" ? 'rcm.review';
