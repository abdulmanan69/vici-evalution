import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { calls, campaigns, dialerCloserLinks, dialerServers, userDialerPhones, viciAgents } from '../db/schema.js';
import { hasPermission } from '../auth/permissions.js';
import { isSuperAdmin, requirePermission, requiredCompanyScope } from '../auth/plugin.js';
import { audit } from '../lib/audit.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { liveAgentsOfDialer, monitorRightsOfDialer, type LiveAgentRow, type LiveState } from '../services/liveAgents.js';
import { ViciApiClient, ViciApiError } from '../vicidial/apiClient.js';
import { toConnection } from '../vicidial/credentials.js';
import { getPooledDbClient } from '../vicidial/dbPool.js';
import { teamLeadAgents } from './rcm.js';

/**
 * Live monitoring: the company's agents who are logged in to a dialer right
 * now — on a call, waiting, wrapping up or paused — and for how long. A call
 * a fronter handed to a closer stays on the board on the closer's line, also
 * when that closer works for a sister company on another dialer.
 *
 * live.view = see the board. live.listen = have the dialer ring your own
 * dialer phone and put you on the agent's call, silently: neither the agent
 * nor the customer hears the listener.
 */

interface Person {
  user: string;
  name: string | null;
  dialerName: string;
}

interface BoardRow {
  agentId: string | null;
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
  /** another company's closer, shown because this company's fronter sent the call */
  guest: boolean;
  /** the fronter who sent this call to the closer */
  transferredBy: Person | null;
  /** the closer who has this fronter's customer now */
  withCloser: Person | null;
  canListen: boolean;
  // the agent's conference on the dialer — never sent to the browser
  confExten: string | null;
  serverIp: string | null;
}

interface Board {
  dialers: Array<{ id: string; name: string; ok: boolean; error: string | null; ageSec: number }>;
  rows: BoardRow[];
}

const phoneKey = (p: string | null): string | null => {
  const d = (p ?? '').replace(/[^0-9]/g, '').slice(-10);
  return d.length === 10 ? d : null;
};

/** A real conversation before the hand-over; shorter dials are no-answers. */
const FRONTER_MIN_SEC = 20;
const FRONTER_WINDOW_MS = 3 * 3600_000;

interface Fronter extends Person {
  agentId: string;
  companyId: string;
  dialerId: string;
}
/** who last talked to a customer number, as the synced call log has it */
const fronterCache = new Map<string, { at: number; value: Fronter | null }>();
/** a hand-over seen live (both agents on the same customer at once) */
const seenLive = new Map<string, { at: number; value: Fronter }>();

function prune<T extends { at: number }>(map: Map<string, T>, maxAgeMs: number): void {
  if (map.size < 2_000) return;
  const cut = Date.now() - maxAgeMs;
  for (const [k, v] of map) if (v.at < cut) map.delete(k);
}

/** The agent who talked to each of these customer numbers in the last hours. */
async function frontersByPhone(keys: string[]): Promise<Map<string, Fronter>> {
  const out = new Map<string, Fronter>();
  const ask: string[] = [];
  for (const k of new Set(keys)) {
    const hit = fronterCache.get(k);
    // a miss is asked again soon: the fronter's call is logged when it ends
    if (hit && Date.now() - hit.at < (hit.value ? 10 * 60_000 : 20_000)) {
      if (hit.value) out.set(k, hit.value);
    } else {
      ask.push(k);
    }
  }
  if (ask.length === 0) return out;
  const rows = await db
    .select({
      phone: calls.phoneNumber,
      callDate: calls.callDate,
      agentId: viciAgents.id,
      user: viciAgents.viciUser,
      name: viciAgents.fullName,
      dialerId: viciAgents.dialerServerId,
      dialerName: dialerServers.name,
      companyId: sql<string>`coalesce(${viciAgents.homeCompanyId}, ${viciAgents.companyId})`,
    })
    .from(calls)
    .innerJoin(viciAgents, eq(calls.viciAgentId, viciAgents.id))
    .innerJoin(dialerServers, eq(viciAgents.dialerServerId, dialerServers.id))
    .where(
      and(
        inArray(calls.phoneNumber, ask.flatMap((k) => [k, `1${k}`])),
        gte(calls.callDate, new Date(Date.now() - FRONTER_WINDOW_MS)),
        eq(calls.source, 'vicidial_log'),
        eq(calls.isMock, false),
        gte(calls.lengthSec, FRONTER_MIN_SEC),
      ),
    )
    .orderBy(calls.callDate);
  const found = new Map<string, Fronter>();
  for (const r of rows) {
    const k = phoneKey(r.phone);
    // ordered by time: the last one stays
    if (k) found.set(k, { agentId: r.agentId, user: r.user, name: r.name, dialerId: r.dialerId, dialerName: r.dialerName, companyId: r.companyId });
  }
  prune(fronterCache, 10 * 60_000);
  for (const k of ask) {
    const value = found.get(k) ?? null;
    fronterCache.set(k, { at: Date.now(), value });
    if (value) out.set(k, value);
  }
  return out;
}

async function buildBoard(req: FastifyRequest, companyId: string): Promise<Board> {
  // a team lead with picked agents watches those; everyone else the company
  const limited =
    hasPermission(req.auth.permissions, 'rcm.review') && !hasPermission(req.auth.permissions, 'rcm.manage')
      ? await teamLeadAgents(companyId, req.auth.userId)
      : null;
  const only = limited && !limited.wholeCompany ? new Set(limited.agents.map((a) => a.id)) : null;
  if (only && only.size === 0) return { dialers: [], rows: [] };

  // the company's people, on its own dialers and on a sister company's
  const roster = await db
    .select({
      id: viciAgents.id,
      viciUser: viciAgents.viciUser,
      fullName: viciAgents.fullName,
      role: viciAgents.agentRole,
      dialerId: viciAgents.dialerServerId,
      dialerName: dialerServers.name,
    })
    .from(viciAgents)
    .innerJoin(dialerServers, eq(viciAgents.dialerServerId, dialerServers.id))
    .where(
      and(
        sql`coalesce(${viciAgents.homeCompanyId}, ${viciAgents.companyId}) = ${companyId}`,
        sql`${dialerServers.deletingAt} is null`,
        eq(dialerServers.active, true),
        only ? inArray(viciAgents.id, [...only]) : undefined,
      ),
    );

  const dialerNames = new Map<string, string>();
  const byKey = new Map<string, (typeof roster)[number]>();
  for (const a of roster) {
    dialerNames.set(a.dialerId, a.dialerName);
    byKey.set(`${a.dialerId}:${a.viciUser.toLowerCase()}`, a);
  }
  if (dialerNames.size === 0) return { dialers: [], rows: [] };
  const ownDialerIds = new Set(dialerNames.keys());

  // dialers whose closers take these fronters' transfers
  const links = await db
    .select({ id: dialerServers.id, name: dialerServers.name })
    .from(dialerCloserLinks)
    .innerJoin(dialerServers, eq(dialerServers.id, dialerCloserLinks.closerDialerServerId))
    .where(
      and(
        inArray(dialerCloserLinks.dialerServerId, [...ownDialerIds]),
        sql`${dialerServers.deletingAt} is null`,
        eq(dialerServers.active, true),
      ),
    );
  for (const l of links) if (!dialerNames.has(l.id)) dialerNames.set(l.id, l.name);
  const dialerIds = [...dialerNames.keys()];

  const [snaps, campaignRows] = await Promise.all([
    Promise.all(dialerIds.map((id) => liveAgentsOfDialer(id))),
    db
      .select({ dialerId: campaigns.dialerServerId, code: campaigns.viciCampaignId, name: campaigns.name })
      .from(campaigns)
      .where(inArray(campaigns.dialerServerId, dialerIds)),
  ]);
  const campaignName = new Map(campaignRows.map((c) => [`${c.dialerId}:${c.code.toLowerCase()}`, c.name]));

  const make = (
    dialerId: string,
    live: LiveAgentRow,
    who: { id: string | null; user: string; name: string | null; role: string },
    guest: boolean,
  ): BoardRow => ({
    agentId: who.id,
    user: who.user,
    name: who.name,
    role: who.role,
    dialerId,
    dialerName: dialerNames.get(dialerId)!,
    state: live.state,
    rawStatus: live.rawStatus,
    pauseCode: live.pauseCode,
    campaign: live.campaignId ? (campaignName.get(`${dialerId}:${live.campaignId.toLowerCase()}`) ?? live.campaignId) : null,
    stateSec: live.stateSec,
    callsToday: live.callsToday,
    leadId: live.leadId,
    phone: live.phone,
    callType: live.callType,
    stale: live.stale,
    guest,
    transferredBy: null,
    withCloser: null,
    canListen: live.state === 'on_call' && !!live.confExten && !!live.serverIp,
    confExten: live.confExten,
    serverIp: live.serverIp,
  });

  const rows: BoardRow[] = [];
  // calls that came in to an agent: the closer's side of a hand-over
  const inbound: Array<{ dialerId: string; live: LiveAgentRow; key: string; own: BoardRow | null }> = [];
  snaps.forEach((snap, i) => {
    const dialerId = dialerIds[i];
    for (const live of snap.agents) {
      const who = byKey.get(`${dialerId}:${live.user.toLowerCase()}`);
      const own = who ? make(dialerId, live, { id: who.id, user: who.viciUser, name: who.fullName, role: who.role }, false) : null;
      if (own) rows.push(own);
      const key = live.state === 'on_call' && live.callType === 'INBOUND' ? phoneKey(live.phone) : null;
      if (key) inbound.push({ dialerId, live, key, own });
    }
  });

  if (inbound.length > 0) {
    // the fronter still on the line (3-way) or wrapping up, with the same customer
    const liveFronter = new Map<string, BoardRow>();
    for (const r of rows) {
      const k = r.callType !== 'INBOUND' ? phoneKey(r.phone) : null;
      if (k && r.agentId) liveFronter.set(k, r);
    }
    const logged = await frontersByPhone(inbound.map((c) => c.key));
    prune(seenLive, FRONTER_WINDOW_MS);

    // closers outside the company's roster: their names are looked up once, below
    const unnamed: Array<{ dialerId: string; user: string; set: (name: string | null) => void }> = [];
    for (const c of inbound) {
      const memo = `${c.dialerId}:${c.live.user.toLowerCase()}:${c.key}`;
      const onLine = liveFronter.get(c.key);
      let fronter: Fronter | null = null;
      if (onLine && !(onLine.dialerId === c.dialerId && onLine.user.toLowerCase() === c.live.user.toLowerCase())) {
        fronter = { agentId: onLine.agentId!, user: onLine.user, name: onLine.name, dialerId: onLine.dialerId, dialerName: onLine.dialerName, companyId };
        seenLive.set(memo, { at: Date.now(), value: fronter });
        const closer: Person = { user: c.live.user, name: c.own?.name ?? null, dialerName: dialerNames.get(c.dialerId)! };
        onLine.withCloser = closer;
        if (!c.own) unnamed.push({ dialerId: c.dialerId, user: c.live.user, set: (n) => (closer.name = n) });
      } else {
        fronter = seenLive.get(memo)?.value ?? logged.get(c.key) ?? null;
        if (fronter && fronter.dialerId === c.dialerId && fronter.user.toLowerCase() === c.live.user.toLowerCase()) fronter = null;
      }
      if (!fronter) continue;
      const by: Person = { user: fronter.user, name: fronter.name, dialerName: fronter.dialerName };
      if (c.own) {
        c.own.transferredBy = by;
      } else if (fronter.companyId === companyId && (!only || only.has(fronter.agentId))) {
        const row = make(c.dialerId, c.live, { id: null, user: c.live.user, name: null, role: 'closer' }, true);
        row.transferredBy = by;
        rows.push(row);
        unnamed.push({ dialerId: c.dialerId, user: c.live.user, set: (n) => (row.name = n) });
      }
    }

    if (unnamed.length > 0) {
      const names = await db
        .select({ dialerId: viciAgents.dialerServerId, user: viciAgents.viciUser, name: viciAgents.fullName })
        .from(viciAgents)
        .where(
          and(
            inArray(viciAgents.dialerServerId, [...new Set(unnamed.map((u) => u.dialerId))]),
            inArray(viciAgents.viciUser, [...new Set(unnamed.map((u) => u.user))]),
          ),
        );
      const nameOf = new Map(names.map((n) => [`${n.dialerId}:${n.user.toLowerCase()}`, n.name]));
      for (const u of unnamed) u.set(nameOf.get(`${u.dialerId}:${u.user.toLowerCase()}`) ?? null);
    }
  }

  const shownDialers = new Set(rows.map((r) => r.dialerId));
  return {
    dialers: dialerIds
      // a closer dialer is listed when it has a call of ours, or when it fails
      .map((id, i) => ({ id, i }))
      .filter(({ id, i }) => ownDialerIds.has(id) || shownDialers.has(id) || !snaps[i].ok)
      .map(({ id, i }) => ({
        id,
        name: dialerNames.get(id)!,
        ok: snaps[i].ok,
        error: snaps[i].error,
        ageSec: Math.max(0, Math.round((Date.now() - snaps[i].fetchedAt) / 1000)),
      })),
    rows,
  };
}

/** What the dialer said, in words a QA person can act on. */
export function listenFailure(message: string, phoneLogin: string): string {
  if (/INVALID PHONE LOGIN/i.test(message)) {
    return `This dialer has no phone login "${phoneLogin}". Check your phone login on this dialer and try again.`;
  }
  if (/INVALID SESSION/i.test(message)) return 'That call has just ended.';
  if (/PERMISSION|NOT ALLOWED|api_allowed/i.test(message)) {
    return "The dialer refused: its API user is not allowed to monitor calls. The dialer admin must give that user level 8 or higher, agent API access, and the blind_monitor API function.";
  }
  if (/no API credentials/i.test(message)) return 'This dialer has no API user set, so it cannot ring your phone.';
  return `The dialer refused: ${message.replace(/^VICIdial API error:\s*/i, '').replace(/^ERROR:\s*/i, '').slice(0, 200)}`;
}

const lastListen = new Map<string, number>();

export async function liveRoutes(app: FastifyInstance): Promise<void> {
  app.get('/agents', { preHandler: [requirePermission('live.view')] }, async (req) => {
    const q = req.query as { companyId?: string };
    const companyId = requiredCompanyScope(req, q.companyId);
    const board = await buildBoard(req, companyId);
    const listen = hasPermission(req.auth.permissions, 'live.listen');
    return {
      dialers: board.dialers,
      agents: board.rows.map(({ confExten: _c, serverIp: _s, ...row }) => ({ ...row, canListen: listen && row.canListen })),
      total: board.rows.length,
      canListen: listen,
    };
  });

  // the listener's own phone login on each dialer, and whether the dialer will take the request
  app.get('/listen-setup', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    const q = req.query as { companyId?: string; dialerId?: string };
    requiredCompanyScope(req, q.companyId);
    const mine = await db
      .select({ dialerId: userDialerPhones.dialerServerId, phoneLogin: userDialerPhones.phoneLogin })
      .from(userDialerPhones)
      .where(eq(userDialerPhones.userId, req.auth.userId));
    const dialerId = z.string().uuid().optional().parse(q.dialerId);
    return {
      phones: Object.fromEntries(mine.map((m) => [m.dialerId, m.phoneLogin])),
      dialer: dialerId ? await monitorRightsOfDialer(dialerId) : null,
    };
  });

  // how a dialer is set up for browser phones — for setting up listening in the browser
  app.get('/webphone-check', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    if (!isSuperAdmin(req.auth)) throw new ForbiddenError('Super admins only');
    const dialerId = z.string().uuid().parse((req.query as { dialerId?: string }).dialerId);
    const [dialerRow] = await db.select().from(dialerServers).where(eq(dialerServers.id, dialerId));
    if (!dialerRow || dialerRow.deletingAt) throw new NotFoundError('Dialer not found');
    const client = getPooledDbClient(toConnection(dialerRow));
    if (!client) throw new ValidationError('This dialer has no database access');
    return { dialer: dialerRow.name, baseUrl: dialerRow.baseUrl, facts: await client.fetchWebphoneFacts() };
  });

  app.post('/listen', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    const body = z
      .object({
        companyId: z.string().uuid().optional(),
        dialerId: z.string().uuid(),
        user: z.string().min(1).max(50),
        phoneLogin: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9_]{1,30}$/, 'A phone login has only letters, digits and underscores'),
      })
      .parse(req.body);
    const companyId = requiredCompanyScope(req, body.companyId);

    const last = lastListen.get(req.auth.userId) ?? 0;
    if (Date.now() - last < 5_000) throw new ConflictError('Your phone is already being called — wait a few seconds.');

    // only a call on this viewer's own board, as it is right now
    const board = await buildBoard(req, companyId);
    const row = board.rows.find((r) => r.dialerId === body.dialerId && r.user.toLowerCase() === body.user.toLowerCase());
    if (!row) throw new NotFoundError('This agent is not logged in any more');
    if (!row.canListen || !row.confExten || !row.serverIp) throw new ConflictError('This agent is not on a call right now.');

    const [dialerRow] = await db.select().from(dialerServers).where(eq(dialerServers.id, body.dialerId));
    if (!dialerRow || dialerRow.deletingAt) throw new NotFoundError('Dialer not found');

    lastListen.set(req.auth.userId, Date.now());
    if (lastListen.size > 5_000) lastListen.clear();
    let answer: string;
    try {
      answer = await new ViciApiClient(toConnection(dialerRow)).blindMonitor({
        phoneLogin: body.phoneLogin,
        sessionId: row.confExten,
        serverIp: row.serverIp,
      });
    } catch (err) {
      const message = err instanceof ViciApiError ? err.message : 'The dialer did not answer';
      await audit(req, {
        action: 'live.listen_failed',
        entityType: 'vici_agent',
        entityId: row.agentId ?? undefined,
        after: { dialer: row.dialerName, agent: row.user, phoneLogin: body.phoneLogin, error: message.slice(0, 200) },
        companyId,
      });
      throw new ValidationError(listenFailure(message, body.phoneLogin));
    }

    await db
      .insert(userDialerPhones)
      .values({ userId: req.auth.userId, dialerServerId: body.dialerId, phoneLogin: body.phoneLogin })
      .onConflictDoUpdate({
        target: [userDialerPhones.userId, userDialerPhones.dialerServerId],
        set: { phoneLogin: body.phoneLogin, updatedAt: new Date() },
      });
    await audit(req, {
      action: 'live.listen',
      entityType: 'vici_agent',
      entityId: row.agentId ?? undefined,
      after: {
        dialer: row.dialerName,
        agent: row.user,
        agentName: row.name,
        phoneLogin: body.phoneLogin,
        customerLead: row.leadId,
        transferredBy: row.transferredBy?.user ?? null,
      },
      companyId,
    });
    req.log.info({ dialer: row.dialerName, agent: row.user, answer: answer.slice(0, 120) }, 'live listen launched');
    return { ok: true, agent: row.name ?? row.user, phoneLogin: body.phoneLogin };
  });
}
