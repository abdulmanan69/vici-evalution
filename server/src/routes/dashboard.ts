import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, avg, count, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import { dialerServers, evaluations, transfers } from '../db/schema.js';
import { companyScope, requirePermission } from '../auth/plugin.js';
import { acrossCompanies, allCompaniesFlag, inIds } from '../auth/across.js';
import { localToUtc, utcToLocalString } from '../vicidial/timezone.js';
import { ValidationError } from '../lib/errors.js';

const statsQuery = z.object({
  companyId: z.string().uuid().optional(),
  /** a person in several companies: every one of them together */
  allCompanies: allCompaniesFlag,
  /** last N dialer-local days including today (1 = today) */
  days: z.coerce.number().int().min(1).max(365).optional(),
  /** custom range as dialer-local days */
  dateFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  dateTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  /** fallback zone when the scope has no dialer */
  tz: z
    .string()
    .regex(/^[A-Za-z0-9_/+-]{1,64}$/)
    .optional(),
});

function dayMinus(day: string, minusDays: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - minusDays)).toISOString().slice(0, 10);
}

export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  app.get('/stats', { preHandler: [requirePermission('dashboard.view')] }, async (req) => {
    const q = statsQuery.parse(req.query);
    const across = await acrossCompanies(req, q.allCompanies, 'dashboard.view');
    const scope = companyScope(req, across ? undefined : q.companyId);
    // the companies counted: all of the person's, the one in scope, or (super admin) every company
    const ids = across ? across.map((c) => c.companyId) : scope ? [scope] : null;

    // All ranges are DIALER-local days, so the dashboard's numbers line up
    // with the queues, the agent report, and VICIdial's own reports.
    const [dialerRow] = await db
      .select({ timezone: dialerServers.timezone })
      .from(dialerServers)
      .where(scope ? eq(dialerServers.companyId, scope) : eq(dialerServers.active, true))
      .limit(1);
    const tz = dialerRow?.timezone ?? q.tz ?? 'UTC';
    const todayLocal = utcToLocalString(new Date(), tz).slice(0, 10);

    let fromDay: string;
    let toDay: string;
    if (q.dateFrom && q.dateTo) {
      if (q.dateTo < q.dateFrom) throw new ValidationError('dateTo must not be before dateFrom');
      if ((Date.parse(q.dateTo) - Date.parse(q.dateFrom)) / 86_400_000 > 92) {
        throw new ValidationError('Range too large — pick at most 92 days');
      }
      fromDay = q.dateFrom;
      toDay = q.dateTo;
    } else {
      const days = q.days ?? 7;
      toDay = todayLocal;
      fromDay = dayMinus(todayLocal, days - 1);
    }
    const since = localToUtc(`${fromDay} 00:00:00`, tz);
    const until = localToUtc(`${toDay} 23:59:59`, tz);

    const tWhere: SQL[] = [
      sql`coalesce(${transfers.countedAt}, ${transfers.xferTime}) >= ${since}`,
      sql`coalesce(${transfers.countedAt}, ${transfers.xferTime}) <= ${until}`,
      eq(transfers.isMock, false),
      // support calls are not transfers or sales — they have their own queue
      sql`${transfers.kind} <> 'support'`,
    ];
    if (ids) tWhere.push(inArray(transfers.companyId, ids));

    const byQueue = await db
      .select({ queueStatus: transfers.queueStatus, kind: transfers.kind, n: count() })
      .from(transfers)
      .where(and(...tWhere))
      .groupBy(transfers.queueStatus, transfers.kind);

    const flagged = await db
      .select({ n: count() })
      .from(transfers)
      .where(and(...tWhere, eq(transfers.matchStatus, 'flagged')));

    // Calls QA reviews (transfer legs in this range) that have no playable
    // recording although the call ended more than 10 minutes ago. Random
    // 0-second dialer entries on unanswered dials are not counted — nothing
    // was ever recorded for those.
    const missing = await db.execute(sql`
      select count(*)::int as n
        from transfers t
        join calls c on c.id in (t.fronter_call_id, t.closer_call_id, t.sale_call_id)
       where t.is_mock = false and t.kind <> 'support'
         ${ids ? sql`and ${inIds(sql`t.company_id`, ids)}` : sql``}
         and coalesce(t.counted_at, t.xfer_time) >= ${since}
         and coalesce(t.counted_at, t.xfer_time) <= ${until}
         and coalesce(c.length_sec, 0) > 0
         -- dropped in queue with no agent (VDCL/VDAD system users): never recorded
         and upper(coalesce(c.vici_user_raw, '')) not in ('VDCL', 'VDAD')
         and c.call_date + make_interval(secs => coalesce(c.length_sec, 0)) < now() - interval '10 minutes'
         and not exists (select 1 from recordings r where r.call_id = c.id and r.status = 'available')`);
    const missingRecordings = Number((missing.rows[0] as { n?: number } | undefined)?.n ?? 0);

    const eWhere: SQL[] = [
      eq(evaluations.status, 'completed'),
      gte(evaluations.createdAt, since),
      lte(evaluations.createdAt, until),
    ];
    if (ids) eWhere.push(inArray(evaluations.companyId, ids));
    const [evalStats] = await db
      .select({ n: count(), avgPercent: avg(evaluations.percent) })
      .from(evaluations)
      .where(and(...eWhere));

    // daily trend in dialer days: fronter transfers split by where they are
    // now (closed / unclosed / no closer yet), plus all sales. Counts are
    // cast to int — Postgres bigint arrives as text and charts cannot plot it.
    const trend = await db
      .select({
        day: sql<string>`to_char(date_trunc('day', coalesce(${transfers.countedAt}, ${transfers.xferTime}) AT TIME ZONE ${tz}), 'YYYY-MM-DD')`,
        total: sql<number>`(count(*) filter (where ${transfers.kind} = 'transfer'))::int`,
        closed: sql<number>`(count(*) filter (where ${transfers.queueStatus} = 'closed'))::int`,
        transferClosed: sql<number>`(count(*) filter (where ${transfers.kind} = 'transfer' and ${transfers.queueStatus} = 'closed'))::int`,
        transferUnclosed: sql<number>`(count(*) filter (where ${transfers.kind} = 'transfer' and ${transfers.queueStatus} = 'unclosed'))::int`,
        transferOpen: sql<number>`(count(*) filter (where ${transfers.kind} = 'transfer' and ${transfers.queueStatus} = 'transfer'))::int`,
      })
      .from(transfers)
      .where(and(...tWhere))
      // ordinal grouping: the tz bind parameter would otherwise appear as two
      // different placeholders in SELECT vs GROUP BY and Postgres rejects it
      .groupBy(sql`1`)
      .orderBy(sql`1`);

    // Transfers = fronter XFERs. Closed = every sale (transfer, callback and
    // inbound), matching the dialer's SALE count. Close rate stays the
    // fronter-transfer conversion: transfers that ended in a sale.
    const totals = { transfer: 0, unclosed: 0, closed: 0, closedFromTransfers: 0, callbackSales: 0, inboundSales: 0 };
    for (const row of byQueue) {
      if (row.kind === 'support' || row.queueStatus === 'support') continue;
      if (row.kind === 'transfer') {
        totals[row.queueStatus] += row.n;
        if (row.queueStatus === 'closed') totals.closedFromTransfers += row.n;
      } else {
        totals.closed += row.n;
        if (row.kind === 'callback_sale') totals.callbackSales += row.n;
        else totals.inboundSales += row.n;
      }
    }
    const totalTransfers = totals.transfer + totals.unclosed + totals.closedFromTransfers;

    return {
      dateFrom: fromDay,
      dateTo: toDay,
      timezone: tz,
      totals: {
        transfers: totalTransfers,
        transfer: totals.transfer,
        unclosed: totals.unclosed,
        closed: totals.closed,
        closedFromTransfers: totals.closedFromTransfers,
        callbackSales: totals.callbackSales,
        inboundSales: totals.inboundSales,
        closeRate: totalTransfers > 0 ? Math.round((totals.closedFromTransfers / totalTransfers) * 1000) / 10 : 0,
        flaggedMatches: flagged[0]?.n ?? 0,
        missingRecordings,
        evaluationsCompleted: evalStats?.n ?? 0,
        avgQaScore: evalStats?.avgPercent ? Math.round(Number(evalStats.avgPercent) * 10) / 10 : null,
      },
      trend,
    };
  });
}
