import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type { PageMeta } from '../api/types';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { openInCompany, useCompanyScope } from '../components/Layout';
import { ReviewTicketModal, TICKET_CATEGORY, ticketStatus, type ReviewTicketRow } from '../components/ReviewTickets';
import { EmptyState, ErrorState, Loading, PageHeader, Pagination, fmtDateTime } from '../components/ui';

type View = 'mine' | 'open' | 'completed' | 'closed' | 'all';

export function ReviewTicketsPage() {
  const { companyId } = useCompanyScope();
  const [view, setView] = useState<View>('mine');
  const [page, setPage] = useState(1);
  const { user, isSuperAdmin } = useAuth();
  // tickets are few and must not be missed: someone with several companies sees them all here
  const across = !isSuperAdmin && (user?.companies?.length ?? 0) > 1;
  // a ticket of another company opens after the session moves there (?open=<id>)
  const [params, setParams] = useSearchParams();
  const [openId, setOpenId] = useState<string | null>(() => params.get('open'));
  const [opening, setOpening] = useState<string | null>(null);
  useEffect(() => {
    if (params.has('open')) setParams({}, { replace: true });
  }, [params, setParams]);
  const openRow = (r: ReviewTicketRow) => {
    if (across && r.companyId && r.companyId !== user?.companyId) {
      setOpening(r.id);
      openInCompany(r.companyId, `/qa/tickets?open=${r.id}`).catch(() => setOpening(null));
    } else setOpenId(r.id);
  };
  useEffect(() => setPage(1), [view, companyId, across]);
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['review-tickets', companyId, across, view, page],
    queryFn: () =>
      api<{ tickets: ReviewTicketRow[]; meta: PageMeta }>('/review-tickets', {
        query: { companyId: companyId || undefined, allCompanies: across || undefined, view, page, pageSize: 25 },
      }),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const tabs: { key: View; label: string }[] = [
    { key: 'mine', label: 'Waiting for me' },
    { key: 'open', label: 'Raised & in progress' },
    { key: 'completed', label: 'Completed' },
    { key: 'closed', label: 'Closed' },
    { key: 'all', label: 'All' },
  ];
  return (
    <div className="space-y-4">
      <PageHeader
        title="QA tickets"
        subtitle="Calls the QA team flagged to a team lead — raised, in progress, completed, closed"
      />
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
          <EmptyState
            title={view === 'mine' ? 'Nothing is waiting for you' : 'No tickets here'}
            hint="A ticket is raised from the evaluation page, with “Raise ticket to team lead”."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-ink/10">
                <tr>
                  <th className="th">No.</th>
                  <th className="th">Agent</th>
                  <th className="th">Side</th>
                  <th className="th">About</th>
                  <th className="th">Number</th>
                  <th className="th">Status</th>
                  <th className="th">Working on it</th>
                  <th className="th">Raised by</th>
                  <th className="th">Raised</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink/5">
                {data.tickets.map((r) => {
                  const s = ticketStatus(r.status, r.decision);
                  return (
                    <tr key={r.id} className={`cursor-pointer hover:bg-bg/60 ${opening === r.id ? 'opacity-50' : ''}`} onClick={() => openRow(r)}>
                      <td className="td font-mono">#{r.ticketNo}</td>
                      <td className="td font-medium">
                        {r.agentName ?? '—'}
                        {(across || !companyId) && r.companyName && <div className="text-2xs font-normal text-ink-3">{r.companyName}</div>}
                      </td>
                      <td className="td capitalize">{r.lane}</td>
                      <td className="td max-w-xs">
                        <div>{TICKET_CATEGORY[r.category] ?? r.category}</div>
                        <div className="truncate text-2xs text-ink-3" title={r.reason}>{r.reason}</div>
                      </td>
                      <td className="td font-mono">{r.phone ?? '—'}</td>
                      <td className="td"><span className={`chip ${s.tone}`}>{s.label}</span></td>
                      <td className="td">{r.assignedToName ?? '—'}</td>
                      <td className="td">{r.raisedByName ?? '—'}</td>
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
      <ReviewTicketModal id={openId} onClose={() => setOpenId(null)} />
    </div>
  );
}
