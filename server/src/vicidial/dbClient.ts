import mysql from 'mysql2/promise';
import type {
  AgentLogRow,
  DialerConnection,
  ViciCallRow,
  ViciCampaignRow,
  ViciIngroupRow,
  ViciRecordingRow,
  ViciUserRow,
} from './types.js';

/**
 * Read-only MySQL adapter for a VICIdial cluster database. This is the
 * recommended source for call logs: the Non-Agent API has no full call-log
 * export. Only SELECT statements are issued; grant the configured MySQL user
 * SELECT-only privileges.
 */
export interface LeadInfo {
  lead: Record<string, unknown>;
  list: Record<string, unknown> | null;
  custom: Record<string, unknown> | null;
}

/** VICIdial stores line breaks in free text as "!N" (carriage returns as "!R"). */
export function decodeViciText<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const [k, v] of Object.entries(out)) {
    if (typeof v === 'string' && v.includes('!')) out[k] = v.replace(/!R/g, '').replace(/!N/g, '\n');
  }
  return out as T;
}

export interface ViciDbPoolOptions {
  /** parallel connections to the dialer (default 3 — syncs are sequential) */
  connectionLimit?: number;
  /** keep idle connections this long, so the next lookup skips the handshake */
  idleTimeoutMs?: number;
}

const NO_SUCH_TABLE = 1146;

export class ViciDbClient {
  private pool: mysql.Pool;
  /** whether custom_<list_id> exists — fields rarely change, so remembered */
  private customTables = new Map<number, { exists: boolean; at: number }>();

  constructor(conn: DialerConnection, opts: ViciDbPoolOptions = {}) {
    if (!conn.db) throw new Error(`Dialer ${conn.name} has no database credentials`);
    this.pool = mysql.createPool({
      host: conn.db.host,
      port: conn.db.port,
      database: conn.db.database,
      user: conn.db.user,
      password: conn.db.password,
      connectionLimit: opts.connectionLimit ?? 3,
      maxIdle: opts.connectionLimit ?? 3,
      idleTimeout: opts.idleTimeoutMs ?? 60_000,
      enableKeepAlive: true,
      connectTimeout: 10_000,
      // VICIdial stores local time; we read strings and convert explicitly.
      dateStrings: true,
    });
  }

  async ping(): Promise<void> {
    const c = await this.pool.getConnection();
    try {
      await c.ping();
    } finally {
      c.release();
    }
  }

  /**
   * Outbound call legs. `since`/`until` are dialer-local 'YYYY-MM-DD HH:MM:SS'.
   * `archive` reads the *_archive table — dialers with a nightly archive job
   * keep only the current day in the live tables.
   */
  async fetchOutboundCalls(since: string, until: string, limit = 5000, archive = false): Promise<ViciCallRow[]> {
    const table = archive ? 'vicidial_log_archive' : 'vicidial_log';
    const [rows] = await this.pool.query(
      `SELECT uniqueid, lead_id, list_id, campaign_id, call_date, length_in_sec,
              status, phone_number, user, term_reason
         FROM ${table}
        WHERE call_date > ? AND call_date <= ?
        ORDER BY call_date ASC
        LIMIT ?`,
      [since, until, limit],
    );
    return rows as ViciCallRow[];
  }

  /**
   * Outbound legs in a window whose disposition is one of `statuses` — the
   * realtime refresh: a row first read mid-call (INCALL) becomes XFER/SALE
   * only when the agent dispositions, after the cursor has moved on.
   */
  async fetchOutboundCallsByStatus(
    since: string,
    until: string,
    statuses: string[],
    limit = 5000,
  ): Promise<ViciCallRow[]> {
    if (statuses.length === 0) return [];
    const [rows] = await this.pool.query(
      `SELECT uniqueid, lead_id, list_id, campaign_id, call_date, length_in_sec,
              status, phone_number, user, term_reason
         FROM vicidial_log
        WHERE call_date > ? AND call_date <= ? AND UPPER(status) IN (?)
        ORDER BY call_date ASC
        LIMIT ?`,
      [since, until, statuses.map((s) => s.toUpperCase()), limit],
    );
    return rows as ViciCallRow[];
  }

  /**
   * Exact rows by uniqueid from the live AND archived table — heals calls we
   * first saw mid-call (INCALL) whose final disposition was written later,
   * whichever table the dialer has moved them to since.
   */
  async fetchCallsByUniqueIds(
    source: 'vicidial_log' | 'vicidial_closer_log',
    uniqueIds: string[],
  ): Promise<ViciCallRow[]> {
    if (uniqueIds.length === 0) return [];
    const cols = `uniqueid, lead_id, list_id, campaign_id, call_date, length_in_sec,
                  status, phone_number, user, term_reason`;
    const out: ViciCallRow[] = [];
    for (const table of [source, `${source}_archive`]) {
      try {
        const [rows] = await this.pool.query(`SELECT ${cols} FROM ${table} WHERE uniqueid IN (?)`, [uniqueIds]);
        out.push(...(rows as ViciCallRow[]));
      } catch {
        // archive table may not exist on every dialer
      }
    }
    return out;
  }

  /**
   * Agent dispositions (vicidial_agent_log) with one of `statuses`, by
   * event_time — the source of VICIdial's Agent Status Detail counts.
   */
  async fetchAgentDispositions(
    since: string,
    until: string,
    statuses: string[],
    archive = false,
    limit = 5000,
  ): Promise<AgentLogRow[]> {
    if (statuses.length === 0) return [];
    const table = archive ? 'vicidial_agent_log_archive' : 'vicidial_agent_log';
    const [rows] = await this.pool.query(
      `SELECT agent_log_id, user, event_time, status, lead_id, uniqueid, campaign_id
         FROM ${table}
        WHERE event_time > ? AND event_time <= ? AND UPPER(status) IN (?)
        ORDER BY event_time ASC
        LIMIT ?`,
      [since, until, statuses.map((s) => s.toUpperCase()), limit],
    );
    return rows as AgentLogRow[];
  }

  /** Current status of known agent-log rows (live and archive), to catch edits. */
  async fetchAgentLogByIds(ids: number[]): Promise<AgentLogRow[]> {
    if (ids.length === 0) return [];
    const out: AgentLogRow[] = [];
    for (const table of ['vicidial_agent_log', 'vicidial_agent_log_archive']) {
      try {
        const [rows] = await this.pool.query(
          `SELECT agent_log_id, user, event_time, status, lead_id, uniqueid, campaign_id
             FROM ${table} WHERE agent_log_id IN (?)`,
          [ids],
        );
        out.push(...(rows as AgentLogRow[]));
      } catch {
        // archive table may not exist
      }
    }
    return out;
  }

  /** Closer/inbound call legs (vicidial_closer_log.campaign_id = in-group). */
  async fetchCloserCalls(since: string, until: string, limit = 5000, archive = false): Promise<ViciCallRow[]> {
    const table = archive ? 'vicidial_closer_log_archive' : 'vicidial_closer_log';
    const [rows] = await this.pool.query(
      `SELECT uniqueid, lead_id, list_id, campaign_id, call_date, length_in_sec,
              status, phone_number, user, term_reason
         FROM ${table}
        WHERE call_date > ? AND call_date <= ?
        ORDER BY call_date ASC
        LIMIT ?`,
      [since, until, limit],
    );
    return rows as ViciCallRow[];
  }

  /**
   * Diagnostics: an in-group's recent calls beside what the dialer logged
   * when each call came in on its DID (vicidial_did_log) — the caller ID as
   * the carrier sent it, which a forwarded call can differ on from the lead.
   */
  async fetchInboundCallerIds(ingroup: string, since: string, limit = 100): Promise<Record<string, unknown>[]> {
    const [rows] = await this.pool.query(
      `SELECT c.uniqueid, c.closecallid, c.call_date, c.lead_id, c.phone_number, c.user, c.status, c.length_in_sec,
              d.caller_id_number, d.caller_id_name, d.extension AS did_number, d.did_id, d.did_route, d.channel
         FROM vicidial_closer_log c
         LEFT JOIN vicidial_did_log d ON d.uniqueid = c.uniqueid
        WHERE c.campaign_id = ? AND c.call_date > ?
        ORDER BY c.call_date DESC
        LIMIT ?`,
      [ingroup, since, limit],
    );
    return rows as Record<string, unknown>[];
  }

  /** Per-call notes the agents typed on these leads (vicidial_call_notes); `since` is dialer-local. */
  async fetchCallNotesForLeads(leadIds: number[], since: string, limit = 200): Promise<Record<string, unknown>[]> {
    if (leadIds.length === 0) return [];
    const [rows] = await this.pool.query(
      `SELECT notesid, lead_id, vicidial_id, call_date, call_notes
         FROM vicidial_call_notes
        WHERE lead_id IN (?) AND call_date > ?
        ORDER BY call_date DESC
        LIMIT ?`,
      [leadIds, since, limit],
    );
    return rows as Record<string, unknown>[];
  }

  /**
   * The dialer's own configuration, read whole (small admin tables): what
   * each status means (name, sale / DNC / callback flags), which numbers
   * route to which in-group, and where each campaign transfers to. Each
   * table on its own, so one the read-only user cannot see leaves the rest.
   */
  async fetchConfig(): Promise<Record<string, { rows: Record<string, unknown>[]; error: string | null }>> {
    const tables: Record<string, string> = {
      statuses: 'SELECT * FROM vicidial_statuses LIMIT 1000',
      campaignStatuses: 'SELECT * FROM vicidial_campaign_statuses LIMIT 3000',
      dids: 'SELECT * FROM vicidial_inbound_dids LIMIT 1000',
      ingroups: 'SELECT * FROM vicidial_inbound_groups LIMIT 500',
      campaigns: 'SELECT * FROM vicidial_campaigns LIMIT 500',
    };
    const out: Record<string, { rows: Record<string, unknown>[]; error: string | null }> = {};
    for (const [key, query] of Object.entries(tables)) {
      try {
        const [rows] = await this.pool.query(query);
        out[key] = { rows: rows as Record<string, unknown>[], error: null };
      } catch (err) {
        out[key] = { rows: [], error: err instanceof Error ? err.message : String(err) };
      }
    }
    return out;
  }

  /**
   * Every status code with the name the dialer gives it and its own sale
   * flag: system statuses and each campaign's statuses. Two small tables.
   */
  async fetchStatusNames(): Promise<{ status: string; name: string; sale: boolean }[]> {
    const out: { status: string; name: string; sale: boolean }[] = [];
    for (const table of ['vicidial_statuses', 'vicidial_campaign_statuses']) {
      const [rows] = await this.pool.query(`SELECT status, status_name, sale FROM ${table} LIMIT 5000`);
      for (const r of rows as Record<string, unknown>[]) {
        out.push({ status: String(r.status ?? ''), name: String(r.status_name ?? ''), sale: String(r.sale ?? '') === 'Y' });
      }
    }
    return out;
  }

  /** Diagnostics: the DIDs (inbound numbers) that route to an in-group. */
  async fetchDidsOfIngroup(ingroup: string): Promise<Record<string, unknown>[]> {
    const [rows] = await this.pool.query(
      `SELECT did_id, did_pattern, did_description, did_active, did_route, group_id
         FROM vicidial_inbound_dids
        WHERE group_id = ?
        LIMIT 50`,
      [ingroup],
    );
    return rows as Record<string, unknown>[];
  }

  /** recording_log rows; vicidial_id is the uniqueid of the recorded leg. */
  async fetchRecordings(since: string, until: string, limit = 5000, archive = false): Promise<ViciRecordingRow[]> {
    const table = archive ? 'recording_log_archive' : 'recording_log';
    // Stock VICIdial has no index on recording_log.start_time, so a time
    // filter alone scans the whole table — on a busy dialer hundreds of
    // thousands of rows, seconds of load on its database every sync. The
    // primary key grows with start_time, so the scan is bounded to the ids
    // that reach back to `since` (found by a few primary-key lookups).
    const fromId = archive ? null : await this.recordingIdFloor(since).catch(() => null);
    const [rows] = await this.pool.query(
      `SELECT recording_id, start_time, length_in_sec, filename, location,
              lead_id, user, vicidial_id
         FROM ${table}
        WHERE ${fromId != null ? 'recording_id >= ? AND ' : ''}start_time > ? AND start_time <= ?
        ORDER BY start_time ASC
        LIMIT ?`,
      fromId != null ? [fromId, since, until, limit] : [since, until, limit],
    );
    return rows as ViciRecordingRow[];
  }

  /**
   * The lowest recording_id that can hold a recording started after `since`
   * (dialer-local 'YYYY-MM-DD HH:MM:SS'), or null when the bound would cover
   * most of the table anyway. Steps back from the newest id, widening each
   * time, until the row there started at or before `since`.
   */
  async recordingIdFloor(since: string): Promise<number | null> {
    const [maxRows] = await this.pool.query('SELECT MAX(recording_id) AS mx FROM recording_log');
    const max = Number((maxRows as { mx: unknown }[])[0]?.mx);
    if (!Number.isFinite(max) || max <= 0) return null;
    for (let span = 2_000; span <= 1_000_000; span *= 5) {
      const lo = max - span;
      if (lo <= 0) return null;
      const [probe] = await this.pool.query(
        'SELECT start_time FROM recording_log WHERE recording_id >= ? ORDER BY recording_id ASC LIMIT 1',
        [lo],
      );
      const start = (probe as { start_time: string | null }[])[0]?.start_time;
      // ids are handed out at call start, so everything below `lo` started
      // earlier still; a margin covers recordings that began the same second
      if (start && start <= since) return Math.max(0, lo - 200);
    }
    return null;
  }

  /** One lead's details for the call page — primary-key lookup, milliseconds. */
  /**
   * Everything the dialer holds on a lead: the full vicidial_list row, its
   * list (name, campaign) and the list's custom fields when the list has a
   * custom_<list_id> table. Free text comes back with VICIdial's "!N" line
   * breaks decoded.
   */
  /**
   * A lead, its list and its custom fields. The dialer is often far away, so
   * round trips are what cost time: the list rides along in the lead query,
   * and when the caller already knows the list (from the synced call) the
   * custom fields are read in parallel — one round trip in the usual case.
   */
  async fetchLead(leadId: number, listIdHint?: number | null): Promise<LeadInfo | null> {
    const hint = listIdHint != null && Number.isFinite(Number(listIdHint)) ? Math.trunc(Number(listIdHint)) : null;
    const [found, guessedCustom] = await Promise.all([
      this.leadWithList(leadId),
      hint != null ? this.customFields(hint, leadId) : Promise.resolve(undefined),
    ]);
    if (!found) return null;
    const { lead, list } = found;
    const listId = Number(lead.list_id);
    let custom: Record<string, unknown> | null = null;
    if (Number.isFinite(listId)) {
      // the lead may have moved lists since the call — then read the right table
      custom = hint === Math.trunc(listId) && guessedCustom !== undefined ? guessedCustom : await this.customFields(listId, leadId);
    }
    return { lead: decodeViciText(lead), list, custom: custom ? decodeViciText(custom) : null };
  }

  private async leadWithList(
    leadId: number,
  ): Promise<{ lead: Record<string, unknown>; list: Record<string, unknown> | null } | null> {
    try {
      const [rows] = await this.pool.query(
        `SELECT l.*, ls.list_name AS __ls_list_name, ls.campaign_id AS __ls_campaign_id,
                ls.active AS __ls_active, ls.list_description AS __ls_list_description
           FROM vicidial_list l
           LEFT JOIN vicidial_lists ls ON ls.list_id = l.list_id
          WHERE l.lead_id = ? LIMIT 1`,
        [leadId],
      );
      const row = (rows as Record<string, unknown>[])[0];
      if (!row) return null;
      const lead: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) if (!k.startsWith('__ls_')) lead[k] = v;
      const list =
        row.__ls_list_name != null || row.__ls_campaign_id != null
          ? {
              list_id: row.list_id,
              list_name: row.__ls_list_name,
              campaign_id: row.__ls_campaign_id,
              active: row.__ls_active,
              list_description: row.__ls_list_description,
            }
          : null;
      return { lead, list };
    } catch {
      // a read-only user without access to vicidial_lists: the lead alone
      const [rows] = await this.pool.query(`SELECT * FROM vicidial_list WHERE lead_id = ? LIMIT 1`, [leadId]);
      const lead = (rows as Record<string, unknown>[])[0];
      return lead ? { lead, list: null } : null;
    }
  }

  private async customFields(listId: number, leadId: number): Promise<Record<string, unknown> | null> {
    const id = Math.trunc(listId);
    const known = this.customTables.get(id);
    if (known && !known.exists && Date.now() - known.at < 10 * 60_000) return null;
    try {
      const [c] = await this.pool.query(`SELECT * FROM \`custom_${id}\` WHERE lead_id = ? LIMIT 1`, [leadId]);
      this.customTables.set(id, { exists: true, at: Date.now() });
      return (c as Record<string, unknown>[])[0] ?? null;
    } catch (err) {
      // no custom fields on this list, or the read-only user cannot see them
      if ((err as { errno?: number }).errno === NO_SUCH_TABLE || (err as { code?: string }).code === 'ER_TABLEACCESS_DENIED_ERROR') {
        this.customTables.set(id, { exists: false, at: Date.now() });
      }
      return null;
    }
  }

  /**
   * Agents logged in right now, with the number of the customer on their
   * screen. The live table holds one row per logged-in agent, so this is a
   * small read; `db_now` is the dialer's clock, for "how long in this state".
   */
  async fetchLiveAgents(): Promise<Record<string, unknown>[]> {
    const [rows] = await this.pool.query({
      sql: `SELECT la.*, NOW() AS db_now, l.phone_number AS lead_phone
              FROM vicidial_live_agents la
              LEFT JOIN vicidial_list l ON l.lead_id = la.lead_id AND la.lead_id > 0`,
      timeout: 4_000,
    });
    return rows as Record<string, unknown>[];
  }

  /** Phones by login: what kind they are, never their passwords. */
  async fetchPhones(logins: string[]): Promise<Record<string, unknown>[]> {
    if (logins.length === 0) return [];
    const [rows] = await this.pool.query({
      sql: `SELECT login, extension, server_ip, active, is_webphone, template_id, fullname FROM phones WHERE login IN (?)`,
      values: [logins],
      timeout: 4_000,
    });
    return rows as Record<string, unknown>[];
  }

  /**
   * What a browser needs to sign in as one phone: its extension, its
   * registration password and its server's web socket. Only for a phone a
   * super admin set aside for listening; the result goes to the listener's
   * browser and is never logged.
   */
  async fetchPhoneAccess(login: string): Promise<Record<string, unknown> | null> {
    const [rows] = await this.pool.query({
      sql: `SELECT p.login, p.extension, p.server_ip, p.conf_secret, p.pass, s.web_socket_url, s.external_web_socket_url
              FROM phones p
              LEFT JOIN servers s ON s.server_ip = p.server_ip
             WHERE p.login = ? AND p.active = 'Y'
             LIMIT 1`,
      values: [login],
      timeout: 4_000,
    });
    return (rows as Record<string, unknown>[])[0] ?? null;
  }

  /**
   * What listening in the browser needs on this dialer, as it is now: the
   * API user's rights, each server's web socket, how many web phones there
   * are and how they are set, and web phones no agent has logged in on
   * lately. Reads only, and never a password; each part fails on its own.
   */
  async listenReport(apiUser: string | undefined, listenPhones: string[]): Promise<Record<string, unknown>> {
    const part = async (sql: string, values: unknown[] = []): Promise<unknown> => {
      try {
        const [rows] = await this.pool.query({ sql, values, timeout: 8_000 });
        return rows;
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    };
    const phoneCols = `login, extension, server_ip, protocol, active, is_webphone, webphone_auto_answer, template_id, phone_context,
                       dialplan_number, voicemail_id, local_gmt, user_group, phone_type, status`;
    return {
      apiUser: apiUser
        ? await part(
            `SELECT user_level, active, vdc_agent_api_access, api_allowed_functions, ast_admin_access, modify_phones, user_group
               FROM vicidial_users WHERE user = ? LIMIT 1`,
            [apiUser],
          )
        : null,
      servers: await part(`SELECT server_id, server_ip, active, active_asterisk_server, rebuild_conf_files, web_socket_url, external_web_socket_url FROM servers`),
      // what the dialer did with the latest listen requests
      monitorCalls: await part(
        `SELECT api_date, result, result_reason, value, run_time FROM vicidial_api_log
          WHERE function = 'blind_monitor' ORDER BY api_id DESC LIMIT 6`,
      ),
      monitorOriginates: await part(
        `SELECT entry_date, status, response, server_ip, action, callerid, cmd_line_b, cmd_line_c, cmd_line_d, cmd_line_e, cmd_line_f
           FROM vicidial_manager
          WHERE action = 'Originate' AND (cmd_line_b LIKE '%6799%' OR cmd_line_d LIKE '%6799%' OR cmd_line_f LIKE '%Monitor%')
          ORDER BY man_id DESC LIMIT 6`,
      ),
      listenChannels: await part(`SELECT channel, server_ip, extension, channel_data FROM live_sip_channels WHERE channel LIKE '%6799%' LIMIT 10`),
      phoneCounts: await part(`SELECT is_webphone, active, protocol, template_id, COUNT(*) AS n FROM phones GROUP BY 1, 2, 3, 4 ORDER BY n DESC LIMIT 30`),
      listenPhones: listenPhones.length > 0 ? await part(`SELECT ${phoneCols} FROM phones WHERE login IN (?)`, [listenPhones]) : [],
      webphoneSamples: await part(`SELECT ${phoneCols} FROM phones WHERE is_webphone = 'Y' AND active = 'Y' ORDER BY login LIMIT 3`),
      templates: await part(`SELECT template_id, template_name FROM vicidial_conf_templates LIMIT 30`),
      // web phones nobody has logged in on in 30 days and nobody is on now
      spareWebphones: await part(
        `SELECT p.login, p.extension, p.server_ip, p.template_id
           FROM phones p
          WHERE p.is_webphone = 'Y' AND p.active = 'Y'
            AND NOT EXISTS (SELECT 1 FROM vicidial_live_agents la WHERE la.extension IN (CONCAT('SIP/', p.extension), CONCAT('PJSIP/', p.extension), p.extension))
            AND NOT EXISTS (SELECT 1 FROM vicidial_user_log ul WHERE ul.phone_login = p.login AND ul.event_date > NOW() - INTERVAL 30 DAY)
          ORDER BY p.login LIMIT 15`,
      ),
      spareCount: await part(
        `SELECT COUNT(*) AS n FROM phones p
          WHERE p.is_webphone = 'Y' AND p.active = 'Y'
            AND NOT EXISTS (SELECT 1 FROM vicidial_user_log ul WHERE ul.phone_login = p.login AND ul.event_date > NOW() - INTERVAL 30 DAY)`,
      ),
    };
  }

  /**
   * Telephony servers a listen phone can live on: active, with a secure web
   * socket, and already running web phones. With each one, how most of its
   * web phones are set, so a new one is set the same way.
   */
  async listenServers(): Promise<Array<{ serverIp: string; templateId: string; phoneContext: string; localGmt: string; protocol: string }>> {
    const [rows] = await this.pool.query({
      sql: `SELECT p.server_ip, p.template_id, p.phone_context, p.local_gmt, p.protocol, COUNT(*) AS n
              FROM phones p
              JOIN servers s ON s.server_ip = p.server_ip
             WHERE p.is_webphone = 'Y' AND p.active = 'Y' AND p.template_id <> '' AND p.protocol IN ('SIP', 'PJSIP')
               AND s.active = 'Y' AND s.active_asterisk_server = 'Y'
               AND (s.web_socket_url LIKE 'wss://%' OR s.external_web_socket_url LIKE 'wss://%')
             GROUP BY 1, 2, 3, 4, 5
             ORDER BY p.server_ip, n DESC`,
      timeout: 8_000,
    });
    const out = new Map<string, { serverIp: string; templateId: string; phoneContext: string; localGmt: string; protocol: string }>();
    for (const r of rows as Record<string, unknown>[]) {
      const serverIp = String(r.server_ip);
      if (out.has(serverIp)) continue;
      out.set(serverIp, {
        serverIp,
        templateId: String(r.template_id),
        phoneContext: String(r.phone_context || 'default'),
        localGmt: String(r.local_gmt || '-5.00'),
        protocol: String(r.protocol),
      });
    }
    return [...out.values()];
  }

  /** Of these numbers, the ones no phone uses as extension, dial plan number, login or voicemail box. */
  async freePhoneNumbers(candidates: string[]): Promise<string[]> {
    if (candidates.length === 0) return [];
    const [rows] = await this.pool.query({
      sql: `SELECT extension, dialplan_number, voicemail_id, login FROM phones
             WHERE extension IN (?) OR dialplan_number IN (?) OR voicemail_id IN (?) OR login IN (?)`,
      values: [candidates, candidates, candidates, candidates],
      timeout: 8_000,
    });
    const taken = new Set<string>();
    for (const r of rows as Record<string, unknown>[]) for (const v of Object.values(r)) taken.add(String(v));
    return candidates.filter((c) => !taken.has(c));
  }

  /** Servers already told to rebuild their phone lists. */
  async serversRebuilding(): Promise<string[]> {
    const [rows] = await this.pool.query({ sql: `SELECT server_ip FROM servers WHERE rebuild_conf_files = 'Y'`, timeout: 4_000 });
    return (rows as Record<string, unknown>[]).map((r) => String(r.server_ip));
  }

  /** What one dialer user may do through the API (never the password). */
  async fetchApiUserRights(user: string): Promise<Record<string, unknown> | null> {
    const [rows] = await this.pool.query({
      sql: `SELECT user_level, active, vdc_agent_api_access, api_allowed_functions FROM vicidial_users WHERE user = ? LIMIT 1`,
      values: [user],
      timeout: 4_000,
    });
    return (rows as Record<string, unknown>[])[0] ?? null;
  }

  /**
   * One dialer user's sign-in row, for checking the password an agent typed
   * into the agent portal. The result is compared and dropped: it is never
   * stored, logged or sent anywhere.
   */
  async fetchUserLogin(user: string): Promise<{ user: string; pass: string | null; active: string | null } | null> {
    const [rows] = await this.pool.query({
      sql: `SELECT user, pass, active FROM vicidial_users WHERE user = ? LIMIT 1`,
      values: [user],
      timeout: 4_000,
    });
    return ((rows as { user: string; pass: string | null; active: string | null }[])[0]) ?? null;
  }

  /**
   * How many active dialer users have a readable password — whether agents
   * can sign in to the agent portal with it. Counts only, never a password.
   */
  async countUserPasswords(): Promise<{ activeUsers: number; withPassword: number }> {
    const [rows] = await this.pool.query({
      sql: `SELECT COUNT(*) AS activeUsers, COALESCE(SUM(pass IS NOT NULL AND pass <> ''), 0) AS withPassword
              FROM vicidial_users WHERE active = 'Y'`,
      timeout: 4_000,
    });
    const r = (rows as { activeUsers: number | string; withPassword: number | string }[])[0];
    return { activeUsers: Number(r?.activeUsers ?? 0), withPassword: Number(r?.withPassword ?? 0) };
  }

  /**
   * The address the dialer sees this server connecting from — the one its
   * firewall has to allow.
   */
  async clientAddress(): Promise<string | null> {
    const [rows] = await this.pool.query({ sql: `SELECT SUBSTRING_INDEX(USER(), '@', -1) AS client`, timeout: 4_000 });
    const client = (rows as { client: string | null }[])[0]?.client;
    return client ? String(client) : null;
  }

  async fetchUsers(): Promise<ViciUserRow[]> {
    const [rows] = await this.pool.query(
      `SELECT user, full_name, user_group, user_level, active FROM vicidial_users`,
    );
    return rows as ViciUserRow[];
  }

  async fetchCampaigns(): Promise<ViciCampaignRow[]> {
    const [rows] = await this.pool.query(
      `SELECT campaign_id, campaign_name, active FROM vicidial_campaigns`,
    );
    return rows as ViciCampaignRow[];
  }

  async fetchIngroups(): Promise<ViciIngroupRow[]> {
    const [rows] = await this.pool.query(
      `SELECT group_id, group_name, active FROM vicidial_inbound_groups`,
    );
    return rows as ViciIngroupRow[];
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
