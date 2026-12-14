import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ChevronsUpDown, Download, LifeBuoy, Search, Timer, X } from 'lucide-react';
import { api } from '../api/client';
import { leadQueryOptions } from '../api/lead';
import { DispoChip } from '../components/DispoChip';
import type { Dialer, PageMeta, QueueItem, QueueReview, Transfer } from '../api/types';
import { switchCompany, useCompanyScope } from '../components/Layout';
import { useAuth } from '../auth/AuthContext';
import { Chip, EmptyState, ErrorState, Loading, PageHeader, Pagination, fmtDateTime, fmtDuration } from '../components/ui';
import { CallLengthFilter } from '../components/CallLengthFilter';
import { SupportLinesModal } from '../components/SupportLines';
import { fmtPhone } from '../components/SupportCustomer';
import {
  describeLength,
  isLengthActive,
  lengthBounds,
  readLengthFilter,
  writeLengthFilter,
  type LengthFilter,
  type LengthLeg,
} from '../lib/callLength';

const TITLES: Record<string, { title: string; subtitle: string }> = {
  transfer: { title: 'Transfers', subtitle: 'Every call a fronter transferred — the full log, with each call’s current state' },
  unclosed: { title: 'Unclosed', subtitle: 'Reached a closer but not yet a configured sale' },
  closed: {
    title: 'Closed',
    subtitle: "Every sale — transfer, callback and inbound — so the count matches the dialer's SALE column",
  },
  support: {
    title: 'Support',
    subtitle: 'Calls answered on the customer-support line — customers calling about their policy or payment',
  },
};

const CUSTOMER_SOURCE: Record<string, string> = {
  notes: "from agent's notes",
  caller_id: 'caller ID',
  manual: 'set by QA',
};

/** How a Closed entry became a sale — together these add up to the dialer's SALE count. */
export function SaleTypeChip({ transfer }: { transfer: Transfer }) {
  if (transfer.kind === 'inbound_sale') {
    return <span className="chip bg-info-soft text-info" title="Reached the closer group with no fronter transfer">Inbound sale</span>;
  }
  if (transfer.kind === 'callback_sale') {
    return <span className="chip bg-amber-soft text-amber-line" title="Closer's own follow-up call, no transfer in the window">Callback sale</span>;
  }
  if (transfer.saleCallId) {
    return <span className="chip bg-brand-soft text-brand" title="Transferred, then sold on a later call of the same lead">Transfer · sold later</span>;
  }
  return <span className="chip bg-good-soft text-good" title="Sold on the transfer's closer call">Transfer sale</span>;
}

/**
 * Who already evaluated the call for this queue — so a second reviewer does
 * not score it again. "Open" only when nobody has started one.
 */
function ReviewCell({ review }: { review: QueueReview | null }) {
  if (!review) return <span className="group-hover:underline">Open</span>;
  if (review.state === 'in_progress') {
    return (
      <>
        <div className="text-ink group-hover:underline">{review.by}</div>
        <div className="text-2xs font-normal text-amber-line">in progress</div>
      </>
    );
  }
  const result = review.autoFailed ? 'auto-fail' : review.passed ? 'pass' : 'fail';
  return (
    <>
      <div className="text-ink group-hover:underline">
        {review.by}
        {review.count > 1 && <span className="ml-1 text-2xs font-normal text-ink-3">+{review.count - 1}</span>}
      </div>
      <div className={`text-2xs font-normal ${result === 'pass' ? 'text-good' : 'text-bad'}`}>
        {result}
        {review.percent != null && ` · ${Math.round(review.percent)}%`}
        {review.inProgressBy.length > 0 && <span className="text-amber-line"> · {review.inProgressBy.join(', ')} working</span>}
      </div>
    </>
  );
}

function reviewTitle(review: QueueReview | null): string {
  if (!review) return 'Nobody has evaluated this call yet';
  const when = fmtDateTime(review.at);
  if (review.state === 'in_progress') return `${review.by} started an evaluation (${when}) — not completed yet`;
  const more = review.count > 1 ? ` · evaluated ${review.count} times` : '';
  const open = review.inProgressBy.length ? ` · in progress: ${review.inProgressBy.join(', ')}` : '';
  return `Last evaluated by ${review.by} on ${when}${more}${open}`;
}

type SortKey =
  | 'time'
  | 'state'
  | 'saleType'
  | 'phone'
  | 'fronter'
  | 'fronterLength'
  | 'campaign'
  | 'closer'
  | 'closerLength'
  | 'closerDispo'
  | 'match'
  | 'dialer'
  | 'review'
  | 'company'
  | 'customer';
type SortDir = 'asc' | 'desc';
interface SortState {
  key: SortKey;
  dir: SortDir;
}

const SORT_KEYS: SortKey[] = [
  'time',
  'state',
  'saleType',
  'phone',
  'fronter',
  'fronterLength',
  'campaign',
  'closer',
  'closerLength',
  'closerDispo',
  'match',
  'dialer',
  'review',
  'company',
  'customer',
];
const DEFAULT_SORT: SortState = { key: 'time', dir: 'desc' };

/** The sort lives in the URL (?sort=closerLength&dir=asc), like the call length filter. */
function readSort(params: URLSearchParams): SortState {
  const key = params.get('sort') as SortKey | null;
  if (!key || !SORT_KEYS.includes(key)) return DEFAULT_SORT;
  return { key, dir: params.get('dir') === 'desc' ? 'desc' : 'asc' };
}

function writeSort(params: URLSearchParams, sort: SortState): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete('sort');
  next.delete('dir');
  if (sort.key !== DEFAULT_SORT.key || sort.dir !== DEFAULT_SORT.dir) {
    next.set('sort', sort.key);
    next.set('dir', sort.dir);
  }
  return next;
}

interface SortOption {
  key: SortKey;
  label: string;
  /** what the order means, shown on hover */
  hint?: string;
}

/**
 * A column header whose name sorts the list (on the server, so it orders
 * every page, not just this one). One click sorts, the next reverses.
 * A header can carry two sorts, e.g. the closer's name and the call length.
 */
function SortHeader({
  options,
  sort,
  onSort,
}: {
  options: SortOption[];
  sort: SortState;
  onSort: (option: SortOption) => void;
}) {
  const active = options.find((o) => o.key === sort.key);
  return (
    <th
      scope="col"
      className="th"
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
    >
      <span className="inline-flex items-center gap-1.5">
        {options.map((o, i) => {
          const on = o.key === sort.key;
          const Icon = !on ? ChevronsUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
          return (
            <span key={o.key} className="inline-flex items-center gap-1.5">
              {i > 0 && (
                <span className="text-ink-3" aria-hidden="true">
                  ·
                </span>
              )}
              <button
                type="button"
                onClick={() => onSort(o)}
                {...{ 'aria-description': 'Sortable' }}
                title={o.hint ?? `Sort by ${o.label.toLowerCase()}`}
                className={`group -mx-1 inline-flex min-h-6 items-center gap-1 rounded px-1 font-semibold uppercase tracking-wider hover:bg-bg hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand ${
                  on ? 'text-brand' : ''
                }`}
              >
                {o.label}
                <Icon
                  size={12}
                  aria-hidden="true"
                  className={on ? '' : 'opacity-40 group-hover:opacity-80 group-focus-visible:opacity-80'}
                />
              </button>
            </span>
          );
        })}
      </span>
    </th>
  );
}

/** A call's length; picked out when the call length filter reads that leg. */
function LengthTag({ sec, on, leg }: { sec: number | null; on: boolean; leg: string }) {
  return (
    <span
      className={on ? 'rounded bg-brand-soft px-1 font-semibold text-brand' : undefined}
      title={`${leg} call length ${fmtDuration(sec)}`}
    >
      {fmtDuration(sec)}
    </span>
  );
}

/**
 * Resting the pointer on a row starts loading that call (and its lead from
 * the dialer), so by the time the reviewer clicks Open the page is ready.
 * A short delay keeps a mouse sweeping over the table from loading every row.
 */
function useCallPrefetch() {
  const queryClient = useQueryClient();
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return {
    start(transferId: string) {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        void queryClient.prefetchQuery({
          queryKey: ['transfer', transferId],
          queryFn: () => api(`/queues/detail/${transferId}`),
          staleTime: 15_000,
        });
        void queryClient.prefetchQuery(leadQueryOptions(transferId));
      }, 150);
    },
    stop() {
      window.clearTimeout(timer.current);
    },
  };
}

export function QueuePage() {
  const { status = 'transfer' } = useParams();
  const isSupport = status === 'support';
  const [linesOpen, setLinesOpen] = useState(false);
  const prefetch = useCallPrefetch();
  const { companyId, allCompanies } = useCompanyScope();
  const { hasPerm, user, isSuperAdmin } = useAuth();
  // a person in several companies can list all of them at once (top switcher)
  const acrossCompanies = allCompanies && !isSuperAdmin && (user?.companies?.length ?? 0) > 1;
  const showCompany = acrossCompanies || (isSuperAdmin && !companyId);
  // a call of another company opens after the session moves to that company
  const [opening, setOpening] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const isOtherCompany = (row: QueueItem) => acrossCompanies && row.transfer.companyId !== user?.companyId;
  const openInItsCompany = async (row: QueueItem) => {
    setOpening(row.transfer.id);
    setOpenError(null);
    try {
      await switchCompany(row.transfer.companyId);
      window.location.assign(`/transfers/${row.transfer.id}?from=${status}`);
    } catch (err) {
      setOpening(null);
      setOpenError(err instanceof Error ? err.message : `Could not open the call in ${row.companyName}`);
    }
  };
  // the dialer list is an admin endpoint — reviewers just see all dialers
  const canListDialers = hasPerm('admin.dialers');
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [dialerId, setDialerId] = useState('');
  const [matchStatus, setMatchStatus] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  // call length lives in the URL, so it is still set after opening a call and going Back
  const [params, setParams] = useSearchParams();
  const lengthFilter = readLengthFilter(params, status);
  const bounds = lengthBounds(lengthFilter);
  const lengthOn = isLengthActive(lengthFilter);
  const lengthLeg: LengthLeg | null = lengthOn ? lengthFilter.leg : null;
  const setLengthFilter = (next: LengthFilter) => setParams(writeLengthFilter(params, next, status), { replace: true });
  const lengthKey = lengthOn ? `${lengthFilter.leg}:${bounds.minSec ?? ''}-${bounds.maxSec ?? ''}` : '';
  const sort = readSort(params);
  const sortKey = `${sort.key}:${sort.dir}`;
  // read out once per sort, so screen reader users hear the new order
  const [sortMessage, setSortMessage] = useState('');
  const changeSort = (option: SortOption) => {
    // a second click reverses; a new column starts A-Z / shortest first, time newest first
    const dir: SortDir =
      sort.key === option.key ? (sort.dir === 'asc' ? 'desc' : 'asc') : option.key === 'time' ? 'desc' : 'asc';
    setParams(writeSort(params, { key: option.key, dir }), { replace: true });
    setSortMessage(`Sorted by ${option.label.toLowerCase()}, ${dir === 'asc' ? 'ascending' : 'descending'}`);
  };

  // filters reset pagination
  useEffect(() => setPage(1), [status, companyId, acrossCompanies, search, dialerId, matchStatus, dateFrom, dateTo, lengthKey, sortKey]);

  const { data: dialers } = useQuery({
    queryKey: ['dialers', companyId],
    queryFn: () => api<{ dialers: Dialer[] }>('/dialers', { query: { companyId: companyId || undefined } }),
    staleTime: 60_000,
    enabled: canListDialers,
  });

  const { data, isLoading, isError, isFetching, isPlaceholderData, refetch } = useQuery({
    queryKey: ['queue', status, companyId, acrossCompanies, page, search, dialerId, matchStatus, dateFrom, dateTo, lengthKey, sortKey],
    queryFn: () =>
      api<{ items: QueueItem[]; meta: PageMeta }>(`/queues/${status}`, {
        query: {
          companyId: companyId || undefined,
          allCompanies: acrossCompanies || undefined,
          page,
          pageSize: 25,
          search: search || undefined,
          dialerServerId: dialerId || undefined,
          matchStatus: isSupport ? undefined : matchStatus || undefined,
          // plain dates: the server interprets them as the dialer's day
          dateFrom: dateFrom || undefined,
          dateTo: dateTo || undefined,
          minLengthSec: bounds.minSec,
          maxLengthSec: bounds.maxSec,
          lengthLeg: lengthOn ? lengthFilter.leg : undefined,
          sort: sortKey === 'time:desc' ? undefined : sort.key,
          dir: sortKey === 'time:desc' ? undefined : sort.dir,
        },
      }),
    placeholderData: keepPreviousData,
  });

  const meta = TITLES[status] ?? TITLES.transfer;
  const exportUrl = `/api/v1/reports/transfers.csv?queueStatus=${status}${companyId ? `&companyId=${companyId}` : ''}`;

  return (
    <div>
      <PageHeader
        title={meta.title}
        subtitle={meta.subtitle}
        actions={
          <>
            {isSupport && hasPerm('admin.dispositions') && (
              <button type="button" className="btn-secondary" onClick={() => setLinesOpen(true)}>
                <LifeBuoy size={14} /> Support lines
              </button>
            )}
            <a href={exportUrl} className="btn-secondary" download>
              <Download size={14} /> Export CSV
            </a>
          </>
        }
      />
      {isSupport && <SupportLinesModal open={linesOpen} onClose={() => setLinesOpen(false)} companyId={companyId} />}

      <div role="status" className="sr-only">
        {sortMessage}
      </div>

      <div className="card mb-3 flex flex-wrap items-end gap-3 p-3">
        <form
          className="relative"
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(searchInput);
          }}
        >
          <Search size={14} className="absolute left-2.5 top-2.5 text-ink-3" />
          <input
            className={`input pl-8 ${isSupport ? 'w-64' : 'w-56'}`}
            placeholder={isSupport ? 'Customer number or caller ID' : 'Phone or lead ID'}
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            aria-label={isSupport ? 'Search by customer number, caller ID or lead ID' : 'Search by phone or lead ID'}
          />
        </form>
        {canListDialers && (
          <select className="input w-48" value={dialerId} onChange={(e) => setDialerId(e.target.value)} aria-label="Dialer">
            <option value="">All dialers</option>
            {dialers?.dialers.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        )}
        {!isSupport && (
          <select className="input w-44" value={matchStatus} onChange={(e) => setMatchStatus(e.target.value)} aria-label="Match status">
            <option value="">Any match status</option>
            <option value="pending_match">Pending match</option>
            <option value="matched">Matched</option>
            <option value="flagged">Flagged for review</option>
            <option value="unmatched">Unmatched</option>
          </select>
        )}
        <input type="date" className="input w-40" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} aria-label="From date" />
        <input type="date" className="input w-40" value={dateTo} onChange={(e) => setDateTo(e.target.value)} aria-label="To date" />
        <div className="w-full border-t border-ink/5 pt-3">
          <CallLengthFilter filter={lengthFilter} onChange={setLengthFilter} singleLeg={isSupport} />
        </div>
      </div>

      {lengthOn && (
        <div
          className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-brand/20 bg-brand-soft px-3 py-2 text-sm"
          role="status"
        >
          <Timer size={15} className="shrink-0 text-brand" aria-hidden="true" />
          <span className="text-ink">
            {data && !isPlaceholderData ? (
              <strong className="font-semibold">{data.meta.total.toLocaleString()}</strong>
            ) : (
              <span className="text-ink-3">Counting</span>
            )}{' '}
            {data && !isPlaceholderData && data.meta.total === 1 ? 'call' : 'calls'} where the{' '}
            <strong className="font-semibold">{isSupport ? 'support' : lengthFilter.leg} call</strong> is{' '}
            <strong className="font-semibold">{describeLength(lengthFilter)}</strong>
            {lengthFilter.leg === 'closer' && status === 'transfer' && (
              <span className="text-ink-2"> · calls not yet with a closer are left out</span>
            )}
          </span>
          <button
            type="button"
            className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-brand hover:bg-surface"
            onClick={() => setLengthFilter({ preset: 'any', leg: lengthFilter.leg })}
          >
            <X size={13} aria-hidden="true" /> Clear call length
          </button>
        </div>
      )}

      {openError && (
        <div className="mb-3 rounded-md bg-bad-soft px-3 py-2 text-sm text-bad" role="alert">
          {openError}
        </div>
      )}

      {isLoading ? (
        <Loading />
      ) : isError || !data ? (
        <ErrorState message="Queue could not load." onRetry={() => void refetch()} />
      ) : data.items.length === 0 ? (
        <EmptyState
          title={isSupport ? 'No support calls match these filters' : `No ${meta.title.toLowerCase()} match these filters`}
          hint={
            lengthOn
              ? `No ${isSupport ? 'support' : lengthFilter.leg} call is ${describeLength(lengthFilter)} here. Try a wider length or date range.`
              : isSupport && !search && !dateFrom && !dateTo
                ? 'Calls answered in an in-group marked as a support line are listed here. A manager marks the lines with “Support lines” above.'
                : 'Widen the date range or clear the filters above.'
          }
        />
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-ink/10">
              <tr>
                <SortHeader
                  sort={sort}
                  onSort={changeSort}
                  options={[{ key: 'time', label: status === 'closed' || isSupport ? 'Time' : 'Transferred', hint: 'Sort by time — newest first, click again for oldest' }]}
                />
                {status === 'transfer' && <SortHeader sort={sort} onSort={changeSort} options={[{ key: 'state', label: 'State' }]} />}
                {status === 'closed' && (
                  <SortHeader sort={sort} onSort={changeSort} options={[{ key: 'saleType', label: 'Sale type' }]} />
                )}
                {isSupport && (
                  <SortHeader
                    sort={sort}
                    onSort={changeSort}
                    options={[{ key: 'customer', label: 'Customer number', hint: 'Sort by customer number — calls without one go last' }]}
                  />
                )}
                <SortHeader sort={sort} onSort={changeSort} options={[{ key: 'phone', label: isSupport ? 'Came in from' : 'Phone' }]} />
                {!isSupport && (
                  <SortHeader
                    sort={sort}
                    onSort={changeSort}
                    options={[
                      { key: 'fronter', label: 'Fronter', hint: 'Sort by fronter name' },
                      { key: 'fronterLength', label: 'Length', hint: 'Sort by fronter call length — shortest first, click again for longest' },
                    ]}
                  />
                )}
                {!isSupport && <SortHeader sort={sort} onSort={changeSort} options={[{ key: 'campaign', label: 'Campaign' }]} />}
                <SortHeader
                  sort={sort}
                  onSort={changeSort}
                  options={[
                    { key: 'closer', label: isSupport ? 'Agent' : 'Closer', hint: isSupport ? 'Sort by agent name' : 'Sort by closer name' },
                    { key: 'closerLength', label: 'Length', hint: 'Sort by call length — shortest first, click again for longest' },
                  ]}
                />
                <SortHeader sort={sort} onSort={changeSort} options={[{ key: 'closerDispo', label: isSupport ? 'Dispo' : 'Closer dispo' }]} />
                {isSupport ? (
                  <th scope="col" className="th">
                    Agent's notes
                  </th>
                ) : (
                  <SortHeader sort={sort} onSort={changeSort} options={[{ key: 'match', label: 'Match' }]} />
                )}
                <SortHeader sort={sort} onSort={changeSort} options={[{ key: 'dialer', label: 'Dialer' }]} />
                {showCompany && <SortHeader sort={sort} onSort={changeSort} options={[{ key: 'company', label: 'Company' }]} />}
                <SortHeader
                  sort={sort}
                  onSort={changeSort}
                  options={[
                    {
                      key: 'review',
                      label: 'Evaluated by',
                      hint: 'Sort by review — open calls first, then in progress, then evaluated; click again to reverse',
                    },
                  ]}
                />
              </tr>
            </thead>
            {/* dims while a new sort or page loads, so the old rows don't read as the answer */}
            <tbody
              className={`divide-y divide-ink/5 transition-opacity ${isFetching && isPlaceholderData ? 'opacity-50' : ''}`}
              aria-busy={isFetching && isPlaceholderData}
            >
              {data.items.map((row) => (
                <tr
                  key={row.transfer.id}
                  className="hover:bg-bg/60"
                  // another company's call can't load before the session moves there
                  onMouseEnter={() => !isOtherCompany(row) && prefetch.start(row.transfer.id)}
                  onMouseLeave={prefetch.stop}
                  onFocus={() => !isOtherCompany(row) && prefetch.start(row.transfer.id)}
                >
                  <td className="td font-mono text-2xs">{fmtDateTime(row.transfer.xferTime)}</td>
                  {status === 'transfer' && (
                    <td className="td">
                      <Chip value={row.transfer.queueStatus} />
                    </td>
                  )}
                  {status === 'closed' && (
                    <td className="td">
                      <SaleTypeChip transfer={row.transfer} />
                    </td>
                  )}
                  {isSupport && (
                    <td className="td">
                      {row.transfer.customerPhone ? (
                        <>
                          <div className="font-mono font-medium">{fmtPhone(row.transfer.customerPhone)}</div>
                          <div className="text-2xs text-ink-3">
                            {CUSTOMER_SOURCE[row.transfer.customerPhoneSource ?? ''] ?? ''}
                          </div>
                        </>
                      ) : (
                        <span className="text-2xs text-ink-3">not captured</span>
                      )}
                    </td>
                  )}
                  <td className="td font-mono">
                    {row.transfer.phoneNumber ?? '—'}
                    {isSupport && row.transfer.customerPhoneSource !== 'caller_id' && (
                      <div className="font-sans text-2xs text-ink-3">forwarding line</div>
                    )}
                  </td>
                  {!isSupport && (
                  <td className="td">
                    {row.fronterCall ? (
                      <>
                        <div className="font-medium">{row.fronterAgentName ?? row.fronterCall.viciUserRaw ?? '—'}</div>
                        <div className="font-mono text-2xs text-ink-3">
                          {row.fronterAgentUser ?? ''}
                          {row.fronterCall.lengthSec != null && (
                            <>
                              {row.fronterAgentUser ? ' · ' : ''}
                              <LengthTag sec={row.fronterCall.lengthSec} on={lengthLeg === 'fronter'} leg="Fronter" />
                            </>
                          )}
                        </div>
                      </>
                    ) : (
                      <span className="text-2xs text-ink-3">no fronter</span>
                    )}
                  </td>
                  )}
                  {!isSupport && <td className="td text-ink-2">{row.campaignName ?? row.viciCampaignId ?? '—'}</td>}
                  <td className="td">
                    {row.closerAgentName || row.closerAgentUser || (isSupport && row.closerUserRaw) ? (
                      <>
                        <div className="font-medium">{row.closerAgentName ?? row.closerAgentUser ?? row.closerUserRaw}</div>
                        <div className="font-mono text-2xs text-ink-3">
                          <LengthTag sec={row.closerLength} on={lengthLeg === 'closer'} leg={isSupport ? 'Support' : 'Closer'} />
                          {isSupport ? '' : ' on closer'}
                        </div>
                      </>
                    ) : (
                      <span className="text-ink-3">—</span>
                    )}
                  </td>
                  <td className="td">
                    <DispoChip code={row.closerStatus} />
                  </td>
                  {isSupport ? (
                    <td className="td max-w-xs text-ink-2">
                      {row.transfer.supportNotes ? (
                        <span className="line-clamp-2 whitespace-pre-line" title={row.transfer.supportNotes}>
                          {row.transfer.supportNotes}
                        </span>
                      ) : (
                        <span className="text-2xs text-ink-3">no note</span>
                      )}
                    </td>
                  ) : (
                    <td className="td">
                      <Chip value={row.transfer.matchStatus} />
                      {row.transfer.matchConfidence != null && (
                        <span className="ml-1 font-mono text-2xs text-ink-3">{row.transfer.matchConfidence}</span>
                      )}
                    </td>
                  )}
                  <td className="td text-ink-2">{row.dialerName}</td>
                  {showCompany && <td className="td text-ink-2">{row.companyName}</td>}
                  <td className="td">
                    <Link
                      to={`/transfers/${row.transfer.id}?from=${status}`}
                      className="group block font-medium text-brand"
                      title={
                        isOtherCompany(row)
                          ? `${reviewTitle(row.review)} · opens in ${row.companyName} (switches your company)`
                          : reviewTitle(row.review)
                      }
                      onClick={(e) => {
                        if (!isOtherCompany(row)) return;
                        e.preventDefault();
                        if (!opening) void openInItsCompany(row);
                      }}
                    >
                      {opening === row.transfer.id ? (
                        <span className="text-ink-2">Opening in {row.companyName}…</span>
                      ) : (
                        <ReviewCell review={row.review} />
                      )}
                    </Link>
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
