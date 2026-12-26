import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, asc, count, desc, eq, gte, lte, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import { dialerServers, evaluations, qaFormVersions, qaForms, qaTicketEvents, qaTickets, transfers, viciAgents } from '../db/schema.js';
import { requirePermission } from '../auth/plugin.js';
import { evaluatedAgentId, evaluationAliases, evaluationMethod } from '../services/evaluationFilters.js';
import { agentHasTeamLead, evaluationReport } from '../services/tickets.js';
import { audit } from '../lib/audit.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../lib/errors.js';
import { offsetOf, pageMeta, paginationSchema } from '../lib/pagination.js';
import { localToUtc } from '../vicidial/timezone.js';

/**
 * The agent portal: a dialer agent reads their own QA report. Everything
 * here is limited to the evaluations ABOUT the signed-in agent, finished
 * ones only, and never says who the reviewer was.
 */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

interface Me {
  agentId: string;
  viciUser: string;
  fullName: string | null;
  canRaiseTickets: boolean;
  timezone: string;
}

async function me(req: FastifyRequest): Promise<Me> {
  const agentId = req.auth.viciAgentId;
  // staff (and super admins) have no report of their own
  if (!agentId) throw new ForbiddenError('This page is for dialer agents');
  const [row] = await db
    .select({ agent: viciAgents, timezone: dialerServers.timezone })
    .from(viciAgents)
    .innerJoin(dialerServers, eq(viciAgents.dialerServerId, dialerServers.id))
    .where(eq(viciAgents.id, agentId));
  if (!row) throw new ForbiddenError('This page is for dialer agents');
  return {
    agentId,
    viciUser: row.agent.viciUser,
    fullName: row.agent.fullName,
    canRaiseTickets: row.agent.canRaiseTickets,
    timezone: row.timezone,
  };
}

/** What a ticket step looks like to the agent: roles, never names. */
const WHO: Record<string, string> = { agent: 'You', team_lead: 'Team lead', manager: 'QA team', reviewer: 'QA team' };

async function ticketForAgent(ticketId: string) {
  const [t] = await db.select().from(qaTickets).where(eq(qaTickets.id, ticketId));
  if (!t) return null;
  const events = await db
    .select()
    .from(qaTicketEvents)
    .where(eq(qaTicketEvents.ticketId, ticketId))
    .orderBy(asc(qaTicketEvents.createdAt));
  return {
    id: t.id,
    evaluationId: t.evaluationId,
    status: t.status,
    outcome: t.outcome,
    reason: t.reason,
    percentBefore: t.percentBefore === null ? null : Number(t.percentBefore),
    percentAfter: t.percentAfter === null ? null : Number(t.percentAfter),
    createdAt: t.createdAt,
    closedAt: t.closedAt,
    events: events.map((e) => ({ id: e.id, who: WHO[e.actorRole] ?? 'QA team', action: e.action, note: e.note, createdAt: e.createdAt })),
  };
}

export async function portalRoutes(app: FastifyInstance): Promise<void> {
  const guard = { preHandler: [requirePermission('agent.portal')] };
  const a = evaluationAliases();

  /** finished evaluations about this agent, in a dialer-day range */
  const mine = (m: Me, q: { dateFrom?: string; dateTo?: string }): SQL[] => {
    const where: SQL[] = [eq(evaluations.status, 'completed'), sql`${evaluatedAgentId(a)} = ${m.agentId}`];
    if (q.dateFrom) where.push(gte(evaluations.completedAt, localToUtc(`${q.dateFrom} 00:00:00`, m.timezone)));
    if (q.dateTo) where.push(lte(evaluations.completedAt, localToUtc(`${q.dateTo} 23:59:59`, m.timezone)));
    return where;
  };
  const base = () =>
    db
      .select({ n: count() })
      .from(evaluations)
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
      .leftJoin(a.fc, eq(transfers.fronterCallId, a.fc.id))
      .leftJoin(a.cc, eq(transfers.closerCallId, a.cc.id));

  app.get('/summary', guard, async (req) => {
    const m = await me(req);
    const q = z.object({ dateFrom: day.optional(), dateTo: day.optional() }).parse(req.query);
    const where = and(...mine(m, q));
    const [totals] = await db
      .select({
        n: sql<number>`count(*)::int`,
        avg: sql<string | null>`avg(${evaluations.percent})`,
        passed: sql<number>`count(*) filter (where ${evaluations.passed})::int`,
        autoFailed: sql<number>`count(*) filter (where ${evaluations.autoFailed})::int`,
        best: sql<string | null>`max(${evaluations.percent})`,
        lowest: sql<string | null>`min(${evaluations.percent})`,
      })
      .from(evaluations)
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
      .leftJoin(a.fc, eq(transfers.fronterCallId, a.fc.id))
      .leftJoin(a.cc, eq(transfers.closerCallId, a.cc.id))
      .where(where);
    const dayOf = sql`to_char(${evaluations.completedAt} at time zone ${m.timezone}, 'YYYY-MM-DD')`;
    const trend = await db
      .select({ day: sql<string>`${dayOf}`, n: sql<number>`count(*)::int`, avg: sql<string | null>`avg(${evaluations.percent})` })
      .from(evaluations)
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
      .leftJoin(a.fc, eq(transfers.fronterCallId, a.fc.id))
      .leftJoin(a.cc, eq(transfers.closerCallId, a.cc.id))
      .where(where)
      // the day carries a bound time zone, so it is grouped by position
      .groupBy(sql`1`)
      .orderBy(sql`1`);
    return {
      agent: { viciUser: m.viciUser, fullName: m.fullName },
      canRaiseTickets: m.canRaiseTickets,
      totals: {
        evaluations: totals.n,
        average: totals.avg === null ? null : Math.round(Number(totals.avg) * 10) / 10,
        passed: totals.passed,
        failed: totals.n - totals.passed,
        autoFailed: totals.autoFailed,
        best: totals.best === null ? null : Number(totals.best),
        lowest: totals.lowest === null ? null : Number(totals.lowest),
      },
      trend: trend.map((t) => ({ day: t.day, n: t.n, average: t.avg === null ? null : Math.round(Number(t.avg) * 10) / 10 })),
    };
  });

  app.get('/evaluations', guard, async (req) => {
    const m = await me(req);
    const q = paginationSchema
      .extend({
        dateFrom: day.optional(),
        dateTo: day.optional(),
        result: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['pass', 'fail']).optional()),
      })
      .parse(req.query);
    const where = mine(m, q);
    if (q.result) where.push(eq(evaluations.passed, q.result === 'pass'));
    const whereAll = and(...where);
    const [total] = await base().where(whereAll);
    const rows = await db
      .select({
        id: evaluations.id,
        completedAt: evaluations.completedAt,
        callTime: transfers.xferTime,
        phone: transfers.phoneNumber,
        formName: qaForms.name,
        formTarget: qaForms.target,
        method: sql<string | null>`${evaluationMethod()}`,
        closerAgentId: a.cc.viciAgentId,
        percent: evaluations.percent,
        passed: evaluations.passed,
        autoFailed: evaluations.autoFailed,
        ticketId: sql<string | null>`(select t.id from qa_tickets t where t.evaluation_id = ${evaluations.id}
                                       order by t.created_at desc limit 1)`,
        ticketStatus: sql<string | null>`(select t.status from qa_tickets t where t.evaluation_id = ${evaluations.id}
                                           order by t.created_at desc limit 1)`,
      })
      .from(evaluations)
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
      .leftJoin(a.fc, eq(transfers.fronterCallId, a.fc.id))
      .leftJoin(a.cc, eq(transfers.closerCallId, a.cc.id))
      .where(whereAll)
      .orderBy(desc(evaluations.completedAt))
      .limit(q.pageSize)
      .offset(offsetOf(q));
    return {
      evaluations: rows.map((r) => ({
        id: r.id,
        completedAt: r.completedAt,
        callTime: r.callTime,
        phone: r.phone,
        formName: r.formName,
        method: r.method,
        role: r.formTarget === 'fronter' || r.closerAgentId !== m.agentId ? 'fronter' : 'closer',
        percent: r.percent === null ? null : Number(r.percent),
        passed: r.passed,
        autoFailed: r.autoFailed,
        ticket: r.ticketId ? { id: r.ticketId, status: r.ticketStatus } : null,
      })),
      meta: pageMeta(q, total.n),
    };
  });

  /** One evaluation in full: questions, answers, points, comments. */
  app.get('/evaluations/:id', guard, async (req) => {
    const m = await me(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const report = await evaluationReport(id);
    // someone else's evaluation, or an unfinished one, does not exist here
    if (!report || report.agentId !== m.agentId || report.status !== 'completed') throw new NotFoundError('Evaluation not found');
    const { reviewerId: _reviewer, companyId: _company, agentId: _agent, ...shown } = report;
    const [last] = await db
      .select({ id: qaTickets.id })
      .from(qaTickets)
      .where(eq(qaTickets.evaluationId, id))
      .orderBy(desc(qaTickets.createdAt))
      .limit(1);
    const ticket = last ? await ticketForAgent(last.id) : null;
    return {
      evaluation: shown,
      ticket,
      // one ticket per evaluation, and only for agents allowed to raise them
      canRaiseTicket: m.canRaiseTickets && !ticket,
    };
  });

  app.post('/evaluations/:id/ticket', guard, async (req, reply) => {
    const m = await me(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ reason: z.string().trim().min(10, 'Say what you disagree with (at least 10 characters)').max(2000) }).parse(req.body);
    // not allowed = the feature does not exist for this agent
    if (!m.canRaiseTickets) throw new NotFoundError('Not found');
    const report = await evaluationReport(id);
    if (!report || report.agentId !== m.agentId || report.status !== 'completed') throw new NotFoundError('Evaluation not found');
    const [existing] = await db.select({ id: qaTickets.id }).from(qaTickets).where(eq(qaTickets.evaluationId, id)).limit(1);
    if (existing) throw new ConflictError('A ticket was already raised for this evaluation');
    const status = (await agentHasTeamLead(report.companyId, m.agentId)) ? 'team_lead' : 'manager';
    const ticket = await db.transaction(async (tx) => {
      const [t] = await tx
        .insert(qaTickets)
        .values({
          companyId: report.companyId,
          evaluationId: id,
          viciAgentId: m.agentId,
          raisedBy: req.auth.userId,
          status,
          reason: body.reason,
          percentBefore: report.percent === null ? null : String(report.percent),
        })
        .returning();
      await tx.insert(qaTicketEvents).values({
        ticketId: t.id,
        actorUserId: req.auth.userId,
        actorRole: 'agent',
        action: 'raised',
        note: body.reason,
      });
      return t;
    });
    await audit(req, {
      action: 'ticket.raise',
      entityType: 'qa_ticket',
      entityId: ticket.id,
      after: { evaluationId: id, status },
      companyId: report.companyId,
    });
    return reply.status(201).send({ ticket: await ticketForAgent(ticket.id) });
  });

  /** The agent's own tickets, newest first. */
  app.get('/tickets', guard, async (req) => {
    const m = await me(req);
    const rows = await db
      .select({
        id: qaTickets.id,
        evaluationId: qaTickets.evaluationId,
        status: qaTickets.status,
        outcome: qaTickets.outcome,
        reason: qaTickets.reason,
        percentBefore: qaTickets.percentBefore,
        percentAfter: qaTickets.percentAfter,
        createdAt: qaTickets.createdAt,
        closedAt: qaTickets.closedAt,
        formName: qaForms.name,
        phone: transfers.phoneNumber,
        callTime: transfers.xferTime,
      })
      .from(qaTickets)
      .innerJoin(evaluations, eq(qaTickets.evaluationId, evaluations.id))
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
      .where(eq(qaTickets.viciAgentId, m.agentId))
      .orderBy(desc(qaTickets.createdAt))
      .limit(200);
    return {
      tickets: rows.map((r) => ({
        ...r,
        percentBefore: r.percentBefore === null ? null : Number(r.percentBefore),
        percentAfter: r.percentAfter === null ? null : Number(r.percentAfter),
      })),
    };
  });
}
