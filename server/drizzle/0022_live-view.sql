-- live monitoring: managers, team leads and company admins see who is on a call right now
UPDATE "roles"
   SET "permissions" = "permissions" || '["live.view"]'::jsonb
 WHERE "is_system" = true AND "name" IN ('company_admin', 'qa_manager', 're_evaluator', 'team_lead')
   AND NOT "permissions" ? 'live.view';
