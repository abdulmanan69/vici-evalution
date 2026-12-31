import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { dialerServers } from '../db/schema.js';
import { opsLog } from '../lib/opsLog.js';
import { ViciApiClient } from '../vicidial/apiClient.js';
import { toConnection } from '../vicidial/credentials.js';
import { getPooledDbClient } from '../vicidial/dbPool.js';

/**
 * Listening to a live call in the browser needs a web phone on the dialer
 * that nobody else signs in on. This creates those phones through the
 * dialer's own API: two per telephony server that already runs web phones,
 * copied from how that server's web phones are set, with random passwords
 * that are never logged. A phone the dialer did not set up as a web phone is
 * removed again. Running it twice is safe: phones that exist are reused.
 */

export const LISTEN_PHONE_PREFIX = 'QALISTEN';
const PER_SERVER = 2;
/** extension, dial plan number and voicemail box of a listen phone: six digits no dialer phone uses */
const NUMBER_BASES = [679901, 579901, 479901];

export interface ListenPhoneSetup {
  dialer: string;
  created: string[];
  reused: string[];
  pool: string[];
  problems: string[];
}

const isListenPhone = (login: string): boolean => login.toUpperCase().startsWith(LISTEN_PHONE_PREFIX);
const poolOf = (raw: string | null): string[] =>
  (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
const yes = (v: unknown): boolean => String(v ?? '').toUpperCase() === 'Y';

export async function setUpListenPhones(dialerId: string): Promise<ListenPhoneSetup> {
  const [row] = await db.select().from(dialerServers).where(eq(dialerServers.id, dialerId));
  if (!row || row.deletingAt) throw new Error('Dialer not found');
  const out: ListenPhoneSetup = { dialer: row.name, created: [], reused: [], pool: poolOf(row.listenPhones), problems: [] };
  const conn = toConnection(row);
  const client = getPooledDbClient(conn);
  if (!client) {
    out.problems.push('This dialer has no database access, so its phones cannot be read');
    return out;
  }
  if (!conn.apiUser || !conn.apiPass) {
    out.problems.push('This dialer has no API user set');
    return out;
  }
  const api = new ViciApiClient(conn);
  const servers = await client.listenServers();
  if (servers.length === 0) {
    out.problems.push('No telephony server of this dialer runs web phones with a secure web socket');
    return out;
  }
  const wanted = servers.flatMap((s, si) =>
    Array.from({ length: PER_SERVER }, (_, n) => ({ login: `${LISTEN_PHONE_PREFIX}${si + 1}${n + 1}`, server: s })),
  );
  const existing = new Map((await client.fetchPhones(wanted.map((w) => w.login))).map((p) => [String(p.login).toUpperCase(), p]));
  const numbers = await client.freePhoneNumbers(
    NUMBER_BASES.flatMap((b) => Array.from({ length: 30 }, (_, i) => String(b + i))),
  );
  const good: string[] = [];
  const refresh = new Set<string>();
  for (const w of wanted) {
    const have = existing.get(w.login);
    if (have) {
      if (yes(have.active) && yes(have.is_webphone)) {
        good.push(w.login);
        out.reused.push(w.login);
      } else out.problems.push(`${w.login} exists on the dialer but is not an active web phone`);
      continue;
    }
    const number = numbers.shift();
    if (!number) {
      out.problems.push(`No free number left for ${w.login}`);
      continue;
    }
    const web = { is_webphone: 'Y', webphone_auto_answer: 'Y', template_id: w.server.templateId };
    try {
      await api.addPhone({
        extension: number,
        dialplan_number: number,
        voicemail_id: number,
        phone_login: w.login,
        phone_pass: randomBytes(12).toString('hex'),
        server_ip: w.server.serverIp,
        protocol: w.server.protocol,
        registration_password: randomBytes(12).toString('hex'),
        phone_full_name: `QA listen ${w.login.slice(LISTEN_PHONE_PREFIX.length)}`,
        local_gmt: w.server.localGmt,
        outbound_cid: '0000000000',
        phone_context: w.server.phoneContext,
        admin_user_group: '---ALL---',
        ...web,
      });
      let [made] = await client.fetchPhones([w.login]);
      if (made && (!yes(made.is_webphone) || String(made.template_id ?? '') !== w.server.templateId)) {
        // an older dialer build ignores the web phone fields on creation
        await api.updatePhone({ extension: number, server_ip: w.server.serverIp, ...web }).catch(() => undefined);
        [made] = await client.fetchPhones([w.login]);
      }
      if (!made || !yes(made.is_webphone) || String(made.template_id ?? '') !== w.server.templateId) {
        if (made) await api.updatePhone({ extension: number, server_ip: w.server.serverIp, delete_phone: 'Y' }).catch(() => undefined);
        out.problems.push(`${w.login}: the dialer did not set it up as a web phone, so it was removed again`);
        continue;
      }
      good.push(w.login);
      out.created.push(w.login);
      refresh.add(w.server.serverIp);
    } catch (err) {
      out.problems.push(`${w.login}: ${err instanceof Error ? err.message.slice(0, 200) : 'the dialer refused'}`);
    }
  }
  if (refresh.size > 0) {
    // a new phone can register once its server has rebuilt its phone list
    const pending = await client.serversRebuilding().catch(() => [] as string[]);
    if ([...refresh].some((ip) => !pending.includes(ip))) {
      await api.serverRefresh().catch((err: Error) => out.problems.push(`Server refresh: ${err.message.slice(0, 200)}`));
    }
  }
  if (good.length > 0) {
    // the dedicated phones first; whatever a super admin had chosen stays behind them
    const pool = [...good, ...out.pool.filter((p) => !good.some((g) => g.toUpperCase() === p.toUpperCase()))].slice(0, 20);
    await db.update(dialerServers).set({ listenPhones: pool.join(','), updatedAt: new Date() }).where(eq(dialerServers.id, dialerId));
    out.pool = pool;
  }
  opsLog(out.problems.length > 0 ? 'warn' : 'info', 'listen phones set up', { ...out });
  return out;
}

/** Dialers that have no dedicated listen phone yet get theirs, one dialer at a time. */
export async function setUpListenPhonesWhereMissing(only?: string[]): Promise<void> {
  const rows = await db
    .select({ id: dialerServers.id, name: dialerServers.name, listenPhones: dialerServers.listenPhones })
    .from(dialerServers)
    .where(and(sql`${dialerServers.deletingAt} is null`, eq(dialerServers.active, true)));
  for (const r of rows) {
    if (only && !only.includes(r.name)) continue;
    if (poolOf(r.listenPhones).some(isListenPhone)) continue;
    try {
      await setUpListenPhones(r.id);
    } catch (err) {
      opsLog('warn', 'listen phones set up failed', { dialer: r.name, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
    }
  }
}
