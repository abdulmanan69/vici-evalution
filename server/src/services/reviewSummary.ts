type Method = 'transfer' | 'unclosed' | 'closed' | 'support';

export interface ReviewRow {
  transferId: string | null;
  status: 'draft' | 'completed';
  reviewerName: string;
  completedAt: Date | null;
  updatedAt: Date;
  passed: boolean | null;
  autoFailed: boolean;
  percent: string | null;
  formQueue: Method | null;
  formTarget: string;
  queueStatus: Method;
}

/** What a queue row shows in its "Evaluated by" column. */
export interface ReviewSummary {
  /** completed = someone finished an evaluation; in_progress = only drafts so far */
  state: 'completed' | 'in_progress';
  /** the last reviewer to complete one (or, while none is complete, the last to work on one) */
  by: string;
  at: string;
  /** completed evaluations of this call for this queue */
  count: number;
  passed: boolean | null;
  autoFailed: boolean;
  percent: number | null;
  /** reviewers with an evaluation still open for this call and queue */
  inProgressBy: string[];
}

/** The queue an evaluation belongs to — same rule as the evaluations route. */
function methodOf(r: ReviewRow): Method {
  if (r.formQueue) return r.formQueue;
  return r.formTarget === 'fronter' ? 'transfer' : r.queueStatus;
}

/**
 * Group a page's evaluations by transfer, keeping only the ones made for
 * this queue's method, so reviewers see a call is taken before opening it.
 */
export function summarizeReviews(rows: ReviewRow[], queue: Method): Map<string, ReviewSummary> {
  const byTransfer = new Map<string, ReviewRow[]>();
  for (const r of rows) {
    if (!r.transferId || methodOf(r) !== queue) continue;
    const list = byTransfer.get(r.transferId) ?? [];
    list.push(r);
    byTransfer.set(r.transferId, list);
  }
  const out = new Map<string, ReviewSummary>();
  for (const [transferId, list] of byTransfer) {
    const done = list
      .filter((r) => r.status === 'completed')
      .sort((a, b) => (b.completedAt ?? b.updatedAt).getTime() - (a.completedAt ?? a.updatedAt).getTime());
    const open = list.filter((r) => r.status === 'draft').sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    const last = done[0] ?? open[0];
    out.set(transferId, {
      state: done.length > 0 ? 'completed' : 'in_progress',
      by: last.reviewerName,
      at: (last.completedAt ?? last.updatedAt).toISOString(),
      count: done.length,
      passed: done[0]?.passed ?? null,
      autoFailed: done[0]?.autoFailed ?? false,
      percent: done[0]?.percent != null ? Number(done[0].percent) : null,
      inProgressBy: [...new Set(open.map((r) => r.reviewerName))],
    });
  }
  return out;
}
