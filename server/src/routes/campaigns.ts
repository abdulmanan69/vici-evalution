import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import { campaigns, dialerServers, ingroups } from '../db/schema.js';
import { companyScope, requirePermission } from '../auth/plugin.js';
import { audit } from '../lib/audit.js';
import { NotFoundError } from '../lib/errors.js';
import { ensureDefaultForms } from '../services/ensureDefaultForms.js';

const listQuery = z.object({
  companyId: z.string().uuid().optional(),
  dialerServerId: z.string().uuid().optional(),
});

export async function campaignRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { preHandler: [requirePermission('queues.view')] }, async (req) => {
    const q = listQuery.parse(req.query);
    const scope = companyScope(req, q.companyId);
    const where: SQL[] = [];
    if (scope) where.push(eq(campaigns.companyId, scope));
    if (q.dialerServerId) where.push(eq(campaigns.dialerServerId, q.dialerServerId));
    const rows = await db
      .select({ campaign: campaigns, dialerName: dialerServers.name })
      .from(campaigns)
      .innerJoin(dialerServers, eq(campaigns.dialerServerId, dialerServers.id))
      .where(where.length ? and(...where) : undefined)
      .orderBy(campaigns.viciCampaignId);
    return { campaigns: rows.map((r) => ({ ...r.campaign, dialerName: r.dialerName })) };
  });

  app.get('/ingroups', { preHandler: [requirePermission('queues.view')] }, async (req) => {
    const q = listQuery.parse(req.query);
    const scope = companyScope(req, q.companyId);
    const where: SQL[] = [];
    if (scope) where.push(eq(ingroups.companyId, scope));
    if (q.dialerServerId) where.push(eq(ingroups.dialerServerId, q.dialerServerId));
    const rows = await db
      .select({ ingroup: ingroups, dialerName: dialerServers.name })
      .from(ingroups)
      .innerJoin(dialerServers, eq(ingroups.dialerServerId, dialerServers.id))
      .where(where.length ? and(...where) : undefined)
      .orderBy(dialerServers.name, ingroups.viciGroupId);
    return { ingroups: rows.map((r) => ({ ...r.ingroup, dialerName: r.dialerName })) };
  });

  // Marks an in-group as a customer-support line: its answered calls are
  // listed in the Support queue from the next sync on (a minute or so).
  app.patch('/ingroups/:id', { preHandler: [requirePermission('admin.dispositions')] }, async (req) => {
    const { id } = req.params as { id: string };
    const body = z.object({ isSupport: z.boolean() }).parse(req.body);
    const [row] = await db.select().from(ingroups).where(eq(ingroups.id, id));
    if (!row) throw new NotFoundError('In-group not found');
    companyScope(req, row.companyId);
    if (row.isSupport === body.isSupport) return { ingroup: row, removed: 0 };
    const [updated] = await db.update(ingroups).set({ isSupport: body.isSupport }).where(eq(ingroups.id, id)).returning();
    let removed = 0;
    // a company's first support line brings the built-in Support scorecard
    if (body.isSupport) await ensureDefaultForms(row.companyId, req.auth.userId);
    if (!body.isSupport) {
      // its calls leave the Support queue; anything a reviewer worked on stays
      const r = await db.execute(sql`
        delete from transfers t
         using calls c
         where c.id = t.closer_call_id and c.ingroup_id = ${id}
           and t.kind = 'support' and t.is_mock = false
           and t.customer_phone_source is distinct from 'manual'
           and not exists (select 1 from evaluations e where e.transfer_id = t.id)
           and not exists (select 1 from qa_assignments a where a.transfer_id = t.id)`);
      removed = r.rowCount ?? 0;
    }
    await audit(req, {
      action: 'ingroup.support',
      entityType: 'ingroup',
      entityId: id,
      companyId: row.companyId,
      before: { isSupport: row.isSupport },
      after: { isSupport: body.isSupport, removed },
    });
    return { ingroup: updated, removed };
  });
}
