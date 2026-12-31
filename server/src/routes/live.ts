import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { calls, campaigns, dialerCloserLinks, dialerServers, viciAgents } from '../db/schema.js';
import { hasPermission } from '../auth/permissions.js';
import { isSuperAdmin, requirePermission, requiredCompanyScope } from '../auth/plugin.js';
import { acrossCompanies, allCompaniesFlag } from '../auth/across.js';
import { authContextForUser, type AuthContext } from '../auth/session.js';
import { audit } from '../lib/audit.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { liveAgentsOfDialer, monitorRightsOfDialer, type LiveAgentRow, type LiveState } from '../services/liveAgents.js';
import { ViciApiClient, ViciApiError } from '../vicidial/apiClient.js';
import { toConnection } from '../vicidial/credentials.js';
import { getPooledDbClient } from '../vicidial/dbPool.js';
import { teamLeadAgents } from './rcm.js';
import { setUpListenPhones } from '../services/listenPhones.js';
import { opsLog } from '../lib/opsLog.js';

/**
 * Live monitoring: the company's agents who are logged in to a dialer right
 * now — on a call, waiting, wrapping up or paused — and for how long. A call
 * a fronter handed to a closer stays on the board on the closer's line, also
 * when that closer works for a sister company on another dialer.
 *
 * live.view = see the board. live.listen = hear an agent's call in the
 * browser, silently: neither the agent nor the customer hears the listener.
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

/** `auth` is the viewer's access in `companyId` (their session's, or that company's own). */
async function buildBoard(auth: AuthContext, companyId: string): Promise<Board> {
  // a team lead with picked agents watches those; everyone else the company
  const limited =
    hasPermission(auth.permissions, 'rcm.review') && !hasPermission(auth.permissions, 'rcm.manage')
      ? await teamLeadAgents(companyId, auth.userId)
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
    return `This dialer has no phone login "${phoneLogin}". A super admin has to correct its listen phones.`;
  }
  if (/INVALID SESSION/i.test(message)) return 'That call has just ended.';
  if (/PERMISSION|NOT ALLOWED|api_allowed/i.test(message)) {
    return "The dialer refused: its API user is not allowed to monitor calls. The dialer admin must give that user level 8 or higher, agent API access, and the blind_monitor API function.";
  }
  if (/no API credentials/i.test(message)) return 'This dialer has no API user set, so it cannot connect a listener.';
  return `The dialer refused: ${message.replace(/^VICIdial API error:\s*/i, '').replace(/^ERROR:\s*/i, '').slice(0, 200)}`;
}

/**
 * Listening in the browser. The dialer cannot stream a call to a web page by
 * itself: the page signs in to the dialer as a browser phone (WebRTC), the
 * dialer is asked to put that phone on the agent's call as a muted listener,
 * and the page answers by itself. The phones used for this are a small set
 * per dialer chosen by a super admin ("listen phones"); one is lent to a
 * listener for as long as they listen.
 */
interface Lease {
  id: string;
  userId: string;
  dialerId: string;
  phoneLogin: string;
  /** the agent's conference */
  sessionId: string;
  serverIp: string;
  until: number;
  rung: boolean;
}
const leases = new Map<string, Lease>();
const LEASE_MS = 45_000;

function freeExpiredLeases(): void {
  const now = Date.now();
  for (const [id, l] of leases) if (l.until < now) leases.delete(id);
}

const phoneLoginList = (raw: string | null): string[] =>
  (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

async function dialerOrFail(dialerId: string): Promise<typeof dialerServers.$inferSelect> {
  const [row] = await db.select().from(dialerServers).where(eq(dialerServers.id, dialerId));
  if (!row || row.deletingAt) throw new NotFoundError('Dialer not found');
  return row;
}

export async function liveRoutes(app: FastifyInstance): Promise<void> {
  app.get('/agents', { preHandler: [requirePermission('live.view')] }, async (req) => {
    const q = z.object({ companyId: z.string().uuid().optional(), allCompanies: allCompaniesFlag }).parse(req.query);
    const across = await acrossCompanies(req, q.allCompanies, 'live.view');
    if (across) {
      // every company the person works in, each by the role held there
      const boards = await Promise.all(across.map((c) => buildBoard(c.auth, c.companyId)));
      const dialers = new Map<string, Board['dialers'][number]>();
      const agents = new Map<string, Record<string, unknown> & { guest: boolean }>();
      let anyListen = false;
      boards.forEach((board, i) => {
        const c = across[i];
        const listen = hasPermission(c.auth.permissions, 'live.listen');
        anyListen ||= listen;
        for (const d of board.dialers) if (!dialers.has(d.id)) dialers.set(d.id, d);
        for (const { confExten: _c, serverIp: _s, ...row } of board.rows) {
          const key = `${row.dialerId}:${row.user.toLowerCase()}`;
          const seen = agents.get(key);
          // one company's guest closer is another's own agent: show the own row
          if (seen && !(seen.guest && !row.guest)) continue;
          agents.set(key, { ...row, canListen: listen && row.canListen, companyId: c.companyId, companyName: c.companyName });
        }
      });
      return { dialers: [...dialers.values()], agents: [...agents.values()], total: agents.size, canListen: anyListen };
    }
    const companyId = requiredCompanyScope(req, q.companyId);
    const board = await buildBoard(req.auth, companyId);
    const listen = hasPermission(req.auth.permissions, 'live.listen');
    return {
      dialers: board.dialers,
      agents: board.rows.map(({ confExten: _c, serverIp: _s, ...row }) => ({
        ...row,
        canListen: listen && row.canListen,
        companyId,
        companyName: null,
      })),
      total: board.rows.length,
      canListen: listen,
    };
  });

  // ---- listen phones of a dialer (super admin) ----

  app.get('/listen-phones', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    if (!isSuperAdmin(req.auth)) throw new ForbiddenError('Super admins only');
    const rows = await db
      .select({ id: dialerServers.id, name: dialerServers.name, listenPhones: dialerServers.listenPhones })
      .from(dialerServers)
      .where(and(sql`${dialerServers.deletingAt} is null`, eq(dialerServers.active, true)))
      .orderBy(dialerServers.name);
    return {
      dialers: await Promise.all(
        rows.map(async (r) => ({
          id: r.id,
          name: r.name,
          phones: phoneLoginList(r.listenPhones),
          rights: await monitorRightsOfDialer(r.id),
        })),
      ),
    };
  });

  app.put('/listen-phones', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    if (!isSuperAdmin(req.auth)) throw new ForbiddenError('Super admins only');
    const body = z
      .object({
        dialerId: z.string().uuid(),
        phones: z.array(z.string().trim().regex(/^[A-Za-z0-9_]{1,30}$/, 'A phone login has only letters, digits and underscores')).max(20),
      })
      .parse(req.body);
    const dialerRow = await dialerOrFail(body.dialerId);
    const phones = [...new Set(body.phones)];
    if (phones.length > 0) {
      const client = getPooledDbClient(toConnection(dialerRow));
      if (!client) throw new ValidationError('This dialer has no database access, so its phones cannot be checked');
      const found = await client.fetchPhones(phones);
      const byLogin = new Map(found.map((p) => [String(p.login).toLowerCase(), p]));
      for (const login of phones) {
        const p = byLogin.get(login.toLowerCase());
        if (!p) throw new ValidationError(`${dialerRow.name} has no phone login "${login}"`);
        if (String(p.active ?? 'Y').toUpperCase() !== 'Y') throw new ValidationError(`Phone "${login}" is not active on ${dialerRow.name}`);
        if (String(p.is_webphone ?? 'N').toUpperCase() !== 'Y') {
          throw new ValidationError(`Phone "${login}" is not a web phone on ${dialerRow.name}; listening in the browser needs a web phone`);
        }
      }
    }
    await db.update(dialerServers).set({ listenPhones: phones.join(',') || null, updatedAt: new Date() }).where(eq(dialerServers.id, body.dialerId));
    await audit(req, {
      action: 'live.set_listen_phones',
      entityType: 'dialer_server',
      entityId: body.dialerId,
      before: { phones: phoneLoginList(dialerRow.listenPhones) },
      after: { phones },
      companyId: dialerRow.companyId,
    });
    return { ok: true, phones };
  });

  // have the dialer make its own listen phones (super admin)
  app.post('/listen-phones/create', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    if (!isSuperAdmin(req.auth)) throw new ForbiddenError('Super admins only');
    const { dialerId } = z.object({ dialerId: z.string().uuid() }).parse(req.body);
    const dialerRow = await dialerOrFail(dialerId);
    const result = await setUpListenPhones(dialerId);
    await audit(req, {
      action: 'live.create_listen_phones',
      entityType: 'dialer_server',
      entityId: dialerId,
      before: { phones: phoneLoginList(dialerRow.listenPhones) },
      after: { ...result },
      companyId: dialerRow.companyId,
    });
    return result;
  });

  // ---- listening ----

  // step 1: borrow a listen phone and get what the page needs to sign in as it
  app.post('/listen/start', { preHandler: [requirePermission('live.listen')] }, async (req, reply) => {
    const body = z
      .object({ companyId: z.string().uuid().optional(), dialerId: z.string().uuid(), user: z.string().min(1).max(50) })
      .parse(req.body);
    // another of the listener's companies ("All my companies"): by the role held there
    let viewer: AuthContext = req.auth;
    if (body.companyId && req.auth.companyId && body.companyId !== req.auth.companyId && !isSuperAdmin(req.auth)) {
      const there = await authContextForUser(req.auth.userId, body.companyId);
      if (!there || !hasPermission(there.permissions, 'live.listen')) {
        throw new ForbiddenError('You cannot listen to calls in that company');
      }
      viewer = there;
    }
    const companyId = viewer === req.auth ? requiredCompanyScope(req, body.companyId) : body.companyId!;

    // only a call on this viewer's own board, as it is right now
    const board = await buildBoard(viewer, companyId);
    const row = board.rows.find((r) => r.dialerId === body.dialerId && r.user.toLowerCase() === body.user.toLowerCase());
    if (!row) throw new NotFoundError('This agent is not logged in any more');
    if (!row.canListen || !row.confExten || !row.serverIp) throw new ConflictError('This agent is not on a call right now.');

    const dialerRow = await dialerOrFail(body.dialerId);
    const pool = phoneLoginList(dialerRow.listenPhones);
    if (pool.length === 0) {
      throw new ConflictError(`Listening is not set up for ${dialerRow.name} yet. A super admin has to choose its listen phones.`);
    }
    const client = getPooledDbClient(toConnection(dialerRow));
    if (!client) throw new ConflictError('This dialer has no database access.');

    freeExpiredLeases();
    // one listener, one phone: starting again gives the earlier one back
    for (const [id, l] of leases) if (l.userId === req.auth.userId) leases.delete(id);
    const busy = new Set([...leases.values()].filter((l) => l.dialerId === body.dialerId).map((l) => l.phoneLogin.toLowerCase()));
    const free = pool.filter((p) => !busy.has(p.toLowerCase()));
    if (free.length === 0) {
      throw new ConflictError(`All ${pool.length} listen phone(s) of ${dialerRow.name} are in use. Try again when someone stops listening.`);
    }

    // never sign in as a phone an agent is working on: that would cut the agent off
    const snapshot = await liveAgentsOfDialer(body.dialerId);
    const agentPhones = new Set(snapshot.agents.map((a) => (a.phoneExt ?? '').toLowerCase()).filter(Boolean));
    let phoneLogin = '';
    let phone: Awaited<ReturnType<typeof client.fetchPhoneAccess>> = null;
    for (const candidate of free) {
      const access = await client.fetchPhoneAccess(candidate);
      if (access && agentPhones.has(String(access.extension).toLowerCase())) continue;
      if (agentPhones.has(candidate.toLowerCase())) continue;
      // the first free phone, or better one on the agent's own telephony server
      const sameServer = !!access && String(access.server_ip) === row.serverIp;
      if (!phoneLogin || sameServer) {
        phoneLogin = candidate;
        phone = access;
      }
      if (sameServer) break;
    }
    if (!phoneLogin) {
      throw new ConflictError(
        `The listen phone(s) of ${dialerRow.name} are being used by agents right now. A super admin has to choose phones that no agent logs in on.`,
      );
    }
    const ws = phone ? String(phone.external_web_socket_url || phone.web_socket_url || '') : '';
    const secret = phone ? String(phone.conf_secret || phone.pass || '') : '';
    if (!phone || !/^wss:\/\//i.test(ws) || !secret) {
      throw new ConflictError(`Listen phone "${phoneLogin}" of ${dialerRow.name} cannot be used from a browser. Ask a super admin to check it.`);
    }

    const lease: Lease = {
      id: randomUUID(),
      userId: req.auth.userId,
      dialerId: body.dialerId,
      phoneLogin,
      sessionId: row.confExten,
      serverIp: row.serverIp,
      until: Date.now() + LEASE_MS,
      rung: false,
    };
    leases.set(lease.id, lease);
    await audit(req, {
      action: 'live.listen',
      entityType: 'vici_agent',
      entityId: row.agentId ?? undefined,
      after: {
        dialer: row.dialerName,
        agent: row.user,
        agentName: row.name,
        listenPhone: phoneLogin,
        customerLead: row.leadId,
        transferredBy: row.transferredBy?.user ?? null,
      },
      companyId,
    });
    // the phone's sign-in must never be kept by a proxy or the browser cache
    void reply.header('cache-control', 'no-store');
    return {
      leaseId: lease.id,
      agent: row.name ?? row.user,
      sip: {
        ws,
        uri: `sip:${String(phone.extension)}@${String(phone.server_ip)}`,
        user: String(phone.extension),
        password: secret,
      },
    };
  });

  // step 2: the page is signed in — have the dialer put that phone on the call
  app.post('/listen/ring', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    const { leaseId } = z.object({ leaseId: z.string().uuid() }).parse(req.body);
    freeExpiredLeases();
    const lease = leases.get(leaseId);
    if (!lease || lease.userId !== req.auth.userId) throw new NotFoundError('Listening has ended — start again.');
    if (lease.rung) throw new ConflictError('Already connecting.');
    lease.rung = true;
    lease.until = Date.now() + LEASE_MS;
    const dialerRow = await dialerOrFail(lease.dialerId);
    try {
      await new ViciApiClient(toConnection(dialerRow)).blindMonitor({
        phoneLogin: lease.phoneLogin,
        sessionId: lease.sessionId,
        serverIp: lease.serverIp,
      });
    } catch (err) {
      leases.delete(leaseId);
      const message = err instanceof ViciApiError ? err.message : 'The dialer did not answer';
      req.log.warn({ dialer: dialerRow.name, message: message.slice(0, 200) }, 'live listen refused');
      throw new ValidationError(listenFailure(message, lease.phoneLogin));
    }
    return { ok: true };
  });

  // how a listen went in the listener's browser, kept so a failure can be explained
  app.post('/listen/report', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    const body = z
      .object({ stage: z.string().max(30), message: z.string().max(400).nullish(), info: z.record(z.string().max(60), z.string().max(700)).default({}) })
      .parse(req.body);
    if (Object.keys(body.info).length > 30) throw new ValidationError('Too much detail');
    opsLog(body.stage === 'failed' ? 'warn' : 'info', 'listen report', { user: req.auth.name, stage: body.stage, message: body.message ?? null, ...body.info });
    return { ok: true };
  });

  // while listening the page says so every few seconds; silence gives the phone back
  app.post('/listen/keep', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    const { leaseId } = z.object({ leaseId: z.string().uuid() }).parse(req.body);
    const lease = leases.get(leaseId);
    if (!lease || lease.userId !== req.auth.userId || lease.until < Date.now()) return { ok: false };
    lease.until = Date.now() + LEASE_MS;
    return { ok: true };
  });

  app.post('/listen/stop', { preHandler: [requirePermission('live.listen')] }, async (req) => {
    const { leaseId } = z.object({ leaseId: z.string().uuid() }).parse(req.body);
    const lease = leases.get(leaseId);
    if (lease && lease.userId === req.auth.userId) leases.delete(leaseId);
    return { ok: true };
  });
}
