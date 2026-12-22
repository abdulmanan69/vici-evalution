import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, count, desc, eq, gte, inArray, lte, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  calls,
  companyMemberships,
  dialerServers,
  rcmEntries,
  rcmTeamLeadAgents,
  recordings,
  roles,
  users,
  viciAgents,
} from '../db/schema.js';
import { hasPermission } from '../auth/permissions.js';
import { requiredCompanyScope } from '../auth/plugin.js';
import { acrossCompanies, allCompaniesFlag, type CompanyAccess } from '../auth/across.js';
import { audit } from '../lib/audit.js';
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../lib/errors.js';
import { filterTimezone } from '../services/evaluationFilters.js';
import { localToUtc, utcToLocalString } from '../vicidial/timezone.js';
import { csvEscape } from './reports.js';

/**
 * Random call monitoring (RCM). A team lead asks for a random real call of
 * one of their agents, listens to it and fills one row of the monitoring
 * sheet: what the agent dispositioned, what it should have been, comments,
 * whether the coaching session happened, and their feedback.
 *
 * rcm.review = fill the sheet (own rows only). rcm.manage = choose each team
 * lead's agents and read every row of the company.
 */

/** A real conversation: shorter calls are no-answers, machines and hang-ups. */
export const RCM_MIN_LENGTHS = [30, 60, 120, 300] as const;
const DEFAULT_MIN_LENGTH = 60;
const MAX_WINDOW_DAYS = 31;
const EXPORT_LIMIT = 50_000;

const canReview = (req: FastifyRequest) => hasPermission(req.auth.permissions, 'rcm.review');
const canManage = (req: FastifyRequest) => hasPermission(req.auth.permissions, 'rcm.manage');

async function requireRcm(req: FastifyRequest): Promise<void> {
  if (!req.auth) throw new UnauthorizedError();
  if (!canReview(req) && !canManage(req)) throw new ForbiddenError('Missing permission: rcm.review');
}
async function requireReview(req: FastifyRequest): Promise<void> {
  if (!req.auth) throw new UnauthorizedError();
  if (!canReview(req)) throw new ForbiddenError('Missing permission: rcm.review');
}
async function requireManage(req: FastifyRequest): Promise<void> {
  if (!req.auth) throw new UnauthorizedError();
  if (!canManage(req)) throw new ForbiddenError('Missing permission: rcm.manage');
}

/** An agent belongs to the company they work for, whichever dialer they log in to. */
const agentOfCompany = (companyId: string): SQL =>
  sql`coalesce(${viciAgents.homeCompanyId}, ${viciAgents.companyId}) = ${companyId}`;

interface ScopeAgent {
  id: string;
  viciUser: string;
  fullName: string | null;
  dialerServerId: string;
  dialerName: string;
}

/** The company's agents a team lead covers: the ones picked for them, or all. */
export async function teamLeadAgents(companyId: string, userId: string): Promise<{ wholeCompany: boolean; agents: ScopeAgent[] }> {
  const picked = (
    await db
      .select({ id: rcmTeamLeadAgents.viciAgentId })
      .from(rcmTeamLeadAgents)
      .where(and(eq(rcmTeamLeadAgents.companyId, companyId), eq(rcmTeamLeadAgents.teamLeadUserId, userId)))
  ).map((r) => r.id);
  const agents = await db
    .select({
      id: viciAgents.id,
      viciUser: viciAgents.viciUser,
      fullName: viciAgents.fullName,
      dialerServerId: viciAgents.dialerServerId,
      dialerName: dialerServers.name,
    })
    .from(viciAgents)
    .innerJoin(dialerServers, eq(viciAgents.dialerServerId, dialerServers.id))
    .where(
      and(
        agentOfCompany(companyId),
        picked.length > 0 ? inArray(viciAgents.id, picked) : eq(viciAgents.active, true),
      ),
    )
    .orderBy(sql`coalesce(${viciAgents.fullName}, ${viciAgents.viciUser})`);
  return { wholeCompany: picked.length === 0, agents };
}

/** Dispositions agents actually use on talked calls — the "actual disposition" choices. */
const dispoCache = new Map<string, { at: number; codes: string[] }>();
async function companyDispositions(companyId: string, dialerIds: string[]): Promise<string[]> {
  const hit = dispoCache.get(companyId);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.codes;
  if (dialerIds.length === 0) return [];
  const rows = await db
    .select({ code: sql<string>`upper(${calls.status})`, n: count() })
    .from(calls)
    .where(
      and(
        inArray(calls.dialerServerId, dialerIds),
        gte(calls.callDate, new Date(Date.now() - 3 * 86_400_000)),
        gte(calls.lengthSec, 20),
        sql`${calls.viciAgentId} is not null`,
        sql`coalesce(${calls.status}, '') <> ''`,
      ),
    )
    .groupBy(sql`upper(${calls.status})`)
    .orderBy(sql`upper(${calls.status})`);
  const codes = rows.filter((r) => !/^(INCALL|QUEUE|DISPO)$/.test(r.code)).map((r) => r.code);
  if (codes.length > 0) dispoCache.set(companyId, { at: Date.now(), codes });
  return codes;
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const text = z.string().trim().max(4000);

const nextSchema = z.object({
  companyId: z.string().uuid().optional(),
  agentId: z.string().uuid().optional(),
  dateFrom: day,
  dateTo: day,
  minLengthSec: z.coerce.number().int().min(10).max(3600).default(DEFAULT_MIN_LENGTH),
  /** calls already offered and skipped in this sitting */
  skipCallIds: z.array(z.string().uuid()).max(200).default([]),
});

const entryFields = z.object({
  actualDisposition: z.string().trim().max(20).nullish(),
  comments: text.nullish(),
  sessionDone: z.boolean().default(false),
  tlFeedback: text.nullish(),
});
const createSchema = entryFields.extend({ companyId: z.string().uuid().optional(), callId: z.string().uuid() });
const updateSchema = entryFields.partial();

const listSchema = z.object({
  companyId: z.string().uuid().optional(),
  /** a person in several companies: every one of them together */
  allCompanies: allCompaniesFlag,
  dateFrom: day.optional(),
  dateTo: day.optional(),
  teamLeadId: z.string().uuid().optional(),
  agentId: z.string().uuid().optional(),
  session: z.enum(['done', 'pending']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const blank = (v: string | null | undefined): string | null => (v == null || v.trim() === '' ? null : v.trim());

async function entryWhere(
  req: FastifyRequest,
  q: z.infer<typeof listSchema>,
  companyId: string,
  /** "all my companies": each one by the role held there */
  across?: CompanyAccess[] | null,
): Promise<SQL[]> {
  const tz = await filterTimezone(companyId);
  const where: SQL[] = [];
  if (across) {
    where.push(
      or(
        ...across.map((c) =>
          hasPermission(c.auth.permissions, 'rcm.manage')
            ? q.teamLeadId
              ? and(eq(rcmEntries.companyId, c.companyId), eq(rcmEntries.teamLeadUserId, q.teamLeadId))!
              : eq(rcmEntries.companyId, c.companyId)
            : and(eq(rcmEntries.companyId, c.companyId), eq(rcmEntries.teamLeadUserId, req.auth.userId))!,
        ),
      )!,
    );
  } else {
    where.push(eq(rcmEntries.companyId, companyId));
    // a team lead reads their own sheet; managers read everyone's
    if (!canManage(req)) where.push(eq(rcmEntries.teamLeadUserId, req.auth.userId));
    else if (q.teamLeadId) where.push(eq(rcmEntries.teamLeadUserId, q.teamLeadId));
  }
  if (q.agentId) where.push(eq(rcmEntries.viciAgentId, q.agentId));
  if (q.session) where.push(eq(rcmEntries.sessionDone, q.session === 'done'));
  if (q.dateFrom) where.push(gte(rcmEntries.createdAt, localToUtc(`${q.dateFrom} 00:00:00`, tz)));
  if (q.dateTo) where.push(lte(rcmEntries.createdAt, localToUtc(`${q.dateTo} 23:59:59`, tz)));
  return where;
}

async function recordingsOf(callIds: string[]): Promise<Map<string, Array<{ id: string; lengthSec: number | null }>>> {
  const out = new Map<string, Array<{ id: string; lengthSec: number | null }>>();
  if (callIds.length === 0) return out;
  const rows = await db
    .select({ id: recordings.id, callId: recordings.callId, lengthSec: recordings.lengthSec })
    .from(recordings)
    .where(and(inArray(recordings.callId, callIds), eq(recordings.status, 'available')))
    .orderBy(recordings.startTime);
  for (const r of rows) {
    const list = out.get(r.callId!);
    if (list) list.push({ id: r.id, lengthSec: r.lengthSec });
    else out.set(r.callId!, [{ id: r.id, lengthSec: r.lengthSec }]);
  }
  return out;
}

export async function rcmRoutes(app: FastifyInstance): Promise<void> {
  /** What the page needs to start: my agents and the disposition choices. */
  app.get('/options', { preHandler: [requireRcm] }, async (req) => {
    const { companyId: asked } = z.object({ companyId: z.string().uuid().optional() }).parse(req.query);
    const companyId = requiredCompanyScope(req, asked);
    // a manager's lists (filters, the agent picker) cover the whole company
    const scope = canManage(req)
      ? { wholeCompany: true, agents: (await teamLeadAgents(companyId, '00000000-0000-0000-0000-000000000000')).agents }
      : await teamLeadAgents(companyId, req.auth.userId);
    const mine = canReview(req) ? await teamLeadAgents(companyId, req.auth.userId) : null;
    const dialerIds = [...new Set(scope.agents.map((a) => a.dialerServerId))];
    return {
      canReview: canReview(req),
      canManage: canManage(req),
      wholeCompany: mine?.wholeCompany ?? true,
      myAgents: (mine?.agents ?? []).map(({ dialerServerId, ...a }) => a),
      agents: scope.agents.map(({ dialerServerId, ...a }) => a),
      dispositions: await companyDispositions(companyId, dialerIds),
      minLengths: RCM_MIN_LENGTHS,
      defaultMinLength: DEFAULT_MIN_LENGTH,
    };
  });

  /**
   * A random real call to monitor: one of my agents' outbound calls in the
   * chosen days, long enough to be a conversation, with a playable recording,
   * and not on anyone's sheet yet. The agent is drawn first, so a busy agent
   * is not monitored more often than a quiet one.
   */
  app.post('/next', { preHandler: [requireReview] }, async (req) => {
    const body = nextSchema.parse(req.body);
    const companyId = requiredCompanyScope(req, body.companyId);
    const tz = await filterTimezone(companyId);
    const from = localToUtc(`${body.dateFrom} 00:00:00`, tz);
    const to = localToUtc(`${body.dateTo} 23:59:59`, tz);
    if (to < from) throw new ValidationError('The end date is before the start date');
    if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * 86_400_000) {
      throw new ValidationError(`Pick at most ${MAX_WINDOW_DAYS} days`);
    }
    const { agents } = await teamLeadAgents(companyId, req.auth.userId);
    const pool = body.agentId ? agents.filter((a) => a.id === body.agentId) : agents;
    if (body.agentId && pool.length === 0) throw new ForbiddenError('That agent is not one of yours');
    if (pool.length === 0) return { call: null, reason: 'no_agents' as const };

    const candidates = await db
      .select({ id: calls.id, agentId: calls.viciAgentId })
      .from(calls)
      .where(
        and(
          inArray(calls.dialerServerId, [...new Set(pool.map((a) => a.dialerServerId))]),
          gte(calls.callDate, from),
          lte(calls.callDate, to),
          eq(calls.source, 'vicidial_log'),
          eq(calls.isMock, false),
          gte(calls.lengthSec, body.minLengthSec),
          inArray(calls.viciAgentId, pool.map((a) => a.id)),
          sql`exists (select 1 from ${recordings} where ${recordings.callId} = ${calls.id} and ${recordings.status} = 'available')`,
          sql`not exists (select 1 from ${rcmEntries} where ${rcmEntries.callId} = ${calls.id})`,
        ),
      )
      .limit(20_000);
    const skip = new Set(body.skipCallIds);
    const byAgent = new Map<string, string[]>();
    for (const c of candidates) {
      if (skip.has(c.id) || !c.agentId) continue;
      const list = byAgent.get(c.agentId);
      if (list) list.push(c.id);
      else byAgent.set(c.agentId, [c.id]);
    }
    if (byAgent.size === 0) return { call: null, reason: 'no_calls' as const };
    const pick = <T>(list: T[]): T => list[Math.floor(Math.random() * list.length)]!;
    const callId = pick(byAgent.get(pick([...byAgent.keys()]))!);

    const [call] = await db.select().from(calls).where(eq(calls.id, callId));
    const agent = pool.find((a) => a.id === call!.viciAgentId)!;
    return {
      call: {
        id: call!.id,
        callDate: call!.callDate,
        lengthSec: call!.lengthSec,
        phoneNumber: call!.phoneNumber,
        disposition: call!.status,
        agentId: agent.id,
        agentUser: agent.viciUser,
        agentName: agent.fullName,
        dialerName: agent.dialerName,
        recordings: (await recordingsOf([callId])).get(callId) ?? [],
      },
      /** how many more calls match, this one included */
      remaining: [...byAgent.values()].reduce((n, l) => n + l.length, 0),
    };
  });

  app.post('/entries', { preHandler: [requireReview] }, async (req, reply) => {
    const body = createSchema.parse(req.body);
    const companyId = requiredCompanyScope(req, body.companyId);
    const [call] = await db.select().from(calls).where(eq(calls.id, body.callId));
    if (!call || !call.viciAgentId) throw new NotFoundError('Call not found');
    const { agents } = await teamLeadAgents(companyId, req.auth.userId);
    const agent = agents.find((a) => a.id === call.viciAgentId);
    if (!agent) throw new ForbiddenError('That agent is not one of yours');
    const [taken] = await db.select({ id: rcmEntries.id }).from(rcmEntries).where(eq(rcmEntries.callId, call.id));
    if (taken) throw new ConflictError('This call is already on a monitoring sheet — pick another one');
    let row: typeof rcmEntries.$inferSelect;
    try {
      [row] = await db
        .insert(rcmEntries)
        .values({
          companyId,
          callId: call.id,
          teamLeadUserId: req.auth.userId,
          teamLeadName: req.auth.name,
          viciAgentId: agent.id,
          agentUser: agent.viciUser,
          agentName: agent.fullName,
          phoneNumber: call.phoneNumber,
          callDate: call.callDate,
          lengthSec: call.lengthSec,
          agentDisposition: call.status,
          actualDisposition: blank(body.actualDisposition)?.toUpperCase() ?? null,
          comments: blank(body.comments),
          sessionDone: body.sessionDone,
          tlFeedback: blank(body.tlFeedback),
        })
        .returning();
    } catch (err) {
      // two team leads saving the same call at once
      if ((err as { code?: string }).code === '23505') {
        throw new ConflictError('This call is already on a monitoring sheet — pick another one');
      }
      throw err;
    }
    await audit(req, { action: 'rcm.create', entityType: 'rcm_entry', entityId: row.id, companyId, after: row });
    return reply.status(201).send({ entry: row });
  });

  app.patch('/entries/:id', { preHandler: [requireRcm] }, async (req) => {
    const { id } = req.params as { id: string };
    const body = updateSchema.parse(req.body);
    const [before] = await db.select().from(rcmEntries).where(eq(rcmEntries.id, id));
    if (!before) throw new NotFoundError('Entry not found');
    requiredCompanyScope(req, before.companyId);
    if (!canManage(req) && before.teamLeadUserId !== req.auth.userId) throw new ForbiddenError('This is not your entry');
    const set: Partial<typeof rcmEntries.$inferInsert> = { updatedAt: new Date() };
    if (body.actualDisposition !== undefined) set.actualDisposition = blank(body.actualDisposition)?.toUpperCase() ?? null;
    if (body.comments !== undefined) set.comments = blank(body.comments);
    if (body.sessionDone !== undefined) set.sessionDone = body.sessionDone;
    if (body.tlFeedback !== undefined) set.tlFeedback = blank(body.tlFeedback);
    const [row] = await db.update(rcmEntries).set(set).where(eq(rcmEntries.id, id)).returning();
    await audit(req, { action: 'rcm.update', entityType: 'rcm_entry', entityId: id, companyId: before.companyId, before, after: row });
    return { entry: row };
  });

  app.delete('/entries/:id', { preHandler: [requireRcm] }, async (req) => {
    const { id } = req.params as { id: string };
    const [before] = await db.select().from(rcmEntries).where(eq(rcmEntries.id, id));
    if (!before) throw new NotFoundError('Entry not found');
    requiredCompanyScope(req, before.companyId);
    if (!canManage(req) && before.teamLeadUserId !== req.auth.userId) throw new ForbiddenError('This is not your entry');
    await db.delete(rcmEntries).where(eq(rcmEntries.id, id));
    await audit(req, { action: 'rcm.delete', entityType: 'rcm_entry', entityId: id, companyId: before.companyId, before });
    return { ok: true };
  });

  app.get('/entries', { preHandler: [requireRcm] }, async (req) => {
    const q = listSchema.parse(req.query);
    const across = await acrossCompanies(req, q.allCompanies, ['rcm.review', 'rcm.manage']);
    const companyId = requiredCompanyScope(req, across ? undefined : q.companyId);
    const where = and(...(await entryWhere(req, q, companyId, across)));
    const companyNames = new Map((across ?? []).map((c) => [c.companyId, c.companyName]));
    const [total] = await db.select({ n: count() }).from(rcmEntries).where(where);
    const [pending] = await db
      .select({ n: count() })
      .from(rcmEntries)
      .where(and(where, eq(rcmEntries.sessionDone, false)));
    const rows = await db
      .select()
      .from(rcmEntries)
      .where(where)
      .orderBy(desc(rcmEntries.createdAt))
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize);
    const recs = await recordingsOf(rows.map((r) => r.callId).filter((x): x is string => !!x));
    return {
      data: rows.map((r) => ({
        ...r,
        companyName: companyNames.get(r.companyId) ?? null,
        recordings: (r.callId && recs.get(r.callId)) || [],
      })),
      meta: { page: q.page, pageSize: q.pageSize, total: total.n, totalPages: Math.max(1, Math.ceil(total.n / q.pageSize)) },
      sessionsPending: pending.n,
    };
  });

  /** The sheet as the team leads kept it in Excel, column for column. */
  app.get('/entries.csv', { preHandler: [requireRcm] }, async (req, reply) => {
    const q = listSchema.parse(req.query);
    const companyId = requiredCompanyScope(req, q.companyId);
    const tz = await filterTimezone(companyId);
    const rows = await db
      .select()
      .from(rcmEntries)
      .where(and(...(await entryWhere(req, q, companyId))))
      .orderBy(rcmEntries.createdAt)
      .limit(EXPORT_LIMIT);
    const manage = canManage(req);
    const header = [
      'Date', 'Cli', 'Dispo by Agent', 'Actual Disposition', 'Agent Name', 'Comments', 'Session Done', "TL's feedback",
      // extra columns go last so the sheet keeps its shape
      ...(manage ? ['Team lead'] : []), 'Agent ID', 'Call time', 'Call length (sec)',
    ];
    const lines = [header.map(csvEscape).join(',')];
    for (const r of rows) {
      lines.push(
        [
          utcToLocalString(r.createdAt, tz).slice(0, 10), r.phoneNumber, r.agentDisposition, r.actualDisposition,
          r.agentName ?? r.agentUser, r.comments, r.sessionDone ? 'Yes' : 'No', r.tlFeedback,
          ...(manage ? [r.teamLeadName] : []), r.agentUser, utcToLocalString(r.callDate, tz).slice(0, 16), r.lengthSec,
        ]
          .map(csvEscape)
          .join(','),
      );
    }
    await audit(req, { action: 'rcm.export', companyId, after: { rows: rows.length, filters: q } });
    const range = [q.dateFrom, q.dateTo].filter(Boolean).join('_to_') || 'all';
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="call-monitoring_${range}.csv"`);
    // the byte-order mark makes Excel read the file as UTF-8
    return reply.send(`﻿${lines.join('\r\n')}\r\n`);
  });

  /** Everyone who fills the sheet in this company, with the agents they cover. */
  app.get('/team-leads', { preHandler: [requireManage] }, async (req) => {
    const { companyId: asked } = z.object({ companyId: z.string().uuid().optional() }).parse(req.query);
    const companyId = requiredCompanyScope(req, asked);
    const reviews = sql`${roles.permissions} ? 'rcm.review'`;
    const own = await db
      .select({ id: users.id, name: users.name, email: users.email, roleName: roles.name })
      .from(users)
      .innerJoin(roles, eq(users.roleId, roles.id))
      .where(and(eq(users.companyId, companyId), eq(users.status, 'active'), reviews));
    const guests = await db
      .select({ id: users.id, name: users.name, email: users.email, roleName: roles.name })
      .from(companyMemberships)
      .innerJoin(users, eq(companyMemberships.userId, users.id))
      .innerJoin(roles, eq(companyMemberships.roleId, roles.id))
      .where(and(eq(companyMemberships.companyId, companyId), eq(users.status, 'active'), reviews));
    const people = [...new Map([...own, ...guests].map((p) => [p.id, p])).values()].sort((a, b) => a.name.localeCompare(b.name));
    const picked = await db
      .select({ userId: rcmTeamLeadAgents.teamLeadUserId, agentId: rcmTeamLeadAgents.viciAgentId })
      .from(rcmTeamLeadAgents)
      .where(eq(rcmTeamLeadAgents.companyId, companyId));
    const done = await db
      .select({ userId: rcmEntries.teamLeadUserId, n: count(), pending: sql<number>`count(*) filter (where not ${rcmEntries.sessionDone})::int` })
      .from(rcmEntries)
      .where(and(eq(rcmEntries.companyId, companyId), gte(rcmEntries.createdAt, new Date(Date.now() - 7 * 86_400_000))))
      .groupBy(rcmEntries.teamLeadUserId);
    return {
      teamLeads: people.map((p) => ({
        ...p,
        agentIds: picked.filter((x) => x.userId === p.id).map((x) => x.agentId),
        last7Days: done.find((d) => d.userId === p.id)?.n ?? 0,
        sessionsPending: done.find((d) => d.userId === p.id)?.pending ?? 0,
      })),
    };
  });

  /** Set the agents a team lead covers. An empty list = the whole company. */
  app.put('/team-leads/:userId/agents', { preHandler: [requireManage] }, async (req) => {
    const { userId } = req.params as { userId: string };
    const body = z
      .object({ companyId: z.string().uuid().optional(), agentIds: z.array(z.string().uuid()).max(2000) })
      .parse(req.body);
    const companyId = requiredCompanyScope(req, body.companyId);
    const agentIds = [...new Set(body.agentIds)];
    if (agentIds.length > 0) {
      const ok = await db
        .select({ id: viciAgents.id })
        .from(viciAgents)
        .where(and(inArray(viciAgents.id, agentIds), agentOfCompany(companyId)));
      if (ok.length !== agentIds.length) throw new ValidationError('Some of those agents are not in this company');
    }
    const [person] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId));
    if (!person) throw new NotFoundError('User not found');
    const before = await db
      .select({ id: rcmTeamLeadAgents.viciAgentId })
      .from(rcmTeamLeadAgents)
      .where(and(eq(rcmTeamLeadAgents.companyId, companyId), eq(rcmTeamLeadAgents.teamLeadUserId, userId)));
    await db.transaction(async (tx) => {
      await tx
        .delete(rcmTeamLeadAgents)
        .where(and(eq(rcmTeamLeadAgents.companyId, companyId), eq(rcmTeamLeadAgents.teamLeadUserId, userId)));
      if (agentIds.length > 0) {
        await tx
          .insert(rcmTeamLeadAgents)
          .values(agentIds.map((viciAgentId) => ({ companyId, teamLeadUserId: userId, viciAgentId, createdBy: req.auth.userId })));
      }
    });
    await audit(req, {
      action: 'rcm.set_agents',
      entityType: 'user',
      entityId: userId,
      companyId,
      before: { agents: before.length },
      after: { agents: agentIds.length, wholeCompany: agentIds.length === 0 },
    });
    return { agentIds };
  });
}
