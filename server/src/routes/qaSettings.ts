import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requiredCompanyScope, requirePermission } from '../auth/plugin.js';
import { audit } from '../lib/audit.js';
import { getQaSettings, TICKET_METHODS, updateQaSettings } from '../services/qaSettings.js';
import { ValidationError } from '../lib/errors.js';

/** Manager-set QA behaviour for a company (the evaluation edit window, for now). */
export async function qaSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { preHandler: [requirePermission('qa.forms.manage')] }, async (req) => {
    const q = z.object({ companyId: z.string().uuid().optional() }).parse(req.query);
    const companyId = requiredCompanyScope(req, q.companyId);
    return { settings: await getQaSettings(companyId) };
  });

  app.patch('/', { preHandler: [requirePermission('qa.forms.manage')] }, async (req) => {
    const body = z
      .object({
        companyId: z.string().uuid().optional(),
        // up to 30 days; 0 locks an evaluation as soon as it is completed
        evaluationEditWindowMinutes: z.number().int().min(0).max(30 * 24 * 60).optional(),
        // the methods on which reviewers can raise a QA ticket; [] = nowhere
        ticketMethods: z.array(z.enum(TICKET_METHODS)).max(TICKET_METHODS.length).optional(),
      })
      .parse(req.body);
    const companyId = requiredCompanyScope(req, body.companyId);
    const patch: Parameters<typeof updateQaSettings>[1] = {};
    if (body.evaluationEditWindowMinutes !== undefined) patch.evaluationEditWindowMinutes = body.evaluationEditWindowMinutes;
    const asked = body.ticketMethods;
    if (asked) patch.ticketMethods = TICKET_METHODS.filter((m) => asked.includes(m));
    if (Object.keys(patch).length === 0) throw new ValidationError('Nothing to change');
    const settings = await updateQaSettings(companyId, patch);
    await audit(req, { action: 'qa_settings.update', entityType: 'company', entityId: companyId, after: settings, companyId });
    return { settings };
  });
}
