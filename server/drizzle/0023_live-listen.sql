CREATE TABLE "user_dialer_phones" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"dialer_server_id" uuid NOT NULL,
	"phone_login" varchar(30) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_dialer_phones" ADD CONSTRAINT "user_dialer_phones_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_dialer_phones" ADD CONSTRAINT "user_dialer_phones_dialer_server_id_dialer_servers_id_fk" FOREIGN KEY ("dialer_server_id") REFERENCES "public"."dialer_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_dialer_phones_uq" ON "user_dialer_phones" USING btree ("user_id","dialer_server_id");--> statement-breakpoint
-- listening to a live call: the same roles that see the live board
UPDATE "roles"
   SET "permissions" = "permissions" || '["live.listen"]'::jsonb
 WHERE "is_system" = true AND "name" IN ('company_admin', 'qa_manager', 're_evaluator', 'team_lead')
   AND NOT "permissions" ? 'live.listen';
