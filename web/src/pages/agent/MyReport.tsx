import { useEffect, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../api/client';
import type { PageMeta } from '../../api/types';
import {
  EvaluationBreakdown,
  ScoreBadge,
  TicketThread,
  ticketStep,
  type EvaluationReport,
  type TicketEvent,
} from '../../components/EvaluationBreakdown';
import { Chip, EmptyState, ErrorState, Loading, Modal, PageHeader, Pagination, StatTile, dialerDayIso, fmtDateTime } from '../../components/ui';

interface Summary {
  agent: { viciUser: string; fullName: string | null };
  canRaiseTickets: boolean;
  totals: { evaluations: number; average: number | null; passed: number; failed: number; autoFailed: number; best: number | null; lowest: number | null };
  trend: { day: string; n: number; average: number | null }[];
}

interface Row {
  id: string;
  completedAt: string | null;
  callTime: string | null;
  phone: string | null;
  formName: string;
  method: string | null;
  role: 'fronter' | 'closer';
  percent: number | null;
  passed: boolean | null;
  autoFailed: boolean;
  ticket: { id: string; status: string } | null;
}

interface AgentTicket {
  id: string;
  evaluationId: string;
  status: string;
  outcome: string | null;
  reason: string;
  percentBefore: number | null;
  percentAfter: number | null;
  createdAt: string;
  closedAt: string | null;
  events: TicketEvent[];
}

interface Detail {
  evaluation: EvaluationReport;
  ticket: AgentTicket | null;
  canRaiseTicket: boolean;
}

/** One evaluation in full, with its ticket and — when allowed — a way to raise one. */
export function MyEvaluationModal({ id, onClose }: { id: string | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [raising, setRaising] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setRaising(false);
    setReason('');
    setError(null);
  }, [id]);
  const { data, isLoading, isError } = useQuery({
    queryKey: ['my-evaluation', id],
    queryFn: () => api<Detail>(`/portal/evaluations/${id}`),
    enabled: !!id,
  });
  const raise = useMutation({
    mutationFn: () => api(`/portal/evaluations/${id}/ticket`, { method: 'POST', body: { reason } }),
    onSuccess: () => {
      setRaising(false);
      void queryClient.invalidateQueries({ queryKey: ['my-evaluation', id] });
      void queryClient.invalidateQueries({ queryKey: ['my-evaluations'] });
      void queryClient.invalidateQueries({ queryKey: ['my-tickets'] });
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'The ticket could not be raised.'),
  });
  const step = data?.ticket ? ticketStep(data.ticket.status, data.ticket.outcome) : null;
  return (
    <Modal title="Evaluation" open={!!id} onClose={onClose} wide>
      {isLoading ? (
        <Loading />
      ) : isError || !data ? (
        <ErrorState message="This evaluation could not load." />
      ) : (
        <div className="space-y-5">
          <EvaluationBreakdown report={data.evaluation} />
          {data.ticket && step && (
            <div>
              <div className="mb-2 flex items-center gap-2">
                <h3 className="text-2xs font-semibold uppercase tracking-wider text-ink-2">Your ticket</h3>
                <span className={`chip ${step.tone}`}>{step.label}</span>
                {data.ticket.outcome === 'rescored' && data.ticket.percentBefore !== null && data.ticket.percentAfter !== null && (
                  <span className="font-mono text-2xs tabular-nums text-ink-2">
                    {Math.round(data.ticket.percentBefore)}% → {Math.round(data.ticket.percentAfter)}%
                  </span>
                )}
              </div>
              <TicketThread events={data.ticket.events} />
            </div>
          )}
          {data.canRaiseTicket &&
            (raising ? (
              <div className="rounded-md border border-ink/10 p-3">
                <label className="label" htmlFor="ticket-reason">
                  What do you disagree with?
                </label>
                <textarea
                  id="ticket-reason"
                  className="input min-h-24"
                  maxLength={2000}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Name the question and say what happened on the call."
                />
                {error && <div className="mt-2 rounded-md bg-bad-soft px-3 py-2 text-sm text-bad">{error}</div>}
                <div className="mt-3 flex justify-end gap-2">
                  <button className="btn-secondary" onClick={() => setRaising(false)}>
                    Cancel
                  </button>
                  <button className="btn-primary" disabled={reason.trim().length < 10 || raise.isPending} onClick={() => raise.mutate()}>
                    {raise.isPending ? 'Sending…' : 'Send ticket'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between rounded-md bg-bg px-3 py-2">
                <span className="text-sm text-ink-2">Think this score is wrong? Ask for it to be looked at again.</span>
                <button className="btn-secondary" onClick={() => setRaising(true)}>
                  Raise a ticket
                </button>
              </div>
            ))}
        </div>
      )}
    </Modal>
  );
}

function Trend({ points }: { points: Summary['trend'] }) {
  const shown = points.filter((p) => p.average !== null).slice(-31);
  if (shown.length < 2) return null;
  return (
    <div className="card p-4">
      <h2 className="mb-3 font-display text-sm font-bold">Average score by day</h2>
      <div className="flex h-28 items-end gap-1" role="img" aria-label="Average score by day">
        {shown.map((p) => {
          const v = p.average ?? 0;
          return (
            <div key={p.day} className="flex h-full min-w-0 max-w-10 flex-1 flex-col justify-end" title={`${p.day}: ${v}% (${p.n} call${p.n === 1 ? '' : 's'})`}>
              <div
                className={`w-full rounded-t ${v >= 80 ? 'bg-good' : v >= 60 ? 'bg-amber-line' : 'bg-bad'}`}
                style={{ height: `${Math.max(4, v)}%` }}
              />
            </div>
          );
        })}
      </div>
      <div className="mt-1 flex justify-between font-mono text-2xs text-ink-3">
        <span>{shown[0].day}</span>
        <span>{shown[shown.length - 1].day}</span>
      </div>
    </div>
  );
}

export function MyReportPage() {
  const [from, setFrom] = useState(dialerDayIso(-30));
  const [to, setTo] = useState(dialerDayIso());
  const [result, setResult] = useState('');
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => setPage(1), [from, to, result]);

  const range = { dateFrom: from || undefined, dateTo: to || undefined };
  const summary = useQuery({
    queryKey: ['my-summary', from, to],
    queryFn: () => api<Summary>('/portal/summary', { query: range }),
  });
  const list = useQuery({
    queryKey: ['my-evaluations', from, to, result, page],
    queryFn: () =>
      api<{ evaluations: Row[]; meta: PageMeta }>('/portal/evaluations', {
        query: { ...range, result: result || undefined, page, pageSize: 25 },
      }),
    placeholderData: keepPreviousData,
  });
  const t = summary.data?.totals;
  const who = summary.data?.agent;

  return (
    <div className="space-y-4">
      <PageHeader
        title="My QA report"
        subtitle={who ? `${who.fullName ?? who.viciUser} · dialer ID ${who.viciUser} — your evaluated calls and scores` : 'Your evaluated calls and scores'}
      />
      <div className="card flex flex-wrap items-end gap-3 p-3">
        <div>
          <label className="label" htmlFor="my-from">From</label>
          <input id="my-from" type="date" className="input w-40" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="my-to">To</label>
          <input id="my-to" type="date" className="input w-40" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="my-result">Result</label>
          <select id="my-result" className="input w-36" value={result} onChange={(e) => setResult(e.target.value)}>
            <option value="">All</option>
            <option value="pass">Passed</option>
            <option value="fail">Failed</option>
          </select>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Evaluated calls" value={t?.evaluations ?? '—'} />
        <StatTile
          label="Average score"
          value={t?.average != null ? `${t.average}%` : '—'}
          accent={t?.average == null ? undefined : t.average >= 80 ? 'good' : t.average >= 60 ? 'amber' : 'bad'}
          sub={t?.best != null && t.lowest != null ? `best ${Math.round(t.best)}% · lowest ${Math.round(t.lowest)}%` : undefined}
        />
        <StatTile label="Passed" value={t?.passed ?? '—'} accent="good" />
        <StatTile label="Failed" value={t?.failed ?? '—'} accent={t && t.failed > 0 ? 'bad' : undefined} sub={t && t.autoFailed > 0 ? `${t.autoFailed} auto fail` : undefined} />
      </div>
      {summary.data && <Trend points={summary.data.trend} />}
      <div className="card overflow-hidden">
        {list.isLoading ? (
          <Loading />
        ) : list.isError || !list.data ? (
          <ErrorState message="Your evaluations could not load." onRetry={() => void list.refetch()} />
        ) : list.data.evaluations.length === 0 ? (
          <EmptyState title="No evaluated calls in these dates" hint="Calls show here once QA has scored them." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-ink/10">
                <tr>
                  <th className="th">Call time</th>
                  <th className="th">Number</th>
                  <th className="th">Scorecard</th>
                  <th className="th">Call</th>
                  <th className="th">Score</th>
                  <th className="th">Evaluated</th>
                  <th className="th"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink/5">
                {list.data.evaluations.map((r) => {
                  const step = r.ticket ? ticketStep(r.ticket.status) : null;
                  return (
                    <tr key={r.id} className="cursor-pointer hover:bg-bg/60" onClick={() => setOpenId(r.id)}>
                      <td className="td font-mono text-2xs">{fmtDateTime(r.callTime)}</td>
                      <td className="td font-mono">{r.phone ?? '—'}</td>
                      <td className="td">{r.formName}</td>
                      <td className="td"><Chip value={r.role} /></td>
                      <td className="td"><ScoreBadge percent={r.percent} passed={r.passed} autoFailed={r.autoFailed} /></td>
                      <td className="td font-mono text-2xs">{fmtDateTime(r.completedAt)}</td>
                      <td className="td text-right">
                        {step && <span className={`chip mr-2 ${step.tone}`}>{r.ticket?.status === 'closed' ? 'Ticket closed' : step.label}</span>}
                        <button className="font-medium text-brand hover:underline" onClick={(e) => { e.stopPropagation(); setOpenId(r.id); }}>
                          View
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Pagination meta={list.data.meta} onPage={setPage} />
          </div>
        )}
      </div>
      <MyEvaluationModal id={openId} onClose={() => setOpenId(null)} />
    </div>
  );
}

interface MyTicketRow {
  id: string;
  evaluationId: string;
  status: string;
  outcome: string | null;
  reason: string;
  percentBefore: number | null;
  percentAfter: number | null;
  createdAt: string;
  formName: string;
  phone: string | null;
  callTime: string | null;
}

export function MyTicketsPage() {
  const [openId, setOpenId] = useState<string | null>(null);
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['my-tickets'],
    queryFn: () => api<{ tickets: MyTicketRow[] }>('/portal/tickets'),
  });
  return (
    <div className="space-y-4">
      <PageHeader title="My tickets" subtitle="Scores you asked to have looked at again, and where each one stands" />
      <div className="card overflow-hidden">
        {isLoading ? (
          <Loading />
        ) : isError || !data ? (
          <ErrorState message="Your tickets could not load." onRetry={() => void refetch()} />
        ) : data.tickets.length === 0 ? (
          <EmptyState title="No tickets yet" hint="Open an evaluation in My QA report and choose Raise a ticket." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-ink/10">
                <tr>
                  <th className="th">Raised</th>
                  <th className="th">Number</th>
                  <th className="th">Scorecard</th>
                  <th className="th">Your reason</th>
                  <th className="th">Score</th>
                  <th className="th">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink/5">
                {data.tickets.map((r) => {
                  const step = ticketStep(r.status, r.outcome);
                  return (
                    <tr key={r.id} className="cursor-pointer hover:bg-bg/60" onClick={() => setOpenId(r.evaluationId)}>
                      <td className="td font-mono text-2xs">{fmtDateTime(r.createdAt)}</td>
                      <td className="td font-mono">{r.phone ?? '—'}</td>
                      <td className="td">{r.formName}</td>
                      <td className="td max-w-xs truncate text-ink-2" title={r.reason}>{r.reason}</td>
                      <td className="td font-mono tabular-nums">
                        {r.percentBefore !== null ? `${Math.round(r.percentBefore)}%` : '—'}
                        {r.percentAfter !== null && ` → ${Math.round(r.percentAfter)}%`}
                      </td>
                      <td className="td"><span className={`chip ${step.tone}`}>{step.label}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <MyEvaluationModal id={openId} onClose={() => setOpenId(null)} />
    </div>
  );
}
