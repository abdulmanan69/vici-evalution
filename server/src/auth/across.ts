import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sql, type SQL } from 'drizzle-orm';
import { hasPermission, type Permission } from './permissions.js';
import { companyScope, isSuperAdmin } from './plugin.js';
import { ForbiddenError } from '../lib/errors.js';
import { authContextForUser, companiesForUser, type AuthContext } from './session.js';

/**
 * "All my companies": a person who works in several companies looks at all
 * of them on one screen. Each company keeps its own rules — the role they
 * hold there, and whatever that role is limited to — so nothing shows up
 * here that they could not see by switching to that company.
 */

/** the query flag pages send when "All my companies" is chosen */
export const allCompaniesFlag = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((v) => v === 'true' || v === '1');

export interface CompanyAccess {
  companyId: string;
  companyName: string;
  /** the person's access in that company */
  auth: AuthContext;
}

/**
 * The companies the person may use `perm` in, each with their access there —
 * the company the session is in comes first. Null when "all my companies"
 * was not asked for or does not apply (super admins have their own scope).
 */
export async function acrossCompanies(
  req: FastifyRequest,
  asked: boolean | undefined,
  perm: Permission | Permission[],
): Promise<CompanyAccess[] | null> {
  const auth = req.auth;
  if (!asked || isSuperAdmin(auth) || !auth.homeCompanyId || !auth.companyId) return null;
  const perms = Array.isArray(perm) ? perm : [perm];
  const out: CompanyAccess[] = [];
  for (const c of await companiesForUser(auth.userId)) {
    const a = c.id === auth.companyId ? auth : await authContextForUser(auth.userId, c.id);
    if (!a || !perms.some((p) => hasPermission(a.permissions, p))) continue;
    const entry = { companyId: c.id, companyName: c.name, auth: a };
    if (c.id === auth.companyId) out.unshift(entry);
    else out.push(entry);
  }
  // one company is the ordinary single-company view
  return out.length > 1 ? out : null;
}

/**
 * Lets a request touch something that belongs to `companyId`: the company
 * the session is in, or another company the person works in where their
 * role there holds `perm`. Anything else is refused as cross-company.
 */
export async function assertCompanyPermission(req: FastifyRequest, companyId: string, perm: Permission): Promise<void> {
  const auth = req.auth;
  if (isSuperAdmin(auth) || companyId === auth.companyId || !auth.homeCompanyId) {
    companyScope(req, companyId);
    return;
  }
  const there = await authContextForUser(auth.userId, companyId);
  if (!there || !hasPermission(there.permissions, perm)) throw new ForbiddenError('Cross-company access denied');
}

/** SQL: `column in (ids…)` for hand-written queries. */
export function inIds(column: SQL, ids: string[]): SQL {
  return sql`${column} in (${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`;
}
