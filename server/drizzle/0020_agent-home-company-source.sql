ALTER TABLE "vici_agents" ADD COLUMN "home_company_source" varchar(8);--> statement-breakpoint
-- companies set before the automatic rule existed were an admin's choice
UPDATE "vici_agents" SET "home_company_source" = 'manual' WHERE "home_company_id" IS NOT NULL;
