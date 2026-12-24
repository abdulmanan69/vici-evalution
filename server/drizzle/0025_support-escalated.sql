-- Support form, "Policy saved?": the second choice was "No". A support agent
-- who cannot save the policy hands the customer to the assigned closers, so
-- the choice is now "Escalated to assigned closers" and the form asks for the
-- final outcome after the closer's call. That answer is required: the
-- evaluation stays a draft until the reviewer has listened to the closer.
--
-- Published as a new version of the form. Finished evaluations keep the
-- version they were scored on; drafts that have not answered "No" move on.
DO $$
DECLARE
  r record;
  new_schema jsonb;
  new_version_id uuid;
BEGIN
  FOR r IN
    SELECT f.id AS form_id, f.draft_schema, v.id AS version_id, v.version, v.schema, v.max_score, v.pass_threshold
      FROM qa_forms f
      JOIN qa_form_versions v ON v.form_id = f.id AND v.version = f.current_version
     WHERE f.queue = 'support'
       AND EXISTS (
             SELECT 1
               FROM jsonb_array_elements(v.schema->'sections') s,
                    jsonb_array_elements(s->'questions') q
              WHERE q->>'id' = 'policy_saved' AND q->>'type' = 'yes_no')
       AND EXISTS (
             SELECT 1
               FROM jsonb_array_elements(v.schema->'sections') s,
                    jsonb_array_elements(s->'questions') q
              WHERE q->>'id' = 'policy_not_saved_comments')
  LOOP
    SELECT jsonb_set(r.schema, '{sections}', jsonb_agg(sec.s2 ORDER BY sec.ord))
      INTO new_schema
      FROM (
        SELECT s.ord,
               jsonb_set(s.s, '{questions}', (
                 SELECT jsonb_agg(x.q2 ORDER BY q.ord, x.ord2)
                   FROM jsonb_array_elements(s.s->'questions') WITH ORDINALITY AS q(q, ord)
                  CROSS JOIN LATERAL jsonb_array_elements(
                    CASE q.q->>'id'
                      WHEN 'policy_saved' THEN jsonb_build_array(q.q || '{
                        "type": "dropdown",
                        "options": [
                          {"value": "yes", "label": "Yes", "scorePct": 0, "autoFail": false},
                          {"value": "escalated", "label": "Escalated to assigned closers", "scorePct": 0, "autoFail": false}
                        ],
                        "helpText": "Escalated: save the draft, open the closer''s call for this customer and listen to it, then record the final outcome below."
                      }'::jsonb)
                      WHEN 'policy_not_saved_comments' THEN jsonb_build_array(
                        '{
                          "id": "policy_final_outcome",
                          "text": "Final outcome after the closer''s call",
                          "type": "dropdown",
                          "weight": 0,
                          "critical": false,
                          "required": true,
                          "options": [
                            {"value": "saved", "label": "Policy saved by the closer", "scorePct": 0, "autoFail": false},
                            {"value": "not_saved", "label": "Policy not saved", "scorePct": 0, "autoFail": false}
                          ],
                          "visibleIf": {"questionId": "policy_saved", "equals": "escalated"},
                          "helpText": "Reporting only. The evaluation cannot be completed until this is answered."
                        }'::jsonb,
                        q.q || '{"visibleIf": {"questionId": "policy_final_outcome", "equals": "not_saved"}}'::jsonb)
                      ELSE jsonb_build_array(q.q)
                    END) WITH ORDINALITY AS x(q2, ord2)
               )) AS s2
          FROM jsonb_array_elements(r.schema->'sections') WITH ORDINALITY AS s(s, ord)
      ) sec;

    INSERT INTO qa_form_versions (form_id, version, schema, max_score, pass_threshold)
    VALUES (r.form_id, r.version + 1, new_schema, r.max_score, r.pass_threshold)
    RETURNING id INTO new_version_id;

    UPDATE qa_forms
       SET current_version = r.version + 1,
           -- an untouched draft follows; one being edited is left alone
           draft_schema = CASE WHEN draft_schema IS NULL OR draft_schema = r.schema THEN new_schema ELSE draft_schema END,
           updated_at = now()
     WHERE id = r.form_id;

    UPDATE evaluations
       SET form_version_id = new_version_id
     WHERE form_version_id = r.version_id
       AND status = 'draft'
       AND coalesce(answers->>'policy_saved', '') IN ('', 'yes');
  END LOOP;
END $$;
