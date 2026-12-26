import { RichTextView } from './RichText';
import { fmtDateTime } from './ui';

/** An evaluation as the scored agent — or whoever answers their ticket — reads it. */
export interface ReportQuestion {
  id: string;
  text: string;
  type: string;
  answer: string | null;
  rich: boolean;
  earned: number;
  possible: number;
  critical: boolean;
}

export interface EvaluationReport {
  id: string;
  completedAt: string | null;
  callTime: string | null;
  phone: string | null;
  formName: string;
  method: string | null;
  role: 'fronter' | 'closer';
  score: number | null;
  maxScore: number | null;
  percent: number | null;
  passed: boolean | null;
  autoFailed: boolean;
  passThreshold: number;
  comments: string | null;
  coachingNotes: string | null;
  sections: { title: string; questions: ReportQuestion[] }[];
}

const hasText = (html: string | null) => !!html && html.replace(/<[^>]*>/g, '').trim().length > 0;

/** Red below half of the points, yellow below all of them, green for full marks. */
function pointsTone(q: ReportQuestion): string {
  if (q.possible <= 0) return 'text-ink-3';
  const p = q.earned / q.possible;
  return p >= 1 ? 'text-good' : p >= 0.5 ? 'text-amber-line' : 'text-bad';
}

export function ScoreBadge({ percent, passed, autoFailed }: { percent: number | null; passed: boolean | null; autoFailed?: boolean }) {
  if (percent === null) return <span className="text-ink-3">—</span>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`font-mono font-semibold tabular-nums ${passed ? 'text-good' : 'text-bad'}`}>{Math.round(percent)}%</span>
      <span className={`chip ${passed ? 'bg-good-soft text-good' : 'bg-bad-soft text-bad'}`}>
        {autoFailed ? 'auto fail' : passed ? 'pass' : 'fail'}
      </span>
    </span>
  );
}

export function EvaluationBreakdown({ report }: { report: EvaluationReport }) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-md bg-bg px-3 py-2 text-sm">
        <span className="font-medium">{report.formName}</span>
        <span className="text-ink-2">{report.role === 'fronter' ? 'Fronter' : 'Closer'} call</span>
        {report.phone && <span className="font-mono text-ink-2">{report.phone}</span>}
        {report.callTime && <span className="text-ink-2">Call: {fmtDateTime(report.callTime)}</span>}
        <span className="ml-auto flex items-center gap-2">
          <ScoreBadge percent={report.percent} passed={report.passed} autoFailed={report.autoFailed} />
          {report.score !== null && report.maxScore !== null && (
            <span className="font-mono text-2xs tabular-nums text-ink-3">
              {report.score}/{report.maxScore} · pass mark {report.passThreshold}%
            </span>
          )}
        </span>
      </div>
      {report.sections.map((s) => (
        <div key={s.title}>
          <h3 className="mb-1 text-2xs font-semibold uppercase tracking-wider text-ink-2">{s.title}</h3>
          <div className="divide-y divide-ink/5 rounded-md border border-ink/10">
            {s.questions.map((q) => (
              <div key={q.id} className="flex items-start gap-3 px-3 py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <div>
                    {q.text}
                    {q.critical && <span className="chip ml-2 bg-bad-soft text-bad">critical</span>}
                  </div>
                  {q.rich && q.answer ? (
                    <RichTextView value={q.answer} className="mt-1 text-ink-2" />
                  ) : (
                    <div className="mt-0.5 font-medium text-ink-2">{q.answer ?? '—'}</div>
                  )}
                </div>
                {q.possible > 0 && (
                  <span className={`shrink-0 font-mono text-2xs font-semibold tabular-nums ${pointsTone(q)}`}>
                    {q.earned}/{q.possible}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      ))}
      {hasText(report.comments) && (
        <div>
          <h3 className="mb-1 text-2xs font-semibold uppercase tracking-wider text-ink-2">Comments</h3>
          <RichTextView value={report.comments} className="rounded-md bg-bg p-3" />
        </div>
      )}
      {hasText(report.coachingNotes) && (
        <div>
          <h3 className="mb-1 text-2xs font-semibold uppercase tracking-wider text-ink-2">Coaching notes</h3>
          <RichTextView value={report.coachingNotes} className="rounded-md bg-bg p-3" />
        </div>
      )}
    </div>
  );
}

/** Where a ticket stands, in plain words. */
export function ticketStep(status: string, outcome?: string | null): { label: string; tone: string } {
  if (status === 'team_lead') return { label: 'With team lead', tone: 'bg-info-soft text-info' };
  if (status === 'manager') return { label: 'With QA manager', tone: 'bg-amber-soft text-amber-line' };
  if (status === 'rescore') return { label: 'Being re-scored', tone: 'bg-brand-soft text-brand' };
  if (outcome === 'rescored') return { label: 'Closed · re-scored', tone: 'bg-good-soft text-good' };
  return { label: 'Closed · resolved', tone: 'bg-bg text-ink-2' };
}

export const TICKET_ACTION: Record<string, string> = {
  raised: 'raised the ticket',
  comment: 'commented',
  resolved: 'resolved the ticket',
  escalated: 'passed it to the QA manager',
  sent_rescore: 'sent it for re-scoring',
  rescored: 'finished the re-score',
};

export interface TicketEvent {
  id: string;
  who: string;
  action: string;
  note: string | null;
  createdAt: string;
}

export function TicketThread({ events }: { events: TicketEvent[] }) {
  return (
    <ol className="space-y-2">
      {events.map((e) => (
        <li key={e.id} className="rounded-md border border-ink/10 px-3 py-2 text-sm">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-medium">{e.who}</span>
            <span className="text-ink-2">{TICKET_ACTION[e.action] ?? e.action}</span>
            <span className="ml-auto font-mono text-2xs text-ink-3">{fmtDateTime(e.createdAt)}</span>
          </div>
          {e.note && <p className="mt-1 whitespace-pre-wrap text-ink-2">{e.note}</p>}
        </li>
      ))}
    </ol>
  );
}
