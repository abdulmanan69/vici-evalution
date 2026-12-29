export interface AuthUser {
  userId: string;
  email: string;
  name: string;
  /** the company this session works in */
  companyId: string | null;
  /** the person's own company */
  homeCompanyId?: string | null;
  /** name of the company this session works in */
  companyName?: string | null;
  /** every company the person works in (own first) — more than one shows the switcher */
  companies?: UserCompany[];
  /** role in the company this session works in */
  roleName: string;
  permissions: string[];
  allowedFormIds: string[] | null;
  /** null = every queue; otherwise only these queues are shown */
  allowedQueues: Array<'transfer' | 'unclosed' | 'closed' | 'support'> | null;
  /** IANA zone of the company's dialer — every date filter is a day on this clock */
  dialerTimezone: string;
  /** set = a dialer agent's own login: they only have the agent portal */
  viciAgentId?: string | null;
  /** agent portal: whether raising a score ticket exists for this agent */
  canRaiseTickets?: boolean;
  /** QA ticket duties: 'fronter' | 'closer' (team lead of that side) | 'decision' (cancel or keep the sale) */
  ticketDesks?: string[];
}

export interface UserCompany {
  id: string;
  name: string;
  roleName: string;
  /** the person's own company */
  home: boolean;
}

export interface Company {
  id: string;
  name: string;
  slug: string;
  status: string;
  createdAt: string;
}

export interface Dialer {
  id: string;
  companyId: string;
  name: string;
  baseUrl: string;
  sourceMode: 'api' | 'db' | 'hybrid';
  timezone: string;
  active: boolean;
  lastSeenAt: string | null;
  /** set while the dialer and its data are being deleted */
  deletingAt?: string | null;
  /** when its last 7 days were last fully imported; null = importing */
  backfilledAt?: string | null;
  hasApiCredentials: boolean;
  hasDbCredentials: boolean;
  hasRecordingAuth: boolean;
  companyName?: string;
  /** dialers whose closers take this dialer's transfers (often another company's) */
  closerDialers?: { id: string; name: string; companyName: string }[];
}

export interface Agent {
  id: string;
  companyId: string;
  dialerServerId: string;
  dialerName?: string;
  viciUser: string;
  fullName: string | null;
  userGroup: string | null;
  agentRole: 'fronter' | 'closer' | 'blended' | 'unknown';
  active: boolean;
  /** may raise a score ticket in the agent portal */
  canRaiseTickets?: boolean;
  /** the company the agent works for when it is not the dialer's own */
  homeCompanyId?: string | null;
  homeCompanyName?: string | null;
  /** 'auto' = worked out at sync time, 'manual' = set by a super admin, null = not decided */
  homeCompanySource?: 'auto' | 'manual' | null;
}

/** an agent whose full name is also an agent on another company's dialer */
export interface AgentCompanySuggestion {
  agentId: string;
  viciUser: string;
  fullName: string | null;
  dialerName: string;
  dialerCompanyId: string;
  candidates: { companyId: string; companyName: string; users: string[] }[];
}

export interface Campaign {
  id: string;
  dialerServerId: string;
  viciCampaignId: string;
  name: string | null;
  dialerName?: string;
}

export interface DispoMapping {
  id: string;
  companyId: string;
  dialerServerId: string | null;
  campaignId: string | null;
  dispositionCode: string;
  meaning: 'transfer' | 'sale' | 'no_sale' | 'callback' | 'dnc' | 'other';
  active: boolean;
}

export interface MappingCheck {
  companyId: string;
  companyName: string;
  issues: {
    kind: 'sale_not_mapped' | 'unknown_code';
    code: string;
    names: string[];
    dialerId: string | null;
    dialerName: string | null;
    calls: number;
    lastSeen: string | null;
    message: string;
  }[];
  unreadable: string[];
  unlinked: { withoutCampaign: number; withoutIngroup: number };
}

export interface Call {
  /** VICIdial term_reason: CALLER = customer hung up, AGENT = agent hung up */
  termReason: string | null;
  id: string;
  dialerServerId: string;
  source: string;
  viciLeadId: number | null;
  viciUniqueId: string | null;
  phoneNumber: string | null;
  callDate: string;
  lengthSec: number | null;
  status: string | null;
  viciUserRaw: string | null;
}

export interface Transfer {
  id: string;
  companyId: string;
  dialerServerId: string;
  /** transfer = fronter XFER; the sale kinds have no fronter leg; support = a customer-support call */
  kind: 'transfer' | 'callback_sale' | 'inbound_sale' | 'support';
  fronterCallId: string | null;
  closerCallId: string | null;
  /** a sale on a later call of the lead that closed this transfer */
  saleCallId: string | null;
  xferTime: string;
  phoneNumber: string | null;
  viciLeadId: number | null;
  matchStatus: 'pending_match' | 'matched' | 'flagged' | 'unmatched';
  matchConfidence: number | null;
  matchNotes: string | null;
  queueStatus: 'transfer' | 'unclosed' | 'closed' | 'support';
  saleDisposition: string | null;
  closedAt: string | null;
  /** support calls: the customer's own number and where it came from */
  customerPhone: string | null;
  customerPhoneSource: 'notes' | 'caller_id' | 'manual' | null;
  /** support calls: what the agent typed in the dialer's call notes */
  supportNotes: string | null;
  isMock: boolean;
}

export interface QueueItem {
  transfer: Transfer;
  fronterCall: Call | null;
  fronterAgentUser: string | null;
  fronterAgentName: string | null;
  closerCallDate: string | null;
  closerStatus: string | null;
  closerLength: number | null;
  closerAgentUser: string | null;
  closerAgentName: string | null;
  /** the dialer user as logged — shown when the agent is not on the roster */
  closerUserRaw?: string | null;
  dialerName: string;
  companyName: string;
  campaignName: string | null;
  viciCampaignId: string | null;
  /** evaluations of this call for this queue; null = nobody has started one */
  review: QueueReview | null;
}

export interface QueueReview {
  /** completed = someone finished one; in_progress = only unfinished ones so far */
  state: 'completed' | 'in_progress';
  /** last reviewer to complete one (or to work on one, while none is complete) */
  by: string;
  at: string;
  /** completed evaluations of this call for this queue */
  count: number;
  passed: boolean | null;
  autoFailed: boolean;
  percent: number | null;
  /** reviewers with an unfinished evaluation of this call */
  inProgressBy: string[];
}

export interface Recording {
  id: string;
  callId: string | null;
  filename: string;
  startTime: string | null;
  lengthSec: number | null;
  status: 'pending' | 'available' | 'missing' | 'error';
  isMock: boolean;
}

export interface TransferEvent {
  id: string;
  fromStatus: string | null;
  toStatus: string;
  reason: string | null;
  createdAt: string;
}

export interface QaForm {
  id: string;
  companyId: string;
  name: string;
  description: string | null;
  target: 'fronter' | 'closer' | 'any';
  queue: 'transfer' | 'unclosed' | 'closed' | 'support' | null;
  state: 'draft' | 'published' | 'archived';
  currentVersion: number;
  draftSchema: FormDefinition | null;
  updatedAt: string;
}

export interface FormQuestion {
  id: string;
  text: string;
  type: 'yes_no' | 'pass_fail' | 'rating' | 'dropdown' | 'text' | 'number' | 'date';
  weight: number;
  required: boolean;
  critical: boolean;
  scaleMax?: number;
  options?: { value: string; label: string; scorePct: number; autoFail: boolean }[];
  visibleIf?: { questionId: string; equals: string | number | boolean };
  helpText?: string;
}

export interface FormSection {
  id: string;
  title: string;
  description?: string;
  questions: FormQuestion[];
}

export interface FormDefinition {
  sections: FormSection[];
  /** pass mark (%) saved with the draft; the scored one is on the version */
  passThreshold?: number;
}

export interface Evaluation {
  id: string;
  companyId?: string;
  transferId: string | null;
  status: 'draft' | 'completed';
  answers: Record<string, string | number | boolean | null>;
  score: string | null;
  maxScore: string | null;
  percent: string | null;
  passed: boolean | null;
  autoFailed: boolean;
  comments: string | null;
  coachingNotes: string | null;
  completedAt: string | null;
  reEvaluatedBy?: string | null;
  reEvaluatedAt?: string | null;
  updatedAt?: string;
  createdAt: string;
}

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

/** live progress of a running sync (sync_jobs.progress) */
export interface SyncProgress {
  stage: string;
  label: string;
  percent: number;
  detail: string | null;
  etaSeconds: number | null;
  startedAt: string;
  updatedAt: string;
}

export interface SyncJob {
  id: string;
  dialerServerId: string;
  jobType: string;
  status: 'queued' | 'running' | 'success' | 'failed';
  stats: Record<string, unknown> | null;
  progress: SyncProgress | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface DashboardStats {
  dateFrom: string;
  dateTo: string;
  timezone: string;
  totals: {
    transfers: number;
    closedFromTransfers: number;
    callbackSales: number;
    inboundSales: number;
    transfer: number;
    unclosed: number;
    closed: number;
    closeRate: number;
    flaggedMatches: number;
    missingRecordings: number;
    evaluationsCompleted: number;
    avgQaScore: number | null;
  };
  /**
   * per dialer day: total = fronter transfers, closed = every sale; the
   * transfer* fields split the day's transfers by where they are now
   */
  trend: {
    day: string;
    total: number;
    closed: number;
    transferClosed: number;
    transferUnclosed: number;
    transferOpen: number;
  }[];
}
