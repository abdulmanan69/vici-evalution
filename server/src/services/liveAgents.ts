import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { dialerServers } from '../db/schema.js';
import { toConnection } from '../vicidial/credentials.js';
import { getPooledDbClient } from '../vicidial/dbPool.js';

/**
 * Who is logged in to a dialer right now and what they are doing, read from
 * the dialer's own live table. One short query per dialer, shared by everyone
 * watching: however many people keep the page open, a dialer is asked at
 * most once every few seconds.
 */

export type LiveState = 'on_call' | 'ringing' | 'wrap_up' | 'waiting' | 'paused' | 'other';

export interface LiveAgentRow {
  user: string;
  /** the dialer's own status word (READY, INCALL, PAUSED, …) */
  rawStatus: string;
  state: LiveState;
  pauseCode: string | null;
  campaignId: string | null;
  /** seconds in the current state; null when the dialer does not say */
  stateSec: number | null;
  callsToday: number | null;
  leadId: number | null;
  phone: string | null;
  /** INBOUND / AUTO / MANUAL, as the dialer labels the current call */
  callType: string | null;
  /** the agent screen stopped reporting (closed browser, lost connection) */
  stale: boolean;
  /** the agent's conference on the dialer, where a listener is placed */
  confExten: string | null;
  serverIp: string | null;
  /** the phone this agent is logged in on, without the channel type */
  phoneExt: string | null;
}

export interface LiveSnapshot {
  ok: boolean;
  /** why the dialer could not be read; null when ok */
  error: string | null;
  fetchedAt: number;
  agents: LiveAgentRow[];
}

const TTL_MS = 4_000;
/** an unreachable dialer is not asked again by every refresh */
const MISS_TTL_MS = 20_000;
const WAIT_MS = 5_000;
/** how long the last good picture stands in while the dialer does not answer */
const KEEP_GOOD_MS = 90_000;
/** the agent screen reports every second; this long without it is a dead session */
const STALE_SEC = 90;

const cache = new Map<string, LiveSnapshot>();
const inflight = new Map<string, Promise<LiveSnapshot>>();

/** dialer-local 'YYYY-MM-DD HH:MM:SS' as a number; only differences are used */
function naive(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(v) || v.startsWith('0000')) return null;
  const t = Date.parse(`${v.slice(0, 10)}T${v.slice(11, 19)}Z`);
  return Number.isNaN(t) ? null : t;
}

const str = (v: unknown): string | null => {
  const s = v === null || v === undefined ? '' : String(v).trim();
  return s === '' ? null : s;
};
const num = (v: unknown): number | null => {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n;
};

/** One row of vicidial_live_agents in the words the page uses. */
export function toLiveAgent(row: Record<string, unknown>): LiveAgentRow {
  const rawStatus = (str(row.status) ?? '').toUpperCase();
  const leadId = num(row.lead_id);
  const onLead = leadId !== null && leadId > 0;
  let state: LiveState;
  if (rawStatus === 'INCALL' || rawStatus === '3-WAY') state = 'on_call';
  else if (rawStatus === 'QUEUE' || rawStatus === 'MQUEUE') state = 'ringing';
  // paused with a lead still on screen: the call ended, the disposition is not chosen yet
  else if (rawStatus === 'PAUSED') state = onLead ? 'wrap_up' : 'paused';
  else if (rawStatus === 'READY' || rawStatus === 'CLOSER') state = 'waiting';
  else state = 'other';

  const now = naive(row.db_now);
  const since = naive(row.last_state_change) ?? (state === 'on_call' ? naive(row.last_call_time) : null);
  const seen = naive(row.last_update_time);
  const stateSec = now !== null && since !== null ? Math.max(0, Math.round((now - since) / 1000)) : null;
  const busy = state === 'on_call' || state === 'ringing' || state === 'wrap_up';
  return {
    user: str(row.user) ?? '',
    rawStatus,
    state,
    pauseCode: state === 'paused' ? str(row.pause_code) : null,
    campaignId: str(row.campaign_id),
    stateSec,
    callsToday: num(row.calls_today),
    leadId: busy && onLead ? leadId : null,
    phone: busy && onLead ? str(row.lead_phone) : null,
    callType: state === 'on_call' ? str(row.comments) : null,
    stale: now !== null && seen !== null && (now - seen) / 1000 > STALE_SEC,
    confExten: str(row.conf_exten),
    serverIp: str(row.server_ip),
    phoneExt: (str(row.extension) ?? '').replace(/^[A-Za-z0-9]+\//, '') || null,
  };
}

function failure(err: unknown): string {
  const code = (err as { code?: string }).code ?? '';
  if (code === 'ER_TABLEACCESS_DENIED_ERROR') return "The dialer's database user may not read the live agent table";
  if (code === 'ETIMEDOUT' || code === 'PROTOCOL_SEQUENCE_TIMEOUT' || code === 'ECONNREFUSED' || code === 'EHOSTUNREACH') {
    return 'The dialer did not answer';
  }
  return 'The dialer could not be read';
}

async function read(dialerServerId: string): Promise<LiveSnapshot> {
  const at = Date.now();
  try {
    const [dialerRow] = await db.select().from(dialerServers).where(eq(dialerServers.id, dialerServerId));
    if (!dialerRow || dialerRow.deletingAt || !dialerRow.active) {
      return { ok: false, error: 'This dialer is switched off', fetchedAt: at, agents: [] };
    }
    const client = getPooledDbClient(toConnection(dialerRow));
    if (!client) {
      return { ok: false, error: 'Live status needs database access to this dialer', fetchedAt: at, agents: [] };
    }
    const rows = await client.fetchLiveAgents();
    return { ok: true, error: null, fetchedAt: Date.now(), agents: rows.map(toLiveAgent).filter((a) => a.user !== '') };
  } catch (err) {
    return { ok: false, error: failure(err), fetchedAt: Date.now(), agents: [] };
  }
}

/** The dialer's live agents; never throws and never waits more than a few seconds. */
export async function liveAgentsOfDialer(dialerServerId: string): Promise<LiveSnapshot> {
  const hit = cache.get(dialerServerId);
  if (hit && Date.now() - hit.fetchedAt < (hit.ok ? TTL_MS : MISS_TTL_MS)) return hit;
  let pending = inflight.get(dialerServerId);
  if (!pending) {
    pending = read(dialerServerId)
      .then((snap) => {
        // one slow or failed read must not empty the board: keep the last good picture for a while
        const last = cache.get(dialerServerId);
        if (!snap.ok && last?.ok && Date.now() - last.fetchedAt < KEEP_GOOD_MS) return last;
        cache.set(dialerServerId, snap);
        return snap;
      })
      .finally(() => inflight.delete(dialerServerId));
    inflight.set(dialerServerId, pending);
  }
  const slow = new Promise<LiveSnapshot>((resolve) => {
    const timer = setTimeout(
      // the last picture is better than none while the dialer is slow
      () => resolve(hit ?? { ok: false, error: 'The dialer did not answer in time', fetchedAt: Date.now(), agents: [] }),
      WAIT_MS,
    );
    timer.unref();
  });
  return Promise.race([pending, slow]);
}

export interface MonitorRights {
  /** true = the dialer will take a listen request; false = it will refuse; null = could not be checked */
  ready: boolean | null;
  reason: string | null;
}

const rightsCache = new Map<string, { at: number; value: MonitorRights }>();

/**
 * Whether the dialer's API user may place a listener on a call. VICIdial asks
 * for an active user of level 8+, with agent API access and the blind_monitor
 * function allowed. Checked ahead so the page can say what is missing.
 */
export function monitorRights(row: Record<string, unknown> | null): MonitorRights {
  if (!row) return { ready: false, reason: "The dialer's API user does not exist on the dialer" };
  const missing: string[] = [];
  if (String(row.active ?? 'Y').toUpperCase() !== 'Y') missing.push('be active');
  if (Number(row.user_level ?? 0) < 8) missing.push('have user level 8 or higher');
  if (String(row.vdc_agent_api_access ?? '0') !== '1') missing.push('have agent API access');
  const fns = row.api_allowed_functions === undefined || row.api_allowed_functions === null ? null : String(row.api_allowed_functions);
  if (fns !== null && !/ALL_FUNCTIONS|blind_monitor/i.test(fns)) missing.push('be allowed the blind_monitor API function');
  return missing.length === 0
    ? { ready: true, reason: null }
    : { ready: false, reason: `The dialer's API user must ${missing.join(', ')}` };
}

export async function monitorRightsOfDialer(dialerServerId: string): Promise<MonitorRights> {
  const hit = rightsCache.get(dialerServerId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
  let value: MonitorRights = { ready: null, reason: null };
  try {
    const [dialerRow] = await db.select().from(dialerServers).where(eq(dialerServers.id, dialerServerId));
    if (dialerRow && !dialerRow.deletingAt) {
      const conn = toConnection(dialerRow);
      const client = getPooledDbClient(conn);
      if (!conn.apiUser || !conn.apiPass) value = { ready: false, reason: 'This dialer has no API user set' };
      else if (client) value = monitorRights(await client.fetchApiUserRights(conn.apiUser));
    }
  } catch {
    value = { ready: null, reason: null };
  }
  rightsCache.set(dialerServerId, { at: Date.now(), value });
  return value;
}
