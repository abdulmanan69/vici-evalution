import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { alias } from 'drizzle-orm/pg-core';
import { and, count, desc, eq, gte, ilike, inArray, lte, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  calls,
  campaigns,
  companies,
  dialerServers,
  evaluations,
  qaForms,
  qaFormVersions,
  transferEvents,
  transfers,
  users,
  viciAgents,
} from '../db/schema.js';
import { summarizeReviews } from '../services/reviewSummary.js';
import { companyScope, isSuperAdmin, requirePermission } from '../auth/plugin.js';
import { audit } from '../lib/audit.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { hasPermission } from '../auth/permissions.js';
import { authContextForUser, companiesForUser, type AuthContext } from '../auth/session.js';
import { agentScopeCondition, canReviewTransfer, hasActiveTask, isAgentScoped } from '../lib/reviewScope.js';
import { offsetOf, pageMeta, paginationSchema } from '../lib/pagination.js';
import { scoreCandidate, DEFAULT_MATCH_OPTIONS } from '../vicidial/matcher.js';
import { localToUtc } from '../vicidial/timezone.js';
import { toConnection } from '../vicidial/credentials.js';
import { loadLeadInfo } from '../services/leadInfo.js';
import { findFronterOnLead, recordingBundle, toRecordingRows } from '../services/callRecordings.js';
import { closerDialersOf } from '../services/closerLinks.js';
import { phoneKey } from '../vicidial/support.js';

/** A reviewer limited to certain forms only reaches the matching queues. */
function queueAllowed(auth: AuthContext, queue: string): boolean {
  if (!auth.allowedQueues || hasPermission(auth.permissions, 'qa.forms.manage')) return true;
  return auth.allowedQueues.includes(queue as QueueMethod);
}

function assertQueueAllowed(auth: AuthContext, queue: string): void {
  if (!queueAllowed(auth, queue)) throw new ForbiddenError('This queue is not assigned to you');
}

/**
 * "All my companies" on a queue: every company the person works in, each
 * with that company's own role and limits (queue access, assigned methods,
 * assigned dialer agents). Null when this queue is open to them in none.
 */
async function acrossMyCompanies(auth: AuthContext, queue: QueueMethod): Promise<SQL | null> {
  const conds: SQL[] = [];
  for (const c of await companiesForUser(auth.userId)) {
    const a = c.id === auth.companyId ? auth : await authContextForUser(auth.userId, c.id);
    if (!a || !hasPermission(a.permissions, 'queues.view') || !queueAllowed(a, queue)) continue;
    conds.push(
      isAgentScoped(a) ? and(eq(transfers.companyId, c.id), agentScopeCondition(a, queue))! : eq(transfers.companyId, c.id),
    );
  }
  return conds.length > 0 ? or(...conds)! : null;
}

/**
 * Who may open a call: the Transfers queue lists every transfer, so access
 * to it covers any call; a task assigned by a manager grants access regardless.
 */
async function assertTransferAccess(req: FastifyRequest, transfer: typeof transfers.$inferSelect): Promise<void> {
  companyScope(req, transfer.companyId);
  if (await hasActiveTask(req.auth.userId, transfer.id)) return;
  // support calls are not transfers: only the Support queue opens them
  if (transfer.queueStatus === 'support' || !req.auth.allowedQueues?.includes('transfer')) {
    assertQueueAllowed(req.auth, transfer.queueStatus);
  }
  if (!(await canReviewTransfer(req.auth, transfer))) {
    throw new ForbiddenError("This call's agent is not assigned to you");
  }
}

const fronterCall = alias(calls, 'fronter_call');
const closerCall = alias(calls, 'closer_call');
const saleCallLeg = alias(calls, 'sale_call');
const fronterAgent = alias(viciAgents, 'fronter_agent');
const closerAgent = alias(viciAgents, 'closer_agent');

const listQuery = paginationSchema.extend({
  companyId: z.string().uuid().optional(),
  dialerServerId: z.string().uuid().optional(),
  campaignId: z.string().uuid().optional(),
  matchStatus: z.enum(['pending_match', 'matched', 'flagged', 'unmatched']).optional(),
  // YYYY-MM-DD = dialer-local day (like VICIdial's own reports); ISO datetimes also accepted
  dateFrom: z.string().max(40).optional(),
  dateTo: z.string().max(40).optional(),
  search: z.string().max(60).optional(), // phone or lead id
  includeMock: z.coerce.boolean().default(false),
  // call length in seconds (inclusive) of the closer leg, or the fronter leg
  minLengthSec: z.coerce.number().int().min(0).max(86_400).optional(),
  maxLengthSec: z.coerce.number().int().min(0).max(86_400).optional(),
  lengthLeg: z.enum(['closer', 'fronter']).default('closer'),
  // column header sorting; the newest transfer first by default
  sort: z
    .enum([
      'time',
      'state',
      'saleType',
      'phone',
      'fronter',
      'fronterLength',
      'campaign',
      'closer',
      'closerLength',
      'closerDispo',
      'match',
      'dialer',
      'review',
      'company',
      'customer',
    ])
    .default('time'),
  dir: z.enum(['asc', 'desc']).default('desc'),
  /** a person in several companies: every one of them at once */
  allCompanies: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
});

type QueueMethod = 'transfer' | 'unclosed' | 'closed' | 'support';

/**
 * Evaluations that count for this queue, for the outer row's transfer -
 * the same method rule as summarizeReviews (form queue, else fronter forms
 * belong to Transfers and closer forms to the call's own state).
 */
function reviewsFor(queue: QueueMethod, withReviewer = false): SQL {
  return sql`from ${evaluations}
    join ${qaFormVersions} on ${qaFormVersions.id} = ${evaluations.formVersionId}
    join ${qaForms} on ${qaForms.id} = ${qaFormVersions.formId}
    ${withReviewer ? sql`join ${users} on ${users.id} = ${evaluations.reviewerId}` : sql``}
    where ${evaluations.transferId} = ${transfers.id}
      and coalesce(${qaForms.queue}::text,
        case when ${qaForms.target}::text = 'fronter' then 'transfer' else ${transfers.queueStatus}::text end) = ${queue}`;
}

/** ORDER BY for a sortable column; empty values always go last. */
export function sortOrder(key: string, dir: 'asc' | 'desc', queue: QueueMethod): SQL[] {
  const by = (v: SQL | AnyColumn) => (dir === 'asc' ? sql`${v} asc nulls last` : sql`${v} desc nulls last`);
  const lower = (...cols: AnyColumn[]) => sql`lower(coalesce(${sql.join(cols, sql`, `)}))`;
  switch (key) {
    case 'state':
      return [by(transfers.queueStatus)];
    case 'saleType':
      return [by(transfers.kind), by(sql`(${transfers.saleCallId} is not null)`)];
    case 'phone':
      return [by(transfers.phoneNumber)];
    case 'fronter':
      return [by(lower(fronterAgent.fullName, fronterAgent.viciUser, fronterCall.viciUserRaw))];
    case 'fronterLength':
      return [by(fronterCall.lengthSec)];
    case 'campaign':
      return [by(lower(campaigns.name, campaigns.viciCampaignId))];
    case 'closer':
      return [by(lower(closerAgent.fullName, closerAgent.viciUser))];
    case 'closerLength':
      return [by(closerCall.lengthSec)];
    case 'closerDispo':
      return [by(closerCall.status)];
    case 'match':
      return [by(transfers.matchStatus), by(transfers.matchConfidence)];
    case 'dialer':
      return [by(lower(dialerServers.name))];
    case 'company':
      return [by(lower(companies.name))];
    case 'customer':
      return [by(transfers.customerPhone)];
    case 'review':
      // open (nobody yet) < in progress < completed, then by the reviewer shown
      return [
        by(sql`coalesce((select max(case when ${evaluations.status} = 'completed' then 2 else 1 end) ${reviewsFor(queue)}), 0)`),
        by(sql`(select lower(${users.name}) ${reviewsFor(queue, true)}
          order by (${evaluations.status} = 'completed') desc, coalesce(${evaluations.completedAt}, ${evaluations.updatedAt}) desc
          limit 1)`),
      ];
    default:
      return [by(transfers.xferTime)];
  }
}

export async function queueRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:status', { preHandler: [requirePermission('queues.view')] }, async (req) => {
    const { status } = req.params as { status: string };
    if (!['transfer', 'unclosed', 'closed', 'support'].includes(status)) {
      throw new ValidationError('Queue must be transfer, unclosed, closed or support');
    }
    const q = listQuery.parse(req.query);
    // several companies at once: each one's own access rules, no single scope
    const across =
      q.allCompanies && !isSuperAdmin(req.auth) && req.auth.homeCompanyId
        ? await acrossMyCompanies(req.auth, status as QueueMethod)
        : undefined;
    if (across === null) throw new ForbiddenError('This queue is not assigned to you in any of your companies');
    if (!across) assertQueueAllowed(req.auth, status);
    const scope = across ? undefined : companyScope(req, q.companyId);

    // The Transfer section is the full log of fronter transfers — every
    // transferred call regardless of what happened downstream. Unclosed and
    // Closed are the state-filtered views.
    // Transfers lists fronter XFERs only; Closed also holds sales that had no
    // transfer (callback/inbound), so its count matches the dialer's SALEs.
    const where: SQL[] =
      status === 'transfer'
        ? [eq(transfers.kind, 'transfer')]
        : [eq(transfers.queueStatus, status as 'unclosed' | 'closed' | 'support')];
    if (scope) where.push(eq(transfers.companyId, scope));
    if (across) where.push(across);
    // a reviewer assigned to specific agents only sees those agents' calls
    else if (isAgentScoped(req.auth)) {
      where.push(agentScopeCondition(req.auth, status as QueueMethod));
    }
    if (q.dialerServerId) where.push(eq(transfers.dialerServerId, q.dialerServerId));
    if (q.campaignId) where.push(eq(fronterCall.campaignId, q.campaignId));
    if (q.matchStatus) where.push(eq(transfers.matchStatus, q.matchStatus));
    if (q.dateFrom || q.dateTo) {
      // plain dates mean the DIALER's day, so queue day-counts line up with
      // the agent report and VICIdial's own reports
      let tz = 'UTC';
      const [dialerRow] = q.dialerServerId
        ? await db.select().from(dialerServers).where(eq(dialerServers.id, q.dialerServerId))
        : await db
            .select()
            .from(dialerServers)
            .where(scope ? eq(dialerServers.companyId, scope) : eq(dialerServers.active, true))
            .limit(1);
      if (dialerRow) tz = dialerRow.timezone;
      const parseDay = (v: string, endOfDay: boolean): Date =>
        /^\d{4}-\d{2}-\d{2}$/.test(v)
          ? localToUtc(`${v} ${endOfDay ? '23:59:59' : '00:00:00'}`, tz)
          : new Date(v);
      if (q.dateFrom) where.push(sql`coalesce(${transfers.countedAt}, ${transfers.xferTime}) >= ${parseDay(q.dateFrom, false)}`);
      if (q.dateTo) where.push(sql`coalesce(${transfers.countedAt}, ${transfers.xferTime}) <= ${parseDay(q.dateTo, true)}`);
    }
    if (!q.includeMock) where.push(eq(transfers.isMock, false));
    if (q.search) {
      const digits = q.search.replace(/\D/g, '');
      where.push(
        or(
          ilike(transfers.phoneNumber, `%${digits || q.search}%`),
          digits ? sql`${transfers.viciLeadId}::text like ${'%' + digits + '%'}` : sql`false`,
          // support calls: the customer's own number, not the forwarding line's
          digits && status === 'support' ? ilike(transfers.customerPhone, `%${digits}%`) : sql`false`,
        )!,
      );
    }
    // call length: a call with no such leg (no closer yet) never matches
    const byLength = q.minLengthSec != null || q.maxLengthSec != null;
    if (q.minLengthSec != null && q.maxLengthSec != null && q.minLengthSec > q.maxLengthSec) {
      throw new ValidationError('Call length: "from" must not be longer than "to"');
    }
    const lengthCol = q.lengthLeg === 'fronter' ? fronterCall.lengthSec : closerCall.lengthSec;
    if (q.minLengthSec != null) where.push(gte(lengthCol, q.minLengthSec));
    if (q.maxLengthSec != null) where.push(lte(lengthCol, q.maxLengthSec));
    const whereAll = and(...where);

    // the count joins a call leg only when a filter reads it
    let countQuery = db.select({ n: count() }).from(transfers).$dynamic();
    if (q.campaignId || (byLength && q.lengthLeg === 'fronter')) {
      countQuery = countQuery.leftJoin(fronterCall, eq(transfers.fronterCallId, fronterCall.id));
    }
    if (byLength && q.lengthLeg === 'closer') {
      countQuery = countQuery.leftJoin(closerCall, eq(transfers.closerCallId, closerCall.id));
    }
    countQuery = countQuery.where(whereAll);

    const [[total], rows] = await Promise.all([countQuery, db
      .select({
        transfer: transfers,
        fronterCall: fronterCall,
        fronterAgentUser: fronterAgent.viciUser,
        fronterAgentName: fronterAgent.fullName,
        closerCallDate: closerCall.callDate,
        closerStatus: closerCall.status,
        closerLength: closerCall.lengthSec,
        closerAgentUser: closerAgent.viciUser,
        closerAgentName: closerAgent.fullName,
        closerUserRaw: closerCall.viciUserRaw,
        dialerName: dialerServers.name,
        companyName: companies.name,
        campaignName: campaigns.name,
        viciCampaignId: campaigns.viciCampaignId,
      })
      .from(transfers)
      .leftJoin(fronterCall, eq(transfers.fronterCallId, fronterCall.id))
      .leftJoin(fronterAgent, eq(fronterCall.viciAgentId, fronterAgent.id))
      .leftJoin(closerCall, eq(transfers.closerCallId, closerCall.id))
      .leftJoin(closerAgent, eq(closerCall.viciAgentId, closerAgent.id))
      .innerJoin(dialerServers, eq(transfers.dialerServerId, dialerServers.id))
      .innerJoin(companies, eq(transfers.companyId, companies.id))
      .leftJoin(campaigns, eq(fronterCall.campaignId, campaigns.id))
      .where(whereAll)
      // ties fall back to newest first, then id, so pages never overlap
      .orderBy(...sortOrder(q.sort, q.dir, status as QueueMethod), desc(transfers.xferTime), desc(transfers.id))
      .limit(q.pageSize)
      .offset(offsetOf(q)),
    ]);

    // who already evaluated each call for this queue, so two reviewers do
    // not score the same call
    const ids = rows.map((r) => r.transfer.id);
    const reviewRows = ids.length
      ? await db
          .select({
            transferId: evaluations.transferId,
            status: evaluations.status,
            reviewerName: users.name,
            completedAt: evaluations.completedAt,
            updatedAt: evaluations.updatedAt,
            passed: evaluations.passed,
            autoFailed: evaluations.autoFailed,
            percent: evaluations.percent,
            formQueue: qaForms.queue,
            formTarget: qaForms.target,
            queueStatus: transfers.queueStatus,
          })
          .from(evaluations)
          .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
          .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
          .innerJoin(transfers, eq(evaluations.transferId, transfers.id))
          .innerJoin(users, eq(evaluations.reviewerId, users.id))
          .where(inArray(evaluations.transferId, ids))
      : [];
    const reviews = summarizeReviews(reviewRows, status as QueueMethod);

    return {
      items: rows.map((r) => ({ ...r, review: reviews.get(r.transfer.id) ?? null })),
      meta: pageMeta(q, total.n),
    };
  });

  // Full detail: both call legs, agents, recordings, status history, evaluations.
  app.get('/detail/:transferId', { preHandler: [requirePermission('calls.view')] }, async (req) => {
    const { transferId } = req.params as { transferId: string };
    const [row] = await db
      .select({
        transfer: transfers,
        fronterCall: fronterCall,
        closerCall: closerCall,
        fronterAgentUser: fronterAgent.viciUser,
        fronterAgentName: fronterAgent.fullName,
        closerAgentUser: closerAgent.viciUser,
        closerAgentName: closerAgent.fullName,
        dialerName: dialerServers.name,
      })
      .from(transfers)
      .leftJoin(fronterCall, eq(transfers.fronterCallId, fronterCall.id))
      .leftJoin(fronterAgent, eq(fronterCall.viciAgentId, fronterAgent.id))
      .leftJoin(closerCall, eq(transfers.closerCallId, closerCall.id))
      .leftJoin(closerAgent, eq(closerCall.viciAgentId, closerAgent.id))
      .innerJoin(dialerServers, eq(transfers.dialerServerId, dialerServers.id))
      .where(eq(transfers.id, transferId));
    if (!row) throw new NotFoundError('Transfer not found');
    await assertTransferAccess(req, row.transfer);

    // support calls share the forwarding line's lead: no fronter to look for on it
    const isSupport = row.transfer.kind === 'support';
    const leadId = row.transfer.viciLeadId ?? row.fronterCall?.viciLeadId ?? row.closerCall?.viciLeadId ?? null;
    // Everything below is local and independent, so it runs in parallel. Lead
    // details live on the dialer and come from /detail/:id/lead — the page
    // never waits on the dialer to show the call.
    const [saleRow, fronterOnLead, events, evals] = await Promise.all([
      // a sale made on a later call of the lead is shown as its own leg
      row.transfer.saleCallId
        ? db
            .select({ call: calls, agentName: viciAgents.fullName })
            .from(calls)
            .leftJoin(viciAgents, eq(calls.viciAgentId, viciAgents.id))
            .where(eq(calls.id, row.transfer.saleCallId))
            .then((r) => r[0] ?? null)
        : Promise.resolve(null),
      !row.fronterCall && leadId != null && !isSupport ? findFronterOnLead(row.transfer, leadId) : Promise.resolve(null),
      db.select().from(transferEvents).where(eq(transferEvents.transferId, transferId)).orderBy(transferEvents.createdAt),
      db.select().from(evaluations).where(eq(evaluations.transferId, transferId)).orderBy(desc(evaluations.createdAt)),
    ]);
    const saleCall = saleRow ? { ...saleRow.call, agentName: saleRow.agentName } : null;
    let fronterFromLead = false;
    if (fronterOnLead) {
      row.fronterCall = fronterOnLead.call;
      row.fronterAgentUser = fronterOnLead.agentUser;
      row.fronterAgentName = fronterOnLead.agentName;
      fronterFromLead = true;
    }
    // the snapshot for the first paint — the page then follows the live
    // endpoint below, which re-checks the dialer
    const bundle = await recordingBundle(row.transfer, {
      fronter: row.fronterCall,
      closer: row.closerCall,
      sale: saleCall,
    });

    return {
      ...row,
      fronterFromLead,
      saleCall,
      ...toRecordingRows(bundle),
      legs: bundle.legs,
      live: bundle.live,
      events,
      evaluations: evals,
    };
  });

  // Live recordings for a call: re-checked against the dialer on every
  // request (a throttled lead lookup plus HEAD probes, capped at 2.5 s). The
  // page polls this while a call is up or a file is still being prepared, so
  // recordings show up without a refresh and without waiting for a sync cycle.
  const liveRecordings = async (req: FastifyRequest, transferId: string, force: boolean) => {
    const [row] = await db
      .select({ transfer: transfers, fronterCall, closerCall, saleCall: saleCallLeg, dialer: dialerServers })
      .from(transfers)
      .leftJoin(fronterCall, eq(transfers.fronterCallId, fronterCall.id))
      .leftJoin(closerCall, eq(transfers.closerCallId, closerCall.id))
      .leftJoin(saleCallLeg, eq(transfers.saleCallId, saleCallLeg.id))
      .innerJoin(dialerServers, eq(transfers.dialerServerId, dialerServers.id))
      .where(eq(transfers.id, transferId));
    if (!row) throw new NotFoundError('Transfer not found');
    await assertTransferAccess(req, row.transfer);

    let fronter = row.fronterCall;
    let fronterFromLead = false;
    const leadId = row.transfer.viciLeadId ?? fronter?.viciLeadId ?? row.closerCall?.viciLeadId ?? null;
    if (!fronter && leadId != null && row.transfer.kind !== 'support') {
      const f = await findFronterOnLead(row.transfer, leadId);
      if (f) {
        fronter = f.call;
        fronterFromLead = true;
      }
    }
    const bundle = await recordingBundle(
      row.transfer,
      { fronter, closer: row.closerCall, sale: row.saleCall },
      { refresh: !row.transfer.isMock, force, conn: toConnection(row.dialer) },
    );
    return { ...bundle, fronterFromLead };
  };
  app.get('/detail/:transferId/recordings', { preHandler: [requirePermission('calls.view')] }, async (req) => {
    const { transferId } = req.params as { transferId: string };
    return liveRecordings(req, transferId, false);
  });
  // Lead details for the call and evaluation pages — same access rules as the
  // call. Cached for a minute; the call's list id lets the dialer lookup read
  // the custom fields in parallel (one round trip instead of four).
  app.get('/detail/:transferId/lead', { preHandler: [requirePermission('calls.view')] }, async (req) => {
    const { transferId } = req.params as { transferId: string };
    const [t] = await db.select().from(transfers).where(eq(transfers.id, transferId));
    if (!t) throw new NotFoundError('Transfer not found');
    await assertTransferAccess(req, t);
    const legId = t.fronterCallId ?? t.closerCallId ?? t.saleCallId;
    const [leg] = legId
      ? await db.select({ leadId: calls.viciLeadId, listId: calls.listId }).from(calls).where(eq(calls.id, legId))
      : [];
    // a forwarded support call sits on the forwarding line's shared lead,
    // whose details describe no customer — only a direct call has its own lead
    const sharedLead = t.kind === 'support' && t.customerPhoneSource !== 'caller_id';
    const leadId = sharedLead ? null : (t.viciLeadId ?? leg?.leadId ?? null);
    return loadLeadInfo(t.dialerServerId, leadId, leg?.listId ?? null);
  });

  // The customer on a call and their other calls: by the customer's own
  // number (support calls: from the agent's notes) across every company the
  // person works in, so a support call leads back to the sale it follows.
  app.get('/detail/:transferId/customer', { preHandler: [requirePermission('calls.view')] }, async (req) => {
    const { transferId } = req.params as { transferId: string };
    const [t] = await db.select().from(transfers).where(eq(transfers.id, transferId));
    if (!t) throw new NotFoundError('Transfer not found');
    await assertTransferAccess(req, t);
    const key = phoneKey(t.kind === 'support' ? t.customerPhone : t.phoneNumber);
    const base = {
      customerPhone: t.kind === 'support' ? t.customerPhone : t.phoneNumber,
      source: t.kind === 'support' ? t.customerPhoneSource : 'caller_id',
      callerId: t.phoneNumber,
      notes: t.supportNotes,
    };
    if (!key) return { ...base, calls: [] };
    const mine = isSuperAdmin(req.auth) ? null : (await companiesForUser(req.auth.userId)).map((c) => c.id);
    if (mine && mine.length === 0) return { ...base, calls: [] };
    const digits = (col: AnyColumn) => sql`right(regexp_replace(coalesce(${col}, ''), '[^0-9]', '', 'g'), 10)`;
    const rows = await db
      .select({
        id: transfers.id,
        companyId: transfers.companyId,
        companyName: companies.name,
        kind: transfers.kind,
        queueStatus: transfers.queueStatus,
        xferTime: transfers.xferTime,
        saleDisposition: transfers.saleDisposition,
        saleCallId: transfers.saleCallId,
        dialerName: dialerServers.name,
        fronterName: sql<string | null>`coalesce(${fronterAgent.fullName}, ${fronterCall.viciUserRaw})`,
        closerName: sql<string | null>`coalesce(${closerAgent.fullName}, ${closerCall.viciUserRaw})`,
        closerStatus: closerCall.status,
        closerLength: closerCall.lengthSec,
      })
      .from(transfers)
      .leftJoin(fronterCall, eq(transfers.fronterCallId, fronterCall.id))
      .leftJoin(fronterAgent, eq(fronterCall.viciAgentId, fronterAgent.id))
      .leftJoin(closerCall, eq(transfers.closerCallId, closerCall.id))
      .leftJoin(closerAgent, eq(closerCall.viciAgentId, closerAgent.id))
      .innerJoin(dialerServers, eq(transfers.dialerServerId, dialerServers.id))
      .innerJoin(companies, eq(transfers.companyId, companies.id))
      .where(
        and(
          sql`${transfers.id} <> ${t.id}`,
          eq(transfers.isMock, false),
          mine ? inArray(transfers.companyId, mine) : undefined,
          // a support call matches by its customer number, never by the forwarding line
          sql`case when ${transfers.kind} = 'support' then ${transfers.customerPhone} = ${key}
                   else ${digits(transfers.phoneNumber)} = ${key} end`,
        ),
      )
      .orderBy(desc(transfers.xferTime))
      .limit(50);
    return { ...base, calls: rows };
  });

  // A reviewer sets or corrects the customer's number on a support call
  // (heard on the recording, or the agent's note was wrong). Kept by later
  // syncs; clearing it lets the notes / caller ID fill it in again.
  app.patch('/detail/:transferId/customer', { preHandler: [requirePermission('qa.evaluate')] }, async (req) => {
    const { transferId } = req.params as { transferId: string };
    const body = z.object({ phone: z.string().max(40).nullable() }).parse(req.body);
    const [t] = await db.select().from(transfers).where(eq(transfers.id, transferId));
    if (!t) throw new NotFoundError('Transfer not found');
    await assertTransferAccess(req, t);
    if (t.kind !== 'support') throw new ValidationError('Only a support call has a customer number to set');
    const key = body.phone == null || body.phone.trim() === '' ? null : phoneKey(body.phone);
    if (body.phone != null && body.phone.trim() !== '' && !key) {
      throw new ValidationError('Enter the full phone number (10 digits)');
    }
    await db
      .update(transfers)
      .set({ customerPhone: key, customerPhoneSource: key ? 'manual' : null, updatedAt: new Date() })
      .where(eq(transfers.id, t.id));
    await audit(req, {
      action: 'support.customer_phone',
      entityType: 'transfer',
      entityId: t.id,
      companyId: t.companyId,
      before: { customerPhone: t.customerPhone, source: t.customerPhoneSource },
      after: { customerPhone: key, source: key ? 'manual' : null },
    });
    return { customerPhone: key, source: key ? 'manual' : null };
  });

  // "Fetch from dialer": a reviewer's explicit retry — ignores the throttles,
  // re-asks the dialer for the lead and re-probes every file, missing ones too
  app.post('/detail/:transferId/recordings/fetch', { preHandler: [requirePermission('calls.view')] }, async (req) => {
    const { transferId } = req.params as { transferId: string };
    const before = await liveRecordings(req, transferId, false);
    const after = await liveRecordings(req, transferId, true);
    const playableBefore = before.items.filter((i) => i.status === 'available').length;
    const playableAfter = after.items.filter((i) => i.status === 'available').length;
    return { ...after, found: Math.max(0, playableAfter - playableBefore) };
  });

  // Candidate closer calls for a flagged transfer, scored — for manual resolution.
  app.get('/detail/:transferId/candidates', { preHandler: [requirePermission('qa.assign')] }, async (req) => {
    const { transferId } = req.params as { transferId: string };
    const [t] = await db.select().from(transfers).where(eq(transfers.id, transferId));
    if (!t) throw new NotFoundError('Transfer not found');
    companyScope(req, t.companyId);

    // the same window the matcher uses: up to 10 min before the fronter left,
    // or anywhere during the fronter's own call (warm handoff)
    const [fronter] = t.fronterCallId
      ? await db
          .select({ callDate: calls.callDate, lengthSec: calls.lengthSec })
          .from(calls)
          .where(eq(calls.id, t.fronterCallId))
      : [];
    const xferEnd =
      fronter && (fronter.lengthSec ?? 0) > 0
        ? new Date(fronter.callDate.getTime() + (fronter.lengthSec as number) * 1000)
        : t.xferTime;
    const earliest = new Date(xferEnd.getTime() - 10 * 60 * 1000);
    const winStart = fronter && fronter.callDate < earliest ? fronter.callDate : earliest;
    const winEnd = new Date(xferEnd.getTime() + 10 * 60 * 1000);
    // the company's own closers, and those on the dialers its fronters transfer to
    // (the transfer's own dialer included: its fronter may be a sister company's agent there)
    const linked = [t.dialerServerId, ...((await closerDialersOf([t.dialerServerId])).get(t.dialerServerId) ?? [])];
    const rows = await db
      .select({
        call: calls,
        agentUser: viciAgents.viciUser,
        agentName: viciAgents.fullName,
        dialerName: dialerServers.name,
      })
      .from(calls)
      .leftJoin(viciAgents, eq(calls.viciAgentId, viciAgents.id))
      .innerJoin(dialerServers, eq(calls.dialerServerId, dialerServers.id))
      .where(
        and(
          linked.length ? or(eq(calls.companyId, t.companyId), inArray(calls.dialerServerId, linked)) : eq(calls.companyId, t.companyId),
          eq(calls.source, 'vicidial_closer_log'),
          gte(calls.callDate, winStart),
          lte(calls.callDate, winEnd),
        ),
      )
      .limit(100);

    const scored = rows
      .map((r) => ({
        ...r,
        match: scoreCandidate(
          {
            dialerServerId: t.dialerServerId,
            viciLeadId: t.viciLeadId,
            phoneNumber: t.phoneNumber,
            xferTime: xferEnd,
            fronterStart: fronter?.callDate ?? null,
          },
          {
            callId: r.call.id,
            dialerServerId: r.call.dialerServerId,
            viciLeadId: r.call.viciLeadId,
            phoneNumber: r.call.phoneNumber,
            callDate: r.call.callDate,
            lengthSec: r.call.lengthSec,
          },
          { ...DEFAULT_MATCH_OPTIONS, maxEarlySec: 600 },
        ),
      }))
      .sort((a, b) => b.match.score - a.match.score);
    return { candidates: scored };
  });

  // Manual match resolution for flagged/unmatched transfers.
  app.post('/detail/:transferId/resolve', { preHandler: [requirePermission('qa.assign')] }, async (req) => {
    const { transferId } = req.params as { transferId: string };
    const body = z
      .object({
        closerCallId: z.string().uuid().nullable(),
        note: z.string().max(500).optional(),
      })
      .parse(req.body);
    const [t] = await db.select().from(transfers).where(eq(transfers.id, transferId));
    if (!t) throw new NotFoundError('Transfer not found');
    companyScope(req, t.companyId);

    if (body.closerCallId) {
      const [closer] = await db.select().from(calls).where(eq(calls.id, body.closerCallId));
      const linked = [t.dialerServerId, ...((await closerDialersOf([t.dialerServerId])).get(t.dialerServerId) ?? [])];
      if (!closer || (closer.companyId !== t.companyId && !linked.includes(closer.dialerServerId))) {
        throw new ValidationError('Closer call not found in this company or its closer dialers');
      }
      await db
        .update(transfers)
        .set({
          closerCallId: closer.id,
          closerLeadId: closer.viciLeadId,
          matchStatus: 'matched',
          matchMethod: 'manual',
          matchNotes: body.note ?? 'manually resolved',
          queueStatus: 'unclosed', // next sync pass applies the sale mapping
          updatedAt: new Date(),
        })
        .where(eq(transfers.id, transferId));
    } else {
      await db
        .update(transfers)
        .set({
          closerCallId: null,
          matchStatus: 'unmatched',
          matchMethod: 'manual',
          matchNotes: body.note ?? 'manually marked unmatched',
          queueStatus: 'transfer',
          updatedAt: new Date(),
        })
        .where(eq(transfers.id, transferId));
    }
    await db.insert(transferEvents).values({
      transferId,
      fromStatus: t.matchStatus,
      toStatus: body.closerCallId ? 'matched' : 'unmatched',
      reason: `manual resolution: ${body.note ?? ''}`.trim(),
      actorUserId: req.auth.userId,
    });
    await audit(req, {
      action: 'transfer.resolve_match',
      entityType: 'transfer',
      entityId: transferId,
      before: { matchStatus: t.matchStatus, closerCallId: t.closerCallId },
      after: { matchStatus: body.closerCallId ? 'matched' : 'unmatched', closerCallId: body.closerCallId },
      companyId: t.companyId,
    });
    return { ok: true };
  });
}
