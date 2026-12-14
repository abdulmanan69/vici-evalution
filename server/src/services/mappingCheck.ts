import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { companies, dialerServers, dispositionMappings } from '../db/schema.js';
import { toConnection } from '../vicidial/credentials.js';
import { ViciDbClient } from '../vicidial/dbClient.js';

/**
 * Compares what the dialers themselves say about their statuses with the
 * company's disposition mappings, so a sale status nobody mapped is noticed
 * instead of sitting in the Unclosed queue. It only reports: a mapping is
 * still added by a person, never by a status name alone.
 */

export interface StatusInfo {
  /** every name the dialer gives this code (campaigns may name it differently) */
  names: string[];
  /** the dialer's own "sale" flag is set on it */
  saleFlag: boolean;
}

export interface StatusUsage {
  dialerId: string;
  status: string;
  calls: number;
  lastSeen: string | null;
}

export interface MappingIssue {
  kind: 'sale_not_mapped' | 'unknown_code';
  code: string;
  names: string[];
  dialerId: string | null;
  dialerName: string | null;
  calls: number;
  lastSeen: string | null;
  message: string;
}

/** "Post Date Sale", "Sale Made", "sold" — but not "No Sale". */
export function looksLikeSale(info: StatusInfo): boolean {
  if (info.saleFlag) return true;
  return info.names.some((n) => {
    const name = n.toLowerCase();
    if (/\b(no|not|non|lost|cancel\w*|declin\w*|fail\w*|reject\w*|refus\w*)\s+(a\s+)?sale/.test(name)) return false;
    return /\bsales?\b|\bsold\b|post\s*dat/.test(name);
  });
}

export function findMappingIssues(input: {
  mappings: { dispositionCode: string; meaning: string; active: boolean; dialerServerId: string | null }[];
  usage: StatusUsage[];
  /** dialer id → upper-case code → what the dialer says about it */
  statuses: Map<string, Map<string, StatusInfo>>;
  dialerNames: Map<string, string>;
  /** dialers whose settings could not be read: no "unknown code" verdicts then */
  unreadable: string[];
}): MappingIssue[] {
  const issues: MappingIssue[] = [];
  const active = input.mappings.filter((m) => m.active);
  const mapped = new Set(active.map((m) => m.dispositionCode.trim().toUpperCase()));

  for (const u of input.usage) {
    const code = u.status.trim().toUpperCase();
    if (!code || mapped.has(code)) continue;
    const info = input.statuses.get(u.dialerId)?.get(code);
    if (!info || !looksLikeSale(info)) continue;
    const dialerName = input.dialerNames.get(u.dialerId) ?? null;
    issues.push({
      kind: 'sale_not_mapped',
      code,
      names: info.names,
      dialerId: u.dialerId,
      dialerName,
      calls: u.calls,
      lastSeen: u.lastSeen,
      message: `${code} ("${info.names[0] ?? code}") on ${dialerName ?? 'a dialer'} looks like a sale but has no mapping: ${u.calls} call${u.calls === 1 ? '' : 's'} in the last 30 days are not counted as sales.`,
    });
  }

  if (input.unreadable.length === 0 && input.statuses.size > 0) {
    for (const m of active) {
      if (m.meaning !== 'transfer' && m.meaning !== 'sale') continue;
      const code = m.dispositionCode.trim().toUpperCase();
      const known = [...input.statuses.entries()].some(
        ([dialerId, codes]) => (!m.dialerServerId || m.dialerServerId === dialerId) && codes.has(code),
      );
      if (known) continue;
      issues.push({
        kind: 'unknown_code',
        code,
        names: [],
        dialerId: m.dialerServerId,
        dialerName: m.dialerServerId ? (input.dialerNames.get(m.dialerServerId) ?? null) : null,
        calls: 0,
        lastSeen: null,
        message: `${code} is mapped as ${m.meaning} but no dialer of this company has a status with that code. Check the spelling.`,
      });
    }
  }
  return issues.sort((a, b) => b.calls - a.calls || a.code.localeCompare(b.code));
}

const TTL_MS = 30 * 60 * 1000;
const cache = new Map<string, { at: number; codes: Map<string, StatusInfo> }>();

/** The dialer's status list, kept for 30 minutes so the check costs it nothing. */
async function dialerStatuses(dialerId: string): Promise<Map<string, StatusInfo> | null> {
  const hit = cache.get(dialerId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.codes;
  const [dialer] = await db.select().from(dialerServers).where(eq(dialerServers.id, dialerId));
  if (!dialer) return null;
  const conn = toConnection(dialer);
  if (!conn.db) return null;
  const vdb = new ViciDbClient(conn);
  try {
    const rows = await vdb.fetchStatusNames();
    const codes = new Map<string, StatusInfo>();
    for (const r of rows) {
      const code = r.status.trim().toUpperCase();
      if (!code) continue;
      const info = codes.get(code) ?? { names: [], saleFlag: false };
      const name = r.name.trim();
      if (name && !info.names.some((n) => n.toLowerCase() === name.toLowerCase())) info.names.push(name);
      if (r.sale) info.saleFlag = true;
      codes.set(code, info);
    }
    cache.set(dialerId, { at: Date.now(), codes });
    return codes;
  } catch {
    return null;
  } finally {
    await vdb.close();
  }
}

export interface CompanyMappingCheck {
  companyId: string;
  companyName: string;
  issues: MappingIssue[];
  /** dialers whose settings could not be read right now */
  unreadable: string[];
  /** calls of the last 24 hours that link to no campaign / no in-group */
  unlinked: { withoutCampaign: number; withoutIngroup: number };
}

export async function mappingCheck(companyId: string | null): Promise<CompanyMappingCheck[]> {
  const companyRows = await db
    .select({ id: companies.id, name: companies.name })
    .from(companies)
    .where(companyId ? eq(companies.id, companyId) : undefined);
  const dialers = await db
    .select({ id: dialerServers.id, name: dialerServers.name, companyId: dialerServers.companyId })
    .from(dialerServers)
    .where(isNull(dialerServers.deletingAt));
  const dialerNames = new Map(dialers.map((d) => [d.id, d.name]));
  const out: CompanyMappingCheck[] = [];

  for (const company of companyRows) {
    const own = dialers.filter((d) => d.companyId === company.id);
    if (own.length === 0) continue;
    const mappings = await db
      .select()
      .from(dispositionMappings)
      .where(and(eq(dispositionMappings.companyId, company.id)));

    // statuses the closers really used: on the closer leg of this company's
    // transfers (that leg may sit on another company's dialer), and on every
    // closer call of its own dialers (a sale with no transfer behind it)
    const used = await db.execute(sql`
      select dialer_id, status, sum(n)::int as calls, max(last_seen) as last_seen from (
        select cc.dialer_server_id as dialer_id, upper(cc.status) as status, count(*) as n, max(cc.call_date) as last_seen
          from transfers t join calls cc on cc.id = t.closer_call_id
         where t.company_id = ${company.id} and t.kind = 'transfer' and t.is_mock = false
           and cc.call_date > now() - interval '30 days' and cc.status is not null
         group by 1, 2
        union all
        select c.dialer_server_id, upper(c.status), count(*), max(c.call_date)
          from calls c
         where c.company_id = ${company.id} and c.source = 'vicidial_closer_log' and c.is_mock = false
           and c.length_sec > 0 and c.call_date > now() - interval '30 days' and c.status is not null
           and not exists (select 1 from transfers t where t.closer_call_id = c.id and t.kind = 'transfer')
         group by 1, 2
      ) u group by 1, 2`);
    const usage: StatusUsage[] = (used.rows as Record<string, unknown>[]).map((r) => ({
      dialerId: String(r.dialer_id),
      status: String(r.status),
      calls: Number(r.calls),
      lastSeen: r.last_seen ? new Date(r.last_seen as string).toISOString() : null,
    }));

    const statuses = new Map<string, Map<string, StatusInfo>>();
    const unreadable: string[] = [];
    for (const dialerId of new Set([...own.map((d) => d.id), ...usage.map((u) => u.dialerId)])) {
      const codes = await dialerStatuses(dialerId);
      if (codes) statuses.set(dialerId, codes);
      else unreadable.push(dialerNames.get(dialerId) ?? dialerId);
    }

    const unlinked = await db.execute(sql`
      select count(*) filter (where source <> 'vicidial_closer_log' and campaign_id is null)::int as without_campaign,
             count(*) filter (where source = 'vicidial_closer_log' and ingroup_id is null)::int as without_ingroup
        from calls
       where company_id = ${company.id} and is_mock = false and call_date > now() - interval '24 hours'`);
    const u = (unlinked.rows[0] ?? {}) as Record<string, unknown>;

    out.push({
      companyId: company.id,
      companyName: company.name,
      issues: findMappingIssues({ mappings, usage, statuses, dialerNames, unreadable }),
      unreadable,
      unlinked: { withoutCampaign: Number(u.without_campaign ?? 0), withoutIngroup: Number(u.without_ingroup ?? 0) },
    });
  }
  return out;
}
