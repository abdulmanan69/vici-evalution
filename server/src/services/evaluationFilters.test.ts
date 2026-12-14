import { describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';
import { and } from 'drizzle-orm';
import { evaluationAliases, evaluationFilterSchema, evaluationWhere } from './evaluationFilters.js';

const req = { auth: { userId: 'u1', permissions: ['qa.view'], allowedFormIds: null } } as unknown as FastifyRequest;
const render = (query: Record<string, string>) => {
  const q = evaluationFilterSchema.parse(query);
  const where = evaluationWhere(req, q, evaluationAliases(), undefined, 'UTC');
  return where.length ? new PgDialect().sqlToQuery(and(...where)!) : null;
};

describe('evaluation filters', () => {
  it('adds nothing when no filter is set', () => {
    expect(render({})).toBeNull();
  });

  it('filters by method with the same rule the queues use', () => {
    const q = render({ method: 'closed' })!;
    expect(q.sql).toContain('coalesce("qa_forms"."queue"::text');
    expect(q.sql).toContain(`when "qa_forms"."target"::text = 'fronter' then 'transfer' else "transfers"."queue_status"::text end`);
    expect(q.params).toEqual(['closed']);
  });

  it('searches the phone number or lead id by its digits', () => {
    const q = render({ phone: '(312) 555-01' })!;
    expect(q.sql).toContain('"transfers"."phone_number" like');
    expect(q.sql).toContain('"transfers"."vici_lead_id"::text like');
    expect(q.params).toEqual(['%31255501%', '%31255501%']);
    // no digits typed: no condition
    expect(render({ phone: 'abc' })).toBeNull();
  });

  it('keeps the score range inclusive', () => {
    const q = render({ scoreMin: '50', scoreMax: '74.5' })!;
    expect(q.sql).toBe('("evaluations"."percent" >= $1 and "evaluations"."percent" <= $2)');
    expect(q.params).toEqual([50, 74.5]);
  });

  it('rejects an unknown method or a score above 100', () => {
    expect(() => evaluationFilterSchema.parse({ method: 'sale' })).toThrow();
    expect(() => evaluationFilterSchema.parse({ scoreMax: '120' })).toThrow();
  });
});
