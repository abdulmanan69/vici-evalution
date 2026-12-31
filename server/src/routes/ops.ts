import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import { config } from '../config.js';
import { eq } from 'drizzle-orm';
import { db, pool } from '../db/client.js';
import { dialerServers } from '../db/schema.js';
import { toConnection } from '../vicidial/credentials.js';
import { getPooledDbClient } from '../vicidial/dbPool.js';
import { ValidationError } from '../lib/errors.js';
import { OPS_ALL_KEY, OPS_ERRORS_KEY, opsLog, readOpsLog, redactSecrets } from '../lib/opsLog.js';
import { requestSnapshot } from '../lib/requestStats.js';
import { runOpsSql } from '../services/opsReader.js';
import { mappingCheck } from '../services/mappingCheck.js';
import {
  companiesReport,
  dbReport,
  dialerReport,
  groupEntries,
  overview,
  queuesReport,
  syncJobsReport,
} from '../services/opsReport.js';
import { dialerConfigReport, inboundCallerReport, testDialerConnection } from '../vicidial/sync.js';

/**
 * Remote diagnostics: read-only endpoints for looking into a deployed
 * instance from outside (scripts/ops.mjs is the client). Off unless
 * OPS_TOKEN holds a secret of 32+ characters; every request must carry it
 * as `Authorization: Bearer <token>`, and OPS_ALLOWED_IPS can restrict the
 * addresses further. Nothing here changes data — the dialer probe only
 * reads, and SQL runs as a read-only login without access to secrets
 * (services/opsReader.ts).
 */

/** The diagnostics secret, or null when diagnostics are off. */
export function opsToken(): string | null {
  const t = config.OPS_TOKEN.trim();
  return t.length >= 32 ? t : null;
}

export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  // equal-length digests: the comparison takes the same time for any input
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Parses "1.2.3.4, 10.0.0.0/8, 2001:db8::1" — null when no restriction is set. */
export function allowList(csv: string): BlockList | null {
  const items = csv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return null;
  const list = new BlockList();
  for (const item of items) {
    const [addr, bits] = item.split('/');
    const family = isIP(addr);
    if (!family) continue;
    const type = family === 6 ? 'ipv6' : 'ipv4';
    if (bits !== undefined) list.addSubnet(addr, Number(bits), type);
    else list.addAddress(addr, type);
  }
  return list;
}

export function ipAllowed(ip: string, list: BlockList | null): boolean {
  if (!list) return true;
  const plain = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  const family = isIP(plain);
  if (!family) return false;
  return list.check(plain, family === 6 ? 'ipv6' : 'ipv4');
}

/** "30m", "2h", "1d" or an ISO time → ISO time; undefined when absent. */
export function parseSince(value: string | undefined, now = Date.now()): string | undefined {
  if (!value) return undefined;
  const rel = /^(\d+)\s*([smhd])$/i.exec(value.trim());
  if (rel) {
    const unit = { s: 1, m: 60, h: 3600, d: 86400 }[rel[2].toLowerCase() as 's' | 'm' | 'h' | 'd'];
    return new Date(now - Number(rel[1]) * unit * 1000).toISOString();
  }
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new ValidationError(`Cannot read the time "${value}" — use 30m, 2h, 1d or an ISO time`);
  return new Date(t).toISOString();
}

const flag = z
  .enum(['1', '0', 'true', 'false', 'yes', 'no'])
  .optional()
  .transform((v) => v === '1' || v === 'true' || v === 'yes');

export async function opsRoutes(app: FastifyInstance): Promise<void> {
  const token = opsToken();
  if (!token) return; // not configured: the endpoints do not exist
  const allowed = allowList(config.OPS_ALLOWED_IPS);

  // its own budget, apart from the people using the site from the same office
  const limited = {
    config: {
      rateLimit: { max: 300, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => `ops:${req.ip}` },
    },
  };

  // rejected callers are noted at most once a minute per address
  const noted = new Map<string, number>();
  // preHandler, so the rate limit (onRequest) has already counted the call
  app.addHook('preHandler', async (req, reply) => {
    const header = req.headers.authorization;
    const given = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    if (ipAllowed(req.ip, allowed) && tokenMatches(given, token)) return;
    const last = noted.get(req.ip) ?? 0;
    if (Date.now() - last > 60_000) {
      if (noted.size > 1000) noted.clear();
      noted.set(req.ip, Date.now());
      opsLog('warn', 'diagnostics: rejected a request without a valid token', { ip: req.ip, path: req.url.split('?')[0] });
    }
    return reply.code(401).send({ error: 'unauthorized', message: 'Missing or wrong diagnostics token' });
  });

  app.get('/overview', limited, async () => overview());

  app.get('/logs', limited, async (req) => {
    const q = z
      .object({
        kind: z.enum(['errors', 'all']).default('errors'),
        src: z.enum(['api', 'worker']).optional(),
        limit: z.coerce.number().int().min(1).max(5000).default(100),
        since: z.string().optional(),
        grep: z.string().max(200).optional(),
        group: flag,
      })
      .parse(req.query);
    const since = parseSince(q.since);
    const needle = q.grep?.toLowerCase();
    const entries = (await readOpsLog(q.kind === 'errors' ? OPS_ERRORS_KEY : OPS_ALL_KEY, 5000)).filter(
      (e) =>
        (!q.src || e.src === q.src) &&
        (!since || e.t >= since) &&
        (!needle || e.msg.toLowerCase().includes(needle) || JSON.stringify(e.ctx ?? {}).toLowerCase().includes(needle)),
    );
    if (q.group) return { total: entries.length, groups: groupEntries(entries).slice(0, q.limit) };
    return { total: entries.length, entries: entries.slice(0, q.limit) };
  });

  app.get('/requests', limited, async (req) => {
    const q = z.object({ minutes: z.coerce.number().int().min(1).max(60).default(15) }).parse(req.query);
    return requestSnapshot(q.minutes);
  });

  app.get('/dialers', limited, async () => ({ dialers: await dialerReport() }));

  app.get('/sync', limited, async (req) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(30),
        dialer: z.string().max(200).optional(),
        status: z.enum(['queued', 'running', 'success', 'failed']).optional(),
      })
      .parse(req.query);
    return { jobs: await syncJobsReport(q) };
  });

  app.get('/companies', limited, async () => ({ companies: await companiesReport() }));

  app.get('/queues', limited, async () => queuesReport());

  app.get('/db', limited, async () => dbReport());

  app.post('/sql', limited, async (req, reply) => {
    const body = z
      .object({ sql: z.string().min(1).max(20_000), maxRows: z.number().int().min(1).max(2000).default(200) })
      .parse(req.body ?? {});
    opsLog('info', 'diagnostics: SQL query', { ip: req.ip, sql: body.sql.slice(0, 500) });
    try {
      return await runOpsSql(body.sql, body.maxRows);
    } catch (err) {
      const e = err as { message?: string; code?: string; position?: string };
      return reply.code(400).send({ error: 'sql_error', message: e.message ?? String(err), code: e.code, position: e.position });
    }
  });

  /**
   * One in-group's recent calls with the caller ID the dialer logged on the
   * DID — to see whether a forwarded call still carries the real caller.
   * Reads only: GET /dialers/<name>/inbound-callers?ingroup=X&days=7&limit=100
   */
  app.get('/dialers/:dialer/inbound-callers', limited, async (req, reply) => {
    const { dialer } = z.object({ dialer: z.string().min(1).max(200) }).parse(req.params);
    const q = z
      .object({
        ingroup: z.string().min(1).max(40),
        days: z.coerce.number().int().min(1).max(60).default(7),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .parse(req.query);
    const { rows } = await pool.query(
      `select d.id, d.name from dialer_servers d
        where d.deleting_at is null and (d.id::text = $1 or d.name ilike $1) limit 2`,
      [dialer],
    );
    if (rows.length !== 1) {
      return reply.code(404).send({ error: 'not_found', message: `No single dialer matches "${dialer}" — use the id` });
    }
    opsLog('info', 'diagnostics: inbound caller ids', { ip: req.ip, dialer: rows[0].name, ingroup: q.ingroup });
    try {
      const report = await inboundCallerReport(rows[0].id as string, q.ingroup, q.days, q.limit);
      return JSON.parse(redactSecrets(JSON.stringify({ dialer: rows[0].name, ingroup: q.ingroup, ...report }))) as Record<string, unknown>;
    } catch (err) {
      return reply.code(502).send({ error: 'dialer_error', message: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  /**
   * Dialer statuses that look like sales but have no mapping, mapped codes
   * no dialer knows, and calls that link to no campaign or in-group — for
   * every company. Reads only: GET /mapping-check
   */
  app.get('/mapping-check', limited, async (req) => {
    opsLog('info', 'diagnostics: mapping check', { ip: req.ip });
    return JSON.parse(redactSecrets(JSON.stringify({ companies: await mappingCheck(null) }))) as Record<string, unknown>;
  });

  /**
   * The dialer's own configuration, trimmed to the fields that decide call
   * mapping: status names and flags, DID routes, in-groups, campaign transfer
   * groups. Reads only: GET /dialers/<name>/config
   */
  app.get('/dialers/:dialer/config', limited, async (req, reply) => {
    const { dialer } = z.object({ dialer: z.string().min(1).max(200) }).parse(req.params);
    const { rows } = await pool.query(
      `select d.id, d.name from dialer_servers d
        where d.deleting_at is null and (d.id::text = $1 or d.name ilike $1) limit 2`,
      [dialer],
    );
    if (rows.length !== 1) {
      return reply.code(404).send({ error: 'not_found', message: `No single dialer matches "${dialer}" — use the id` });
    }
    opsLog('info', 'diagnostics: dialer config', { ip: req.ip, dialer: rows[0].name });
    const keep: Record<string, string[]> = {
      statuses: ['status', 'status_name', 'selectable', 'human_answered', 'category', 'sale', 'dnc', 'customer_contact', 'not_interested', 'unworkable', 'scheduled_callback', 'completed'],
      campaignStatuses: ['status', 'status_name', 'campaign_id', 'selectable', 'human_answered', 'category', 'sale', 'dnc', 'customer_contact', 'not_interested', 'unworkable', 'scheduled_callback', 'completed'],
      dids: ['did_id', 'did_pattern', 'did_description', 'did_active', 'did_route', 'group_id', 'user', 'extension', 'call_handle_method', 'campaign_id', 'list_id'],
      ingroups: ['group_id', 'group_name', 'active', 'next_agent_call', 'call_time_id', 'drop_action', 'drop_inbound_group', 'after_hours_action', 'ingroup_recording_override', 'default_xfer_group', 'no_agent_action', 'get_call_launch'],
      campaigns: ['campaign_id', 'campaign_name', 'active', 'dial_method', 'closer_campaigns', 'xfer_groups', 'default_xfer_group', 'campaign_recording', 'per_call_notes', 'campaign_allow_inbound', 'lead_filter_id', 'dial_statuses'],
    };
    try {
      const cfg = await dialerConfigReport(rows[0].id as string);
      const out: Record<string, unknown> = { dialer: rows[0].name };
      for (const [key, part] of Object.entries(cfg)) {
        out[key] = {
          error: part.error,
          rows: part.rows.map((r) => Object.fromEntries((keep[key] ?? []).filter((k) => k in r).map((k) => [k, r[k]]))),
        };
      }
      return JSON.parse(redactSecrets(JSON.stringify(out))) as Record<string, unknown>;
    } catch (err) {
      return reply.code(502).send({ error: 'dialer_error', message: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  /** What listening to live calls needs on one dialer, as it is now — reads only, no passwords. */
  app.get('/dialers/:dialer/listen-check', limited, async (req, reply) => {
    const { dialer } = z.object({ dialer: z.string().min(1).max(200) }).parse(req.params);
    const { rows } = await pool.query(
      `select d.id, d.name from dialer_servers d
        where d.deleting_at is null and (d.id::text = $1 or d.name ilike $1) limit 2`,
      [dialer],
    );
    if (rows.length !== 1) {
      return reply.code(404).send({ error: 'not_found', message: `No single dialer matches "${dialer}" — use the id` });
    }
    opsLog('info', 'diagnostics: listen check', { ip: req.ip, dialer: rows[0].name });
    try {
      const [row] = await db.select().from(dialerServers).where(eq(dialerServers.id, rows[0].id as string));
      const conn = toConnection(row!);
      const client = getPooledDbClient(conn);
      if (!client) return reply.code(409).send({ error: 'no_database', message: 'This dialer has no database access' });
      const listenPhones = (row!.listenPhones ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const report = await client.listenReport(conn.apiUser, listenPhones);
      return JSON.parse(redactSecrets(JSON.stringify({ dialer: rows[0].name, hasApiUser: !!conn.apiUser, ...report }))) as Record<string, unknown>;
    } catch (err) {
      return reply.code(502).send({ error: 'dialer_error', message: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  /** Connects to one dialer (API + database) and reports what answered — reads only. */
  app.post('/dialers/:dialer/probe', limited, async (req, reply) => {
    const { dialer } = z.object({ dialer: z.string().min(1).max(200) }).parse(req.params);
    const { rows } = await pool.query(
      `select d.id, d.name, c.name as company from dialer_servers d join companies c on c.id = d.company_id
        where d.deleting_at is null and (d.id::text = $1 or d.name ilike $1) limit 5`,
      [dialer],
    );
    if (rows.length === 0) return reply.code(404).send({ error: 'not_found', message: `No dialer called "${dialer}"` });
    if (rows.length > 1) {
      return reply.code(409).send({
        error: 'ambiguous',
        message: 'Several dialers match — use the id',
        matches: rows.map((r) => ({ id: r.id, name: r.name, company: r.company })),
      });
    }
    opsLog('info', 'diagnostics: dialer probe', { ip: req.ip, dialer: rows[0].name });
    const t0 = Date.now();
    const result = await testDialerConnection(rows[0].id as string);
    // can agents sign in to the agent portal with their dialer password? (counts only)
    let agentLogins: Record<string, unknown> | null = null;
    let seenAs: string | null = null;
    try {
      const [row] = await db.select().from(dialerServers).where(eq(dialerServers.id, rows[0].id as string));
      const client = row ? getPooledDbClient(toConnection(row)) : null;
      if (client) {
        agentLogins = await client.countUserPasswords();
        // the address the dialer's firewall has to allow
        seenAs = await client.clientAddress();
      }
    } catch (err) {
      agentLogins = { error: err instanceof Error ? err.message : String(err) };
    }
    return JSON.parse(
      redactSecrets(JSON.stringify({ dialer: rows[0].name, company: rows[0].company, ms: Date.now() - t0, ...result, agentLogins })).replace('"agentLogins"', `"connectsFrom":${JSON.stringify(seenAs)},"agentLogins"`),
    ) as Record<string, unknown>;
  });
}
