import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';

/**
 * Agents of one company on another company's dialer.
 *
 * A dialer belongs to one company, and so does every call on it. When a
 * sister company's agents log in to that dialer, their transfers are still
 * their own company's work: the agent carries a "home company"
 * (vici_agents.home_company_id) and each fronter transfer belongs to the
 * fronter's company — queues, counts, task assignment and reviews follow.
 *
 * Only fronter transfers move. Sales with no fronter and support calls stay
 * with the dialer's company, so its Closed count still equals the dialer's.
 * A transfer somebody already evaluated (or started to) stays where that
 * review was done.
 */

export interface RehomeResult {
  moved: number;
  tasksCancelled: number;
}

/**
 * Puts every fronter transfer in its fronter's company: the agent's home
 * company, else the dialer's. Runs after each sync of a dialer and when an
 * agent's company is changed; clearing the company moves the calls back.
 */
export async function rehomeTransfers(opts: { dialerServerId?: string } = {}): Promise<RehomeResult> {
  const onDialer = opts.dialerServerId ? sql`and t2.dialer_server_id = ${opts.dialerServerId}` : sql``;
  const moved = await db.execute(sql`
    update transfers t
       set company_id = x.target, updated_at = now()
      from (
        select t2.id, coalesce(va.home_company_id, ds.company_id) as target
          from transfers t2
          join dialer_servers ds on ds.id = t2.dialer_server_id
          join calls fc on fc.id = t2.fronter_call_id
          left join vici_agents va on va.id = fc.vici_agent_id
         where t2.kind = 'transfer' and t2.is_mock = false
           and t2.company_id <> coalesce(va.home_company_id, ds.company_id)
           ${onDialer}
           and not exists (select 1 from evaluations e where e.transfer_id = t2.id)
      ) x
     where t.id = x.id
    returning t.id, t.queue_status`);
  const rows = moved.rows as Array<{ id: string; queue_status: string }>;
  if (rows.length === 0) return { moved: 0, tasksCancelled: 0 };

  let tasksCancelled = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const ids = sql.join(
      rows.slice(i, i + 500).map((r) => sql`${r.id}::uuid`),
      sql`, `,
    );
    // tasks given in the company the call just left: its reviewers no longer
    // reach the call, so the unfinished ones are withdrawn
    const cancelled = await db.execute(sql`
      update qa_assignments a
         set status = 'cancelled', updated_at = now()
        from transfers t
       where t.id = a.transfer_id and a.transfer_id in (${ids})
         and a.company_id <> t.company_id and a.status in ('open', 'in_progress')`);
    tasksCancelled += cancelled.rowCount ?? 0;
    await db.execute(sql`
      insert into transfer_events (transfer_id, from_status, to_status, reason)
      select t.id, t.queue_status, t.queue_status,
             'moved to ' || c.name || ': the fronter works for this company'
        from transfers t join companies c on c.id = t.company_id
       where t.id in (${ids})`);
  }
  return { moved: rows.length, tasksCancelled };
}

/** Companies other than the dialer's own that hold recent transfers of this dialer. */
export async function guestCompaniesOf(dialerServerId: string, ownCompanyId: string): Promise<string[]> {
  const res = await db.execute(sql`
    select distinct company_id from transfers
     where dialer_server_id = ${dialerServerId} and company_id <> ${ownCompanyId}
       and kind = 'transfer' and is_mock = false and xfer_time > now() - interval '8 days'`);
  return (res.rows as Array<{ company_id: string }>).map((r) => r.company_id);
}

export interface HomeSuggestion {
  agentId: string;
  viciUser: string;
  fullName: string | null;
  dialerName: string;
  dialerCompanyId: string;
  /** companies with an agent of the same name on their own dialers */
  candidates: { companyId: string; companyName: string; users: string[] }[];
}

/**
 * Agents with no home company who transferred calls lately and look like a
 * guest login of another company's agent:
 *  - their user id does not follow their dialer's usual pattern (the most
 *    common letter prefix there, e.g. WTI…), or is only digits;
 *  - an older account with the same full name sits on another company's
 *    dialer and does follow that dialer's usual pattern;
 *  - no account of that name is on their own company's other dialers.
 * A hint for the admin, never applied by itself: two people can share a name.
 */
export async function homeCompanySuggestions(dialerServerId?: string): Promise<HomeSuggestion[]> {
  const res = await db.execute(sql`
    with pre as (
      select id, dialer_server_id, coalesce(upper(substring(vici_user from '^[A-Za-z]+')), '') as p from vici_agents
    ), dom as (
      select distinct on (dialer_server_id) dialer_server_id, p
        from (select dialer_server_id, p, count(*) as n from pre group by 1, 2) x
       order by dialer_server_id, n desc
    )
    select a.id as agent_id, a.vici_user, a.full_name, ds.name as dialer_name, ds.company_id as dialer_company_id,
           oc.id as company_id, oc.name as company_name,
           array_agg(distinct o.vici_user order by o.vici_user) as users
      from vici_agents a
      join pre pa on pa.id = a.id
      join dom da on da.dialer_server_id = a.dialer_server_id
      join dialer_servers ds on ds.id = a.dialer_server_id and ds.deleting_at is null
      join vici_agents o
        on o.id <> a.id and o.dialer_server_id <> a.dialer_server_id and o.home_company_id is null
       and lower(btrim(o.full_name)) = lower(btrim(a.full_name))
       and o.created_at < a.created_at
      join pre po on po.id = o.id
      join dom dd on dd.dialer_server_id = o.dialer_server_id
      join dialer_servers ods on ods.id = o.dialer_server_id and ods.deleting_at is null
      join companies oc on oc.id = ods.company_id
     where a.home_company_id is null and a.active
       and (pa.p = '' or pa.p <> da.p)
       -- an own-company twin always counts (it rules the agent out below)
       and (ods.company_id = ds.company_id or (po.p <> '' and po.p = dd.p))
       and length(btrim(coalesce(a.full_name, ''))) >= 5
       and exists (select 1 from transfers t join calls fc on fc.id = t.fronter_call_id
                    where fc.vici_agent_id = a.id and t.kind = 'transfer'
                      and t.xfer_time > now() - interval '30 days')
       ${dialerServerId ? sql`and a.dialer_server_id = ${dialerServerId}` : sql``}
     group by a.id, a.vici_user, a.full_name, ds.name, ds.company_id, oc.id, oc.name
     order by ds.name, a.vici_user`);
  const byAgent = new Map<string, HomeSuggestion>();
  const sameCompany = new Set<string>();
  for (const r of res.rows as Array<Record<string, unknown>>) {
    const id = String(r.agent_id);
    if (r.company_id === r.dialer_company_id) {
      sameCompany.add(id);
      continue;
    }
    if (!byAgent.has(id)) {
      byAgent.set(id, {
        agentId: id,
        viciUser: String(r.vici_user),
        fullName: (r.full_name as string | null) ?? null,
        dialerName: String(r.dialer_name),
        dialerCompanyId: String(r.dialer_company_id),
        candidates: [],
      });
    }
    byAgent.get(id)!.candidates.push({
      companyId: String(r.company_id),
      companyName: String(r.company_name),
      users: r.users as string[],
    });
  }
  return [...byAgent.values()].filter((s) => !sameCompany.has(s.agentId));
}
