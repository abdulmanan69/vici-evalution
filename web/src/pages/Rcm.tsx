import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Pencil, Search, Shuffle, SkipForward, Trash2, Users } from 'lucide-react';
import { api, ApiError } from '../api/client';
import type { PageMeta } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { AudioPlayer } from '../components/AudioPlayer';
import { DispoChip } from '../components/DispoChip';
import { openInCompany, useAllMyCompanies, useCompanyScope } from '../components/Layout';
import { EmptyState, ErrorState, Field, Loading, Modal, PageHeader, Pagination, dialerDayIso, fmtDateTime, fmtDay, fmtDuration } from '../components/ui';

/**
 * Random call monitoring. A team lead draws a random real call of one of
 * their agents, listens, and fills one row of the monitoring sheet. Below is
 * the sheet itself — the same columns the team leads kept in Excel.
 */

interface RcmAgent {
  id: string;
  viciUser: string;
  fullName: string | null;
  dialerName: string;
}
interface RcmOptions {
  canReview: boolean;
  canManage: boolean;
  wholeCompany: boolean;
  myAgents: RcmAgent[];
  agents: RcmAgent[];
  dispositions: string[];
  minLengths: number[];
  defaultMinLength: number;
}
interface RcmRecording {
  id: string;
  lengthSec: number | null;
}
interface RcmCall {
  id: string;
  callDate: string;
  lengthSec: number | null;
  phoneNumber: string | null;
  disposition: string | null;
  agentId: string;
  agentUser: string;
  agentName: string | null;
  dialerName: string;
  recordings: RcmRecording[];
}
interface NextResult {
  call: RcmCall | null;
  reason?: 'no_agents' | 'no_calls';
  remaining?: number;
}
interface RcmEntry {
  id: string;
  companyId?: string;
  companyName?: string | null;
  createdAt: string;
  teamLeadUserId: string | null;
  teamLeadName: string;
  agentUser: string | null;
  agentName: string | null;
  phoneNumber: string | null;
  callDate: string;
  lengthSec: number | null;
  agentDisposition: string | null;
  actualDisposition: string | null;
  comments: string | null;
  sessionDone: boolean;
  tlFeedback: string | null;
  recordings: RcmRecording[];
}
interface TeamLead {
  id: string;
  name: string;
  email: string;
  roleName: string;
  agentIds: string[];
  last7Days: number;
  sessionsPending: number;
}
interface SheetFields {
  actualDisposition: string;
  comments: string;
  sessionDone: boolean;
  tlFeedback: string;
}

const agentLabel = (a: { fullName: string | null; viciUser: string }) => (a.fullName ? `${a.fullName} (${a.viciUser})` : a.viciUser);
const errorText = (err: unknown) => (err instanceof ApiError ? err.message : 'Something went wrong — try again');

// the dialer's day starts hours into a shift, so "today" alone is often empty
const DAYS: Array<{ key: string; label: string; from: number; to: number }> = [
  { key: 'recent', label: 'Today + yesterday', from: -1, to: 0 },
  { key: 'today', label: 'Today', from: 0, to: 0 },
  { key: 'yesterday', label: 'Yesterday', from: -1, to: -1 },
  { key: 'week', label: 'Last 7 days', from: -6, to: 0 },
];

/** The four things a team lead writes about a call. */
function SheetForm({
  value,
  onChange,
  agentDisposition,
  dispositions,
}: {
  value: SheetFields;
  onChange: (v: SheetFields) => void;
  agentDisposition: string | null;
  dispositions: string[];
}) {
  const codes = useMemo(() => {
    const all = new Set(dispositions);
    if (agentDisposition) all.add(agentDisposition.toUpperCase());
    if (value.actualDisposition) all.add(value.actualDisposition);
    return [...all].sort();
  }, [dispositions, agentDisposition, value.actualDisposition]);
  return (
    <div className="grid gap-3">
      <Field label="Actual disposition" hint="What the call really was. Leave it as the agent's if they were right.">
        <select
          className="input"
          value={value.actualDisposition}
          onChange={(e) => onChange({ ...value, actualDisposition: e.target.value })}
        >
          <option value="">— pick —</option>
          {codes.map((c) => (
            <option key={c} value={c}>
              {c}
              {agentDisposition && c === agentDisposition.toUpperCase() ? ' (agent’s)' : ''}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Comments">
        <textarea
          className="input min-h-[5rem]"
          value={value.comments}
          onChange={(e) => onChange({ ...value, comments: e.target.value })}
          placeholder="What happened on the call"
        />
      </Field>
      <Field label="TL's feedback">
        <textarea
          className="input min-h-[4rem]"
          value={value.tlFeedback}
          onChange={(e) => onChange({ ...value, tlFeedback: e.target.value })}
          placeholder="What you told the agent"
        />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="h-4 w-4 accent-brand"
          checked={value.sessionDone}
          onChange={(e) => onChange({ ...value, sessionDone: e.target.checked })}
        />
        Session done with the agent
      </label>
    </div>
  );
}

function Recordings({ list }: { list: RcmRecording[] }) {
  if (list.length === 0) return <p className="text-sm text-ink-2">The recording of this call is no longer on the dialer.</p>;
  return (
    <div className="grid gap-2">
      {list.map((r, i) => (
        <AudioPlayer key={r.id} recordingId={r.id} lengthSec={r.lengthSec} label={list.length > 1 ? `Part ${i + 1}` : undefined} />
      ))}
    </div>
  );
}

/** Draw a call, listen, fill, save, next. */
function MonitorCard({ options, companyId, onSaved }: { options: RcmOptions; companyId: string; onSaved: () => void }) {
  const [agentId, setAgentId] = useState('');
  const [dayKey, setDayKey] = useState('recent');
  const [minLength, setMinLength] = useState(options.defaultMinLength);
  const [call, setCall] = useState<RcmCall | null>(null);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [form, setForm] = useState<SheetFields>({ actualDisposition: '', comments: '', sessionDone: false, tlFeedback: '' });

  const next = useMutation({
    mutationFn: (skip: string[]) => {
      const d = DAYS.find((x) => x.key === dayKey)!;
      return api<NextResult>('/rcm/next', {
        method: 'POST',
        body: {
          companyId: companyId || undefined,
          agentId: agentId || undefined,
          dateFrom: dialerDayIso(d.from),
          dateTo: dialerDayIso(d.to),
          minLengthSec: minLength,
          skipCallIds: skip.slice(-200),
        },
      });
    },
    onSuccess: (res) => {
      setCall(res.call);
      setForm({ actualDisposition: res.call?.disposition?.toUpperCase() ?? '', comments: '', sessionDone: false, tlFeedback: '' });
      setNote(
        res.call
          ? null
          : res.reason === 'no_agents'
            ? 'No agents are set for you yet — ask your manager.'
            : 'No more calls match. Try another day, another agent or a shorter talk time.',
      );
    },
    onError: (err) => setNote(errorText(err)),
  });

  const save = useMutation({
    mutationFn: () =>
      api('/rcm/entries', { method: 'POST', body: { companyId: companyId || undefined, callId: call!.id, ...form } }),
    onSuccess: () => {
      onSaved();
      const seen = call ? [...skipped, call.id] : skipped;
      setSkipped(seen);
      next.mutate(seen);
    },
    onError: (err) => setNote(errorText(err)),
  });

  const draw = (skip: string[]) => {
    setNote(null);
    next.mutate(skip);
  };
  const skip = () => {
    const seen = call ? [...skipped, call.id] : skipped;
    setSkipped(seen);
    draw(seen);
  };
  const busy = next.isPending || save.isPending;

  return (
    <section className="card p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[14rem] flex-1">
          <Field label="Agent">
            <select className="input" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
              <option value="">Any of my agents ({options.myAgents.length})</option>
              {options.myAgents.map((a) => (
                <option key={a.id} value={a.id}>
                  {agentLabel(a)}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <div className="w-44">
          <Field label="Calls from">
            <select className="input" value={dayKey} onChange={(e) => setDayKey(e.target.value)}>
              {DAYS.map((d) => (
                <option key={d.key} value={d.key}>
                  {d.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <div className="w-40">
          <Field label="Talk time at least">
            <select className="input" value={minLength} onChange={(e) => setMinLength(Number(e.target.value))}>
              {options.minLengths.map((s) => (
                <option key={s} value={s}>
                  {s < 60 ? `${s} seconds` : `${s / 60} minute${s === 60 ? '' : 's'}`}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => (call ? skip() : draw(skipped))}>
          <Shuffle size={14} /> {call ? 'Another random call' : 'Get a random call'}
        </button>
      </div>

      {note && (
        <p role="status" className="mt-3 rounded-md bg-bg px-3 py-2 text-sm text-ink-2">
          {note}
        </p>
      )}

      {call && (
        <div className="mt-4 grid gap-4 border-t border-ink/10 pt-4 lg:grid-cols-2">
          <div className="grid content-start gap-3">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <div>
                <dt className="label">Agent</dt>
                <dd className="font-medium">{call.agentName ?? call.agentUser}</dd>
                <dd className="font-mono text-2xs text-ink-3">
                  {call.agentUser} · {call.dialerName}
                </dd>
              </div>
              <div>
                <dt className="label">CLI</dt>
                <dd className="font-mono">{call.phoneNumber ?? '—'}</dd>
              </div>
              <div>
                <dt className="label">Call</dt>
                <dd>
                  {fmtDateTime(call.callDate)} · {fmtDuration(call.lengthSec)}
                </dd>
              </div>
              <div>
                <dt className="label">Dispo by agent</dt>
                <dd>
                  <DispoChip code={call.disposition} />
                </dd>
              </div>
            </dl>
            <Recordings key={call.id} list={call.recordings} />
          </div>
          <div>
            <SheetForm value={form} onChange={setForm} agentDisposition={call.disposition} dispositions={options.dispositions} />
            <div className="mt-4 flex flex-wrap gap-2">
              <button type="button" className="btn-primary" disabled={busy} onClick={() => save.mutate()}>
                Save and next call
              </button>
              <button type="button" className="btn-secondary" disabled={busy} onClick={skip}>
                <SkipForward size={14} /> Skip this call
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function EditEntry({ entry, dispositions, onClose, onChanged }: { entry: RcmEntry; dispositions: string[]; onClose: () => void; onChanged: () => void }) {
  const [form, setForm] = useState<SheetFields>({
    actualDisposition: entry.actualDisposition ?? '',
    comments: entry.comments ?? '',
    sessionDone: entry.sessionDone,
    tlFeedback: entry.tlFeedback ?? '',
  });
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const save = useMutation({
    mutationFn: () => api(`/rcm/entries/${entry.id}`, { method: 'PATCH', body: form }),
    onSuccess: () => {
      onChanged();
      onClose();
    },
    onError: (err) => setError(errorText(err)),
  });
  const remove = useMutation({
    mutationFn: () => api(`/rcm/entries/${entry.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      onChanged();
      onClose();
    },
    onError: (err) => setError(errorText(err)),
  });
  return (
    <Modal title={`${entry.agentName ?? entry.agentUser ?? 'Call'} · ${entry.phoneNumber ?? ''}`} open onClose={onClose}>
      <div className="grid gap-4">
        <p className="text-sm text-ink-2">
          Call {fmtDateTime(entry.callDate)} · {fmtDuration(entry.lengthSec)} · dispo by agent <DispoChip code={entry.agentDisposition} />
        </p>
        <Recordings list={entry.recordings} />
        <SheetForm value={form} onChange={setForm} agentDisposition={entry.agentDisposition} dispositions={dispositions} />
        {error && (
          <p role="alert" className="text-sm text-bad">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-2">
            <button type="button" className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>
              Save
            </button>
            <button type="button" className="btn-secondary" onClick={onClose}>
              Cancel
            </button>
          </div>
          {confirmDelete ? (
            <button type="button" className="btn-danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
              <Trash2 size={14} /> Yes, remove this row
            </button>
          ) : (
            <button type="button" className="btn-secondary text-bad" onClick={() => setConfirmDelete(true)}>
              <Trash2 size={14} /> Remove
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** Managers: who monitors, and which agents each one covers. */
function TeamLeads({ companyId, agents, teamLeads }: { companyId: string; agents: RcmAgent[]; teamLeads: TeamLead[] }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<TeamLead | null>(null);
  if (teamLeads.length === 0) {
    return (
      <EmptyState
        title="No team leads yet"
        hint="Add a user with the “team lead” role under Administration → Users & roles. They appear here."
      />
    );
  }
  return (
    <section className="card overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b border-ink/10">
          <tr>
            <th className="th">Team lead</th>
            <th className="th">Agents</th>
            <th className="th">Calls monitored (7 days)</th>
            <th className="th">Sessions pending</th>
            <th className="th" />
          </tr>
        </thead>
        <tbody>
          {teamLeads.map((t) => (
            <tr key={t.id} className="border-b border-ink/5 last:border-0">
              <td className="td">
                <div className="font-medium">{t.name}</div>
                <div className="text-2xs text-ink-3">{t.email}</div>
              </td>
              <td className="td">
                {t.agentIds.length === 0 ? `Whole company (${agents.length})` : `${t.agentIds.length} agent${t.agentIds.length === 1 ? '' : 's'}`}
              </td>
              <td className="td font-mono">{t.last7Days}</td>
              <td className="td font-mono">{t.sessionsPending}</td>
              <td className="td text-right">
                <button type="button" className="btn-secondary" onClick={() => setEditing(t)}>
                  <Users size={14} /> Choose agents
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing && (
        <AgentPicker
          teamLead={editing}
          agents={agents}
          companyId={companyId}
          onClose={() => setEditing(null)}
          onSaved={() => void queryClient.invalidateQueries({ queryKey: ['rcm-team-leads'] })}
        />
      )}
    </section>
  );
}

function AgentPicker({ teamLead, agents, companyId, onClose, onSaved }: { teamLead: TeamLead; agents: RcmAgent[]; companyId: string; onClose: () => void; onSaved: () => void }) {
  const [whole, setWhole] = useState(teamLead.agentIds.length === 0);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(teamLead.agentIds));
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? agents.filter((a) => agentLabel(a).toLowerCase().includes(q)) : agents;
  }, [agents, search]);
  const save = useMutation({
    mutationFn: () =>
      api(`/rcm/team-leads/${teamLead.id}/agents`, {
        method: 'PUT',
        body: { companyId: companyId || undefined, agentIds: whole ? [] : [...picked] },
      }),
    onSuccess: () => {
      onSaved();
      onClose();
    },
    onError: (err) => setError(errorText(err)),
  });
  const toggle = (id: string) =>
    setPicked((prev) => {
      const nextSet = new Set(prev);
      if (nextSet.has(id)) nextSet.delete(id);
      else nextSet.add(id);
      return nextSet;
    });
  return (
    <Modal title={`Agents for ${teamLead.name}`} open onClose={onClose}>
      <div className="grid gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" name="rcm-scope" className="accent-brand" checked={whole} onChange={() => setWhole(true)} />
          Whole company — every agent ({agents.length})
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" name="rcm-scope" className="accent-brand" checked={!whole} onChange={() => setWhole(false)} />
          Only these agents{!whole ? ` (${picked.size} picked)` : ''}
        </label>
        {!whole && (
          <>
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-2.5 top-2.5 text-ink-3" aria-hidden />
              <input
                className="input pl-8"
                placeholder="Search by name or ID"
                aria-label="Search agents"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div className="max-h-72 overflow-y-auto rounded-md border border-ink/10">
              {shown.map((a) => (
                <label key={a.id} className="flex cursor-pointer items-center gap-2 border-b border-ink/5 px-3 py-1.5 text-sm last:border-0 hover:bg-bg">
                  <input type="checkbox" className="h-4 w-4 accent-brand" checked={picked.has(a.id)} onChange={() => toggle(a.id)} />
                  <span className="flex-1">{a.fullName ?? a.viciUser}</span>
                  <span className="font-mono text-2xs text-ink-3">
                    {a.viciUser} · {a.dialerName}
                  </span>
                </label>
              ))}
              {shown.length === 0 && <p className="px-3 py-2 text-sm text-ink-2">No agent matches.</p>}
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-bad">
            {error}
          </p>
        )}
        <div className="flex gap-2">
          <button type="button" className="btn-primary" disabled={save.isPending || (!whole && picked.size === 0)} onClick={() => save.mutate()}>
            Save
          </button>
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function RcmPage() {
  const { isSuperAdmin, user } = useAuth();
  const across = useAllMyCompanies();
  // another company's row is edited after the session moves to that company
  const isOther = (e: RcmEntry) => across && !!e.companyId && !!user?.companyId && e.companyId !== user.companyId;
  const { companyId } = useCompanyScope();
  const queryClient = useQueryClient();
  const needsCompany = isSuperAdmin && !companyId;

  const [dateFrom, setDateFrom] = useState(() => dialerDayIso(-6));
  const [dateTo, setDateTo] = useState(() => dialerDayIso());
  const [teamLeadId, setTeamLeadId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [session, setSession] = useState('');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<RcmEntry | null>(null);
  const [tab, setTab] = useState<'sheet' | 'team'>('sheet');

  const options = useQuery({
    queryKey: ['rcm-options', companyId],
    queryFn: () => api<RcmOptions>('/rcm/options', { query: { companyId: companyId || undefined } }),
    enabled: !needsCompany,
    staleTime: 5 * 60_000,
  });
  const filters = {
    companyId: companyId || undefined,
    allCompanies: across || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    teamLeadId: teamLeadId || undefined,
    agentId: agentId || undefined,
    session: session || undefined,
  };
  useEffect(() => setPage(1), [companyId, across, dateFrom, dateTo, teamLeadId, agentId, session]);
  const list = useQuery({
    queryKey: ['rcm-entries', filters, page],
    queryFn: () =>
      api<{ data: RcmEntry[]; meta: PageMeta; sessionsPending: number }>('/rcm/entries', { query: { ...filters, page } }),
    enabled: !needsCompany,
    placeholderData: keepPreviousData,
  });
  const canManage = options.data?.canManage ?? false;
  const teamLeads = useQuery({
    queryKey: ['rcm-team-leads', companyId],
    queryFn: () => api<{ teamLeads: TeamLead[] }>('/rcm/team-leads', { query: { companyId: companyId || undefined } }),
    enabled: !needsCompany && canManage,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['rcm-entries'] });
    void queryClient.invalidateQueries({ queryKey: ['rcm-team-leads'] });
  };

  if (needsCompany) {
    return (
      <div>
        <PageHeader title="Call monitoring" subtitle="Random call monitoring by team leads" />
        <EmptyState title="Pick a company" hint="Choose a company under Company scope at the top to see its monitoring sheet." />
      </div>
    );
  }
  if (options.isLoading) return <Loading />;
  if (options.isError || !options.data) return <ErrorState message="Could not load call monitoring" onRetry={() => void options.refetch()} />;
  const opts = options.data;
  const csvHref = `/api/v1/rcm/entries.csv?${new URLSearchParams(
    Object.entries(filters).filter(([, v]) => v !== undefined) as Array<[string, string]>,
  ).toString()}`;

  return (
    <div className="grid gap-4">
      <PageHeader
        title="Call monitoring"
        subtitle={
          opts.canReview
            ? `Listen to a random call and fill the sheet · ${opts.wholeCompany ? 'all agents of the company' : `${opts.myAgents.length} agents`}`
            : 'What the team leads monitored'
        }
        actions={
          <a href={csvHref} className="btn-secondary" download>
            <Download size={14} /> Export sheet
          </a>
        }
      />

      {opts.canReview && <MonitorCard key={companyId} options={opts} companyId={companyId} onSaved={refresh} />}

      {canManage && (
        <div className="flex gap-1" role="tablist">
          {(
            [
              ['sheet', 'Monitoring sheet'],
              ['team', 'Team leads'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={tab === key ? 'btn-primary' : 'btn-secondary'}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {canManage && tab === 'team' ? (
        teamLeads.isLoading ? (
          <Loading />
        ) : teamLeads.isError || !teamLeads.data ? (
          <ErrorState message="Could not load the team leads" onRetry={() => void teamLeads.refetch()} />
        ) : (
          <TeamLeads companyId={companyId} agents={opts.agents} teamLeads={teamLeads.data.teamLeads} />
        )
      ) : (
        <section className="card">
          <div className="flex flex-wrap items-end gap-3 border-b border-ink/10 p-3">
            <div className="w-40">
              <Field label="From">
                <input type="date" className="input" value={dateFrom} max={dateTo || undefined} onChange={(e) => setDateFrom(e.target.value)} />
              </Field>
            </div>
            <div className="w-40">
              <Field label="To">
                <input type="date" className="input" value={dateTo} min={dateFrom || undefined} onChange={(e) => setDateTo(e.target.value)} />
              </Field>
            </div>
            {canManage && (
              <div className="w-48">
                <Field label="Team lead">
                  <select className="input" value={teamLeadId} onChange={(e) => setTeamLeadId(e.target.value)}>
                    <option value="">All</option>
                    {(teamLeads.data?.teamLeads ?? []).map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            )}
            <div className="w-56">
              <Field label="Agent">
                <select className="input" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                  <option value="">All</option>
                  {(canManage ? opts.agents : opts.myAgents).map((a) => (
                    <option key={a.id} value={a.id}>
                      {agentLabel(a)}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <div className="w-40">
              <Field label="Session">
                <select className="input" value={session} onChange={(e) => setSession(e.target.value)}>
                  <option value="">All</option>
                  <option value="pending">Not done yet</option>
                  <option value="done">Done</option>
                </select>
              </Field>
            </div>
            {list.data && (
              <p className="ml-auto text-sm text-ink-2" role="status">
                {list.data.meta.total} call{list.data.meta.total === 1 ? '' : 's'} · {list.data.sessionsPending} session
                {list.data.sessionsPending === 1 ? '' : 's'} pending
              </p>
            )}
          </div>
          {list.isLoading ? (
            <Loading />
          ) : list.isError || !list.data ? (
            <ErrorState message="Could not load the sheet" onRetry={() => void list.refetch()} />
          ) : list.data.data.length === 0 ? (
            <EmptyState title="Nothing on the sheet for these dates" hint={opts.canReview ? 'Get a random call above to start.' : undefined} />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b border-ink/10">
                    <tr>
                      <th className="th">Date</th>
                      {across && <th className="th">Company</th>}
                      <th className="th">CLI</th>
                      <th className="th">Dispo by agent</th>
                      <th className="th">Actual disposition</th>
                      <th className="th">Agent name</th>
                      <th className="th">Comments</th>
                      <th className="th">Session done</th>
                      <th className="th">TL's feedback</th>
                      {canManage && <th className="th">Team lead</th>}
                      <th className="th" />
                    </tr>
                  </thead>
                  <tbody>
                    {list.data.data.map((e) => {
                      const wrong = !!e.actualDisposition && e.actualDisposition !== (e.agentDisposition ?? '').toUpperCase();
                      return (
                        <tr key={e.id} className="border-b border-ink/5 last:border-0">
                          <td className="td">{fmtDay(e.createdAt)}</td>
                          {across && <td className="td text-ink-2">{e.companyName ?? '—'}</td>}
                          <td className="td font-mono">{e.phoneNumber ?? '—'}</td>
                          <td className="td">
                            <DispoChip code={e.agentDisposition} />
                          </td>
                          <td className="td">
                            {e.actualDisposition ? <DispoChip code={e.actualDisposition} title={wrong ? 'Differs from the agent’s disposition' : undefined} /> : '—'}
                            {wrong && <span className="ml-1 text-2xs font-semibold text-bad">changed</span>}
                          </td>
                          <td className="td">
                            <div>{e.agentName ?? e.agentUser ?? '—'}</div>
                            <div className="font-mono text-2xs text-ink-3">{e.agentUser}</div>
                          </td>
                          <td className="td max-w-xs !whitespace-pre-wrap">{e.comments ?? ''}</td>
                          <td className="td">
                            <span className={`chip ${e.sessionDone ? 'bg-good-soft text-good' : 'bg-bad-soft text-bad'}`}>{e.sessionDone ? 'Yes' : 'No'}</span>
                          </td>
                          <td className="td max-w-xs !whitespace-pre-wrap">{e.tlFeedback ?? ''}</td>
                          {canManage && <td className="td">{e.teamLeadName}</td>}
                          <td className="td text-right">
                            <button
                              type="button"
                              className="btn-secondary px-2 py-1"
                              title={isOther(e) ? `Opens in ${e.companyName ?? 'its company'}` : undefined}
                              onClick={() => (isOther(e) ? void openInCompany(e.companyId!, '/rcm') : setEditing(e))}
                              aria-label={`Open the row for ${e.agentName ?? e.agentUser ?? 'this call'}`}
                            >
                              <Pencil size={14} /> Open
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <Pagination meta={list.data.meta} onPage={setPage} />
            </>
          )}
        </section>
      )}

      {editing && <EditEntry entry={editing} dispositions={opts.dispositions} onClose={() => setEditing(null)} onChanged={refresh} />}
    </div>
  );
}
