import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, count, desc, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  calls,
  companies,
  evaluations,
  recordings,
  reviewTicketEvents,
  reviewTickets,
  transfers,
  users,
  viciAgents,
} from '../db/schema.js';
import { companyScope, isSuperAdmin } from '../auth/plugin.js';
import { allCompaniesFlag } from '../auth/across.js';
import { authContextForUser, companiesForUser, type AuthContext } from '../auth/session.js';
import { hasPermission } from '../auth/permissions.js';
import { audit } from '../lib/audit.js';
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../lib/errors.js';
import { offsetOf, pageMeta, paginationSchema } from '../lib/pagination.js';
import { evaluationReport } from '../services/tickets.js';
import { getQaSettings, type TicketMethod } from '../services/qaSettings.js';

/**
 * QA tickets: a reviewer flags a call to the agent's team lead while scoring.
 *
 *   open → in_progress → completed → closed
 *                 ↘ decision ↗        (the sale is cancelled or kept)
 *
 * Who does what:
 *  - anyone who scores calls (qa.evaluate) raises a ticket and closes or
 *    reopens their own once it is completed;
 *  - the team lead of the ticket's side (ticket duty 'fronter' / 'closer')
 *    starts it, completes it, or asks for a decision on the sale;
 *  - the decision desk (ticket duty 'decision') cancels or keeps the sale;
 *  - a QA manager (tickets.manage) sees every ticket and can stand in for a
 *    team lead.
 * Ticket duties sit on the person (users.ticket_desks), not on the role.
 *
 * A manager switches raising on per evaluation method (QA settings). A team
 * lead is not told which reviewer raised a ticket — to them it comes from
 * "QA team"; managers and the decision desk see the name.
 */

export const TICKET_LANES = ['fronter', 'closer'] as const;
export const TICKET_DESKS = ['fronter', 'closer', 'decision'] as const;
export const TICKET_CATEGORIES = [
  'misleading',
  'compliance',
  'behaviour',
  'wrong_disposition',
  'sale_issue',
  'coaching',
  'other',
] as const;

type Lane = (typeof TICKET_LANES)[number];
type TicketRow = typeof reviewTickets.$inferSelect;
const OPEN_STATUSES = ['open', 'in_progress', 'decision'];

interface Access {
  raise: boolean;
  manage: boolean;
  decide: boolean;
  lanes: Lane[];
}

function access(auth: AuthContext): Access {
  const p = auth.permissions;
  const desks = auth.ticketDesks ?? [];
  return {
    raise: hasPermission(p, 'qa.evaluate'),
    manage: hasPermission(p, 'tickets.manage'),
    decide: p.includes('*') || desks.includes('decision'),
    lanes: TICKET_LANES.filter((l) => desks.includes(l)),
  };
}

async function requireStaff(req: FastifyRequest): Promise<void> {
  if (!req.auth) throw new UnauthorizedError();
  if (req.auth.viciAgentId) throw new ForbiddenError('QA tickets are for QA staff');
  const a = access(req.auth);
  if (!a.raise && !a.manage && !a.decide && a.lanes.length === 0) throw new ForbiddenError('QA tickets are not part of your work');
}

/**
 * "All my companies": every company the person works in where QA tickets
 * are part of their work, each with their access there. Null = the ordinary
 * one-company view.
 */
async function myCompanies(req: FastifyRequest, asked: boolean | undefined): Promise<{ companyId: string; auth: AuthContext }[] | null> {
  const auth = req.auth;
  if (!asked || isSuperAdmin(auth) || !auth.homeCompanyId || !auth.companyId) return null;
  const out: { companyId: string; auth: AuthContext }[] = [];
  for (const c of await companiesForUser(auth.userId)) {
    const there = c.id === auth.companyId ? auth : await authContextForUser(auth.userId, c.id);
    if (!there) continue;
    const a = access(there);
    if (a.raise || a.manage || a.decide || a.lanes.length) out.push({ companyId: c.id, auth: there });
  }
  return out.length > 1 ? out : null;
}

/** Someone active in the ticket's company holds the team lead duty for its side. */
const laneStaffed = sql`exists (
  select 1 from users u
   where u.status = 'active' and u.vici_agent_id is null
     and u.ticket_desks ? ${reviewTickets.lane}
     and (u.company_id = ${reviewTickets.companyId}
       or exists (select 1 from company_memberships m
                   where m.user_id = u.id and m.company_id = ${reviewTickets.companyId})))`;

/** The tickets this person may see at all. */
function visible(auth: AuthContext, scope: string | undefined): SQL[] {
  const a = access(auth);
  const where: SQL[] = [];
  if (scope) where.push(eq(reviewTickets.companyId, scope));
  if (a.manage || a.decide) return where;
  const mine: SQL[] = [eq(reviewTickets.raisedBy, auth.userId)];
  if (a.lanes.length) mine.push(inArray(reviewTickets.lane, a.lanes));
  where.push(or(...mine)!);
  return where;
}

/** The tickets waiting for this person to act. */
function waitingForMe(auth: AuthContext): SQL {
  const a = access(auth);
  const me = auth.userId;
  const parts: SQL[] = [
    // my own ticket came back: close it or send it back
    and(eq(reviewTickets.raisedBy, me), eq(reviewTickets.status, 'completed'))!,
    and(eq(reviewTickets.assignedTo, me), eq(reviewTickets.status, 'in_progress'))!,
  ];
  if (a.lanes.length) parts.push(and(inArray(reviewTickets.lane, a.lanes), eq(reviewTickets.status, 'open'))!);
  // the decision desk is on top: every ticket not yet completed is theirs to watch and settle
  if (a.decide) parts.push(inArray(reviewTickets.status, OPEN_STATUSES));
  // a side with no team lead in this company falls to the QA manager
  if (a.manage) parts.push(and(eq(reviewTickets.status, 'open'), sql`not ${laneStaffed}`)!);
  return or(...parts)!;
}

/** What this person may do with the ticket as it stands. */
function allowed(req: FastifyRequest, t: TicketRow) {
  const a = access(req.auth);
  const handler = a.manage || a.lanes.includes(t.lane as Lane);
  const owner = t.raisedBy === req.auth.userId || a.manage || a.decide;
  const open = OPEN_STATUSES.includes(t.status);
  return {
    start: handler && t.status === 'open',
    complete: handler && t.status === 'in_progress',
    askDecision: handler && (t.status === 'open' || t.status === 'in_progress'),
    decide: a.decide && open,
    reopen: owner && t.status === 'completed',
    // finished and confirmed — or a manager ends one that should not go on
    close: (owner && t.status === 'completed') || ((a.manage || a.decide) && open),
    comment: t.status !== 'closed',
  };
}

/** Whether this person is told which reviewer raised the ticket. */
function seesRaiser(auth: AuthContext, raisedBy: string | null): boolean {
  const a = access(auth);
  return a.manage || a.decide || raisedBy === auth.userId;
}

const QA_TEAM = 'QA team';

/** Whether QA tickets are switched on for this evaluation's method in its company. */
async function raisingOn(companyId: string, method: string | null | undefined): Promise<boolean> {
  const { ticketMethods } = await getQaSettings(companyId);
  return !!method && ticketMethods.includes(method as TicketMethod);
}

/** Both sides of the evaluated call: who the fronter and the closer were. */
async function evaluationLegs(evaluationId: string) {
  const fc = alias(calls, 'rt_fc');
  const cc = alias(calls, 'rt_cc');
  const fa = alias(viciAgents, 'rt_fa');
  const ca = alias(viciAgents, 'rt_ca');
  const [row] = await db
    .select({
      companyId: evaluations.companyId,
      fronterCallId: fc.id,
      closerCallId: cc.id,
      saleCallId: transfers.saleCallId,
      fronterId: fa.id,
      fronterName: fa.fullName,
      fronterUser: fa.viciUser,
      closerId: ca.id,
      closerName: ca.fullName,
      closerUser: ca.viciUser,
      closerUserRaw: cc.viciUserRaw,
    })
    .from(evaluations)
    .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
    .leftJoin(fc, eq(transfers.fronterCallId, fc.id))
    .leftJoin(fa, eq(fc.viciAgentId, fa.id))
    .leftJoin(cc, eq(transfers.closerCallId, cc.id))
    .leftJoin(ca, eq(cc.viciAgentId, ca.id))
    .where(eq(evaluations.id, evaluationId));
  if (!row) return null;
  return {
    companyId: row.companyId,
    callIds: { fronter: row.fronterCallId, closer: row.closerCallId, sale: row.saleCallId },
    fronter: { agentId: row.fronterId, name: row.fronterName ?? row.fronterUser ?? null },
    closer: { agentId: row.closerId, name: row.closerName ?? row.closerUser ?? (row.closerUserRaw || null) },
  };
}

const raiseBody = z.object({
  evaluationId: z.string().uuid(),
  lane: z.enum(TICKET_LANES),
  category: z.enum(TICKET_CATEGORIES),
  reason: z.string().trim().min(10, 'Say what the team lead should look at (at least 10 characters)').max(2000),
});

const actionBody = z.object({
  action: z.enum(['start', 'comment', 'ask_decision', 'cancel_sale', 'keep_sale', 'complete', 'reopen', 'close']),
  note: z.string().trim().max(2000).optional(),
});

export async function reviewTicketRoutes(app: FastifyInstance): Promise<void> {
  const guard = { preHandler: [requireStaff] };
  const raiser = alias(users, 'rt_raiser');
  const assignee = alias(users, 'rt_assignee');

  /** How many tickets wait for me — the number beside the menu entry. */
  app.get('/count', guard, async (req) => {
    const q = z.object({ allCompanies: allCompaniesFlag }).parse(req.query);
    const across = await myCompanies(req, q.allCompanies);
    const where = across
      ? or(...across.map((c) => and(...visible(c.auth, c.companyId), waitingForMe(c.auth))!))
      : and(...visible(req.auth, companyScope(req)), waitingForMe(req.auth));
    const [row] = await db.select({ n: count() }).from(reviewTickets).where(where);
    return { waiting: row.n };
  });

  app.get('/', guard, async (req) => {
    const q = paginationSchema
      .extend({
        companyId: z.string().uuid().optional(),
        allCompanies: allCompaniesFlag,
        /** mine = waiting for me (default); open = every unfinished one I can see */
        view: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['mine', 'open', 'completed', 'closed', 'all']).default('mine')),
      })
      .parse(req.query);
    const across = await myCompanies(req, q.allCompanies);
    const authIn = new Map((across ?? []).map((c) => [c.companyId, c.auth]));
    // each company by the access the person has there
    const scoped = (auth: AuthContext, companyId: string | undefined): SQL | undefined =>
      and(...visible(auth, companyId), q.view === 'mine' ? waitingForMe(auth) : undefined);
    const base = across ? or(...across.map((c) => scoped(c.auth, c.companyId)!)) : scoped(req.auth, companyScope(req, q.companyId));
    const where: SQL[] = base ? [base] : [];
    if (q.view === 'mine') {
      // already narrowed per company above
    } else if (q.view === 'open') where.push(inArray(reviewTickets.status, OPEN_STATUSES));
    else if (q.view === 'completed') where.push(eq(reviewTickets.status, 'completed'));
    else if (q.view === 'closed') where.push(eq(reviewTickets.status, 'closed'));
    const whereAll = where.length ? and(...where) : undefined;
    const [total] = await db.select({ n: count() }).from(reviewTickets).where(whereAll);
    const rows = await db
      .select({
        ticket: reviewTickets,
        agentName: viciAgents.fullName,
        agentUser: viciAgents.viciUser,
        phone: transfers.phoneNumber,
        callTime: transfers.xferTime,
        raisedByName: raiser.name,
        assignedToName: assignee.name,
        companyName: companies.name,
      })
      .from(reviewTickets)
      .innerJoin(evaluations, eq(reviewTickets.evaluationId, evaluations.id))
      .innerJoin(companies, eq(reviewTickets.companyId, companies.id))
      .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
      .leftJoin(viciAgents, eq(reviewTickets.viciAgentId, viciAgents.id))
      .leftJoin(raiser, eq(reviewTickets.raisedBy, raiser.id))
      .leftJoin(assignee, eq(reviewTickets.assignedTo, assignee.id))
      .where(whereAll)
      .orderBy(sql`(${reviewTickets.status} = 'closed')`, desc(reviewTickets.updatedAt))
      .limit(q.pageSize)
      .offset(offsetOf(q));
    return {
      tickets: rows.map((r) => ({
        ...r.ticket,
        raisedBy: seesRaiser(authIn.get(r.ticket.companyId) ?? req.auth, r.ticket.raisedBy) ? r.ticket.raisedBy : null,
        agentName: r.agentName ?? r.agentUser ?? null,
        agentUser: r.agentUser,
        phone: r.phone,
        callTime: r.callTime,
        raisedByName: seesRaiser(authIn.get(r.ticket.companyId) ?? req.auth, r.ticket.raisedBy) ? r.raisedByName : QA_TEAM,
        assignedToName: r.assignedToName,
        companyName: r.companyName,
      })),
      meta: pageMeta(q, total.n),
    };
  });

  /**
   * The evaluation page: the tickets already on this call, who its fronter
   * and closer are, and whether this person can raise one.
   */
  app.get('/evaluation/:evaluationId', guard, async (req) => {
    const { evaluationId } = z.object({ evaluationId: z.string().uuid() }).parse(req.params);
    const legs = await evaluationLegs(evaluationId);
    if (!legs) throw new NotFoundError('Evaluation not found');
    companyScope(req, legs.companyId);
    const report = await evaluationReport(evaluationId);
    const rows = await db
      .select({
        id: reviewTickets.id,
        ticketNo: reviewTickets.ticketNo,
        lane: reviewTickets.lane,
        category: reviewTickets.category,
        status: reviewTickets.status,
        decision: reviewTickets.decision,
        createdAt: reviewTickets.createdAt,
      })
      .from(reviewTickets)
      .where(eq(reviewTickets.evaluationId, evaluationId))
      .orderBy(asc(reviewTickets.createdAt));
    const a = access(req.auth);
    return {
      tickets: rows,
      fronter: legs.fronter,
      closer: legs.closer,
      defaultLane: report?.role ?? 'fronter',
      // only on the methods a manager switched tickets on for
      canRaise: (a.raise || a.manage) && (await raisingOn(legs.companyId, report?.method)),
    };
  });

  app.post('/', guard, async (req, reply) => {
    const body = raiseBody.parse(req.body);
    const a = access(req.auth);
    if (!a.raise && !a.manage) throw new ForbiddenError('Only QA staff who score calls can raise a ticket');
    const legs = await evaluationLegs(body.evaluationId);
    if (!legs) throw new NotFoundError('Evaluation not found');
    companyScope(req, legs.companyId);
    const report = await evaluationReport(body.evaluationId);
    if (!(await raisingOn(legs.companyId, report?.method))) {
      throw new ForbiddenError('QA tickets are switched off for this kind of call');
    }
    const [dup] = await db
      .select({ no: reviewTickets.ticketNo })
      .from(reviewTickets)
      .where(
        and(eq(reviewTickets.evaluationId, body.evaluationId), eq(reviewTickets.lane, body.lane), ne(reviewTickets.status, 'closed')),
      )
      .limit(1);
    if (dup) throw new ConflictError(`Ticket #${dup.no} is already open for the ${body.lane} of this call — add a comment there`);
    const ticket = await db.transaction(async (tx) => {
      const [t] = await tx
        .insert(reviewTickets)
        .values({
          companyId: legs.companyId,
          evaluationId: body.evaluationId,
          viciAgentId: legs[body.lane].agentId,
          lane: body.lane,
          category: body.category,
          reason: body.reason,
          raisedBy: req.auth.userId,
          status: 'open',
        })
        .returning();
      await tx.insert(reviewTicketEvents).values({ ticketId: t.id, actorUserId: req.auth.userId, action: 'raised', note: null });
      return t;
    });
    await audit(req, {
      action: 'review_ticket.raised',
      entityType: 'review_ticket',
      entityId: ticket.id,
      after: { ticketNo: ticket.ticketNo, lane: ticket.lane, category: ticket.category, evaluationId: ticket.evaluationId },
      companyId: ticket.companyId,
    });
    reply.code(201);
    return { ticket: { id: ticket.id, ticketNo: ticket.ticketNo } };
  });

  /**
   * One ticket the person may see, or 404. Whoever can open evaluations can
   * open any ticket of the company from the evaluation page (what they may
   * do with it is a separate question); the list stays narrower.
   */
  async function load(req: FastifyRequest, id: string): Promise<TicketRow> {
    const scope = companyScope(req);
    const where = hasPermission(req.auth.permissions, 'qa.view')
      ? scope
        ? [eq(reviewTickets.companyId, scope)]
        : []
      : visible(req.auth, scope);
    const [t] = await db
      .select()
      .from(reviewTickets)
      .where(and(eq(reviewTickets.id, id), ...where));
    if (!t) throw new NotFoundError('Ticket not found');
    return t;
  }

  app.get('/:id', guard, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const t = await load(req, id);
    const actor = alias(users, 'rt_actor');
    const events = await db
      .select({ event: reviewTicketEvents, actorName: actor.name })
      .from(reviewTicketEvents)
      .leftJoin(actor, eq(reviewTicketEvents.actorUserId, actor.id))
      .where(eq(reviewTicketEvents.ticketId, id))
      .orderBy(asc(reviewTicketEvents.createdAt));
    const legs = await evaluationLegs(t.evaluationId);
    const report = await evaluationReport(t.evaluationId);
    const people = new Map<string, string>();
    const ids = [t.raisedBy, t.assignedTo, t.decidedBy].filter((v): v is string => !!v);
    if (ids.length) {
      for (const u of await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))) people.set(u.id, u.name);
    }
    // the call itself, for whoever may play recordings
    let recs: Array<Record<string, unknown>> = [];
    const callIds = legs ? [legs.callIds.fronter, legs.callIds.closer, legs.callIds.sale].filter((x): x is string => !!x) : [];
    if (callIds.length && hasPermission(req.auth.permissions, 'recordings.play')) {
      const rows = await db
        .select({
          id: recordings.id,
          callId: recordings.callId,
          status: recordings.status,
          lengthSec: recordings.lengthSec,
          startTime: recordings.startTime,
        })
        .from(recordings)
        .where(inArray(recordings.callId, callIds))
        .orderBy(asc(recordings.startTime))
        .limit(20);
      recs = rows.map((r) => ({
        id: r.id,
        status: r.status,
        lengthSec: r.lengthSec,
        startTime: r.startTime,
        leg: r.callId === legs!.callIds.fronter ? 'fronter' : r.callId === legs!.callIds.closer ? 'closer' : 'sale',
      }));
    }
    const named = seesRaiser(req.auth, t.raisedBy);
    return {
      ticket: {
        ...t,
        raisedBy: named ? t.raisedBy : null,
        agentName: legs ? legs[t.lane as Lane].name : null,
        raisedByName: named ? (t.raisedBy ? (people.get(t.raisedBy) ?? null) : null) : QA_TEAM,
        assignedToName: t.assignedTo ? (people.get(t.assignedTo) ?? null) : null,
        decidedByName: t.decidedBy ? (people.get(t.decidedBy) ?? null) : null,
      },
      fronterName: legs?.fronter.name ?? null,
      closerName: legs?.closer.name ?? null,
      events: events.map((e) => ({
        id: e.event.id,
        // the reviewer stays unnamed for a team lead
        actorName: !named && e.event.actorUserId === t.raisedBy ? QA_TEAM : (e.actorName ?? 'Removed user'),
        action: e.event.action,
        note: e.event.note,
        createdAt: e.event.createdAt,
      })),
      evaluation: report && !named ? { ...report, reviewerId: '' } : report,
      recordings: recs,
      can: allowed(req, t),
      canOpenEvaluation: hasPermission(req.auth.permissions, 'qa.view'),
    };
  });

  app.post('/:id/action', guard, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = actionBody.parse(req.body);
    const t = await load(req, id);
    if (t.status === 'closed') throw new ConflictError('This ticket is already closed');
    const can = allowed(req, t);
    const needNote = (what: string) => {
      if (!body.note || body.note.length < 3) throw new ValidationError(what);
    };
    const now = new Date();
    const me = req.auth.userId;
    const set: Partial<TicketRow> = { updatedAt: now };
    let eventAction: string = body.action;
    switch (body.action) {
      case 'start':
        if (!can.start) throw new ForbiddenError('This ticket is not waiting for you to start');
        Object.assign(set, { status: 'in_progress', assignedTo: me });
        eventAction = 'started';
        break;
      case 'comment':
        if (!can.comment) throw new ForbiddenError('You cannot comment on this ticket');
        needNote('Write the comment first');
        break;
      case 'ask_decision':
        if (!can.askDecision) throw new ForbiddenError('Only the team lead on this ticket can ask for a decision on the sale');
        needNote('Say why the sale needs a decision');
        Object.assign(set, { status: 'decision', assignedTo: t.assignedTo ?? me });
        break;
      case 'cancel_sale':
      case 'keep_sale':
        if (!can.decide) throw new ForbiddenError('Only the people who decide on sales can do this');
        needNote('Write the reason for the decision');
        Object.assign(set, {
          status: 'completed',
          decision: body.action === 'cancel_sale' ? 'sale_cancelled' : 'sale_kept',
          decidedBy: me,
          decidedAt: now,
          resolution: body.note,
          completedAt: now,
        });
        eventAction = body.action === 'cancel_sale' ? 'sale_cancelled' : 'sale_kept';
        break;
      case 'complete':
        if (!can.complete) throw new ForbiddenError('Start the ticket before completing it');
        needNote('Write what was done about it');
        Object.assign(set, { status: 'completed', resolution: body.note, completedAt: now });
        eventAction = 'completed';
        break;
      case 'reopen':
        if (!can.reopen) throw new ForbiddenError('You cannot send this ticket back');
        needNote('Say what is still missing');
        Object.assign(set, { status: 'in_progress', completedAt: null });
        eventAction = 'reopened';
        break;
      case 'close':
        if (!can.close) throw new ForbiddenError('You cannot close this ticket');
        // ending one that was never completed needs a reason
        if (t.status !== 'completed') needNote('Say why this ticket is closed without being completed');
        Object.assign(set, { status: 'closed', closedAt: now });
        eventAction = 'closed';
        break;
    }
    await db.transaction(async (tx) => {
      // the step must still be the one the person saw
      const moved = await tx
        .update(reviewTickets)
        .set(set)
        .where(and(eq(reviewTickets.id, id), eq(reviewTickets.status, t.status)))
        .returning({ id: reviewTickets.id });
      if (moved.length === 0) throw new ConflictError('Someone else just updated this ticket — reload it');
      await tx.insert(reviewTicketEvents).values({ ticketId: id, actorUserId: me, action: eventAction, note: body.note ?? null });
    });
    await audit(req, {
      action: `review_ticket.${eventAction}`,
      entityType: 'review_ticket',
      entityId: id,
      before: { status: t.status, decision: t.decision },
      after: { status: set.status ?? t.status, decision: set.decision ?? t.decision },
      companyId: t.companyId,
    });
    return { ok: true };
  });
}
