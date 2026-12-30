import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  ArrowLeftRight,
  BadgeCheck,
  BarChart3,
  Building2,
  CalendarCheck,
  ClipboardList,
  Clock,
  FileSpreadsheet,
  Gauge,
  Headphones,
  Headset,
  History,
  LifeBuoy,
  ListChecks,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  PhoneForwarded,
  Plug,
  Radio,
  Server,
  Settings2,
  TrendingUp,
  UserCog,
  Users,
  Flag,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { api } from '../api/client';
import { configureTimeZones } from './ui';
import { DevCredit } from './DevCredit';
import type { Company } from '../api/types';

interface CompanyScope {
  /** super admins: pin the console to one company ('' = all) */
  companyId: string;
  setCompanyId: (id: string) => void;
  /** people in several companies: the call queues list all of them at once */
  allCompanies: boolean;
  setAllCompanies: (on: boolean) => void;
}

/** Super admins can pin the whole console to one company; everyone else is already scoped. */
const CompanyScopeContext = createContext<CompanyScope>({
  companyId: '',
  setCompanyId: () => {},
  allCompanies: false,
  setAllCompanies: () => {},
});

export function useCompanyScope(): CompanyScope {
  return useContext(CompanyScopeContext);
}

const ALL_COMPANIES_KEY = 'qa-all-companies';
const ALL_OPTION = '__all__';

/** The call queue lists. */
export function isQueueListPath(pathname: string): boolean {
  return /^\/queues\/(transfer|unclosed|closed|support)\/?$/.test(pathname);
}

/** The pages that can show all of a person's companies on one screen. */
export function isAllCompaniesPath(pathname: string): boolean {
  return isQueueListPath(pathname) || /^\/(|qa\/tasks|qa\/evaluations|qa\/team|rcm|live|reports\/qa|reports\/agents)\/?$/.test(pathname);
}

/** True while a person who works in several companies has "All my companies" chosen. */
export function useAllMyCompanies(): boolean {
  const { allCompanies } = useCompanyScope();
  const { user, isSuperAdmin } = useAuth();
  return allCompanies && !isSuperAdmin && (user?.companies?.length ?? 0) > 1;
}

/**
 * A link to something that may belong to another of the person's companies.
 * Their own company's item opens as usual; another company's opens after
 * the session moves there, so everything on the next page is that company's.
 */
export function CompanyLink({
  companyId,
  to,
  className,
  children,
}: {
  companyId: string | null | undefined;
  to: string;
  className?: string;
  children: ReactNode;
}) {
  const { user, isSuperAdmin } = useAuth();
  const [busy, setBusy] = useState(false);
  const other = !isSuperAdmin && !!companyId && !!user?.companyId && companyId !== user.companyId;
  if (!other) {
    return (
      <Link to={to} className={className}>
        {children}
      </Link>
    );
  }
  const name = user?.companies?.find((c) => c.id === companyId)?.name ?? 'its company';
  return (
    <a
      href={to}
      className={className}
      aria-busy={busy}
      title={`Opens in ${name}`}
      onClick={(e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        openInCompany(companyId, to).catch(() => setBusy(false));
      }}
    >
      {busy ? 'Opening…' : children}
    </a>
  );
}

interface NavItem {
  to: string;
  label: string;
  icon: ReactNode;
  perm?: string;
  /** only for a dialer agent's own login (the agent portal) */
  agent?: boolean;
  /** also shown to anyone with a QA ticket duty, whatever their role */
  desk?: boolean;
}

const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: 'My QA',
    items: [
      { to: '/my/report', label: 'My QA report', icon: <ListChecks size={16} />, agent: true },
      { to: '/my/tickets', label: 'My tickets', icon: <LifeBuoy size={16} />, agent: true },
    ],
  },
  {
    group: 'Overview',
    items: [{ to: '/', label: 'Dashboard', icon: <Gauge size={16} />, perm: 'dashboard.view' }],
  },
  {
    group: 'Call queues',
    items: [
      { to: '/queues/transfer', label: 'Transfers', icon: <PhoneForwarded size={16} />, perm: 'queues.view' },
      { to: '/queues/unclosed', label: 'Unclosed', icon: <ArrowLeftRight size={16} />, perm: 'queues.view' },
      { to: '/queues/closed', label: 'Closed', icon: <BadgeCheck size={16} />, perm: 'queues.view' },
      { to: '/queues/support', label: 'Support', icon: <LifeBuoy size={16} />, perm: 'queues.view' },
    ],
  },
  {
    group: 'Quality',
    items: [
      { to: '/qa/tasks', label: 'Tasks', icon: <CalendarCheck size={16} />, perm: 'qa.evaluate' },
      { to: '/qa/evaluations', label: 'Evaluations', icon: <ListChecks size={16} />, perm: 'qa.view' },
      { to: '/qa/team', label: 'QA team', icon: <UserCog size={16} />, perm: 'qa.assign' },
      { to: '/qa/forms', label: 'QA forms', icon: <ClipboardList size={16} />, perm: 'qa.forms.manage' },
      { to: '/rcm', label: 'Call monitoring', icon: <Headset size={16} />, perm: 'rcm.review|rcm.manage|rcm.qa' },
      { to: '/live', label: 'Live monitoring', icon: <Radio size={16} />, perm: 'live.view' },
      { to: '/qa/tickets', label: 'QA tickets', icon: <Flag size={16} />, perm: 'tickets.manage|qa.evaluate', desk: true },
      { to: '/tickets', label: 'Score tickets', icon: <LifeBuoy size={16} />, perm: 'tickets.handle|tickets.manage|qa.evaluate' },
    ],
  },
  {
    group: 'Reports',
    items: [
      { to: '/reports/qa', label: 'QA performance', icon: <TrendingUp size={16} />, perm: 'reports.view' },
      { to: '/reports/agents', label: 'Agent activity', icon: <BarChart3 size={16} />, perm: 'reports.view' },
    ],
  },
  {
    group: 'Administration',
    items: [
      { to: '/admin/companies', label: 'Companies', icon: <Building2 size={16} />, perm: 'admin.companies' },
      { to: '/admin/dialers', label: 'Dialer servers', icon: <Server size={16} />, perm: 'admin.dialers' },
      { to: '/admin/agents', label: 'Agents', icon: <Headphones size={16} />, perm: 'admin.agents' },
      { to: '/admin/dispositions', label: 'Dispositions', icon: <Settings2 size={16} />, perm: 'admin.dispositions' },
      { to: '/admin/users', label: 'Users & roles', icon: <Users size={16} />, perm: 'admin.users' },
      { to: '/admin/sync', label: 'Sync monitor', icon: <Activity size={16} />, perm: 'admin.sync' },
      { to: '/admin/audit', label: 'Audit log', icon: <History size={16} />, perm: 'admin.audit' },
      { to: '/admin/connections', label: 'Connections', icon: <Plug size={16} />, perm: 'admin.users' },
    ],
  },
];

const SWITCH_KEY = 'qa-company-switch';
const SIDEBAR_KEY = 'qa-sidebar';

/**
 * For people who work in more than one company: picks the company this
 * session works in. Every page, queue, task and report then follows it.
 * Other open tabs reload into the chosen company too.
 */
/**
 * Moves this session to another company the person works in, and tells the
 * other open tabs to follow. The caller reloads the page it wants next.
 */
export async function switchCompany(companyId: string): Promise<void> {
  await api('/auth/company', { method: 'POST', body: { companyId } });
  try {
    localStorage.setItem(SWITCH_KEY, `${companyId}:${Date.now()}`);
  } catch {
    // storage unavailable — other tabs catch up on their next reload
  }
}

/** Moves the session to `companyId`, then opens `path` there with a fresh page. */
export async function openInCompany(companyId: string, path: string): Promise<void> {
  await switchCompany(companyId);
  window.location.assign(path);
}

function CompanySwitcher() {
  const { user } = useAuth();
  const { allCompanies, setAllCompanies } = useCompanyScope();
  const { pathname } = useLocation();
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = user?.companies ?? [];
  if (!user || list.length < 2) return null;
  // "All my companies" is offered on the pages that can show them together
  const onQueue = isAllCompaniesPath(pathname);

  const change = async (value: string) => {
    if (value === ALL_OPTION) {
      setAllCompanies(true);
      return;
    }
    if (allCompanies) setAllCompanies(false);
    if (value === user.companyId) return;
    setSwitching(true);
    setError(null);
    try {
      await switchCompany(value);
      // a fresh start: nothing from the previous company stays on screen
      window.location.assign(onQueue ? pathname : '/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not switch company');
      setSwitching(false);
    }
  };

  return (
    <>
      <Building2 size={14} className="text-ink-3" />
      <span className="text-2xs font-semibold uppercase tracking-wider text-ink-2">Company</span>
      <select
        className="input w-auto min-w-[14rem] max-w-[24rem]"
        value={onQueue && allCompanies ? ALL_OPTION : (user.companyId ?? '')}
        onChange={(e) => void change(e.target.value)}
        disabled={switching}
        aria-label="Company you are working in"
        title={onQueue ? 'Show one company, or all of your companies together' : 'Switch to another company you work in'}
      >
        {onQueue && <option value={ALL_OPTION}>All my companies ({list.length})</option>}
        {list.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name} · {c.roleName.replace(/_/g, ' ')}
          </option>
        ))}
      </select>
      {switching && <span className="text-2xs text-ink-3">Switching…</span>}
      {error && <span className="text-2xs text-bad">{error}</span>}
    </>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const { user, hasPerm, isSuperAdmin, logout } = useAuth();
  const [companyId, setCompanyId] = useState('');
  const [allCompanies, setAllCompaniesState] = useState<boolean>(() => {
    try {
      return localStorage.getItem(ALL_COMPANIES_KEY) === '1';
    } catch {
      return false;
    }
  });
  const setAllCompanies = (on: boolean) => {
    setAllCompaniesState(on);
    try {
      localStorage.setItem(ALL_COMPANIES_KEY, on ? '1' : '0');
    } catch {
      // storage unavailable — the choice lasts for this page only
    }
  };

  // another tab switched company: follow it, so no tab shows one company's
  // screen while its requests already answer for another
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === SWITCH_KEY && e.newValue) window.location.assign('/');
      if (e.key === ALL_COMPANIES_KEY) setAllCompaniesState(e.newValue === '1');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const { data: companiesData } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api<{ companies: Company[] }>('/companies'),
    enabled: isSuperAdmin,
  });

  // score tickets waiting for this person — the number beside the menu entry
  const seesTickets = !!user && !user.viciAgentId && ['tickets.handle', 'tickets.manage', 'qa.evaluate'].some(hasPerm);
  const { data: ticketCount } = useQuery({
    queryKey: ['tickets-count', user?.companyId],
    queryFn: () => api<{ waiting: number }>('/tickets/count'),
    enabled: seesTickets,
    refetchInterval: 60_000,
  });
  const ticketsWaiting = ticketCount?.waiting ?? 0;
  // QA tickets (reviewer → team lead) waiting for this person
  const hasDesk = (user?.ticketDesks?.length ?? 0) > 0;
  // someone with several companies is told about tickets in any of them
  const countAcross = !isSuperAdmin && (user?.companies?.length ?? 0) > 1;
  const seesQaTickets = !!user && !user.viciAgentId && (hasDesk || ['tickets.manage', 'qa.evaluate'].some(hasPerm));
  const { data: qaTicketCount } = useQuery({
    queryKey: ['review-tickets-count', user?.companyId, countAcross],
    queryFn: () => api<{ waiting: number }>('/review-tickets/count', { query: { allCompanies: countAcross || undefined } }),
    enabled: seesQaTickets,
    refetchInterval: 60_000,
  });
  const waitingBy: Record<string, number> = { '/tickets': ticketsWaiting, '/qa/tickets': qaTicketCount?.waiting ?? 0 };

  // Reviewers work in Pakistan while the dialer runs on New York time. Dates
  // always mean the dialer's day; this switch only changes how clock times
  // are shown. Default: dialer time, so everything lines up with VICIdial.
  const dialerTz = user?.dialerTimezone ?? 'UTC';
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [timeMode, setTimeMode] = useState<'dialer' | 'local'>(() => {
    try {
      return localStorage.getItem('qa-time-mode') === 'local' ? 'local' : 'dialer';
    } catch {
      return 'dialer';
    }
  });
  configureTimeZones(dialerTz, timeMode);
  const changeTimeMode = (mode: 'dialer' | 'local') => {
    setTimeMode(mode);
    try {
      localStorage.setItem('qa-time-mode', mode);
    } catch {
      // storage unavailable — the choice lasts for this session only
    }
  };
  const zoneLabel = (tz: string) => tz.split('/').pop()?.replace(/_/g, ' ') ?? tz;

  // a collapsed sidebar (icons only) leaves room for the tables on small
  // laptops; the choice is remembered, and small screens start collapsed
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(SIDEBAR_KEY);
      if (saved === 'collapsed' || saved === 'expanded') return saved === 'collapsed';
    } catch {
      // storage unavailable — fall back to the screen width
    }
    return typeof window !== 'undefined' && window.innerWidth < 1280;
  });
  const changeCollapsed = (next: boolean) => {
    setCollapsed(next);
    try {
      localStorage.setItem(SIDEBAR_KEY, next ? 'collapsed' : 'expanded');
    } catch {
      // storage unavailable — the choice lasts for this session only
    }
  };

  return (
    <CompanyScopeContext.Provider value={{ companyId, setCompanyId, allCompanies, setAllCompanies }}>
      <div className="flex min-h-screen">
        <aside
          id="app-sidebar"
          className={`fixed inset-y-0 left-0 z-20 flex flex-col border-r border-ink/10 bg-surface motion-safe:transition-[width] motion-safe:duration-150 ${
            collapsed ? 'w-14' : 'w-56'
          }`}
        >
          <div className={`flex items-center py-4 ${collapsed ? 'flex-col gap-2 px-2' : 'gap-2.5 px-4'}`}>
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-brand font-display text-sm font-bold text-white">
              Q
            </div>
            {!collapsed && (
              <div className="min-w-0 flex-1">
                <div className="font-display text-sm font-bold leading-tight">VICIdial QA</div>
                <div className="text-2xs text-ink-3">Call quality console</div>
              </div>
            )}
            <button
              type="button"
              onClick={() => changeCollapsed(!collapsed)}
              aria-expanded={!collapsed}
              aria-controls="app-sidebar"
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-3 hover:bg-bg hover:text-ink"
            >
              {collapsed ? <PanelLeftOpen size={16} aria-hidden="true" /> : <PanelLeftClose size={16} aria-hidden="true" />}
            </button>
          </div>
          <nav aria-label="Main" className={`flex-1 overflow-y-auto pb-4 ${collapsed ? 'px-1.5' : 'px-2'}`}>
            {NAV.map((group) => {
              const visible = group.items.filter((i) => {
                // a dialer agent sees their portal and nothing else; staff never see it
                if (i.agent) return !!user?.viciAgentId && (i.to !== '/my/tickets' || !!user.canRaiseTickets);
                if (user?.viciAgentId) return false;
                if (i.perm && !i.perm.split('|').some(hasPerm) && !(i.desk && hasDesk)) return false;
                // a reviewer limited to certain methods only sees those queues
                const queue = i.to.match(/^\/queues\/(\w+)$/)?.[1];
                if (queue && user?.allowedQueues && !hasPerm('qa.forms.manage')) {
                  return user.allowedQueues.includes(queue as 'transfer' | 'unclosed' | 'closed' | 'support');
                }
                return true;
              });
              if (visible.length === 0) return null;
              return (
                <div key={group.group} className={collapsed ? 'mt-2 border-t border-ink/10 pt-2 first:border-t-0' : 'mt-4'}>
                  {/* collapsed: icons only — the group name is read out, the label shows on hover */}
                  <div
                    className={
                      collapsed ? 'sr-only' : 'px-2 pb-1 text-2xs font-semibold uppercase tracking-widest text-ink-3'
                    }
                  >
                    {group.group}
                  </div>
                  {visible.map((item) => (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.to === '/'}
                      title={collapsed ? item.label : undefined}
                      className={({ isActive }) =>
                        `flex items-center rounded-md py-1.5 text-sm ${collapsed ? 'justify-center px-0' : 'gap-2.5 px-2'} ${
                          isActive
                            ? 'bg-brand-soft font-semibold text-brand'
                            : 'text-ink-2 hover:bg-bg hover:text-ink'
                        }`
                      }
                    >
                      {item.icon}
                      <span className={collapsed ? 'sr-only' : ''}>{item.label}</span>
                      {(waitingBy[item.to] ?? 0) > 0 && !collapsed && (
                        <span className="chip ml-auto bg-bad text-white" aria-label={`${waitingBy[item.to]} waiting for you`}>
                          {waitingBy[item.to]}
                        </span>
                      )}
                    </NavLink>
                  ))}
                </div>
              );
            })}
          </nav>
          <div className={`border-t border-ink/10 ${collapsed ? 'p-1.5' : 'p-3'}`}>
            {!collapsed && (
              <div className="mb-2 px-1">
                <div className="truncate text-sm font-medium" title={user?.email}>
                  {user?.name}
                </div>
                <div className="truncate text-2xs text-ink-3" title={user?.email}>
                  {user?.roleName.replace(/_/g, ' ')} · {user?.companyName ?? user?.email}
                </div>
              </div>
            )}
            <button
              onClick={() => void logout()}
              className="btn-secondary w-full justify-center px-0"
              aria-label={collapsed ? 'Sign out' : undefined}
              title={collapsed ? `Sign out (${user?.name ?? ''})` : undefined}
            >
              <LogOut size={14} aria-hidden="true" />
              {!collapsed && 'Sign out'}
            </button>
          </div>
        </aside>

        <div className={`min-w-0 flex-1 motion-safe:transition-[margin] motion-safe:duration-150 ${collapsed ? 'ml-14' : 'ml-56'}`}>
          <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-ink/10 bg-surface px-6 py-2">
            {isSuperAdmin && (
              <>
                <FileSpreadsheet size={14} className="text-ink-3" />
                <span className="text-2xs font-semibold uppercase tracking-wider text-ink-2">Company scope</span>
                <select
                  className="input w-64"
                  value={companyId}
                  onChange={(e) => setCompanyId(e.target.value)}
                  aria-label="Company scope"
                >
                  <option value="">All companies</option>
                  {companiesData?.companies.filter((c) => c.status !== 'deleting').map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </>
            )}
            {!isSuperAdmin && <CompanySwitcher />}
            <div className="ml-auto flex items-center gap-2">
              <Clock size={14} className="text-ink-3" />
              <span className="text-2xs font-semibold uppercase tracking-wider text-ink-2">Times in</span>
              <div className="flex rounded-md bg-bg p-0.5" role="radiogroup" aria-label="Show times in">
                {(['dialer', 'local'] as const).map((m) => (
                  <button
                    key={m}
                    role="radio"
                    aria-checked={timeMode === m}
                    onClick={() => changeTimeMode(m)}
                    className={`rounded px-2.5 py-1 text-2xs font-medium ${
                      timeMode === m ? 'bg-surface text-brand shadow-card' : 'text-ink-2 hover:text-ink'
                    }`}
                    title={m === 'dialer' ? `Dialer clock (${dialerTz}) — matches VICIdial` : `Your clock (${localTz})`}
                  >
                    {m === 'dialer' ? `Dialer · ${zoneLabel(dialerTz)}` : `Mine · ${zoneLabel(localTz)}`}
                  </button>
                ))}
              </div>
            </div>
          </div>
          {/* remounting on a time-mode change re-renders every time with the new zone */}
          <main key={timeMode} className="mx-auto max-w-[1400px] px-6 py-6">
            {children}
          </main>
          <footer className="mx-auto flex max-w-[1400px] items-center justify-between px-6 pb-6 pt-2">
            <span className="text-2xs text-ink-3">VICIdial QA Platform</span>
            <DevCredit />
          </footer>
        </div>
      </div>
    </CompanyScopeContext.Provider>
  );
}
