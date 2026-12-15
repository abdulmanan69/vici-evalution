-- the Re-evaluator keeps every QA manager screen and adds re-evaluation
UPDATE "roles"
   SET "permissions" = '["dashboard.view","queues.view","calls.view","recordings.play","qa.forms.manage","qa.evaluate","qa.reevaluate","qa.assign","qa.view","reports.view","reports.export","admin.agents","admin.dispositions","admin.sync"]'::jsonb,
       "description" = 'Everything a QA manager can do, plus re-scoring completed evaluations; the original reviewer stays on record'
 WHERE "name" = 're_evaluator' AND "is_system" = true;
