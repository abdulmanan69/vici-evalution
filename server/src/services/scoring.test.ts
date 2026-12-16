import { describe, expect, it } from 'vitest';
import { formDefinitionSchema, formMaxScore, type FormDefinition } from './formSchema.js';
import { scoreEvaluation } from './scoring.js';
import { DEFAULT_FORMS } from './defaultForms.js';

const form: FormDefinition = formDefinitionSchema.parse({
  sections: [
    {
      id: 's1',
      title: 'Opening',
      questions: [
        { id: 'greeting', text: 'Proper greeting?', type: 'yes_no', weight: 10, required: true, critical: false },
        { id: 'recap', text: 'Recap quality', type: 'rating', scaleMax: 5, weight: 20, required: true, critical: false },
        {
          id: 'objection',
          text: 'Objection handling',
          type: 'dropdown',
          weight: 20,
          required: true,
          critical: false,
          options: [
            { value: 'excellent', label: 'Excellent', scorePct: 100, autoFail: false },
            { value: 'partial', label: 'Partial', scorePct: 50, autoFail: false },
            { value: 'none', label: 'None', scorePct: 0, autoFail: false },
          ],
        },
      ],
    },
    {
      id: 's2',
      title: 'Compliance',
      questions: [
        { id: 'consent', text: 'Disclosure given?', type: 'pass_fail', weight: 50, required: true, critical: true },
        { id: 'notes', text: 'Notes', type: 'text', weight: 0, required: false, critical: false },
        {
          id: 'followup',
          text: 'Follow-up scheduled correctly?',
          type: 'yes_no',
          weight: 10,
          required: true,
          critical: false,
          visibleIf: { questionId: 'objection', equals: 'partial' },
        },
      ],
    },
  ],
});

describe('formMaxScore', () => {
  it('sums scorable weights only (text excluded)', () => {
    expect(formMaxScore(form)).toBe(110);
  });
});

describe('scoreEvaluation', () => {
  it('scores a perfect evaluation', () => {
    const r = scoreEvaluation(
      form,
      { greeting: 'yes', recap: 5, objection: 'excellent', consent: 'pass' },
      80,
    );
    // followup hidden (objection != partial) -> possible 100
    expect(r.maxScore).toBe(100);
    expect(r.score).toBe(100);
    expect(r.percent).toBe(100);
    expect(r.passed).toBe(true);
    expect(r.autoFailed).toBe(false);
  });

  it('applies weighted partial credit for ratings and dropdowns', () => {
    const r = scoreEvaluation(
      form,
      { greeting: 'no', recap: 3, objection: 'partial', consent: 'pass', followup: 'yes' },
      80,
    );
    // greeting 0/10, recap 12/20, objection 10/20, consent 50/50, followup 10/10 (visible)
    expect(r.maxScore).toBe(110);
    expect(r.score).toBe(82);
    expect(r.percent).toBeCloseTo(74.55, 1);
    expect(r.passed).toBe(false); // 74.55 < 80
  });

  it('critical failure auto-fails the evaluation regardless of score', () => {
    const r = scoreEvaluation(
      form,
      { greeting: 'yes', recap: 5, objection: 'excellent', consent: 'fail' },
      80,
    );
    expect(r.autoFailed).toBe(true);
    expect(r.passed).toBe(false);
    expect(r.percent).toBe(0);
  });

  it('conditional question only counts when visible', () => {
    const hidden = scoreEvaluation(
      form,
      { greeting: 'yes', recap: 5, objection: 'excellent', consent: 'pass' },
      80,
    );
    const visible = scoreEvaluation(
      form,
      { greeting: 'yes', recap: 5, objection: 'partial', consent: 'pass', followup: 'no' },
      80,
    );
    expect(hidden.maxScore).toBe(100);
    expect(visible.maxScore).toBe(110);
  });

  it('reports missing required answers (hidden questions exempt)', () => {
    const r = scoreEvaluation(form, { greeting: 'yes' }, 80);
    expect(r.missingRequired).toContain('recap');
    expect(r.missingRequired).toContain('consent');
    expect(r.missingRequired).not.toContain('followup'); // hidden
    expect(r.missingRequired).not.toContain('notes'); // optional
  });

  it('na on an optional yes_no removes it from the denominator', () => {
    const naForm = formDefinitionSchema.parse({
      sections: [
        {
          id: 's',
          title: 'S',
          questions: [
            { id: 'a', text: 'A', type: 'yes_no', weight: 10, required: false, critical: false },
            { id: 'b', text: 'B', type: 'yes_no', weight: 10, required: true, critical: false },
          ],
        },
      ],
    });
    const r = scoreEvaluation(naForm, { a: 'na', b: 'yes' }, 80);
    expect(r.maxScore).toBe(10);
    expect(r.percent).toBe(100);
  });

  it('rejects duplicate question ids at the schema level', () => {
    const bad = {
      sections: [
        {
          id: 's',
          title: 'S',
          questions: [
            { id: 'dup', text: 'A', type: 'yes_no', weight: 10 },
            { id: 'dup', text: 'B', type: 'yes_no', weight: 10 },
          ],
        },
      ],
    };
    expect(formDefinitionSchema.safeParse(bad).success).toBe(false);
  });
});

describe('Closed - Closer Call default scorecard', () => {
  const def = DEFAULT_FORMS.find((f) => f.key === 'closed-closer')!;
  const closed = formDefinitionSchema.parse(def.schema);
  const ratings = ['communication_energy', 'warranty_knowledge', 'pricing_explanation', 'rebuttal_responsiveness', 'closing_intent', 'empathy_listening'];
  const compliance = [
    'vehicle_condition_disclosure', 'coverage_clarity', 'no_misrepresentation', 'waiting_period_disclosure',
    'deductible_explanation', 'payment_consent', 'company_representation', 'monthly_pitched',
    'name_on_card', 'billing_address_on_card', 'first_monthly_date_consent', 'first_monthly_payment_mode',
  ];
  const pitch = ['plan_pitched', 'vin_lpn_verification', 'dp_pitched'];
  const answers = (rating: number, overrides: Record<string, string> = {}) => ({
    ...Object.fromEntries(ratings.map((id) => [id, rating])),
    ...Object.fromEntries([...compliance, ...pitch].map((id) => [id, 'yes'])),
    ...overrides,
  });

  it('passes at 75%, scored on the six 1-5 scales', () => {
    expect(def.passThreshold).toBe(75);
    expect(formMaxScore(closed)).toBe(30);
    expect(scoreEvaluation(closed, answers(4), def.passThreshold)).toMatchObject({ percent: 80, passed: true, autoFailed: false });
    expect(scoreEvaluation(closed, answers(3), def.passThreshold)).toMatchObject({ percent: 60, passed: false, autoFailed: false });
  });

  it('fails on NO for any sale compliance question', () => {
    for (const id of compliance) {
      const r = scoreEvaluation(closed, answers(5, { [id]: 'no' }), def.passThreshold);
      expect(r, id).toMatchObject({ passed: false, autoFailed: true });
    }
  });

  it('ignores Plan Pitched, VIN/LPN Verification and DP$ Pitched', () => {
    const allNo = Object.fromEntries(pitch.map((id) => [id, 'no']));
    expect(scoreEvaluation(closed, answers(4, allNo), def.passThreshold)).toMatchObject({ percent: 80, passed: true, autoFailed: false });
    expect(scoreEvaluation(closed, answers(4, allNo), def.passThreshold).missingRequired).toEqual([]);
  });

  it('asks every sale compliance question as a critical Yes/No', () => {
    const asked = closed.sections.flatMap((s) => s.questions).filter((q) => q.type === 'yes_no' && q.critical);
    expect(asked.map((q) => q.id).sort()).toEqual([...compliance].sort());
  });

  it('keeps a pass mark saved with the draft', () => {
    expect(formDefinitionSchema.parse({ ...closed, passThreshold: 65 }).passThreshold).toBe(65);
  });
});

describe('closer scorecards', () => {
  it('keep an unscored, optional Additional Comments box', () => {
    for (const key of ['closed-closer', 'unclosed-closer']) {
      const def = formDefinitionSchema.parse(DEFAULT_FORMS.find((f) => f.key === key)!.schema);
      const box = def.sections.flatMap((s) => s.questions).find((q) => q.id === 'additional_comments');
      expect(box, key).toMatchObject({ type: 'text', weight: 0, required: false, critical: false });
    }
  });
});

describe('follow-up of a follow-up', () => {
  const chained = {
    sections: [
      {
        id: 's',
        title: 'S',
        questions: [
          { id: 'score', text: 'Score', type: 'rating', weight: 5, required: true, critical: false, scaleMax: 5 },
          { id: 'retention', text: 'Retention call?', type: 'yes_no', weight: 0, required: true, critical: false },
          { id: 'saved', text: 'Policy saved?', type: 'yes_no', weight: 0, required: true, critical: false, visibleIf: { questionId: 'retention', equals: 'yes' } },
          { id: 'why', text: 'Why not', type: 'text', weight: 0, required: true, critical: false, visibleIf: { questionId: 'saved', equals: 'no' } },
        ],
      },
    ],
  } as never;
  it('asks for the comment only when the policy was not saved', () => {
    expect(scoreEvaluation(chained, { score: 5, retention: 'no' }, 75).missingRequired).toEqual([]);
    expect(scoreEvaluation(chained, { score: 5, retention: 'yes' }, 75).missingRequired).toEqual(['saved']);
    expect(scoreEvaluation(chained, { score: 5, retention: 'yes', saved: 'yes' }, 75).missingRequired).toEqual([]);
    expect(scoreEvaluation(chained, { score: 5, retention: 'yes', saved: 'no' }, 75).missingRequired).toEqual(['why']);
  });
  it('keeps the comment hidden when its parent is hidden, even with an old answer', () => {
    const r = scoreEvaluation(chained, { score: 5, retention: 'no', saved: 'no' }, 75);
    expect(r.missingRequired).toEqual([]);
    expect(r.percent).toBe(100);
  });
});
