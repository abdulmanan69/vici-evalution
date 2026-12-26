import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, Search } from 'lucide-react';
import { api } from '../../api/client';
import type { Agent, AgentCompanySuggestion, Company, PageMeta } from '../../api/types';
import { useAuth } from '../../auth/AuthContext';
import { useCompanyScope } from '../../components/Layout';
import { Chip, EmptyState, ErrorState, Loading, PageHeader, Pagination } from '../../components/ui';

export function AgentsPage() {
  const { companyId } = useCompanyScope();
  const queryClient = useQueryClient();
  const { isSuperAdmin } = useAuth();
  const [page, setPage] = useState(1);
  const [role, setRole] = useState('');
  const [search, setSearch] = useState('');

  useEffect(() => setPage(1), [companyId, role, search]);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['agents', companyId, page, role, search],
    queryFn: () =>
      api<{ agents: Agent[]; meta: PageMeta }>('/agents', {
        query: {
          companyId: companyId || undefined,
          page,
          pageSize: 50,
          role: role || undefined,
          search: search || undefined,
        },
      }),
    placeholderData: keepPreviousData,
  });

  const setAgentRole = useMutation({
    mutationFn: ({ id, agentRole }: { id: string; agentRole: string }) =>
      api(`/agents/${id}`, { method: 'PATCH', body: { agentRole } }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['agents'] }),
  });
  // who may raise a score ticket in the agent portal (off = the option is not shown to them)
  const setTicketAccess = useMutation({
    mutationFn: (body: { agentIds: string[]; allowed: boolean }) => api('/agents/ticket-access', { method: 'POST', body }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['agents'] }),
  });

  // An agent's company — only a super admin sets it: it hands that agent's
  // transfers from the dialer's company to another one.
  const { data: companiesData } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api<{ companies: Company[] }>('/companies'),
    enabled: isSuperAdmin,
  });
  const companies = companiesData?.companies ?? [];
  const { data: suggestionData } = useQuery({
    queryKey: ['agents', 'home-company-suggestions'],
    queryFn: () => api<{ suggestions: AgentCompanySuggestion[] }>('/agents/home-company/suggestions'),
    enabled: isSuperAdmin,
  });
  const setCompany = useMutation({
    mutationFn: (body: { agentIds: string[]; homeCompanyId: string | null; auto?: boolean }) =>
      api<{ changed: number; transfersMoved: number; tasksCancelled: number }>('/agents/home-company', {
        method: 'POST',
        body,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['agents'] });
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
    },
  });
  // agents that match exactly one other company, grouped by dialer and company
  const suggestionGroups = useMemo(() => {
    const groups = new Map<string, { dialerName: string; companyId: string; companyName: string; agents: AgentCompanySuggestion[] }>();
    for (const s of suggestionData?.suggestions ?? []) {
      if (s.candidates.length !== 1) continue;
      const c = s.candidates[0];
      const key = `${s.dialerName}|${c.companyId}`;
      if (!groups.has(key)) groups.set(key, { dialerName: s.dialerName, companyId: c.companyId, companyName: c.companyName, agents: [] });
      groups.get(key)!.agents.push(s);
    }
    return [...groups.values()];
  }, [suggestionData]);
  const showCompany = isSuperAdmin || (data?.agents ?? []).some((a) => a.homeCompanyId);

  return (
    <div>
      <PageHeader
        title="Agents"
        subtitle="Synced from each dialer's user list — classify them as fronters or closers for QA targeting. An agent's company is worked out automatically at every sync; their transfers go to that company."
      />
      {isSuperAdmin && suggestionGroups.length > 0 && (
        <div className="mb-4 rounded-md border border-amber-line/30 bg-amber-soft px-4 py-3 text-sm" role="status">
          <div className="flex items-center gap-2 font-medium">
            <Building2 size={15} className="text-amber-line" /> Some agents look like another company's people
          </div>
          <p className="mt-1 text-ink-2">
            They have the same full name as an agent on that company's own dialer. Set their company and their transfers
            move to that company's queues and task assignment. Check the names first — two people can share one.
          </p>
          <ul className="mt-2 space-y-2">
            {suggestionGroups.map((g) => (
              <li key={`${g.dialerName}|${g.companyId}`} className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div>
                    <span className="font-medium">{g.agents.length}</span> on <span className="font-mono">{g.dialerName}</span> look like{' '}
                    <span className="font-medium">{g.companyName}</span> agents
                  </div>
                  <div className="mt-0.5 text-xs text-ink-2">
                    {g.agents
                      .slice(0, 40)
                      .map((a) => `${a.viciUser} ${a.fullName ?? ''} (= ${a.candidates[0].users.join(', ')})`)
                      .join(' · ')}
                    {g.agents.length > 40 ? ` · +${g.agents.length - 40} more` : ''}
                  </div>
                </div>
                <button
                  className="btn btn-secondary shrink-0"
                  disabled={setCompany.isPending}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Set ${g.agents.length} agents on ${g.dialerName} to ${g.companyName}? Their transfers move to ${g.companyName}.`,
                      )
                    ) {
                      setCompany.mutate({ agentIds: g.agents.map((a) => a.agentId), homeCompanyId: g.companyId });
                    }
                  }}
                >
                  Set to {g.companyName}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="card mb-3 flex items-center gap-3 p-3">
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-2.5 text-ink-3" />
          <input
            className="input w-56 pl-8"
            placeholder="User or name"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search agents"
          />
        </div>
        <select className="input w-40" value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
          <option value="">All roles</option>
          <option value="fronter">Fronters</option>
          <option value="closer">Closers</option>
          <option value="blended">Blended</option>
          <option value="unknown">Unclassified</option>
        </select>
      </div>

      {isLoading ? (
        <Loading />
      ) : isError || !data ? (
        <ErrorState message="Agents could not load." onRetry={() => void refetch()} />
      ) : data.agents.length === 0 ? (
        <EmptyState title="No agents found" hint="Run a dialer sync to import the user roster." />
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-ink/10">
              <tr>
                <th className="th">VICIdial user</th>
                <th className="th">Name</th>
                <th className="th">User group</th>
                <th className="th">Dialer</th>
                {showCompany && <th className="th">Company</th>}
                <th className="th">Active</th>
                <th className="th">QA role</th>
                <th className="th">
                  <label className="flex items-center gap-1.5" title="Agents ticked here can raise a ticket about a score in the agent portal. Unticked agents do not see the option at all.">
                    <input
                      type="checkbox"
                      checked={data.agents.length > 0 && data.agents.every((a) => a.canRaiseTickets !== false)}
                      disabled={setTicketAccess.isPending}
                      onChange={(e) => setTicketAccess.mutate({ agentIds: data.agents.map((a) => a.id), allowed: e.target.checked })}
                      aria-label="Allow every agent on this page to raise tickets"
                    />
                    Can raise tickets
                  </label>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink/5">
              {data.agents.map((a) => (
                <tr key={a.id} className="hover:bg-bg/60">
                  <td className="td font-mono">{a.viciUser}</td>
                  <td className="td font-medium">{a.fullName ?? '—'}</td>
                  <td className="td text-ink-2">{a.userGroup ?? '—'}</td>
                  <td className="td text-ink-2">{a.dialerName}</td>
                  {showCompany && (
                    <td className="td">
                      {isSuperAdmin ? (
                        <select
                          className="input w-56"
                          value={a.homeCompanySource === 'manual' ? (a.homeCompanyId ?? a.companyId) : 'auto'}
                          disabled={setCompany.isPending}
                          onChange={(e) => {
                            if (e.target.value === 'auto') {
                              setCompany.mutate({ agentIds: [a.id], homeCompanyId: null, auto: true });
                              return;
                            }
                            const name = companies.find((c) => c.id === e.target.value)?.name ?? 'this company';
                            if (window.confirm(`Set ${a.viciUser} ${a.fullName ?? ''} to ${name}? The agent's transfers move to ${name}.`)) {
                              setCompany.mutate({ agentIds: [a.id], homeCompanyId: e.target.value });
                            }
                          }}
                          aria-label={`Company of ${a.viciUser}`}
                        >
                          <option value="auto">
                            Automatic: {a.homeCompanySource === 'manual' ? 'let the sync decide' : (a.homeCompanyName ?? `${a.dialerName}'s company`)}
                          </option>
                          {companies.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                              {c.id === a.companyId ? ' (dialer)' : ''}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="text-ink-2">{a.homeCompanyName ?? '—'}</span>
                      )}
                    </td>
                  )}
                  <td className="td">
                    <Chip value={a.active ? 'active' : 'disabled'} label={a.active ? 'active' : 'inactive'} />
                  </td>
                  <td className="td">
                    <select
                      className="input w-36"
                      value={a.agentRole}
                      onChange={(e) => setAgentRole.mutate({ id: a.id, agentRole: e.target.value })}
                      aria-label={`QA role for ${a.viciUser}`}
                    >
                      <option value="unknown">Unclassified</option>
                      <option value="fronter">Fronter</option>
                      <option value="closer">Closer</option>
                      <option value="blended">Blended</option>
                    </select>
                  </td>
                  <td className="td">
                    <input
                      type="checkbox"
                      checked={a.canRaiseTickets !== false}
                      disabled={setTicketAccess.isPending}
                      onChange={(e) => setTicketAccess.mutate({ agentIds: [a.id], allowed: e.target.checked })}
                      aria-label={`${a.viciUser} can raise tickets`}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pagination meta={data.meta} onPage={setPage} />
        </div>
      )}
    </div>
  );
}
