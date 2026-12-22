import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { allCompaniesFlag, inIds } from './across.js';

describe('inIds', () => {
  it('renders one bound parameter per company', () => {
    const q = new PgDialect().sqlToQuery(sql`select 1 from t where ${inIds(sql`t.company_id`, ['a', 'b', 'c'])}`);
    expect(q.sql).toBe('select 1 from t where t.company_id in ($1, $2, $3)');
    expect(q.params).toEqual(['a', 'b', 'c']);
  });
});

describe('allCompaniesFlag', () => {
  it('is on only when asked for', () => {
    expect(allCompaniesFlag.parse('true')).toBe(true);
    expect(allCompaniesFlag.parse('1')).toBe(true);
    expect(allCompaniesFlag.parse('false')).toBe(false);
    expect(allCompaniesFlag.parse(undefined)).toBe(false);
  });
});
