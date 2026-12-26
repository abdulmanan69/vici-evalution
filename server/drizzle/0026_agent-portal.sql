CREATE TABLE "qa_ticket_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"actor_role" varchar(16) NOT NULL,
	"action" varchar(16) NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "qa_tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"evaluation_id" uuid NOT NULL,
	"vici_agent_id" uuid NOT NULL,
	"raised_by" uuid,
	"status" varchar(16) NOT NULL,
	"outcome" varchar(24),
	"reason" text NOT NULL,
	"rescore_reviewer_id" uuid,
	"percent_before" numeric(5, 2),
	"percent_after" numeric(5, 2),
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "vici_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "vici_agents" ADD COLUMN "can_raise_tickets" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "qa_ticket_events" ADD CONSTRAINT "qa_ticket_events_ticket_id_qa_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."qa_tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_ticket_events" ADD CONSTRAINT "qa_ticket_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_tickets" ADD CONSTRAINT "qa_tickets_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_tickets" ADD CONSTRAINT "qa_tickets_evaluation_id_evaluations_id_fk" FOREIGN KEY ("evaluation_id") REFERENCES "public"."evaluations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_tickets" ADD CONSTRAINT "qa_tickets_vici_agent_id_vici_agents_id_fk" FOREIGN KEY ("vici_agent_id") REFERENCES "public"."vici_agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_tickets" ADD CONSTRAINT "qa_tickets_raised_by_users_id_fk" FOREIGN KEY ("raised_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_tickets" ADD CONSTRAINT "qa_tickets_rescore_reviewer_id_users_id_fk" FOREIGN KEY ("rescore_reviewer_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "qa_ticket_events_ticket_idx" ON "qa_ticket_events" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "qa_tickets_company_status_idx" ON "qa_tickets" USING btree ("company_id","status");--> statement-breakpoint
CREATE INDEX "qa_tickets_agent_idx" ON "qa_tickets" USING btree ("vici_agent_id");--> statement-breakpoint
CREATE INDEX "qa_tickets_rescore_idx" ON "qa_tickets" USING btree ("rescore_reviewer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "qa_tickets_open_uq" ON "qa_tickets" USING btree ("evaluation_id") WHERE "qa_tickets"."status" <> 'closed';--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_vici_agent_id_vici_agents_id_fk" FOREIGN KEY ("vici_agent_id") REFERENCES "public"."vici_agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "users_vici_agent_uq" ON "users" USING btree ("vici_agent_id") WHERE "users"."vici_agent_id" is not null;--> statement-breakpoint
-- the Agent role (the agent portal), for every company and as a platform template
INSERT INTO "roles" ("company_id", "name", "description", "permissions", "is_system")
SELECT c."id", 'agent', 'A dialer agent: sees their own QA report after signing in with their dialer id',
       '["agent.portal"]'::jsonb, true
  FROM (SELECT "id" FROM "companies" UNION ALL SELECT NULL::uuid) c
 WHERE NOT EXISTS (SELECT 1 FROM "roles" r WHERE r."name" = 'agent' AND r."company_id" IS NOT DISTINCT FROM c."id");
--> statement-breakpoint
-- score tickets: a team lead answers first
UPDATE "roles"
   SET "permissions" = "permissions" || '["tickets.handle"]'::jsonb
 WHERE "is_system" = true AND "name" = 'team_lead'
   AND NOT "permissions" ? 'tickets.handle';
--> statement-breakpoint
-- ...then the QA manager
UPDATE "roles"
   SET "permissions" = "permissions" || '["tickets.manage"]'::jsonb
 WHERE "is_system" = true AND "name" IN ('company_admin', 'qa_manager', 're_evaluator')
   AND NOT "permissions" ? 'tickets.manage';
