import { describe, expect, it } from 'vitest';
import { formDefinitionSchema } from './formSchema.js';
import { scoreEvaluation } from './scoring.js';

/** The retention block of the support form as migration 0025 publishes it. */
const form = formDefinitionSchema.parse({
  sections: [
    {
      id: 'call',
      title: 'Call',
      questions: [{ id: 'greeting', text: 'Greeting', type: 'yes_no', weight: 10, required: true, critical: false }],
    },
    {
      id: 'retention',
      title: 'Retention',
      questions: [
        { id: 'retention_call', text: 'Is this a retention call?', type: 'yes_no', weight: 0, required: true, critical: false },
        {
          id: 'policy_saved',
          text: 'Policy saved?',
          type: 'dropdown',
          weight: 0,
          required: true,
          critical: false,
          options: [
            { value: 'yes', label: 'Yes', scorePct: 0, autoFail: false },
            { value: 'escalated', label: 'Escalated to assigned closers', scorePct: 0, autoFail: false },
          ],
          visibleIf: { questionId: 'retention_call', equals: 'yes' },
        },
        {
          id: 'policy_final_outcome',
          text: "Final outcome after the closer's call",
          type: 'dropdown',
          weight: 0,
          required: true,
          critical: false,
          options: [
            { value: 'saved', label: 'Policy saved by the closer', scorePct: 0, autoFail: false },
            { value: 'not_saved', label: 'Policy not saved', scorePct: 0, autoFail: false },
          ],
          visibleIf: { questionId: 'policy_saved', equals: 'escalated' },
        },
        {
          id: 'policy_not_saved_comments',
          text: 'Why was the policy not saved?',
          type: 'text',
          weight: 0,
          required: true,
          critical: false,
          visibleIf: { questionId: 'policy_final_outcome', equals: 'not_saved' },
        },
      ],
    },
  ],
});

const missing = (answers: Record<string, string>) => scoreEvaluation(form, answers, 80).missingRequired;

describe('support form: policy escalated to the closers', () => {
  it('a saved policy needs nothing more', () => {
    const r = scoreEvaluation(form, { greeting: 'yes', retention_call: 'yes', policy_saved: 'yes' }, 80);
    expect(r.missingRequired).toEqual([]);
    expect(r.percent).toBe(100);
  });

  it('an escalated call cannot be completed before the final outcome is recorded', () => {
    expect(missing({ greeting: 'yes', retention_call: 'yes', policy_saved: 'escalated' })).toEqual(['policy_final_outcome']);
  });

  it('saved by the closer completes; not saved asks why', () => {
    const base = { greeting: 'yes', retention_call: 'yes', policy_saved: 'escalated' };
    expect(missing({ ...base, policy_final_outcome: 'saved' })).toEqual([]);
    expect(missing({ ...base, policy_final_outcome: 'not_saved' })).toEqual(['policy_not_saved_comments']);
    expect(missing({ ...base, policy_final_outcome: 'not_saved', policy_not_saved_comments: 'Customer cancelled' })).toEqual([]);
  });

  it('none of it changes the score', () => {
    const r = scoreEvaluation(form, { greeting: 'yes', retention_call: 'yes', policy_saved: 'escalated', policy_final_outcome: 'not_saved', policy_not_saved_comments: 'x' }, 80);
    expect(r.percent).toBe(100);
    expect(r.autoFailed).toBe(false);
  });
});
