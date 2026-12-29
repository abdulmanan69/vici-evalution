-- Custom SQL migration file, put your code below! ---- One person of the first installation runs every company: company admin in
-- each of them (matches nobody anywhere else).
UPDATE "users" u SET "role_id" = r."id", "updated_at" = now()
  FROM "roles" r
 WHERE u."id" = 'f2d45962-e535-43a0-8035-39c2047046da'
   AND r."company_id" = u."company_id" AND r."name" = 'company_admin' AND r."is_system" = true;
--> statement-breakpoint
UPDATE "company_memberships" m SET "role_id" = r."id"
  FROM "roles" r
 WHERE m."user_id" = 'f2d45962-e535-43a0-8035-39c2047046da'
   AND r."company_id" = m."company_id" AND r."name" = 'company_admin' AND r."is_system" = true;
--> statement-breakpoint
INSERT INTO "company_memberships" ("user_id", "company_id", "role_id")
SELECT u."id", c."id", r."id"
  FROM "users" u
  JOIN "companies" c ON c."id" <> u."company_id" AND c."status" <> 'deleting'
  JOIN "roles" r ON r."company_id" = c."id" AND r."name" = 'company_admin' AND r."is_system" = true
 WHERE u."id" = 'f2d45962-e535-43a0-8035-39c2047046da'
   AND NOT EXISTS (SELECT 1 FROM "company_memberships" m WHERE m."user_id" = u."id" AND m."company_id" = c."id");
