import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Flag } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { AudioPlayer } from './AudioPlayer';
import { EvaluationBreakdown, type EvaluationReport } from './EvaluationBreakdown';
import { ErrorState, Field, Loading, Modal, fmtDateTime } from './ui';

/**
 * QA tickets: a reviewer flags a call to the agent's team lead.
 * open → in_progress → (decision) → completed → closed.
 */

export const TICKET_CATEGORY: Record<string, string> = {
  misleading: 'Misleading information',
  compliance: 'Script or compliance not followed',
  behaviour: 'Rude or unprofessional',
  wrong_disposition: 'Wrong disposition',
  sale_issue: 'Sale should not count',
  coaching: 'Needs coaching',
  other: 'Other',
};

export const TICKET_DESK: Record<string, string> = {
  fronter: 'Team lead · fronters',
  closer: 'Team lead · closers',
  decision: 'Sale decision',
};

const LANE: Record<string, string> = { fronter: 'Fronter', closer: 'Closer' };

const EVENT: Record<string, string> = {
  raised: 'raised the ticket',
  started: 'started working on it',
  comment: 'commented',
  ask_decision: 'asked for a decision on the sale',
  sale_cancelled: 'cancelled the sale',
  sale_kept: 'kept the sale',
  completed: 'completed it',
  reopened: 'sent it back',
  closed: 'closed the ticket',
};

export function ticketStatus(status: string, decision?: string | null): { label: string; tone: string } {
  const verdict = decision === 'sale_cancelled' ? ' · sale cancelled' : decision === 'sale_kept' ? ' · sale kept' : '';
  switch (status) {
    case 'open':
      return { label: 'Raised', tone: 'bg-info-soft text-info' };
    case 'in_progress':
      return { label: 'In progress', tone: 'bg-brand-soft text-brand' };
    case 'decision':
      return { label: 'Waiting for sale decision', tone: 'bg-amber-soft text-amber-line' };
    case 'completed':
      return { label: `Completed${verdict}`, tone: decision === 'sale_cancelled' ? 'bg-bad-soft text-bad' : 'bg-good-soft text-good' };
    default:
      return { label: `Closed${verdict}`, tone: 'bg-bg text-ink-2' };
  }
}

export interface ReviewTicketRow {
  id: string;
  ticketNo: number;
  evaluationId: string;
  lane: string;
  category: string;
  reason: string;
  status: string;
  decision: string | null;
  resolution: string | null;
  createdAt: string;
  updatedAt: string;
  agentName: string | null;
  phone?: string | null;
  raisedByName: string | null;
  assignedToName: string | null;
  decidedByName?: string | null;
  companyName?: string;
  companyId?: string;
}

interface Detail {
  ticket: ReviewTicketRow;
  fronterName: string | null;
  closerName: string | null;
  events: { id: string; actorName: string; action: string; note: string | null; createdAt: string }[];
  evaluation: EvaluationReport | null;
  recordings: { id: string; status: string; lengthSec: number | null; startTime: string | null; leg: string }[];
  can: { start: boolean; complete: boolean; askDecision: boolean; decide: boolean; reopen: boolean; close: boolean; comment: boolean };
  canOpenEvaluation: boolean;
}

const STEPS = ['Raised', 'In progress', 'Completed', 'Closed'];
const stepIndex = (status: string) => (status === 'open' ? 0 : status === 'in_progress' || status === 'decision' ? 1 : status === 'completed' ? 2 : 3);

/** The four steps of a ticket, with the one it stands on. */
function Steps({ status }: { status: string }) {
  const at = stepIndex(status);
  return (
    <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs" aria-label="Progress">
      {STEPS.map((s, i) => (
        <li key={s} className="flex items-center gap-2" aria-current={i === at ? 'step' : undefined}>
          <span
            className={`flex items-center gap-1 rounded-full px-2 py-0.5 font-semibold ${
              i < at ? 'bg-good-soft text-good' : i === at ? 'bg-brand text-white' : 'bg-bg text-ink-3'
            }`}
          >
            {i < at && <Check size={11} aria-hidden="true" />}
            {s}
          </span>
          {i < STEPS.length - 1 && <span className="h-px w-4 bg-ink/15" aria-hidden="true" />}
        </li>
      ))}
    </ol>
  );
}

export function ReviewTicketModal({ id, onClose }: { id: string | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setNote('');
    setError(null);
  }, [id]);
  const { data, isLoading, isError } = useQuery({
    queryKey: ['review-ticket', id],
    queryFn: () => api<Detail>(`/review-tickets/${id}`),
    enabled: !!id,
  });
  const act = useMutation({
    mutationFn: (action: string) => api(`/review-tickets/${id}/action`, { method: 'POST', body: { action, note: note.trim() || undefined } }),
    onSuccess: () => {
      setNote('');
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ['review-ticket', id] });
      void queryClient.invalidateQueries({ queryKey: ['review-tickets'] });
      void queryClient.invalidateQueries({ queryKey: ['review-tickets-count'] });
      void queryClient.invalidateQueries({ queryKey: ['evaluation-tickets'] });
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'That did not work — try again.'),
  });
  const t = data?.ticket;
  const can = data?.can;
  const noted = note.trim().length >= 3;
  const busy = act.isPending;
  const status = t ? ticketStatus(t.status, t.decision) : null;
  return (
    <Modal title={t ? `QA ticket #${t.ticketNo}` : 'QA ticket'} open={!!id} onClose={onClose} wide>
      {isLoading ? (
        <Loading />
      ) : isError || !data || !t || !can || !status ? (
        <ErrorState message="This ticket could not load." />
      ) : (
        <div className="space-y-5">
          <Steps status={t.status} />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="font-medium">{t.agentName ?? 'Unknown agent'}</span>
            <span className="chip bg-bg text-ink-2">{LANE[t.lane] ?? t.lane}</span>
            <span className={`chip ${status.tone}`}>{status.label}</span>
            <span className="text-ink-2">{TICKET_CATEGORY[t.category] ?? t.category}</span>
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-2xs text-ink-3">Raised by</dt>
              <dd>{t.raisedByName ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-2xs text-ink-3">Working on it</dt>
              <dd>{t.assignedToName ?? 'Nobody yet'}</dd>
            </div>
            <div>
              <dt className="text-2xs text-ink-3">Fronter</dt>
              <dd>{data.fronterName ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-2xs text-ink-3">Closer</dt>
              <dd>{data.closerName ?? '—'}</dd>
            </div>
          </dl>
          <div className="rounded-md bg-bg px-3 py-2 text-sm">
            <div className="text-2xs font-semibold uppercase tracking-wider text-ink-2">What the reviewer found</div>
            <p className="mt-1 whitespace-pre-wrap">{t.reason}</p>
          </div>
          {t.decision && (
            <div className={`rounded-md px-3 py-2 text-sm ${t.decision === 'sale_cancelled' ? 'bg-bad-soft text-bad' : 'bg-good-soft text-good'}`}>
              <span className="font-semibold">{t.decision === 'sale_cancelled' ? 'Sale cancelled' : 'Sale kept'}</span>
              {t.decidedByName && <> by {t.decidedByName}</>}
            </div>
          )}

          <ol className="space-y-2">
            {data.events.map((e) => (
              <li key={e.id} className="rounded-md border border-ink/10 px-3 py-2 text-sm">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{e.actorName}</span>
                  <span className="text-ink-2">{EVENT[e.action] ?? e.action}</span>
                  <span className="ml-auto font-mono text-2xs text-ink-3">{fmtDateTime(e.createdAt)}</span>
                </div>
                {e.note && <p className="mt-1 whitespace-pre-wrap text-ink-2">{e.note}</p>}
              </li>
            ))}
          </ol>

          {can.comment && (
            <div className="rounded-md border border-ink/10 p-3">
              <label className="label" htmlFor="review-ticket-note">
                Note
              </label>
              <textarea
                id="review-ticket-note"
                className="input min-h-20"
                maxLength={2000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="What you did, what you decided, or what is still missing"
              />
              {error && <div className="mt-3 rounded-md bg-bad-soft px-3 py-2 text-sm text-bad">{error}</div>}
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <button className="btn-secondary" disabled={!noted || busy} onClick={() => act.mutate('comment')}>
                  Add comment
                </button>
                {can.close && t.status !== 'completed' && (
                  <button className="btn-secondary" disabled={!noted || busy} onClick={() => act.mutate('close')}>
                    Close without completing
                  </button>
                )}
                {can.reopen && (
                  <button className="btn-secondary" disabled={!noted || busy} onClick={() => act.mutate('reopen')}>
                    Not done — send back
                  </button>
                )}
                {can.askDecision && (
                  <button className="btn-secondary" disabled={!noted || busy} onClick={() => act.mutate('ask_decision')}>
                    Ask for sale decision
                  </button>
                )}
                {can.decide && (
                  <>
                    <button className="btn-secondary" disabled={!noted || busy} onClick={() => act.mutate('keep_sale')}>
                      Keep the sale
                    </button>
                    <button className="btn-secondary text-bad hover:bg-bad-soft" disabled={!noted || busy} onClick={() => act.mutate('cancel_sale')}>
                      Cancel the sale
                    </button>
                  </>
                )}
                {can.start && (
                  <button className="btn-primary" disabled={busy} onClick={() => act.mutate('start')}>
                    Start working on it
                  </button>
                )}
                {can.complete && (
                  <button className="btn-primary" disabled={!noted || busy} onClick={() => act.mutate('complete')}>
                    Mark completed
                  </button>
                )}
                {can.close && t.status === 'completed' && (
                  <button className="btn-primary" disabled={busy} onClick={() => act.mutate('close')}>
                    Close ticket
                  </button>
                )}
              </div>
            </div>
          )}

          {data.recordings.length > 0 && (
            <div>
              <h3 className="mb-2 text-2xs font-semibold uppercase tracking-wider text-ink-2">The call</h3>
              <div className="space-y-2">
                {data.recordings.map((r) => (
                  <div key={r.id} className="rounded-md border border-ink/10 px-3 py-2">
                    <div className="mb-1 flex items-center gap-2 text-2xs text-ink-2">
                      <span className="chip bg-bg text-ink-2">{r.leg === 'sale' ? 'Sale' : (LANE[r.leg] ?? r.leg)}</span>
                      <span className="font-mono">{fmtDateTime(r.startTime)}</span>
                    </div>
                    {r.status === 'available' ? (
                      <AudioPlayer recordingId={r.id} lengthSec={r.lengthSec} />
                    ) : (
                      <p className="text-2xs text-ink-3">This recording is not ready on the dialer yet.</p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {data.evaluation && (
            <div>
              <div className="mb-2 flex items-baseline justify-between">
                <h3 className="text-2xs font-semibold uppercase tracking-wider text-ink-2">The evaluation</h3>
                {data.canOpenEvaluation && (
                  <Link className="text-sm font-medium text-brand hover:underline" to={`/qa/evaluations/${t.evaluationId}`}>
                    Open the evaluation
                  </Link>
                )}
              </div>
              <EvaluationBreakdown report={data.evaluation} />
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

interface ForEvaluation {
  tickets: { id: string; ticketNo: number; lane: string; category: string; status: string; decision: string | null }[];
  fronter: { agentId: string | null; name: string | null };
  closer: { agentId: string | null; name: string | null };
  defaultLane: 'fronter' | 'closer';
  canRaise: boolean;
}

/**
 * On the evaluation page: the tickets already raised on this call, and the
 * button to raise one to the agent's team lead.
 */
export function EvaluationTickets({ evaluationId }: { evaluationId: string }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [viewId, setViewId] = useState<string | null>(null);
  const [lane, setLane] = useState<'fronter' | 'closer'>('fronter');
  const [category, setCategory] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { data } = useQuery({
    queryKey: ['evaluation-tickets', evaluationId],
    queryFn: () => api<ForEvaluation>(`/review-tickets/evaluation/${evaluationId}`),
  });
  const raise = useMutation({
    mutationFn: () =>
      api<{ ticket: { id: string; ticketNo: number } }>('/review-tickets', {
        method: 'POST',
        body: { evaluationId, lane, category, reason: reason.trim() },
      }),
    onSuccess: () => {
      setOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['evaluation-tickets', evaluationId] });
      void queryClient.invalidateQueries({ queryKey: ['review-tickets'] });
      void queryClient.invalidateQueries({ queryKey: ['review-tickets-count'] });
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'The ticket could not be raised — try again.'),
  });
  if (!data || (!data.canRaise && data.tickets.length === 0)) return null;
  const start = () => {
    setLane(data.defaultLane);
    setCategory('');
    setReason('');
    setError(null);
    setOpen(true);
  };
  const ready = !!category && reason.trim().length >= 10;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2">
      {data.canRaise && (
        <button className="btn-secondary px-2.5 py-1 text-sm" onClick={start}>
          <Flag size={14} /> Raise ticket to team lead
        </button>
      )}
      {data.tickets.map((t) => {
        const s = ticketStatus(t.status, t.decision);
        return (
          <button
            key={t.id}
            className={`chip ${s.tone} hover:underline`}
            onClick={() => setViewId(t.id)}
            title={`${TICKET_CATEGORY[t.category] ?? t.category} — open the ticket`}
          >
            #{t.ticketNo} · {LANE[t.lane] ?? t.lane} · {s.label}
          </button>
        );
      })}
      <Modal title="Raise a ticket to the team lead" open={open} onClose={() => setOpen(false)}>
        <div className="space-y-3">
          <Field label="About" hint="The ticket goes to the team lead of that side.">
            <select className="input" value={lane} onChange={(e) => setLane(e.target.value as 'fronter' | 'closer')}>
              <option value="fronter">Fronter{data.fronter.name ? ` — ${data.fronter.name}` : ''}</option>
              <option value="closer">Closer{data.closer.name ? ` — ${data.closer.name}` : ''}</option>
            </select>
          </Field>
          <Field label="What is it about">
            <select className="input" value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">Choose…</option>
              {Object.entries(TICKET_CATEGORY).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
          </Field>
          <Field label="What should the team lead look at" hint="At least 10 characters. Say where in the call it happens.">
            <textarea className="input min-h-24" maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          {error && <div className="rounded-md bg-bad-soft px-3 py-2 text-sm text-bad">{error}</div>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button className="btn-primary" disabled={!ready || raise.isPending} onClick={() => raise.mutate()}>
              {raise.isPending ? 'Raising…' : 'Raise ticket'}
            </button>
          </div>
        </div>
      </Modal>
      <ReviewTicketModal id={viewId} onClose={() => setViewId(null)} />
    </div>
  );
}
