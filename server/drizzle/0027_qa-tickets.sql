CREATE TABLE "review_ticket_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"action" varchar(16) NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_no" serial NOT NULL,
	"company_id" uuid NOT NULL,
	"evaluation_id" uuid NOT NULL,
	"vici_agent_id" uuid,
	"lane" varchar(8) NOT NULL,
	"category" varchar(24) NOT NULL,
	"reason" text NOT NULL,
	"raised_by" uuid,
	"assigned_to" uuid,
	"status" varchar(16) DEFAULT 'open' NOT NULL,
	"decision" varchar(16),
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"resolution" text,
	"completed_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vici_agents" ALTER COLUMN "can_raise_tickets" SET DEFAULT false;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ticket_desks" jsonb;--> statement-breakpoint
ALTER TABLE "review_ticket_events" ADD CONSTRAINT "review_ticket_events_ticket_id_review_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."review_tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_ticket_events" ADD CONSTRAINT "review_ticket_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tickets" ADD CONSTRAINT "review_tickets_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tickets" ADD CONSTRAINT "review_tickets_evaluation_id_evaluations_id_fk" FOREIGN KEY ("evaluation_id") REFERENCES "public"."evaluations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tickets" ADD CONSTRAINT "review_tickets_vici_agent_id_vici_agents_id_fk" FOREIGN KEY ("vici_agent_id") REFERENCES "public"."vici_agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tickets" ADD CONSTRAINT "review_tickets_raised_by_users_id_fk" FOREIGN KEY ("raised_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tickets" ADD CONSTRAINT "review_tickets_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tickets" ADD CONSTRAINT "review_tickets_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_ticket_events_ticket_idx" ON "review_ticket_events" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "review_tickets_company_status_idx" ON "review_tickets" USING btree ("company_id","status");--> statement-breakpoint
CREATE INDEX "review_tickets_evaluation_idx" ON "review_tickets" USING btree ("evaluation_id");--> statement-breakpoint
CREATE INDEX "review_tickets_raised_idx" ON "review_tickets" USING btree ("raised_by");--> statement-breakpoint
CREATE UNIQUE INDEX "review_tickets_no_uq" ON "review_tickets" USING btree ("ticket_no");--> statement-breakpoint
-- agents: raising a score ticket is now off until someone ticks it for them
UPDATE "vici_agents" SET "can_raise_tickets" = false WHERE "can_raise_tickets" = true;
--> statement-breakpoint
-- the first ticket duties (people of the first installation; matches nothing anywhere else)
UPDATE "users" SET "ticket_desks" = '["decision"]'::jsonb
 WHERE "ticket_desks" IS NULL
   AND "id" IN ('f2d45962-e535-43a0-8035-39c2047046da', 'daea6885-5fbb-4e3c-9d0c-414ad4709a11');
--> statement-breakpoint
UPDATE "users" SET "ticket_desks" = '["closer"]'::jsonb
 WHERE "ticket_desks" IS NULL
   AND "id" = '390b7aef-2fb3-408d-bd43-f33bce7a5782';
--> statement-breakpoint
UPDATE "users" SET "ticket_desks" = '["fronter"]'::jsonb
 WHERE "ticket_desks" IS NULL
   AND "id" IN ('5114f03e-3818-403e-af9b-e2a1d4302c47', '87cbf2bd-7735-4ac2-97d8-2a8d9aeade67', '78f09c19-b06c-429b-8dbf-0655da8a46b3');
