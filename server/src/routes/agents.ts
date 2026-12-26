import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, count, eq, ilike, inArray, or, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/client.js';
import { companies, dialerServers, viciAgents } from '../db/schema.js';
import { companyScope, isSuperAdmin, requirePermission } from '../auth/plugin.js';
import { autoAssignHomeCompanies, homeCompanySuggestions, rehomeTransfers } from '../services/agentCompany.js';
import { audit } from '../lib/audit.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { offsetOf, pageMeta, paginationSchema } from '../lib/pagination.js';

const listQuery = paginationSchema.extend({
  companyId: z.string().uuid().optional(),
  dialerServerId: z.string().uuid().optional(),
  role: z.enum(['fronter', 'closer', 'blended', 'unknown']).optional(),
  search: z.string().max(100).optional(),
});

const homeCompany = alias(companies, 'home_company');

export async function agentRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { preHandler: [requirePermission('queues.view')] }, async (req) => {
    const q = listQuery.parse(req.query);
    const scope = companyScope(req, q.companyId);
    const where: SQL[] = [];
    // the dialer's own agents, and this company's agents on a sister company's dialer
    if (scope) where.push(or(eq(viciAgents.companyId, scope), eq(viciAgents.homeCompanyId, scope))!);
    if (q.dialerServerId) where.push(eq(viciAgents.dialerServerId, q.dialerServerId));
    if (q.role) where.push(eq(viciAgents.agentRole, q.role));
    if (q.search) {
      where.push(
        or(ilike(viciAgents.viciUser, `%${q.search}%`), ilike(viciAgents.fullName, `%${q.search}%`))!,
      );
    }
    const whereAll = where.length ? and(...where) : undefined;
    const [total] = await db.select({ n: count() }).from(viciAgents).where(whereAll);
    const rows = await db
      .select({
        agent: viciAgents,
        dialerName: dialerServers.name,
        homeCompanyName: homeCompany.name,
      })
      .from(viciAgents)
      .innerJoin(dialerServers, eq(viciAgents.dialerServerId, dialerServers.id))
      .leftJoin(homeCompany, eq(viciAgents.homeCompanyId, homeCompany.id))
      .where(whereAll)
      .orderBy(viciAgents.viciUser)
      .limit(q.pageSize)
      .offset(offsetOf(q));
    return {
      agents: rows.map((r) => ({ ...r.agent, dialerName: r.dialerName, homeCompanyName: r.homeCompanyName })),
      meta: pageMeta(q, total.n),
    };
  });

  // Classify an agent (fronter / closer / blended) — used for QA form targeting.
  app.patch('/:id', { preHandler: [requirePermission('admin.agents')] }, async (req) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({ agentRole: z.enum(['fronter', 'closer', 'blended', 'unknown']) })
      .parse(req.body);
    const [before] = await db.select().from(viciAgents).where(eq(viciAgents.id, id));
    if (!before) throw new NotFoundError('Agent not found');
    companyScope(req, before.companyId);
    const [row] = await db
      .update(viciAgents)
      .set({ agentRole: body.agentRole })
      .where(eq(viciAgents.id, id))
      .returning();
    await audit(req, {
      action: 'agent.update_role',
      entityType: 'vici_agent',
      entityId: id,
      before: { agentRole: before.agentRole },
      after: { agentRole: row.agentRole },
      companyId: before.companyId,
    });
    return { agent: row };
  });

  /**
   * Who may raise a score ticket in the agent portal. Switched off, the
   * option is simply not shown to that agent.
   */
  app.post('/ticket-access', { preHandler: [requirePermission('admin.agents')] }, async (req) => {
    const body = z
      .object({ agentIds: z.array(z.string().uuid()).min(1).max(2000), allowed: z.boolean() })
      .parse(req.body);
    const ids = [...new Set(body.agentIds)];
    const found = await db
      .select({ id: viciAgents.id, companyId: viciAgents.companyId, homeCompanyId: viciAgents.homeCompanyId })
      .from(viciAgents)
      .where(inArray(viciAgents.id, ids));
    if (found.length !== ids.length) throw new NotFoundError('Agent not found');
    // the dialer's own agents, and this company's agents on a sister company's dialer
    if (!isSuperAdmin(req.auth)) {
      for (const a of found) {
        if (a.companyId !== req.auth.companyId && a.homeCompanyId !== req.auth.companyId) {
          throw new ForbiddenError('Cross-company access denied');
        }
      }
    }
    await db.update(viciAgents).set({ canRaiseTickets: body.allowed }).where(inArray(viciAgents.id, ids));
    await audit(req, {
      action: 'agent.ticket_access',
      entityType: 'vici_agent',
      after: { agents: ids.length, allowed: body.allowed },
    });
    return { changed: ids.length };
  });

  /**
   * Agents that look like a sister company's people (same full name on that
   * company's dialer). A hint only — the admin decides.
   */
  app.get('/home-company/suggestions', { preHandler: [requirePermission('admin.agents')] }, async (req) => {
    if (!isSuperAdmin(req.auth)) throw new ForbiddenError('Only a super admin sets an agent\'s company');
    const q = z.object({ dialerServerId: z.string().uuid().optional() }).parse(req.query);
    return { suggestions: await homeCompanySuggestions(q.dialerServerId) };
  });

  /**
   * The company these agents work for (null = the dialer's own). Their
   * transfers move to that company's queues right away. Super admin only:
   * it hands calls from one company to another. A choice made here is kept
   * by every sync; `auto: true` hands the agents back to the automatic rule
   * (services/agentCompany.ts).
   */
  app.post('/home-company', { preHandler: [requirePermission('admin.agents')] }, async (req) => {
    if (!isSuperAdmin(req.auth)) throw new ForbiddenError('Only a super admin sets an agent\'s company');
    const body = z
      .object({
        agentIds: z.array(z.string().uuid()).min(1).max(500),
        homeCompanyId: z.string().uuid().nullable(),
        auto: z.boolean().optional(),
      })
      .parse(req.body);
    const ids = [...new Set(body.agentIds)];
    const found = await db
      .select({
        id: viciAgents.id,
        companyId: viciAgents.companyId,
        dialerServerId: viciAgents.dialerServerId,
        homeCompanyId: viciAgents.homeCompanyId,
        homeCompanySource: viciAgents.homeCompanySource,
      })
      .from(viciAgents)
      .where(inArray(viciAgents.id, ids));
    if (found.length !== ids.length) throw new NotFoundError('Agent not found');
    if (body.homeCompanyId) {
      const [c] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, body.homeCompanyId));
      if (!c) throw new ValidationError('Company not found');
    }
    let changed = 0;
    for (const a of found) {
      // the dialer's own company is the default, stored as "none"
      const next = !body.auto && body.homeCompanyId && body.homeCompanyId !== a.companyId ? body.homeCompanyId : null;
      const source = body.auto ? null : 'manual';
      if (next === a.homeCompanyId && source === a.homeCompanySource) continue;
      await db.update(viciAgents).set({ homeCompanyId: next, homeCompanySource: source }).where(eq(viciAgents.id, a.id));
      await audit(req, {
        action: 'agent.set_company',
        entityType: 'vici_agent',
        entityId: a.id,
        before: { homeCompanyId: a.homeCompanyId, source: a.homeCompanySource },
        after: { homeCompanyId: next, source },
        companyId: a.companyId,
      });
      changed += 1;
    }
    let moved = 0;
    let tasksCancelled = 0;
    for (const dialerServerId of new Set(found.map((a) => a.dialerServerId))) {
      if (body.auto) await autoAssignHomeCompanies(dialerServerId);
      const r = await rehomeTransfers({ dialerServerId });
      moved += r.moved;
      tasksCancelled += r.tasksCancelled;
    }
    return { changed, transfersMoved: moved, tasksCancelled };
  });
}
