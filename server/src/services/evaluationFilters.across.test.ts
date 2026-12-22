import { describe, expect, it } from 'vitest';
import { and } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/session.js';
import type { CompanyAccess } from '../auth/across.js';
import { evaluationAliases, evaluationFilterSchema, evaluationWhere } from './evaluationFilters.js';

const auth = (over: Partial<AuthContext>): AuthContext =>
  ({ userId: 'u1', permissions: ['qa.view'], allowedFormIds: null, ...over }) as AuthContext;

describe('evaluationWhere across companies', () => {
  it('keeps each company to the forms the person may use there', () => {
    const across: CompanyAccess[] = [
      { companyId: 'c1', companyName: 'One', auth: auth({}) },
      { companyId: 'c2', companyName: 'Two', auth: auth({ allowedFormIds: ['f9'] }) },
    ];
    const req = { auth: auth({ allowedFormIds: ['f1'] }) } as unknown as FastifyRequest;
    const where = evaluationWhere(req, evaluationFilterSchema.parse({}), evaluationAliases(), undefined, 'UTC', across);
    const q = new PgDialect().sqlToQuery(and(...where)!);
    expect(q.params).toEqual(['c1', 'c2', 'f9']);
    expect(q.sql).toMatch(/"company_id" = \$1 or \(.*"company_id" = \$2 and .*"id" in \(\$3\)\)/);
  });

  it('is unchanged for one company', () => {
    const req = { auth: auth({ allowedFormIds: ['f1'] }) } as unknown as FastifyRequest;
    const where = evaluationWhere(req, evaluationFilterSchema.parse({}), evaluationAliases(), 'c1', 'UTC');
    const q = new PgDialect().sqlToQuery(and(...where)!);
    expect(q.params).toEqual(['c1', 'f1']);
  });
});
