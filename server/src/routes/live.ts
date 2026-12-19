import type { FastifyInstance } from 'fastify';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { campaigns, dialerServers, viciAgents } from '../db/schema.js';
import { hasPermission } from '../auth/permissions.js';
import { requirePermission, requiredCompanyScope } from '../auth/plugin.js';
import { liveAgentsOfDialer, type LiveState } from '../services/liveAgents.js';
import { teamLeadAgents } from './rcm.js';

/**
 * Live monitoring: the company's agents who are logged in to a dialer right
 * now — on a call, waiting, wrapping up or paused — and for how long. Read
 * only; nothing is stored.
 */

interface LiveAgent {
  agentId: string;
  user: string;
  name: string | null;
  role: string;
  dialerId: string;
  dialerName: string;
  state: LiveState;
  rawStatus: string;
  pauseCode: string | null;
  campaign: string | null;
  stateSec: number | null;
  callsToday: number | null;
  leadId: number | null;
  phone: string | null;
  callType: string | null;
  stale: boolean;
}

export async function liveRoutes(app: FastifyInstance): Promise<void> {
  app.get('/agents', { preHandler: [requirePermission('live.view')] }, async (req) => {
    const q = req.query as { companyId?: string };
    const companyId = requiredCompanyScope(req, q.companyId);

    // a team lead with picked agents watches those; everyone else the company
    const limited =
      hasPermission(req.auth.permissions, 'rcm.review') && !hasPermission(req.auth.permissions, 'rcm.manage')
        ? await teamLeadAgents(companyId, req.auth.userId)
        : null;
    const only = limited && !limited.wholeCompany ? limited.agents.map((a) => a.id) : null;
    if (only && only.length === 0) return { dialers: [], agents: [], total: 0 };

    // the company's people, on its own dialers and on a sister company's
    const roster = await db
      .select({
        id: viciAgents.id,
        viciUser: viciAgents.viciUser,
        fullName: viciAgents.fullName,
        role: viciAgents.agentRole,
        dialerId: viciAgents.dialerServerId,
        dialerName: dialerServers.name,
      })
      .from(viciAgents)
      .innerJoin(dialerServers, eq(viciAgents.dialerServerId, dialerServers.id))
      .where(
        and(
          sql`coalesce(${viciAgents.homeCompanyId}, ${viciAgents.companyId}) = ${companyId}`,
          sql`${dialerServers.deletingAt} is null`,
          eq(dialerServers.active, true),
          only ? inArray(viciAgents.id, only) : undefined,
        ),
      );

    const dialerNames = new Map<string, string>();
    const byKey = new Map<string, (typeof roster)[number]>();
    for (const a of roster) {
      dialerNames.set(a.dialerId, a.dialerName);
      byKey.set(`${a.dialerId}:${a.viciUser.toLowerCase()}`, a);
    }
    const dialerIds = [...dialerNames.keys()];
    if (dialerIds.length === 0) return { dialers: [], agents: [], total: 0 };

    const [snaps, campaignRows] = await Promise.all([
      Promise.all(dialerIds.map((id) => liveAgentsOfDialer(id))),
      db
        .select({ dialerId: campaigns.dialerServerId, code: campaigns.viciCampaignId, name: campaigns.name })
        .from(campaigns)
        .where(inArray(campaigns.dialerServerId, dialerIds)),
    ]);
    const campaignName = new Map(campaignRows.map((c) => [`${c.dialerId}:${c.code.toLowerCase()}`, c.name]));

    const agents: LiveAgent[] = [];
    snaps.forEach((snap, i) => {
      const dialerId = dialerIds[i];
      for (const live of snap.agents) {
        const who = byKey.get(`${dialerId}:${live.user.toLowerCase()}`);
        if (!who) continue; // another company's agent on this dialer
        agents.push({
          agentId: who.id,
          user: who.viciUser,
          name: who.fullName,
          role: who.role,
          dialerId,
          dialerName: who.dialerName,
          state: live.state,
          rawStatus: live.rawStatus,
          pauseCode: live.pauseCode,
          campaign: live.campaignId
            ? (campaignName.get(`${dialerId}:${live.campaignId.toLowerCase()}`) ?? live.campaignId)
            : null,
          stateSec: live.stateSec,
          callsToday: live.callsToday,
          leadId: live.leadId,
          phone: live.phone,
          callType: live.callType,
          stale: live.stale,
        });
      }
    });

    return {
      dialers: dialerIds.map((id, i) => ({
        id,
        name: dialerNames.get(id)!,
        ok: snaps[i].ok,
        error: snaps[i].error,
        ageSec: Math.max(0, Math.round((Date.now() - snaps[i].fetchedAt) / 1000)),
      })),
      agents,
      total: agents.length,
    };
  });
}
