import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useCompanyScope } from '../components/Layout';
import { EmptyState, ErrorState, Loading, PageHeader, StatTile, fmtDuration } from '../components/ui';

/**
 * Live monitoring: who is logged in to the dialer right now and what they
 * are doing. The list is read from the dialer every few seconds; the timers
 * count on their own in between.
 */

type LiveState = 'on_call' | 'ringing' | 'wrap_up' | 'waiting' | 'paused' | 'other';

interface LiveAgent {
  agentId: string;
  user: string;
  name: string | null;
  role: string;
  dialerId: string;
  dialerName: string;
  state: LiveState;
  rawStatus: string;
  pauseCode: string | null;
  campaign: string | null;
  stateSec: number | null;
  callsToday: number | null;
  leadId: number | null;
  phone: string | null;
  callType: string | null;
  stale: boolean;
}
interface LiveDialer {
  id: string;
  name: string;
  ok: boolean;
  error: string | null;
  ageSec: number;
}
interface LiveData {
  dialers: LiveDialer[];
  agents: LiveAgent[];
  total: number;
}

const REFRESH_MS = 5_000;

const STATES: Array<{ key: LiveState; label: string; chip: string }> = [
  { key: 'on_call', label: 'On a call', chip: 'bg-good-soft text-good' },
  { key: 'ringing', label: 'Call coming in', chip: 'bg-info-soft text-info' },
  { key: 'wrap_up', label: 'Wrapping up', chip: 'bg-brand-soft text-brand' },
  { key: 'waiting', label: 'Waiting for a call', chip: 'bg-bg text-ink-2' },
  { key: 'paused', label: 'Paused', chip: 'bg-amber-soft text-amber-line' },
  { key: 'other', label: 'Other', chip: 'bg-bg text-ink-2' },
];
const STATE_ORDER: Record<LiveState, number> = { on_call: 0, ringing: 1, wrap_up: 2, waiting: 3, paused: 4, other: 5 };
const stateInfo = (s: LiveState) => STATES.find((x) => x.key === s) ?? STATES[5];

const CALL_TYPES: Record<string, string> = { INBOUND: 'inbound', AUTO: 'dialed', MANUAL: 'manual dial' };

export function LivePage() {
  const { companyId } = useCompanyScope();
  const { isSuperAdmin } = useAuth();
  const [state, setState] = useState<LiveState | ''>('');
  const [dialer, setDialer] = useState('');
  const [search, setSearch] = useState('');
  const needCompany = isSuperAdmin && !companyId;

  const { data, isLoading, isError, error, refetch, dataUpdatedAt } = useQuery({
    queryKey: ['live-agents', companyId],
    queryFn: () => api<LiveData>('/live/agents', { query: { companyId: companyId || undefined } }),
    enabled: !needCompany,
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });

  // the timers keep counting between two reads of the dialer
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const drift = dataUpdatedAt ? Math.max(0, Math.round((now - dataUpdatedAt) / 1000)) : 0;

  const agents = data?.agents ?? [];
  const counts = useMemo(() => {
    const c: Record<LiveState, number> = { on_call: 0, ringing: 0, wrap_up: 0, waiting: 0, paused: 0, other: 0 };
    for (const a of agents) c[a.state] += 1;
    return c;
  }, [agents]);

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return agents
      .filter((a) => !state || a.state === state)
      .filter((a) => !dialer || a.dialerId === dialer)
      .filter(
        (a) =>
          !needle ||
          (a.name ?? '').toLowerCase().includes(needle) ||
          a.user.toLowerCase().includes(needle) ||
          (a.phone ?? '').includes(needle) ||
          (a.campaign ?? '').toLowerCase().includes(needle),
      )
      .sort(
        (a, b) =>
          STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
          (b.stateSec ?? -1) - (a.stateSec ?? -1) ||
          (a.name ?? a.user).localeCompare(b.name ?? b.user),
      );
  }, [agents, state, dialer, search]);

  const failed = (data?.dialers ?? []).filter((d) => !d.ok);

  return (
    <div>
      <PageHeader
        title="Live monitoring"
        subtitle="Agents logged in to the dialer right now. Updates every 5 seconds."
        actions={
          !needCompany && data ? (
            <span className="flex items-center gap-1.5 text-2xs text-ink-3" aria-live="off">
              <span className={`h-2 w-2 rounded-full ${drift > 20 ? 'bg-bad' : 'bg-good'}`} />
              {drift > 20 ? `Last update ${fmtDuration(drift)} ago` : 'Live'}
            </span>
          ) : undefined
        }
      />

      {needCompany ? (
        <EmptyState title="Pick a company" hint="Choose a company under Company scope at the top to see its agents live." />
      ) : isLoading ? (
        <Loading />
      ) : isError && !data ? (
        <ErrorState
          message={error instanceof ApiError ? error.message : 'Could not load live status.'}
          onRetry={() => void refetch()}
        />
      ) : (
        <>
          {failed.map((d) => (
            <div key={d.id} className="mb-3 rounded-md bg-amber-soft px-3 py-2 text-sm text-amber-line" role="status">
              <span className="font-semibold">{d.name}:</span> {d.error ?? 'could not be read'}. Its agents are not shown.
            </div>
          ))}

          <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-5">
            <StatTile label="Logged in" value={agents.length} />
            <StatTile label="On a call" value={counts.on_call + counts.ringing} accent="good" />
            <StatTile label="Wrapping up" value={counts.wrap_up} />
            <StatTile label="Waiting" value={counts.waiting} />
            <StatTile label="Paused" value={counts.paused} accent="amber" />
          </div>

          <div className="mb-3 flex flex-wrap items-center gap-2">
            <label className="relative">
              <span className="sr-only">Search agents</span>
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3" />
              <input
                className="input w-56 pl-8"
                placeholder="Agent, number or campaign"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
            <label>
              <span className="sr-only">Status</span>
              <select className="input w-44" value={state} onChange={(e) => setState(e.target.value as LiveState | '')}>
                <option value="">All statuses</option>
                {STATES.filter((s) => s.key !== 'other' || counts.other > 0).map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.label} ({counts[s.key]})
                  </option>
                ))}
              </select>
            </label>
            {(data?.dialers.length ?? 0) > 1 && (
              <label>
                <span className="sr-only">Dialer</span>
                <select className="input w-48" value={dialer} onChange={(e) => setDialer(e.target.value)}>
                  <option value="">All dialers</option>
                  {data!.dialers.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <span className="ml-auto text-2xs text-ink-3">
              {shown.length} of {agents.length} shown
            </span>
          </div>

          {agents.length === 0 ? (
            <EmptyState
              title="Nobody is logged in"
              hint={failed.length > 0 ? 'The dialer could not be read — see the note above.' : 'Agents appear here as soon as they log in to the dialer.'}
            />
          ) : shown.length === 0 ? (
            <EmptyState title="No agent matches" hint="Change the search or the status filter." />
          ) : (
            <div className="card overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr>
                    <th className="th" scope="col">Agent</th>
                    <th className="th" scope="col">Status</th>
                    <th className="th text-right" scope="col">Time in status</th>
                    <th className="th" scope="col">Customer</th>
                    <th className="th" scope="col">Campaign</th>
                    <th className="th text-right" scope="col">Calls today</th>
                    <th className="th" scope="col">Dialer</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((a) => {
                    const info = stateInfo(a.state);
                    const sec = a.stateSec === null ? null : a.stateSec + drift;
                    return (
                      <tr key={`${a.dialerId}:${a.user}`} className="border-t border-black/5">
                        <td className="td">
                          <div className="font-medium text-ink">{a.name ?? a.user}</div>
                          <div className="font-mono text-2xs text-ink-3">{a.user}</div>
                        </td>
                        <td className="td">
                          <span className={`chip ${info.chip}`}>{a.state === 'other' ? a.rawStatus || 'Unknown' : info.label}</span>
                          {a.pauseCode && <span className="ml-1.5 font-mono text-2xs text-ink-2">{a.pauseCode}</span>}
                          {a.callType && CALL_TYPES[a.callType] && (
                            <span className="ml-1.5 text-2xs text-ink-3">{CALL_TYPES[a.callType]}</span>
                          )}
                          {a.stale && (
                            <span className="ml-1.5 text-2xs text-bad" title="The agent screen stopped reporting to the dialer">
                              no signal
                            </span>
                          )}
                        </td>
                        <td className="td text-right font-mono tabular-nums">{sec === null ? '—' : fmtDuration(sec)}</td>
                        <td className="td font-mono text-2xs">{a.phone ?? '—'}</td>
                        <td className="td">{a.campaign ?? '—'}</td>
                        <td className="td text-right tabular-nums">{a.callsToday ?? '—'}</td>
                        <td className="td text-2xs text-ink-2">{a.dialerName}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
