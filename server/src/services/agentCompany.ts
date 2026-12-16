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

export interface AutoDecision {
  agentId: string;
  viciUser: string;
  companyId: string;
  companyName: string;
  reason: string;
}

/** numeric logins in the same block: same dialer, same length, same first digit */
const BLOCK_MIN_KNOWN = 5;
const BLOCK_MIN_SHARE = 0.8;

/**
 * Works out the company of agents nobody decided yet (home_company_source
 * is null) — run at every sync, so a new login needs no admin:
 *
 *  1. Same person elsewhere. The login does not follow its dialer's usual id
 *     pattern (or is only digits), no account of that name is on its own
 *     company's other dialers, and an older account with the same full name
 *     follows the pattern of another company's dialer. One such company →
 *     that is the agent's company. Several → the one where the user id is
 *     the same, else undecided.
 *  2. Same block. A digits-only login with no such evidence takes the
 *     company of its block (1xxx, 4xxx …) when at least BLOCK_MIN_KNOWN
 *     logins of the block are known and BLOCK_MIN_SHARE of them agree on a
 *     company other than the dialer's.
 *
 * A super admin's choice ('manual') is never touched.
 */
export async function autoAssignHomeCompanies(dialerServerId?: string): Promise<AutoDecision[]> {
  const res = await db.execute(sql`
    with pre as (
      select id, dialer_server_id, coalesce(upper(substring(vici_user from '^[A-Za-z]+')), '') as p from vici_agents
    ), dom as (
      select distinct on (dialer_server_id) dialer_server_id, p
        from (select dialer_server_id, p, count(*) as n from pre group by 1, 2) x
       order by dialer_server_id, n desc
    )
    select a.id as agent_id, a.vici_user, ods.company_id as company_id, oc.name as company_name,
           (ods.company_id = ds.company_id) as own,
           bool_or(upper(o.vici_user) = upper(a.vici_user)) as same_user,
           string_agg(distinct o.vici_user, ', ') as users
      from vici_agents a
      join pre pa on pa.id = a.id
      join dom da on da.dialer_server_id = a.dialer_server_id
      join dialer_servers ds on ds.id = a.dialer_server_id and ds.deleting_at is null
      join vici_agents o
        on o.id <> a.id and o.dialer_server_id <> a.dialer_server_id
       and lower(btrim(o.full_name)) = lower(btrim(a.full_name))
      join pre po on po.id = o.id
      join dom dd on dd.dialer_server_id = o.dialer_server_id
      join dialer_servers ods on ods.id = o.dialer_server_id and ods.deleting_at is null
      join companies oc on oc.id = ods.company_id
     where a.home_company_source is null and a.home_company_id is null and a.active
       and (pa.p = '' or pa.p <> da.p)
       and length(btrim(coalesce(a.full_name, ''))) >= 5
       and (ods.company_id = ds.company_id
            or (o.home_company_id is null and po.p <> '' and po.p = dd.p and o.created_at < a.created_at))
       ${dialerServerId ? sql`and a.dialer_server_id = ${dialerServerId}` : sql``}
     group by a.id, a.vici_user, ods.company_id, oc.name, ds.company_id`);

  interface Evidence {
    viciUser: string;
    own: boolean;
    others: { companyId: string; companyName: string; sameUser: boolean; users: string }[];
  }
  const evidence = new Map<string, Evidence>();
  for (const r of res.rows as Array<Record<string, unknown>>) {
    const id = String(r.agent_id);
    if (!evidence.has(id)) evidence.set(id, { viciUser: String(r.vici_user), own: false, others: [] });
    const e = evidence.get(id)!;
    if (r.own) e.own = true;
    else {
      e.others.push({
        companyId: String(r.company_id),
        companyName: String(r.company_name),
        sameUser: Boolean(r.same_user),
        users: String(r.users),
      });
    }
  }

  const decisions: AutoDecision[] = [];
  for (const [agentId, e] of evidence) {
    if (e.own || e.others.length === 0) continue;
    const exact = e.others.filter((o) => o.sameUser);
    const pick = e.others.length === 1 ? e.others[0] : exact.length === 1 ? exact[0] : null;
    if (!pick) continue;
    decisions.push({
      agentId,
      viciUser: e.viciUser,
      companyId: pick.companyId,
      companyName: pick.companyName,
      reason: `same name as ${pick.users} there`,
    });
  }
  await applyAuto(decisions);

  // 2. digits-only logins with no evidence of their own: the block decides
  const blocks = await db.execute(sql`
    with known as (
      select a.id, a.dialer_server_id, a.vici_user, a.home_company_source,
             case
               when a.home_company_id is not null then a.home_company_id
               when a.home_company_source = 'manual' then ds.company_id
               when exists (select 1 from vici_agents o
                              join dialer_servers ods on ods.id = o.dialer_server_id and ods.deleting_at is null
                             where o.id <> a.id and o.dialer_server_id <> a.dialer_server_id
                               and ods.company_id = ds.company_id
                               and lower(btrim(o.full_name)) = lower(btrim(a.full_name))) then ds.company_id
             end as company_id,
             ds.company_id as dialer_company_id,
             length(a.vici_user) || ':' || left(a.vici_user, 1) as block
        from vici_agents a
        join dialer_servers ds on ds.id = a.dialer_server_id and ds.deleting_at is null
       where a.active and a.vici_user ~ '^[0-9]{3,}$'
         ${dialerServerId ? sql`and a.dialer_server_id = ${dialerServerId}` : sql``}
    ), tally as (
      select dialer_server_id, block, company_id, count(*) as n,
             sum(count(*)) over (partition by dialer_server_id, block) as known_total
        from known where company_id is not null
       group by dialer_server_id, block, company_id
    )
    select k.id as agent_id, k.vici_user, t.company_id, c.name as company_name, t.n::int as n, t.known_total::int as total
      from known k
      join tally t on t.dialer_server_id = k.dialer_server_id and t.block = k.block
      join companies c on c.id = t.company_id
     where k.company_id is null and k.home_company_source is null
       and t.company_id <> k.dialer_company_id
       and t.known_total >= ${BLOCK_MIN_KNOWN} and t.n >= ${BLOCK_MIN_SHARE} * t.known_total`);
  const byBlock: AutoDecision[] = (blocks.rows as Array<Record<string, unknown>>).map((r) => ({
    agentId: String(r.agent_id),
    viciUser: String(r.vici_user),
    companyId: String(r.company_id),
    companyName: String(r.company_name),
    reason: `${r.n} of ${r.total} known logins in its number block are ${r.company_name}`,
  }));
  await applyAuto(byBlock);
  return [...decisions, ...byBlock];
}

async function applyAuto(decisions: AutoDecision[]): Promise<void> {
  for (const d of decisions) {
    const set = await db.execute(sql`
      update vici_agents set home_company_id = ${d.companyId}, home_company_source = 'auto'
       where id = ${d.agentId} and home_company_source is null and home_company_id is null`);
    if (!set.rowCount) continue;
    await db.execute(sql`
      insert into audit_logs (company_id, action, entity_type, entity_id, after)
      select company_id, 'agent.set_company_auto', 'vici_agent', id::text,
             ${JSON.stringify({ homeCompanyId: d.companyId, companyName: d.companyName, reason: d.reason })}::jsonb
        from vici_agents where id = ${d.agentId}`);
  }
}
