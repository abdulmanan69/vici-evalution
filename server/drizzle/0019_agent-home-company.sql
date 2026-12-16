ALTER TABLE "vici_agents" ADD COLUMN "home_company_id" uuid;--> statement-breakpoint
ALTER TABLE "vici_agents" ADD CONSTRAINT "vici_agents_home_company_id_companies_id_fk" FOREIGN KEY ("home_company_id") REFERENCES "public"."companies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vici_agents_home_company_idx" ON "vici_agents" USING btree ("home_company_id");