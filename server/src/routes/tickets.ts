import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, count, desc, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import { evaluations, qaFormVersions, qaForms, qaTicketEvents, qaTickets, transfers, users, viciAgents } from '../db/schema.js';
import { companyScope } from '../auth/plugin.js';
import { hasPermission } from '../auth/permissions.js';
import { authContextForUser } from '../auth/session.js';
import { companyPeople, personInCompany } from '../lib/people.js';
import { audit } from '../lib/audit.js';
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../lib/errors.js';
import { offsetOf, pageMeta, paginationSchema } from '../lib/pagination.js';
import { evaluationReport, teamLeadCovers, type TicketActorRole } from '../services/tickets.js';

/**
 * Score tickets, staff side. Who sees what:
 *  - a QA manager (tickets.manage): every ticket of the company;
 *  - a team lead (tickets.handle): tickets of the agents they cover;
 *  - a QA reviewer (qa.evaluate): tickets sent to them to score again.
 */

type TicketRow = typeof qaTickets.$inferSelect;

interface Access {
  manage: boolean;
  handle: boolean;
  review: boolean;
}

function access(req: FastifyRequest): Access {
  const p = req.auth.permissions;
  return {
    manage: hasPermission(p, 'tickets.manage'),
    handle: hasPermission(p, 'tickets.handle'),
    review: hasPermission(p, 'qa.evaluate'),
  };
}

async function requireTickets(req: FastifyRequest): Promise<void> {
  if (!req.auth) throw new UnauthorizedError();
  // an agent's own tickets live in the portal
  if (req.auth.viciAgentId) throw new ForbiddenError('Missing permission: tickets.handle');
  const a = access(req);
  if (!a.manage && !a.handle && !a.review) throw new ForbiddenError('Missing permission: tickets.handle');
}

/** The tickets this person may see at all. */
function visible(req: FastifyRequest, scope: string | undefined): SQL[] {
  const a = access(req);
  const where: SQL[] = [];
  if (scope) where.push(eq(qaTickets.companyId, scope));
  if (a.manage) return where;
  const mine: SQL[] = [];
  if (a.handle) mine.push(teamLeadCovers(req.auth.userId));
  if (a.review) mine.push(eq(qaTickets.rescoreReviewerId, req.auth.userId));
  where.push(or(...mine)!);
  return where;
}

/** The tickets waiting for this person to act. */
function waitingForMe(req: FastifyRequest): SQL {
  const a = access(req);
  const parts: SQL[] = [];
  if (a.manage) parts.push(eq(qaTickets.status, 'manager'));
  if (a.handle) parts.push(and(eq(qaTickets.status, 'team_lead'), teamLeadCovers(req.auth.userId))!);
  if (a.review) parts.push(and(eq(qaTickets.status, 'rescore'), eq(qaTickets.rescoreReviewerId, req.auth.userId))!);
  return parts.length ? or(...parts)! : sql`false`;
}

/** What this person may do with the ticket as it stands. */
async function allowed(req: FastifyRequest, t: TicketRow) {
  const a = access(req);
  const open = t.status !== 'closed';
  let covers = false;
  if (a.handle && !a.manage && t.status === 'team_lead') {
    const [hit] = await db
      .select({ id: qaTickets.id })
      .from(qaTickets)
      .where(and(eq(qaTickets.id, t.id), teamLeadCovers(req.auth.userId)));
    covers = !!hit;
  }
  const asTeamLead = t.status === 'team_lead' && covers;
  const asManager = a.manage && (t.status === 'team_lead' || t.status === 'manager');
  const asReviewer = t.status === 'rescore' && (t.rescoreReviewerId === req.auth.userId || a.manage);
  return {
    resolve: asTeamLead || asManager,
    escalate: asTeamLead,
    sendRescore: asManager,
    // a manager can take a re-score back and settle it
    takeBack: a.manage && t.status === 'rescore',
    rescored: asReviewer,
    comment: open && (asTeamLead || asManager || asReviewer || a.manage),
    role: (asTeamLead ? 'team_lead' : a.manage ? 'manager' : 'reviewer') as TicketActorRole,
  };
}

const actionBody = z.object({
  action: z.enum(['resolve', 'escalate', 'send_rescore', 'take_back', 'rescored', 'comment']),
  note: z.string().trim().max(2000).optional(),
  /** send_rescore: the reviewer to score it again (default: the original reviewer) */
  reviewerId: z.string().uuid().optional(),
});

export async function ticketRoutes(app: FastifyInstance): Promise<void> {
  const guard = { preHandler: [requireTickets] };
  const reviewer = alias(users, 'ticket_reviewer');
  const rescorer = alias(users, 'ticket_rescorer');

  /** How many tickets wait for me — the number beside the menu entry. */
  app.get('/count', guard, async (req) => {
    const scope = companyScope(req);
    const [row] = await db
      .select({ n: count() })
      .from(qaTickets)
      .where(and(...visible(req, scope), waitingForMe(req)));
    return { waiting: row.n };
  });

  app.get('/', guard, async (req) => {
    const q = paginationSchema
      .extend({
        companyId: z.string().uuid().optional(),
        /** mine = waiting for me (default); open = every unfinished one I can see */
        view: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['mine', 'open', 'closed', 'all']).default('mine')),
      })
      .parse(req.query);
    const scope = companyScope(req, q.companyId);
    const where = visible(req, scope);
    if (q.view === 'mine') where.push(waitingForMe(req));
    else if (q.view === 'open') where.push(ne(qaTickets.status, 'closed'));
    else if (q.view === 'closed') where.push(eq(qaTickets.status, 'closed'));
    const whereAll = where.length ? and(...where) : undefined;
    const [total] = await db.select({ n: count() }).from(qaTickets).where(whereAll);
    const rows = await db
      .select({
        ticket: qaTickets,
        agentName: viciAgents.fullName,
        agentUser: viciAgents.viciUser,
        formName: qaForms.name,
        phone: transfers.phoneNumber,
        callTime: transfers.xferTime,
        percent: evaluations.percent,
        passed: evaluations.passed,
        reviewerName: reviewer.name,
        rescoreReviewerName: rescorer.name,
      })
      .from(qaTickets)
      .innerJoin(evaluations, eq(qaTickets.evaluationId, evaluations.id))
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .innerJoin(viciAgents, eq(qaTickets.viciAgentId, viciAgents.id))
      .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
      .leftJoin(reviewer, eq(evaluations.reviewerId, reviewer.id))
      .leftJoin(rescorer, eq(qaTickets.rescoreReviewerId, rescorer.id))
      .where(whereAll)
      .orderBy(sql`(${qaTickets.status} = 'closed')`, desc(qaTickets.updatedAt))
      .limit(q.pageSize)
      .offset(offsetOf(q));
    return {
      tickets: rows.map((r) => ({
        ...r.ticket,
        percentBefore: r.ticket.percentBefore === null ? null : Number(r.ticket.percentBefore),
        percentAfter: r.ticket.percentAfter === null ? null : Number(r.ticket.percentAfter),
        agentName: r.agentName ?? r.agentUser,
        agentUser: r.agentUser,
        formName: r.formName,
        phone: r.phone,
        callTime: r.callTime,
        percent: r.percent === null ? null : Number(r.percent),
        passed: r.passed,
        reviewerName: r.reviewerName,
        rescoreReviewerName: r.rescoreReviewerName,
      })),
      meta: pageMeta(q, total.n),
    };
  });

  /** One ticket the person may see, or 404. */
  async function load(req: FastifyRequest, id: string): Promise<TicketRow> {
    const [t] = await db
      .select()
      .from(qaTickets)
      .where(and(eq(qaTickets.id, id), ...visible(req, companyScope(req))));
    if (!t) throw new NotFoundError('Ticket not found');
    return t;
  }

  app.get('/:id', guard, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const t = await load(req, id);
    const actor = alias(users, 'ticket_actor');
    const events = await db
      .select({ event: qaTicketEvents, actorName: actor.name })
      .from(qaTicketEvents)
      .leftJoin(actor, eq(qaTicketEvents.actorUserId, actor.id))
      .where(eq(qaTicketEvents.ticketId, id))
      .orderBy(asc(qaTicketEvents.createdAt));
    const [agent] = await db
      .select({ fullName: viciAgents.fullName, viciUser: viciAgents.viciUser })
      .from(viciAgents)
      .where(eq(viciAgents.id, t.viciAgentId));
    const report = await evaluationReport(t.evaluationId);
    const can = await allowed(req, t);
    const names = new Map<string, string>();
    const ids = [report?.reviewerId, t.rescoreReviewerId].filter((v): v is string => !!v);
    if (ids.length) {
      for (const u of await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))) names.set(u.id, u.name);
    }
    // the reviewers a manager can send it to
    const reviewers = can.sendRescore
      ? (await companyPeople(t.companyId))
          .filter((p) => p.status === 'active' && hasPermission(p.permissions, 'qa.evaluate'))
          .map((p) => ({ id: p.id, name: p.name }))
      : [];
    return {
      ticket: {
        ...t,
        percentBefore: t.percentBefore === null ? null : Number(t.percentBefore),
        percentAfter: t.percentAfter === null ? null : Number(t.percentAfter),
        agentName: agent?.fullName ?? agent?.viciUser ?? '—',
        agentUser: agent?.viciUser ?? null,
        reviewerName: report ? (names.get(report.reviewerId) ?? null) : null,
        rescoreReviewerName: t.rescoreReviewerId ? (names.get(t.rescoreReviewerId) ?? null) : null,
      },
      events: events.map((e) => ({
        id: e.event.id,
        actorRole: e.event.actorRole,
        // the agent is named by their dialer name, staff by their own
        actorName: e.event.actorRole === 'agent' ? (agent?.fullName ?? agent?.viciUser ?? 'Agent') : (e.actorName ?? 'Removed user'),
        action: e.event.action,
        note: e.event.note,
        createdAt: e.event.createdAt,
      })),
      evaluation: report,
      can,
      reviewers,
      // the reviewer asked to score again opens the evaluation itself
      canOpenEvaluation: hasPermission(req.auth.permissions, 'qa.view'),
    };
  });

  app.post('/:id/action', guard, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = actionBody.parse(req.body);
    const t = await load(req, id);
    if (t.status === 'closed') throw new ConflictError('This ticket is already closed');
    const can = await allowed(req, t);
    const needNote = () => {
      if (!body.note || body.note.length < 3) throw new ValidationError('Write a short note for the agent');
    };
    const set: Partial<TicketRow> = { updatedAt: new Date() };
    let eventAction: string = body.action;
    switch (body.action) {
      case 'resolve':
        if (!can.resolve) throw new ForbiddenError('You cannot resolve this ticket at this step');
        needNote();
        Object.assign(set, {
          status: 'closed',
          outcome: can.role === 'team_lead' ? 'resolved_team_lead' : 'resolved_manager',
          closedAt: new Date(),
        });
        eventAction = 'resolved';
        break;
      case 'escalate':
        if (!can.escalate) throw new ForbiddenError('Only the team lead can pass this ticket to the QA manager');
        needNote();
        set.status = 'manager';
        eventAction = 'escalated';
        break;
      case 'send_rescore': {
        if (!can.sendRescore) throw new ForbiddenError('Only the QA manager can send a ticket for re-scoring');
        const [ev] = await db.select({ reviewerId: evaluations.reviewerId }).from(evaluations).where(eq(evaluations.id, t.evaluationId));
        const reviewerId = body.reviewerId ?? ev?.reviewerId;
        if (!reviewerId) throw new ValidationError('Choose a reviewer');
        const person = await personInCompany(reviewerId, t.companyId);
        const there = person && person.status === 'active' ? await authContextForUser(reviewerId, t.companyId) : null;
        if (!there || !hasPermission(there.permissions, 'qa.evaluate')) throw new ValidationError('That person cannot score calls in this company');
        Object.assign(set, { status: 'rescore', rescoreReviewerId: reviewerId });
        eventAction = 'sent_rescore';
        break;
      }
      case 'take_back':
        if (!can.takeBack) throw new ForbiddenError('Only the QA manager can take a re-score back');
        Object.assign(set, { status: 'manager', rescoreReviewerId: null });
        eventAction = 'comment';
        body.note = body.note || 'Taken back from re-scoring';
        break;
      case 'rescored': {
        if (!can.rescored) throw new ForbiddenError('This ticket was not sent to you for re-scoring');
        needNote();
        const [ev] = await db.select({ percent: evaluations.percent }).from(evaluations).where(eq(evaluations.id, t.evaluationId));
        Object.assign(set, { status: 'closed', outcome: 'rescored', closedAt: new Date(), percentAfter: ev?.percent ?? null });
        break;
      }
      case 'comment':
        if (!can.comment) throw new ForbiddenError('You cannot comment on this ticket');
        needNote();
        break;
    }
    await db.transaction(async (tx) => {
      // the step must still be the one the person saw
      const moved = await tx
        .update(qaTickets)
        .set(set)
        .where(and(eq(qaTickets.id, id), eq(qaTickets.status, t.status)))
        .returning({ id: qaTickets.id });
      if (moved.length === 0) throw new ConflictError('Someone else just updated this ticket — reload it');
      await tx.insert(qaTicketEvents).values({
        ticketId: id,
        actorUserId: req.auth.userId,
        actorRole: can.role,
        action: eventAction,
        note: body.note ?? null,
      });
    });
    await audit(req, {
      action: `ticket.${eventAction}`,
      entityType: 'qa_ticket',
      entityId: id,
      before: { status: t.status },
      after: { status: set.status ?? t.status, outcome: set.outcome ?? null },
      companyId: t.companyId,
    });
    return { ok: true };
  });
}
