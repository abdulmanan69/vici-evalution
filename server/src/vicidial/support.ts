import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { config } from '../config.js';
import type { DialerConnection } from './types.js';
import type { ViciDbClient } from './dbClient.js';
import { localToUtc, utcToLocalString } from './timezone.js';

/**
 * Support queue (customer-support in-groups).
 *
 * Customers who already bought call a support line that is FORWARDED to the
 * dialer, so most calls arrive from the forwarding number on one shared lead
 * and the dialer never learns who is calling. The agent therefore types the
 * customer's number into the dialer's call notes ("Call Notes Per Call" on
 * the campaign); this module lists every answered support call and reads
 * those notes, so a reviewer can evaluate the call and find the customer's
 * earlier calls and sale.
 */

/** Last ten digits of a phone number, or null when it has fewer. */
export function phoneKey(value: string | null | undefined): string | null {
  const digits = (value ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

/**
 * The customer's phone number in an agent's note: the first 10-digit number
 * (US style, any punctuation, optional leading 1) that is not one of the
 * line's own numbers. Longer digit runs (policy or card numbers) are skipped.
 */
export function extractCustomerPhone(note: string | null | undefined, exclude: Iterable<string> = []): string | null {
  if (!note) return null;
  const skip = new Set<string>();
  for (const e of exclude) {
    const k = phoneKey(e);
    if (k) skip.add(k);
  }
  const re = /(?<!\d)(?:\+?1[\s.\-]?)?\(?(\d{3})\)?[\s.\-]?(\d{3})[\s.\-]?(\d{4})(?!\d)/g;
  for (const m of note.matchAll(re)) {
    const key = `${m[1]}${m[2]}${m[3]}`;
    // area codes and exchanges never start with 0 or 1
    if (/^[01]/.test(key) || /^[01]/.test(m[2])) continue;
    if (!skip.has(key)) return key;
  }
  return null;
}

export interface SupportCallRef {
  transferId: string;
  uniqueId: string | null;
  leadId: number | null;
  startMs: number;
  endMs: number;
}

export interface SupportNote {
  leadId: number | null;
  viciId: string | null;
  atMs: number;
  text: string;
}

/**
 * Which call a note belongs to: the call it names (vicidial_id), else the
 * latest call on the same lead that had started before the note was saved —
 * agents save notes while on the call or when they disposition it, so a note
 * later than 30 minutes after the call ended belongs to no call here.
 */
export function assignNotes(callRefs: SupportCallRef[], notes: SupportNote[]): Map<string, string> {
  const byUid = new Map<string, SupportCallRef>();
  for (const c of callRefs) if (c.uniqueId) byUid.set(c.uniqueId, c);
  const sorted = [...callRefs].sort((a, b) => b.startMs - a.startMs);
  const parts = new Map<string, Array<{ at: number; text: string }>>();
  for (const n of notes) {
    const text = n.text.trim();
    if (!text) continue;
    let target = n.viciId ? byUid.get(n.viciId) : undefined;
    if (!target && n.leadId != null) {
      target = sorted.find(
        (c) => c.leadId === n.leadId && c.startMs - 60_000 <= n.atMs && n.atMs <= c.endMs + 30 * 60_000,
      );
    }
    if (!target) continue;
    const list = parts.get(target.transferId) ?? [];
    if (!list.some((p) => p.text === text)) list.push({ at: n.atMs, text });
    parts.set(target.transferId, list);
  }
  const out = new Map<string, string>();
  for (const [id, list] of parts) {
    out.set(
      id,
      list
        .sort((a, b) => a.at - b.at)
        .map((p) => p.text)
        .join('\n'),
    );
  }
  return out;
}

const windowDays = (): number => (config.RETENTION_DAYS > 0 ? config.RETENTION_DAYS : 120);

/**
 * Numbers that are the forwarding line itself, not a customer: a caller ID
 * that carries a large share of a dialer's support calls.
 */
async function forwardingNumbers(dialerServerId: string): Promise<string[]> {
  const r = await db.execute(sql`
    with s as (
      select right(regexp_replace(coalesce(phone_number, ''), '[^0-9]', '', 'g'), 10) as k
        from transfers
       where dialer_server_id = ${dialerServerId} and kind = 'support' and is_mock = false
    )
    select k from s where length(k) = 10
     group by k
    having count(*) >= 5 and count(*) >= 0.2 * (select count(*) from s)`);
  return (r.rows as Array<{ k: string }>).map((x) => x.k);
}

/**
 * Lists answered calls of this dialer's support in-groups in the Support
 * queue and fills in the customer's number. Returns counts for the sync log.
 * `vdb` is null on API-only dialers: calls are still listed, notes are not read.
 */
export async function syncSupportCalls(
  conn: DialerConnection,
  vdb: ViciDbClient | null,
  opts: { full?: boolean } = {},
): Promise<{ added: number; notes: number; numbers: number }> {
  const result = { added: 0, notes: 0, numbers: 0 };
  const groups = await db.execute(
    sql`select id from ingroups where dialer_server_id = ${conn.id} and is_support = true`,
  );
  if (groups.rows.length === 0) return result;

  const since = new Date(Date.now() - windowDays() * 86_400_000);
  // one entry per answered call; queue drops (no agent) have nothing to review
  const inserted = await db.execute(sql`
    insert into transfers (company_id, dialer_server_id, kind, closer_call_id, xfer_time, phone_number,
                           vici_lead_id, closer_lead_id, match_status, match_method, match_confidence,
                           match_notes, queue_status)
    select c.company_id, c.dialer_server_id, 'support'::transfer_kind, c.id, c.call_date, c.phone_number,
           c.vici_lead_id, c.vici_lead_id, 'matched'::match_status, 'support', 100,
           'customer support call', 'support'::queue_status
      from calls c
      join ingroups g on g.id = c.ingroup_id and g.is_support = true
     where c.dialer_server_id = ${conn.id} and c.is_mock = false
       and c.source = 'vicidial_closer_log'
       and c.call_date >= ${since}
       and coalesce(c.length_sec, 0) > 0
       and upper(coalesce(c.vici_user_raw, '')) not in ('', 'VDCL', 'VDAD')
       and not exists (select 1 from transfers t where t.closer_call_id = c.id and t.kind = 'support')
    on conflict do nothing`);
  result.added = inserted.rowCount ?? 0;

  const forwarding = await forwardingNumbers(conn.id);

  // notes the agents typed: recent ones every sync, the whole window on a full sync
  if (vdb) {
    const lookback = new Date(Date.now() - (opts.full ? windowDays() : 3) * 86_400_000);
    const rows = await db.execute(sql`
      select t.id, t.vici_lead_id, t.customer_phone_source, t.support_notes,
             c.vici_uniqueid, c.call_date, c.length_sec
        from transfers t
        join calls c on c.id = t.closer_call_id
       where t.dialer_server_id = ${conn.id} and t.kind = 'support' and t.is_mock = false
         and t.xfer_time >= ${lookback}`);
    const list = rows.rows as Array<{
      id: string;
      vici_lead_id: string | number | null;
      customer_phone_source: string | null;
      support_notes: string | null;
      vici_uniqueid: string | null;
      call_date: string | Date;
      length_sec: number | null;
    }>;
    const refs: SupportCallRef[] = list.map((r) => {
      const startMs = new Date(r.call_date).getTime();
      return {
        transferId: r.id,
        uniqueId: r.vici_uniqueid,
        leadId: r.vici_lead_id == null ? null : Number(r.vici_lead_id),
        startMs,
        endMs: startMs + (r.length_sec ?? 0) * 1000,
      };
    });
    const leadIds = [...new Set(refs.map((r) => r.leadId).filter((n): n is number => n != null && n > 0))];
    if (leadIds.length > 0) {
      const raw = await vdb.fetchCallNotesForLeads(
        leadIds.slice(0, 500),
        utcToLocalString(new Date(lookback.getTime() - 3_600_000), conn.timezone),
        2000,
      );
      const notes: SupportNote[] = raw.map((n) => ({
        leadId: n.lead_id == null ? null : Number(n.lead_id),
        viciId: n.vicidial_id == null || n.vicidial_id === '' ? null : String(n.vicidial_id),
        atMs: localToUtc(dialerTime(n.call_date), conn.timezone).getTime(),
        text: n.call_notes == null ? '' : String(n.call_notes),
      }));
      const byTransfer = assignNotes(refs, notes);
      const current = new Map(list.map((r) => [r.id, r]));
      for (const [transferId, text] of byTransfer) {
        const row = current.get(transferId);
        if (!row) continue;
        const clipped = text.slice(0, 4000);
        const phone = extractCustomerPhone(clipped, forwarding);
        const setPhone = phone != null && row.customer_phone_source !== 'manual';
        if (row.support_notes === clipped && !setPhone) continue;
        await db.execute(sql`
          update transfers
             set support_notes = ${clipped},
                 customer_phone = case when ${setPhone} then ${phone} else customer_phone end,
                 customer_phone_source = case when ${setPhone} then 'notes' else customer_phone_source end,
                 updated_at = case when support_notes is distinct from ${clipped} then now() else updated_at end
           where id = ${transferId}`);
        if (row.support_notes !== clipped) result.notes += 1;
      }
    }
  }

  // a number first taken for a customer's that turned out to be the forwarding line
  // (a new line's first calls, before it had carried enough to tell)
  await db.execute(sql`
    update transfers
       set customer_phone = null, customer_phone_source = null
     where dialer_server_id = ${conn.id} and kind = 'support' and customer_phone_source = 'caller_id'
       and customer_phone = any(${sql.raw(pgTextArray(forwarding))})`);

  // a call that was not forwarded carries the customer's own number
  const direct = await db.execute(sql`
    update transfers
       set customer_phone = right(regexp_replace(phone_number, '[^0-9]', '', 'g'), 10),
           customer_phone_source = 'caller_id'
     where dialer_server_id = ${conn.id} and kind = 'support' and is_mock = false
       and customer_phone is null and customer_phone_source is null
       and length(regexp_replace(coalesce(phone_number, ''), '[^0-9]', '', 'g')) >= 10
       and not (right(regexp_replace(phone_number, '[^0-9]', '', 'g'), 10) = any(${sql.raw(pgTextArray(forwarding))}))`);
  result.numbers = direct.rowCount ?? 0;
  return result;
}

/** mysql2 returns DATETIME as a Date or a 'YYYY-MM-DD HH:MM:SS' string, by connection setting. */
function dialerTime(value: unknown): string {
  if (value instanceof Date) {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${p(value.getMonth() + 1)}-${p(value.getDate())} ${p(value.getHours())}:${p(value.getMinutes())}:${p(value.getSeconds())}`;
  }
  return String(value ?? '');
}

/** A Postgres text[] literal of digit-only strings (safe to inline: digits only). */
function pgTextArray(values: string[]): string {
  const clean = values.filter((v) => /^\d{10}$/.test(v));
  return clean.length === 0 ? `'{}'::text[]` : `array[${clean.map((v) => `'${v}'`).join(',')}]::text[]`;
}
