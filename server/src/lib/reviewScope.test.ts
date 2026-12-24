import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { agentOnCall } from './reviewScope.js';

const render = (queue: 'transfer' | 'unclosed' | 'closed' | 'support') => new PgDialect().sqlToQuery(agentOnCall('a1', queue));

describe('agentOnCall', () => {
  it('checks only the fronter leg for Transfer', () => {
    const q = render('transfer');
    expect(q.params).toEqual(['a1']);
    expect(q.sql).toContain('"fronter_call_id"');
    expect(q.sql).not.toContain('"closer_call_id"');
  });

  it('checks every leg for the other methods', () => {
    for (const queue of ['unclosed', 'closed', 'support'] as const) {
      const q = render(queue);
      expect(q.params).toEqual(['a1']);
      expect(q.sql).toMatch(/"fronter_call_id".*"closer_call_id".*"sale_call_id"/);
    }
  });
});
