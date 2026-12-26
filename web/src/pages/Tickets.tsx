import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import type { PageMeta } from '../api/types';
import { useCompanyScope } from '../components/Layout';
import { EvaluationBreakdown, ScoreBadge, TICKET_ACTION, ticketStep, type EvaluationReport } from '../components/EvaluationBreakdown';
import { EmptyState, ErrorState, Loading, Modal, PageHeader, Pagination, fmtDateTime } from '../components/ui';

interface TicketRow {
  id: string;
  evaluationId: string;
  status: string;
  outcome: string | null;
  reason: string;
  percentBefore: number | null;
  percentAfter: number | null;
  createdAt: string;
  updatedAt: string;
  agentName: string;
  agentUser: string | null;
  formName: string;
  phone: string | null;
  callTime: string | null;
  percent: number | null;
  passed: boolean | null;
  reviewerName: string | null;
  rescoreReviewerName: string | null;
}

interface TicketDetail {
  ticket: TicketRow;
  events: { id: string; actorRole: string; actorName: string; action: string; note: string | null; createdAt: string }[];
  evaluation: EvaluationReport | null;
  can: { resolve: boolean; escalate: boolean; sendRescore: boolean; takeBack: boolean; rescored: boolean; comment: boolean };
  reviewers: { id: string; name: string }[];
  canOpenEvaluation: boolean;
}

const ROLE_LABEL: Record<string, string> = { agent: 'Agent', team_lead: 'Team lead', manager: 'QA manager', reviewer: 'QA reviewer' };

function TicketModal({ id, onClose }: { id: string | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const [reviewerId, setReviewerId] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setNote('');
    setReviewerId('');
    setError(null);
  }, [id]);
  const { data, isLoading, isError } = useQuery({
    queryKey: ['ticket', id],
    queryFn: () => api<TicketDetail>(`/tickets/${id}`),
    enabled: !!id,
  });
  const act = useMutation({
    mutationFn: (action: string) =>
      api(`/tickets/${id}/action`, {
        method: 'POST',
        body: { action, note: note.trim() || undefined, reviewerId: action === 'send_rescore' ? reviewerId || undefined : undefined },
      }),
    onSuccess: () => {
      setNote('');
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ['ticket', id] });
      void queryClient.invalidateQueries({ queryKey: ['tickets'] });
      void queryClient.invalidateQueries({ queryKey: ['tickets-count'] });
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'That did not work — try again.'),
  });
  const t = data?.ticket;
  const can = data?.can;
  const step = t ? ticketStep(t.status, t.outcome) : null;
  const anyAction = !!can && (can.resolve || can.escalate || can.sendRescore || can.rescored || can.comment || can.takeBack);
  const noted = note.trim().length >= 3;
  return (
    <Modal title="Score ticket" open={!!id} onClose={onClose} wide>
      {isLoading ? (
        <Loading />
      ) : isError || !data || !t || !can || !step ? (
        <ErrorState message="This ticket could not load." />
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="font-medium">{t.agentName}</span>
            {t.agentUser && <span className="font-mono text-2xs text-ink-3">{t.agentUser}</span>}
            <span className={`chip ${step.tone}`}>{step.label}</span>
            {t.reviewerName && <span className="text-ink-2">Scored by {t.reviewerName}</span>}
            {t.status === 'rescore' && t.rescoreReviewerName && <span className="text-ink-2">Re-score: {t.rescoreReviewerName}</span>}
            {t.percentBefore !== null && t.percentAfter !== null && (
              <span className="font-mono text-2xs tabular-nums text-ink-2">
                {Math.round(t.percentBefore)}% → {Math.round(t.percentAfter)}%
              </span>
            )}
          </div>
          <ol className="space-y-2">
            {data.events.map((e) => (
              <li key={e.id} className="rounded-md border border-ink/10 px-3 py-2 text-sm">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{e.actorName}</span>
                  <span className="text-2xs text-ink-3">{ROLE_LABEL[e.actorRole] ?? e.actorRole}</span>
                  <span className="text-ink-2">{TICKET_ACTION[e.action] ?? e.action}</span>
                  <span className="ml-auto font-mono text-2xs text-ink-3">{fmtDateTime(e.createdAt)}</span>
                </div>
                {e.note && <p className="mt-1 whitespace-pre-wrap text-ink-2">{e.note}</p>}
              </li>
            ))}
          </ol>
          {anyAction && (
            <div className="rounded-md border border-ink/10 p-3">
              <label className="label" htmlFor="ticket-note">
                Note (the agent reads this)
              </label>
              <textarea id="ticket-note" className="input min-h-20" maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
              {can.sendRescore && (
                <div className="mt-3">
                  <label className="label" htmlFor="ticket-reviewer">
                    Reviewer for the re-score
                  </label>
                  <select id="ticket-reviewer" className="input max-w-xs" value={reviewerId} onChange={(e) => setReviewerId(e.target.value)}>
                    <option value="">{t.reviewerName ? `${t.reviewerName} (scored it)` : 'The original reviewer'}</option>
                    {data.reviewers.map((r) => (
                      <option key={r.id} value={r.id}>{r.name}</option>
                    ))}
                  </select>
                </div>
              )}
              {can.rescored && data.canOpenEvaluation && (
                <p className="mt-3 text-sm text-ink-2">
                  <Link className="font-medium text-brand hover:underline" to={`/qa/evaluations/${t.evaluationId}`}>
                    Open the evaluation
                  </Link>{' '}
                  to change the score, save it, then come back and finish here.
                </p>
              )}
              {error && <div className="mt-3 rounded-md bg-bad-soft px-3 py-2 text-sm text-bad">{error}</div>}
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                {can.comment && (
                  <button className="btn-secondary" disabled={!noted || act.isPending} onClick={() => act.mutate('comment')}>
                    Add comment
                  </button>
                )}
                {can.takeBack && (
                  <button className="btn-secondary" disabled={act.isPending} onClick={() => act.mutate('take_back')}>
                    Take back from re-score
                  </button>
                )}
                {can.escalate && (
                  <button className="btn-secondary" disabled={!noted || act.isPending} onClick={() => act.mutate('escalate')}>
                    Send to QA manager
                  </button>
                )}
                {can.sendRescore && (
                  <button className="btn-secondary" disabled={act.isPending} onClick={() => act.mutate('send_rescore')}>
                    Send for re-scoring
                  </button>
                )}
                {can.rescored && (
                  <button className="btn-primary" disabled={!noted || act.isPending} onClick={() => act.mutate('rescored')}>
                    Re-score finished — close
                  </button>
                )}
                {can.resolve && (
                  <button className="btn-primary" disabled={!noted || act.isPending} onClick={() => act.mutate('resolve')}>
                    Resolve and close
                  </button>
                )}
              </div>
            </div>
          )}
          {data.evaluation && (
            <div>
              <h3 className="mb-2 text-2xs font-semibold uppercase tracking-wider text-ink-2">The evaluation</h3>
              <EvaluationBreakdown report={data.evaluation} />
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

export function TicketsPage() {
  const { companyId } = useCompanyScope();
  const [view, setView] = useState<'mine' | 'open' | 'closed' | 'all'>('mine');
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => setPage(1), [view, companyId]);
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['tickets', companyId, view, page],
    queryFn: () =>
      api<{ tickets: TicketRow[]; meta: PageMeta }>('/tickets', {
        query: { companyId: companyId || undefined, view, page, pageSize: 25 },
      }),
    placeholderData: keepPreviousData,
  });
  const tabs: { key: typeof view; label: string }[] = [
    { key: 'mine', label: 'Waiting for me' },
    { key: 'open', label: 'All open' },
    { key: 'closed', label: 'Closed' },
    { key: 'all', label: 'All' },
  ];
  return (
    <div className="space-y-4">
      <PageHeader title="Score tickets" subtitle="Agents asking for a score to be looked at again — team lead first, then the QA manager" />
      <div className="card overflow-hidden">
        <div className="flex flex-wrap gap-1 border-b border-ink/10 p-2">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              className={`rounded-md px-3 py-1.5 text-sm ${view === tab.key ? 'bg-brand-soft font-semibold text-brand' : 'text-ink-2 hover:bg-bg'}`}
              onClick={() => setView(tab.key)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {isLoading ? (
          <Loading />
        ) : isError || !data ? (
          <ErrorState message="Tickets could not load." onRetry={() => void refetch()} />
        ) : data.tickets.length === 0 ? (
          <EmptyState title={view === 'mine' ? 'Nothing is waiting for you' : 'No tickets here'} hint="Tickets show up when an agent questions a score." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-ink/10">
                <tr>
                  <th className="th">Agent</th>
                  <th className="th">Number</th>
                  <th className="th">Scorecard</th>
                  <th className="th">Score</th>
                  <th className="th">Reason</th>
                  <th className="th">Step</th>
                  <th className="th">Raised</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink/5">
                {data.tickets.map((r) => {
                  const step = ticketStep(r.status, r.outcome);
                  return (
                    <tr key={r.id} className="cursor-pointer hover:bg-bg/60" onClick={() => setOpenId(r.id)}>
                      <td className="td font-medium">{r.agentName}</td>
                      <td className="td font-mono">{r.phone ?? '—'}</td>
                      <td className="td">{r.formName}</td>
                      <td className="td"><ScoreBadge percent={r.percent} passed={r.passed} /></td>
                      <td className="td max-w-xs truncate text-ink-2" title={r.reason}>{r.reason}</td>
                      <td className="td"><span className={`chip ${step.tone}`}>{step.label}</span></td>
                      <td className="td font-mono text-2xs">{fmtDateTime(r.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Pagination meta={data.meta} onPage={setPage} />
          </div>
        )}
      </div>
      <TicketModal id={openId} onClose={() => setOpenId(null)} />
    </div>
  );
}
