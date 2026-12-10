import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sortOrder } from './queues.js';

const dialect = new PgDialect();
const render = (parts: ReturnType<typeof sortOrder>) => dialect.sqlToQuery(sql.join(parts, sql`, `));

describe('queue sortOrder', () => {
  it('sorts newest first by default and keeps empty values last', () => {
    const q = render(sortOrder('time', 'desc', 'closed'));
    expect(q.sql).toBe('"transfers"."xfer_time" desc nulls last');
    expect(render(sortOrder('closerLength', 'asc', 'closed')).sql).toBe('"closer_call"."length_sec" asc nulls last');
  });

  it('sorts names case-blind, falling back to the dialer user', () => {
    const q = render(sortOrder('fronter', 'asc', 'transfer'));
    expect(q.sql).toBe(
      'lower(coalesce("fronter_agent"."full_name", "fronter_agent"."vici_user", "fronter_call"."vici_user_raw")) asc nulls last',
    );
  });

  it('sorts "Evaluated by" open first, then by the reviewer, for this queue only', () => {
    const q = render(sortOrder('review', 'asc', 'unclosed'));
    expect(q.sql).toMatch(/^coalesce\(\(select max\(case when "evaluations"\."status" = 'completed' then 2 else 1 end\)/);
    expect(q.sql).toContain('join "users" on "users"."id" = "evaluations"."reviewer_id"');
    expect(q.sql).toContain('"evaluations"."transfer_id" = "transfers"."id"');
    // the queue is a bound parameter, once per subquery
    expect(q.params).toEqual(['unclosed', 'unclosed']);
  });

  it('falls back to time for an unknown key', () => {
    expect(render(sortOrder('nope', 'asc', 'closed')).sql).toBe('"transfers"."xfer_time" asc nulls last');
  });
});
