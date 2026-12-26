import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { dialerServers, roles, users, viciAgents } from '../db/schema.js';
import { ROLE_PRESETS } from '../auth/permissions.js';
import { hashPassword } from '../lib/crypto.js';
import { toConnection } from '../vicidial/credentials.js';
import { getPooledDbClient } from '../vicidial/dbPool.js';

/**
 * Agent portal sign-in: an agent types the id and password they use on the
 * dialer. The password is checked against the dialer itself, right now, and
 * then forgotten — it is never stored, logged or returned.
 *
 * The first successful sign-in creates the agent's portal account (role
 * "agent", tied to their dialer agent); later ones reuse it.
 */

export type AgentLoginResult =
  | { ok: true; userId: string; companyId: string; viciAgentId: string }
  /** the same id and password work on several dialers — the agent says which */
  | { ok: false; reason: 'choose'; choices: { dialerId: string; dialerName: string }[] }
  /** none of the agent's dialers could be asked right now */
  | { ok: false; reason: 'unavailable' }
  | { ok: false; reason: 'invalid' };

/** Compares two secrets without leaking where they differ. */
export function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/** What the dialer says about a typed password: right, wrong, or cannot tell. */
export function checkDialerPassword(
  row: { pass: string | null; active: string | null } | null,
  typed: string,
): 'ok' | 'wrong' {
  if (!row || String(row.active ?? '').toUpperCase() !== 'Y') return 'wrong';
  const stored = row.pass == null ? '' : String(row.pass);
  // an empty stored password (dialers that keep only a hash) can never match
  if (stored.length === 0 || typed.length === 0) return 'wrong';
  return sameSecret(stored, typed) ? 'ok' : 'wrong';
}

async function agentRoleId(companyId: string): Promise<string> {
  const [existing] = await db
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.companyId, companyId), eq(roles.name, 'agent')));
  if (existing) return existing.id;
  const [made] = await db
    .insert(roles)
    .values({
      companyId,
      name: 'agent',
      description: ROLE_PRESETS.agent.description,
      permissions: ROLE_PRESETS.agent.permissions,
      isSystem: true,
    })
    .returning({ id: roles.id });
  return made.id;
}

type AgentRow = typeof viciAgents.$inferSelect;

/** The agent's portal account, made on first sign-in. Null = it was disabled. */
async function ensurePortalUser(agent: AgentRow): Promise<string | null> {
  const companyId = agent.homeCompanyId ?? agent.companyId;
  const roleId = await agentRoleId(companyId);
  const name = agent.fullName?.trim() || agent.viciUser;
  const [existing] = await db.select().from(users).where(eq(users.viciAgentId, agent.id));
  if (existing) {
    if (existing.status !== 'active') return null;
    if (existing.name !== name || existing.companyId !== companyId || existing.roleId !== roleId) {
      await db.update(users).set({ name, companyId, roleId, updatedAt: new Date() }).where(eq(users.id, existing.id));
    }
    return existing.id;
  }
  const [made] = await db
    .insert(users)
    .values({
      companyId,
      roleId,
      // never used to sign in — only the dialer id and password are
      email: `agent-${agent.id}@agent.invalid`,
      passwordHash: await hashPassword(randomBytes(32).toString('hex')),
      name,
      viciAgentId: agent.id,
    })
    .returning({ id: users.id });
  return made.id;
}

export async function agentLogin(dialerUser: string, password: string, dialerId?: string): Promise<AgentLoginResult> {
  const typedUser = dialerUser.trim();
  if (!typedUser || !password) return { ok: false, reason: 'invalid' };
  const candidates = await db
    .select({ agent: viciAgents, dialer: dialerServers })
    .from(viciAgents)
    .innerJoin(dialerServers, eq(viciAgents.dialerServerId, dialerServers.id))
    .where(
      and(
        sql`lower(${viciAgents.viciUser}) = ${typedUser.toLowerCase()}`,
        eq(viciAgents.active, true),
        eq(dialerServers.active, true),
        dialerId ? eq(dialerServers.id, dialerId) : undefined,
      ),
    );
  let asked = 0;
  const matches: { agent: AgentRow; dialerName: string }[] = [];
  for (const c of candidates) {
    try {
      const client = getPooledDbClient(toConnection(c.dialer));
      if (!client) continue;
      const row = await client.fetchUserLogin(c.agent.viciUser);
      asked += 1;
      if (checkDialerPassword(row, password) === 'ok') matches.push({ agent: c.agent, dialerName: c.dialer.name });
    } catch {
      // that dialer cannot be reached right now — try the others
    }
  }
  if (matches.length === 0) return { ok: false, reason: candidates.length > 0 && asked === 0 ? 'unavailable' : 'invalid' };
  if (matches.length > 1) {
    return {
      ok: false,
      reason: 'choose',
      choices: matches.map((m) => ({ dialerId: m.agent.dialerServerId, dialerName: m.dialerName })),
    };
  }
  const agent = matches[0].agent;
  const userId = await ensurePortalUser(agent);
  if (!userId) return { ok: false, reason: 'invalid' };
  return { ok: true, userId, companyId: agent.homeCompanyId ?? agent.companyId, viciAgentId: agent.id };
}
