import { describe, expect, it } from 'vitest';
import { summarizeReviews, type ReviewRow } from './reviewSummary.js';

const row = (over: Partial<ReviewRow>): ReviewRow => ({
  transferId: 't1',
  status: 'completed',
  reviewerName: 'Kinza',
  completedAt: new Date('2026-12-09T10:00:00Z'),
  updatedAt: new Date('2026-12-09T10:00:00Z'),
  passed: true,
  autoFailed: false,
  percent: '80.00',
  formQueue: 'transfer',
  formTarget: 'fronter',
  queueStatus: 'closed',
  ...over,
});

describe('summarizeReviews', () => {
  it('shows the last reviewer to complete one, and how many did', () => {
    const s = summarizeReviews(
      [
        row({ reviewerName: 'Kinza', completedAt: new Date('2026-12-09T10:00:00Z') }),
        row({ reviewerName: 'Talha', completedAt: new Date('2026-12-09T11:00:00Z'), passed: false, percent: '40.00' }),
      ],
      'transfer',
    ).get('t1');
    expect(s).toMatchObject({ state: 'completed', by: 'Talha', count: 2, passed: false, percent: 40, inProgressBy: [] });
  });

  it('marks a call someone is still evaluating', () => {
    const s = summarizeReviews([row({ status: 'draft', completedAt: null, reviewerName: 'Noor' })], 'transfer').get('t1');
    expect(s).toMatchObject({ state: 'in_progress', by: 'Noor', count: 0, inProgressBy: ['Noor'] });
  });

  it('counts only evaluations made for this queue', () => {
    const rows = [row({ formQueue: 'closed', formTarget: 'closer' })];
    expect(summarizeReviews(rows, 'transfer').has('t1')).toBe(false);
    expect(summarizeReviews(rows, 'closed').get('t1')?.by).toBe('Kinza');
    // a form with no queue follows its target, then the call's state
    expect(summarizeReviews([row({ formQueue: null, formTarget: 'fronter' })], 'transfer').has('t1')).toBe(true);
    expect(summarizeReviews([row({ formQueue: null, formTarget: 'closer' })], 'closed').has('t1')).toBe(true);
  });
});
