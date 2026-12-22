import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Download, Headphones, Search, X } from 'lucide-react';
import { api } from '../api/client';
import { DispoChip } from '../components/DispoChip';
import type { Evaluation, FormDefinition, FormQuestion, PageMeta } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { openInCompany, useAllMyCompanies, useCompanyScope } from '../components/Layout';
import { AudioPlayer } from '../components/AudioPlayer';
import { RichTextView } from '../components/RichText';
import { richTextToPlain } from '../lib/richText';
import { Chip, EmptyState, ErrorState, Loading, PageHeader, Pagination, fmtClock, fmtDay } from '../components/ui';

interface Row {
  evaluation: Evaluation;
  companyName?: string | null;
  reviewerName: string;
  reEvaluatedByName?: string | null;
  formName: string;
  formTarget: 'fronter' | 'closer' | 'any';
  formId: string;
  formVersion: number;
  formVersionId: string;
  phone: string | null;
  callTime: string | null;
  queueStatus: string | null;
  fronterAgent: string | null;
  fronterUser: string | null;
  closerAgent: string | null;
  closerUser: string | null;
  /** the agent the evaluation is about (the one reports credit it to) */
  agentId: string | null;
  agentName: string | null;
  agentUser: string | null;
  hasRecording: boolean;
}

interface ListResponse {
  evaluations: Row[];
  forms: Record<string, { version: number; schema: FormDefinition }>;
  meta: PageMeta;
}

interface DrawerDetail {
  evaluation: Evaluation;
  reviewerName: string;
  formName: string;
  formVersion: number;
  formSchema: FormDefinition;
  passThreshold: string;
  call: {
    phoneNumber: string | null;
    xferTime: string;
    fronterAgent: string | null;
    closerAgent: string | null;
    closerStatus: string | null;
    transferId: string;
  } | null;
  recordings: Array<{ id: string; status: string; leg: 'fronter' | 'closer' }>;
}

interface QaFormLite {
  id: string;
  name: string;
}

/** A typed filter waits for a pause in typing before it asks the server. */
function useDebounced<T>(value: T, ms = 300): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** '' = no limit; a number from 0 to 100; anything else = invalid (null). */
function readPercent(text: string): number | undefined | null {
  const t = text.trim();
  if (t === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function agentOf(r: Row): string {
  return (
    r.agentName ??
    r.agentUser ??
    (r.formTarget === 'fronter' ? (r.fronterAgent ?? r.fronterUser) : (r.closerAgent ?? r.closerUser)) ??
    r.fronterAgent ??
    r.closerAgent ??
    '—'
  );
}

function answerCell(q: FormQuestion, answers: Evaluation['answers']): { text: string; sub: string; ratio: number } | null {
  const v = answers?.[q.id];
  if (v === null || v === undefined || v === '') return null;
  if (q.type === 'rating') {
    const n = Number(v);
    const max = q.scaleMax ?? 5;
    return { text: String(n), sub: `${n}/${max}`, ratio: max > 0 ? n / max : 0 };
  }
  if (q.type === 'dropdown') {
    const opt = q.options?.find((o) => o.value === String(v));
    const pct = opt?.scorePct ?? 0;
    const earned = Math.round(((q.weight * pct) / 100) * 100) / 100;
    return { text: opt?.label ?? String(v), sub: `${earned}/${q.weight}`, ratio: pct / 100 };
  }
  // text answers may be rich text: the one-line cell shows the words only
  return { text: richTextToPlain(String(v)), sub: '', ratio: 1 };
}

/** shown in the zone picked in the header (dialer time by default) */
function dateParts(iso: string | null): { d: string; t: string } {
  if (!iso) return { d: '—', t: '' };
  return { d: fmtDay(iso), t: fmtClock(iso) };
}

function Drawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ['evaluation', id],
    queryFn: () => api<DrawerDetail>(`/evaluations/${id}`),
  });
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-ink/30" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="h-full w-full max-w-md overflow-y-auto bg-surface p-4 shadow-xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-display text-base font-bold">Evaluation</h2>
          <button onClick={onClose} className="text-ink-3 hover:text-ink" aria-label="Close">
            <X size={18} />
          </button>
        </div>
        {isLoading || !data ? (
          <Loading />
        ) : (
          <div className="space-y-4">
            <div className={`rounded-md p-3 ${data.evaluation.autoFailed || data.evaluation.passed === false ? 'bg-bad-soft' : data.evaluation.passed ? 'bg-good-soft' : 'bg-bg'}`}>
              <div className="flex items-baseline gap-3">
                <span className="font-display text-2xl font-bold tabular-nums">
                  {data.evaluation.percent != null ? `${data.evaluation.percent}%` : '—'}
                </span>
                <Chip value={data.evaluation.status} />
                {data.evaluation.status === 'completed' && (
                  <span className="text-sm font-semibold">
                    {data.evaluation.autoFailed ? 'Auto-fail' : data.evaluation.passed ? 'Pass' : 'Fail'}
                  </span>
                )}
              </div>
              <div className="mt-1 text-2xs text-ink-2">
                {data.formName} v{data.formVersion} · reviewer {data.reviewerName} · pass ≥ {data.passThreshold}%
              </div>
            </div>

            {data.call && (
              <div className="rounded-md bg-bg p-3 text-sm">
                <div className="font-mono font-semibold">{data.call.phoneNumber ?? '—'}</div>
                <div className="mt-0.5 text-2xs text-ink-2">
                  {data.call.fronterAgent && <>fronter {data.call.fronterAgent}</>}
                  {data.call.closerAgent && <> · closer {data.call.closerAgent}</>}
                  {data.call.closerStatus && <> · <DispoChip code={data.call.closerStatus} /></>}
                </div>
              </div>
            )}

            {data.recordings.filter((r) => r.status === 'available').map((r) => (
              <div key={r.id}>
                <div className="label">{r.leg} recording</div>
                <AudioPlayer recordingId={r.id} />
              </div>
            ))}

            <div>
              <div className="label">Scores</div>
              <div className="divide-y divide-ink/5 rounded-md border border-ink/10">
                {data.formSchema.sections.flatMap((s) => s.questions).map((q) => {
                  const cell = answerCell(q, data.evaluation.answers);
                  return (
                    <div key={q.id} className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm">
                      <span className="min-w-0 flex-1 truncate" title={q.text}>{q.text}</span>
                      {cell ? (
                        <span className={`shrink-0 font-mono tabular-nums ${q.weight > 0 && cell.ratio <= 0.5 ? 'font-semibold text-bad' : ''}`}>
                          {cell.text}
                          {cell.sub && <span className="ml-1 text-2xs text-ink-3">{cell.sub}</span>}
                        </span>
                      ) : (
                        <span className="text-ink-3">—</span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {data.evaluation.comments && (
              <div>
                <div className="label">Comments</div>
                <RichTextView value={data.evaluation.comments} className="rounded-md bg-bg p-3" />
              </div>
            )}

            <Link to={`/qa/evaluations/${data.evaluation.id}`} className="btn-primary w-full justify-center">
              Open full evaluation
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}

export function EvaluationsListPage() {
  const { companyId } = useCompanyScope();
  const across = useAllMyCompanies();
  const { hasPerm, user } = useAuth();
  // another company's evaluation opens after the session moves to that company
  const [opening, setOpening] = useState<string | null>(null);
  const openRow = (row: Row) => {
    const owner = row.evaluation.companyId;
    if (across && owner && user?.companyId && owner !== user.companyId) {
      setOpening(row.evaluation.id);
      openInCompany(owner, `/qa/evaluations/${row.evaluation.id}`).catch(() => setOpening(null));
    } else setDrawerId(row.evaluation.id);
  };
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const [mine, setMine] = useState(false);
  // reports drill into this page with ?agentId=&agentName=&formId=&dateFrom=&dateTo=
  // — exactly that agent's evaluations, the ones the report counted
  const [searchParams] = useSearchParams();
  const [agent, setAgent] = useState(searchParams.get('agent') ?? '');
  const [exactAgent, setExactAgent] = useState<{ id: string; name: string } | null>(() => {
    const id = searchParams.get('agentId');
    return id ? { id, name: searchParams.get('agentName') || 'Selected agent' } : null;
  });
  const [formId, setFormId] = useState(searchParams.get('formId') ?? '');
  const [result, setResult] = useState('');
  const [dateFrom, setDateFrom] = useState(searchParams.get('dateFrom') ?? '');
  const [dateTo, setDateTo] = useState(searchParams.get('dateTo') ?? '');
  const [reviewerId, setReviewerId] = useState('');
  const [method, setMethod] = useState('');
  const [phone, setPhone] = useState('');
  const [scoreMinText, setScoreMinText] = useState('');
  const [scoreMaxText, setScoreMaxText] = useState('');
  const [drawerId, setDrawerId] = useState<string | null>(null);

  const agentQuery = useDebounced(agent.trim());
  const phoneQuery = useDebounced(phone.replace(/\D/g, ''));
  const scoreMin = readPercent(useDebounced(scoreMinText));
  const scoreMax = readPercent(useDebounced(scoreMaxText));
  const scoreError =
    scoreMin === null || scoreMax === null
      ? 'Scores run from 0 to 100'
      : scoreMin != null && scoreMax != null && scoreMin > scoreMax
        ? 'The lowest score is above the highest'
        : null;

  useEffect(
    () => setPage(1),
    [companyId, across, status, mine, agentQuery, exactAgent, formId, result, dateFrom, dateTo, reviewerId, method, phoneQuery, scoreMin, scoreMax],
  );

  const { data: reviewersData } = useQuery({
    queryKey: ['evaluation-reviewers', companyId, across],
    queryFn: () =>
      api<{ reviewers: Array<{ id: string; name: string }> }>('/evaluations/reviewers', {
        query: { companyId: companyId || undefined, allCompanies: across || undefined },
      }),
    staleTime: 60_000,
  });

  const activeFilters =
    [agent.trim(), phone.trim(), formId, method, reviewerId, result, status, dateFrom, dateTo, scoreMinText.trim(), scoreMaxText.trim()].filter(Boolean)
      .length + (mine ? 1 : 0) + (exactAgent ? 1 : 0);
  const clearFilters = () => {
    setAgent('');
    setPhone('');
    setFormId('');
    setMethod('');
    setReviewerId('');
    setResult('');
    setStatus('');
    setDateFrom('');
    setDateTo('');
    setScoreMinText('');
    setScoreMaxText('');
    setMine(false);
    setExactAgent(null);
  };

  const { data: formsList } = useQuery({
    queryKey: ['forms', companyId],
    queryFn: () => api<{ forms: QaFormLite[] }>('/qa/forms', { query: { companyId: companyId || undefined } }),
    staleTime: 60_000,
  });

  const filters = {
    companyId: companyId || undefined,
    allCompanies: across || undefined,
    status: status || undefined,
    mine: mine || undefined,
    // "My evaluations" already picks the evaluator
    reviewerId: !mine && reviewerId ? reviewerId : undefined,
    agent: agentQuery || undefined,
    agentId: exactAgent?.id,
    formId: formId || undefined,
    method: method || undefined,
    phone: phoneQuery || undefined,
    result: result || undefined,
    scoreMin: scoreError ? undefined : (scoreMin ?? undefined),
    scoreMax: scoreError ? undefined : (scoreMax ?? undefined),
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
  };

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['evaluations', filters, page],
    queryFn: () =>
      api<ListResponse>('/evaluations', { query: { ...filters, page, pageSize: 25 } }),
    placeholderData: keepPreviousData,
  });

  // one column per scored question, grouped by the forms present on this page
  const columns: Array<{ key: string; formVersionId: string; q: FormQuestion }> = [];
  if (data) {
    const seenForms = new Set<string>();
    for (const row of data.evaluations) {
      if (seenForms.has(row.formVersionId)) continue;
      seenForms.add(row.formVersionId);
      const form = data.forms[row.formVersionId];
      if (!form) continue;
      for (const q of form.schema.sections.flatMap((s) => s.questions)) {
        if (q.weight > 0) columns.push({ key: `${row.formVersionId}:${q.id}`, formVersionId: row.formVersionId, q });
      }
    }
  }

  // the export carries every filter on screen — it holds exactly these rows
  // (completed ones: a draft has no result yet)
  const csvQs = Object.entries(filters)
    .filter(([k, v]) => v !== undefined && k !== 'status')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
  const draftsOnly = status === 'draft';

  return (
    <div>
      <PageHeader
        title="Evaluations"
        subtitle="Every scored call with its per-question marks — click a row for the full record and audio"
        actions={
          hasPerm('reports.export') &&
          (draftsOnly ? (
            <span className="btn-secondary cursor-not-allowed opacity-50" title="Drafts have no result yet — the export lists completed evaluations">
              <Download size={14} /> Export CSV
            </span>
          ) : (
            <a
              href={`/api/v1/reports/evaluations.csv${csvQs ? `?${csvQs}` : ''}`}
              className="btn-secondary"
              download
              title="The completed evaluations matching these filters, one row each"
            >
              <Download size={14} /> Export CSV
            </a>
          ))
        }
      />

      {exactAgent && (
        <div className="mb-2 flex items-center gap-2 text-sm">
          <span className="text-ink-2">Showing evaluations of</span>
          <span className="chip flex items-center gap-1 bg-brand-soft text-brand">
            {exactAgent.name}
            <button onClick={() => setExactAgent(null)} aria-label="Show all agents" className="hover:text-brand-dark">
              <X size={12} />
            </button>
          </span>
        </div>
      )}

      <div className="card mb-3 flex flex-wrap items-end gap-3 p-3">
        <input
          className="input w-44"
          placeholder="Agent name or ID"
          value={agent}
          onChange={(e) => setAgent(e.target.value)}
          aria-label="Agent"
        />
        <div className="relative">
          <Search size={14} className="pointer-events-none absolute left-2.5 top-2.5 text-ink-3" aria-hidden="true" />
          <input
            className="input w-44 pl-8"
            placeholder="Phone or lead ID"
            inputMode="numeric"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            aria-label="Phone number or lead ID"
          />
        </div>
        <select className="input w-52" value={formId} onChange={(e) => setFormId(e.target.value)} aria-label="Form">
          <option value="">All forms</option>
          {formsList?.forms.map((f) => (
            <option key={f.id} value={f.id}>{f.name}</option>
          ))}
        </select>
        <select className="input w-36" value={method} onChange={(e) => setMethod(e.target.value)} aria-label="Method">
          <option value="">All methods</option>
          <option value="transfer">Transfer</option>
          <option value="unclosed">Unclosed</option>
          <option value="closed">Closed</option>
          <option value="support">Support</option>
        </select>
        <select
          className="input w-44"
          value={mine ? '' : reviewerId}
          onChange={(e) => setReviewerId(e.target.value)}
          disabled={mine}
          aria-label="Evaluator"
          title={mine ? '"My evaluations" is on — only yours are shown' : 'Who did the evaluation'}
        >
          <option value="">{mine ? 'Me' : 'All evaluators'}</option>
          {reviewersData?.reviewers.map((r) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </select>
        <select className="input w-36" value={result} onChange={(e) => setResult(e.target.value)} aria-label="Result">
          <option value="">Any result</option>
          <option value="pass">Pass</option>
          <option value="fail">Fail</option>
          <option value="auto_fail">Auto-fail</option>
        </select>
        <select className="input w-36" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All statuses</option>
          <option value="completed">Completed</option>
          <option value="draft">Draft</option>
        </select>
        <input type="date" className="input w-40" value={dateFrom} max={dateTo || undefined} onChange={(e) => setDateFrom(e.target.value)} aria-label="From (dialer date)" />
        <input type="date" className="input w-40" value={dateTo} min={dateFrom || undefined} onChange={(e) => setDateTo(e.target.value)} aria-label="To" />
        <fieldset className="flex flex-col gap-0.5">
          <legend className="sr-only">Score range in percent</legend>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-ink-2" aria-hidden="true">Score</span>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              max={100}
              className={`input w-20 ${scoreError ? 'border-bad' : ''}`}
              placeholder="0"
              value={scoreMinText}
              onChange={(e) => setScoreMinText(e.target.value)}
              aria-label="Lowest score, percent"
              aria-invalid={!!scoreError}
              aria-describedby={scoreError ? 'eval-score-error' : undefined}
            />
            <span className="text-ink-3" aria-hidden="true">–</span>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              max={100}
              className={`input w-20 ${scoreError ? 'border-bad' : ''}`}
              placeholder="100"
              value={scoreMaxText}
              onChange={(e) => setScoreMaxText(e.target.value)}
              aria-label="Highest score, percent"
              aria-invalid={!!scoreError}
              aria-describedby={scoreError ? 'eval-score-error' : undefined}
            />
            <span className="text-xs text-ink-3" aria-hidden="true">%</span>
          </div>
          {scoreError && (
            <span id="eval-score-error" className="text-2xs text-bad">
              {scoreError}
            </span>
          )}
        </fieldset>
        <label className="flex items-center gap-1.5 pb-2 text-sm text-ink-2">
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
          My evaluations
        </label>
        {activeFilters > 0 && (
          <button type="button" className="ml-auto inline-flex items-center gap-1 pb-2 text-xs font-medium text-brand hover:underline" onClick={clearFilters}>
            <X size={13} aria-hidden="true" /> Clear filters ({activeFilters})
          </button>
        )}
      </div>

      {isLoading ? (
        <Loading />
      ) : isError || !data ? (
        <ErrorState message="Evaluations could not load." onRetry={() => void refetch()} />
      ) : data.evaluations.length === 0 ? (
        <EmptyState title="No evaluations match" hint="Widen the filters, or open a call in a queue and start one." />
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-ink/10">
              <tr>
                <th className="th">Number</th>
                {across && <th className="th">Company</th>}
                <th className="th">Agent</th>
                <th className="th">Evaluator</th>
                <th className="th">Date</th>
                <th className="th">Time</th>
                <th className="th">Method</th>
                <th className="th">Result</th>
                <th className="th">Score</th>
                {columns.map((c) => (
                  <th key={c.key} className="th max-w-36">
                    <span className="block max-w-32 truncate" title={c.q.text}>{c.q.text}</span>
                    <span className="font-normal text-ink-3">/{c.q.weight}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-ink/5">
              {data.evaluations.map((row) => {
                const when = dateParts(row.evaluation.completedAt ?? row.evaluation.createdAt);
                return (
                  <tr
                    key={row.evaluation.id}
                    className="cursor-pointer hover:bg-bg/60"
                    onClick={() => openRow(row)}
                    aria-busy={opening === row.evaluation.id}
                  >
                    <td className="td">
                      <span className="flex items-center gap-1.5 font-mono">
                        {row.hasRecording && <Headphones size={13} className="shrink-0 text-brand" />}
                        {row.phone ?? '—'}
                      </span>
                    </td>
                    {across && <td className="td text-ink-2">{opening === row.evaluation.id ? 'Opening…' : (row.companyName ?? '—')}</td>}
                    <td className="td font-medium">{agentOf(row)}</td>
                    <td className="td text-brand">
                      {row.reviewerName}
                      {row.reEvaluatedByName && (
                        <span className="block text-2xs text-ink-3">re-evaluated by {row.reEvaluatedByName}</span>
                      )}
                    </td>
                    <td className="td font-mono text-2xs">{when.d}</td>
                    <td className="td font-mono text-2xs">{when.t}</td>
                    <td className="td text-ink-2">{row.formName.split(' ')[0]}</td>
                    <td className="td">
                      {row.evaluation.status === 'completed' ? (
                        <span className={`font-semibold ${row.evaluation.autoFailed || !row.evaluation.passed ? 'text-bad' : 'text-good'}`}>
                          {row.evaluation.autoFailed ? 'auto-fail' : row.evaluation.passed ? 'pass' : 'fail'}
                        </span>
                      ) : (
                        <span className="text-ink-3">—</span>
                      )}
                    </td>
                    <td className="td font-mono font-semibold tabular-nums">
                      {row.evaluation.percent != null ? `${Math.round(Number(row.evaluation.percent))}%` : '—'}
                    </td>
                    {columns.map((c) => {
                      if (c.formVersionId !== row.formVersionId) {
                        return <td key={c.key} className="td text-ink-3">—</td>;
                      }
                      const cell = answerCell(c.q, row.evaluation.answers);
                      return (
                        <td key={c.key} className="td">
                          {cell ? (
                            <span className={`font-mono tabular-nums ${cell.ratio <= 0.5 ? 'font-semibold text-bad' : ''}`}>
                              {cell.text}
                              {cell.sub && <span className="ml-1 text-2xs font-normal text-ink-3">{cell.sub}</span>}
                            </span>
                          ) : (
                            <span className="text-ink-3">—</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <Pagination meta={data.meta} onPage={setPage} />
        </div>
      )}

      {drawerId && <Drawer id={drawerId} onClose={() => setDrawerId(null)} />}
    </div>
  );
}
