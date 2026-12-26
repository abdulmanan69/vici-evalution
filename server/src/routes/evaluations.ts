import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, count, desc, eq, gte, inArray, lte, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import { calls, companies, evaluations, qaFormVersions, qaForms, recordings, transfers, users, viciAgents } from '../db/schema.js';
import { isFinalMp3 } from '../vicidial/recordingUrl.js';

type Method = 'transfer' | 'unclosed' | 'closed' | 'support';

/** The task method a form evaluates: its queue, else fronter forms → Transfer, others → the call's status. */
function formMethod(form: { queue: Method | null; target: string }, callStatus: Method): Method {
  if (form.queue) return form.queue;
  return form.target === 'fronter' ? 'transfer' : callStatus;
}
import { companyScope, requirePermission } from '../auth/plugin.js';
import { acrossCompanies, allCompaniesFlag } from '../auth/across.js';
import { audit } from '../lib/audit.js';
import { hasRescoreTicket } from '../services/tickets.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { hasPermission } from '../auth/permissions.js';
import { canReviewTransfer } from '../lib/reviewScope.js';
import { offsetOf, pageMeta, paginationSchema } from '../lib/pagination.js';
import { answersSchema, formDefinitionSchema } from '../services/formSchema.js';
import { scoreEvaluation } from '../services/scoring.js';
import { sanitizeAnswers, sanitizeRichText } from '../services/richText.js';
import {
  evaluatedAgentId,
  evaluationAliases,
  evaluationFilterSchema,
  evaluationWhere,
  filterTimezone,
} from '../services/evaluationFilters.js';
import { editableUntil, getQaSettings } from '../services/qaSettings.js';

const createSchema = z.object({
  transferId: z.string().uuid(),
  formId: z.string().uuid(),
  targetAgentId: z.string().uuid().optional(),
  callId: z.string().uuid().optional(),
});

const listQuery = paginationSchema.merge(evaluationFilterSchema);

/** the user who re-scored an evaluation, beside its original reviewer */
const reEvaluator = alias(users, 're_evaluator');

export async function evaluationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { preHandler: [requirePermission('qa.view')] }, async (req) => {
    const q = listQuery.parse(req.query);
    const across = await acrossCompanies(req, q.allCompanies, 'qa.view');
    const scope = companyScope(req, across ? undefined : q.companyId);
    const a = evaluationAliases();
    const { fc, cc, fa, ca, ea } = a;
    const tz = q.dateFrom || q.dateTo ? await filterTimezone(scope) : 'UTC';
    // the same filters as the CSV export (services/evaluationFilters.ts)
    const where = evaluationWhere(req, q, a, scope, tz, across);
    const whereAll = where.length ? and(...where) : undefined;

    const [total] = await db
      .select({ n: count() })
      .from(evaluations)
      .innerJoin(users, eq(evaluations.reviewerId, users.id))
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
      .leftJoin(fc, eq(transfers.fronterCallId, fc.id))
      .leftJoin(fa, eq(fc.viciAgentId, fa.id))
      .leftJoin(cc, eq(transfers.closerCallId, cc.id))
      .leftJoin(ca, eq(cc.viciAgentId, ca.id))
      .leftJoin(ea, eq(ea.id, evaluatedAgentId(a)))
      .where(whereAll);

    const rows = await db
      .select({
        evaluation: evaluations,
        reviewerName: users.name,
        reEvaluatedByName: reEvaluator.name,
        companyName: companies.name,
        formName: qaForms.name,
        formTarget: qaForms.target,
        formId: qaForms.id,
        formVersion: qaFormVersions.version,
        formVersionId: qaFormVersions.id,
        phone: transfers.phoneNumber,
        callTime: transfers.xferTime,
        queueStatus: transfers.queueStatus,
        fronterAgent: fa.fullName,
        fronterUser: fa.viciUser,
        closerAgent: ca.fullName,
        closerUser: ca.viciUser,
        // whose evaluation this is — the same agent the report counts it for
        agentId: ea.id,
        agentName: ea.fullName,
        agentUser: ea.viciUser,
        hasRecording: sql<boolean>`exists(select 1 from recordings r where r.call_id in (${fc.id}, ${cc.id}) and r.status = 'available')`,
      })
      .from(evaluations)
      .innerJoin(users, eq(evaluations.reviewerId, users.id))
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
      .leftJoin(fc, eq(transfers.fronterCallId, fc.id))
      .leftJoin(fa, eq(fc.viciAgentId, fa.id))
      .leftJoin(cc, eq(transfers.closerCallId, cc.id))
      .leftJoin(ca, eq(cc.viciAgentId, ca.id))
      .leftJoin(ea, eq(ea.id, evaluatedAgentId(a)))
      .leftJoin(reEvaluator, eq(evaluations.reEvaluatedBy, reEvaluator.id))
      .leftJoin(companies, eq(evaluations.companyId, companies.id))
      .where(whereAll)
      .orderBy(desc(sql`coalesce(${evaluations.completedAt}, ${evaluations.createdAt})`))
      .limit(q.pageSize)
      .offset(offsetOf(q));

    // ship the question definitions of the versions on this page so the UI
    // can render one column per scored question
    const versionIds = [...new Set(rows.map((r) => r.formVersionId))];
    const forms: Record<string, unknown> = {};
    if (versionIds.length > 0) {
      for (const v of await db
        .select()
        .from(qaFormVersions)
        .where(inArray(qaFormVersions.id, versionIds))) {
        forms[v.id] = { version: v.version, schema: v.schema };
      }
    }
    return { evaluations: rows, forms, meta: pageMeta(q, total.n) };
  });

  /** Everyone who has evaluated in this scope — the Evaluator filter's choices. */
  app.get('/reviewers', { preHandler: [requirePermission('qa.view')] }, async (req) => {
    const q = z.object({ companyId: z.string().uuid().optional(), allCompanies: allCompaniesFlag }).parse(req.query);
    const across = await acrossCompanies(req, q.allCompanies, 'qa.view');
    const scope = companyScope(req, across ? undefined : q.companyId);
    const where: SQL[] = [];
    if (across) {
      where.push(
        or(
          ...across.map((c) =>
            c.auth.allowedFormIds && !hasPermission(c.auth.permissions, 'qa.forms.manage')
              ? and(eq(evaluations.companyId, c.companyId), inArray(qaForms.id, c.auth.allowedFormIds))!
              : eq(evaluations.companyId, c.companyId),
          ),
        )!,
      );
    } else {
      if (scope) where.push(eq(evaluations.companyId, scope));
      if (req.auth.allowedFormIds && !hasPermission(req.auth.permissions, 'qa.forms.manage')) {
        where.push(inArray(qaForms.id, req.auth.allowedFormIds));
      }
    }
    const reviewers = await db
      .selectDistinct({ id: users.id, name: users.name })
      .from(evaluations)
      .innerJoin(users, eq(evaluations.reviewerId, users.id))
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .where(where.length ? and(...where) : undefined)
      .orderBy(asc(users.name));
    return { reviewers };
  });

  app.get('/:id', { preHandler: [requirePermission('qa.view')] }, async (req) => {
    const { id } = req.params as { id: string };
    const [row] = await db
      .select({
        evaluation: evaluations,
        reviewerName: users.name,
        reEvaluatedByName: reEvaluator.name,
        formName: qaForms.name,
        formIdOfEval: qaForms.id,
        formVersion: qaFormVersions.version,
        formSchema: qaFormVersions.schema,
        maxScore: qaFormVersions.maxScore,
        passThreshold: qaFormVersions.passThreshold,
      })
      .from(evaluations)
      .innerJoin(users, eq(evaluations.reviewerId, users.id))
      .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
      .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
      .leftJoin(reEvaluator, eq(evaluations.reEvaluatedBy, reEvaluator.id))
      .where(eq(evaluations.id, id));
    if (!row) throw new NotFoundError('Evaluation not found');
    companyScope(req, row.evaluation.companyId);
    if (
      req.auth.allowedFormIds &&
      !req.auth.allowedFormIds.includes(row.formIdOfEval) &&
      !hasPermission(req.auth.permissions, 'qa.forms.manage')
    ) {
      throw new ForbiddenError('This evaluation method is not assigned to you');
    }

    // the reviewer scores while listening — ship the call's recordings and
    // context so the player lives on the evaluation page itself
    let callRecordings: Array<Record<string, unknown>> = [];
    let callContext: Record<string, unknown> | null = null;
    if (row.evaluation.transferId) {
      const fronterCall = alias(calls, 'fc');
      const closerCall = alias(calls, 'cc');
      const fronterAgent = alias(viciAgents, 'fa');
      const closerAgent = alias(viciAgents, 'ca');
      const [t] = await db
        .select({
          transfer: transfers,
          fronterCallId: fronterCall.id,
          closerCallId: closerCall.id,
          fronterAgent: fronterAgent.fullName,
          fronterUser: fronterAgent.viciUser,
          closerAgent: closerAgent.fullName,
          closerUser: closerAgent.viciUser,
          closerUserRaw: closerCall.viciUserRaw,
          closerStatus: closerCall.status,
          fronterTermReason: fronterCall.termReason,
          closerTermReason: closerCall.termReason,
          closerLength: closerCall.lengthSec,
        })
        .from(transfers)
        .leftJoin(fronterCall, eq(transfers.fronterCallId, fronterCall.id))
        .leftJoin(fronterAgent, eq(fronterCall.viciAgentId, fronterAgent.id))
        .leftJoin(closerCall, eq(transfers.closerCallId, closerCall.id))
        .leftJoin(closerAgent, eq(closerCall.viciAgentId, closerAgent.id))
        .where(eq(transfers.id, row.evaluation.transferId));
      if (t) {
        callContext = {
          phoneNumber: t.transfer.phoneNumber,
          xferTime: t.transfer.xferTime,
          queueStatus: t.transfer.queueStatus,
          fronterAgent: t.fronterAgent ?? t.fronterUser,
          closerAgent: t.closerAgent ?? t.closerUser ?? (t.closerUserRaw || null),
          closerStatus: t.closerStatus,
          fronterTermReason: t.fronterTermReason,
          closerTermReason: t.closerTermReason,
          closerInProgress: t.closerCallId != null && t.closerLength == null,
          transferId: t.transfer.id,
          kind: t.transfer.kind,
          customerPhone: t.transfer.customerPhone,
          customerPhoneSource: t.transfer.customerPhoneSource,
          supportNotes: t.transfer.supportNotes,
        };
        // this call's legs plus every other recording on the lead around it
        // (callbacks, earlier attempts), newest first — the reviewer hears
        // the whole story without leaving the form
        const legIds = [t.fronterCallId, t.closerCallId, t.transfer.saleCallId].filter((x): x is string => !!x);
        // support calls share the forwarding line's lead — other calls on it are other customers
        const leadId = t.transfer.kind === 'support' ? null : t.transfer.viciLeadId;
        const ref = t.transfer.xferTime;
        const recCall = alias(calls, 'rc');
        const recAgent = alias(viciAgents, 'ra');
        const scope = [
          legIds.length ? inArray(recordings.callId, legIds) : null,
          leadId != null
            ? and(
                eq(recordings.dialerServerId, t.transfer.dialerServerId),
                eq(recordings.viciLeadId, leadId),
                gte(recordings.startTime, new Date(ref.getTime() - 3 * 86_400_000)),
                lte(recordings.startTime, new Date(ref.getTime() + 86_400_000)),
              )
            : null,
        ].filter((x): x is NonNullable<typeof x> => !!x);
        if (scope.length > 0) {
          const recs = await db
            .select({
              rec: recordings,
              callStatus: recCall.status,
              callSource: recCall.source,
              callUser: recCall.viciUserRaw,
              termReason: recCall.termReason,
              agentName: recAgent.fullName,
            })
            .from(recordings)
            .leftJoin(recCall, eq(recordings.callId, recCall.id))
            .leftJoin(recAgent, eq(recCall.viciAgentId, recAgent.id))
            .where(or(...scope))
            .orderBy(sql`${recordings.startTime} desc nulls last`)
            .limit(60);
          callRecordings = recs.map(({ rec: r, ...c }) => ({
            id: r.id,
            callId: r.callId,
            filename: r.filename,
            status: r.status,
            lengthSec: r.lengthSec,
            startTime: r.startTime,
            final: r.status === 'available' && !!r.locationUrl && isFinalMp3(r.locationUrl),
            leg:
              r.callId === t.fronterCallId
                ? 'fronter'
                : r.callId === t.closerCallId
                  ? 'closer'
                  : r.callId && r.callId === t.transfer.saleCallId
                    ? 'sale'
                    : 'other',
            callStatus: c.callStatus,
            callSource: c.callSource,
            callUser: c.callUser,
            agentName: c.agentName,
            termReason: c.termReason,
          }));
        }
      }
    }
    // the manager-set window in which a completed evaluation may still be
    // corrected by its reviewer (or a manager); drafts are always editable
    const qa = await getQaSettings(row.evaluation.companyId);
    const until = editableUntil(row.evaluation.completedAt, qa);
    const mayTouch = row.evaluation.reviewerId === req.auth.userId || hasPermission(req.auth.permissions, 'qa.forms.manage');
    // a re-evaluator re-scores any completed evaluation, with no time limit
    const canReevaluate = row.evaluation.status === 'completed' && hasPermission(req.auth.permissions, 'qa.reevaluate');
    // a score ticket sent to this reviewer opens the evaluation for them again
    const rescoreTicket =
      row.evaluation.status === 'completed' &&
      hasPermission(req.auth.permissions, 'qa.evaluate') &&
      (await hasRescoreTicket(row.evaluation.id, req.auth.userId));
    const canEdit =
      row.evaluation.status !== 'completed'
        ? hasPermission(req.auth.permissions, 'qa.evaluate')
        : canReevaluate || rescoreTicket || (mayTouch && !!until && until.getTime() > Date.now());
    return {
      ...row,
      call: callContext,
      recordings: callRecordings,
      editWindowMinutes: qa.evaluationEditWindowMinutes,
      editableUntil: until,
      canEdit,
      canReevaluate,
    };
  });

  app.post('/', { preHandler: [requirePermission('qa.evaluate')] }, async (req, reply) => {
    const body = createSchema.parse(req.body);
    const [transfer] = await db.select().from(transfers).where(eq(transfers.id, body.transferId));
    if (!transfer) throw new NotFoundError('Transfer not found');
    const companyId = companyScope(req, transfer.companyId);
    if (!companyId) throw new ValidationError('Evaluation requires a company context');

    const [form] = await db.select().from(qaForms).where(eq(qaForms.id, body.formId));
    if (!form || form.companyId !== transfer.companyId) throw new NotFoundError('Form not found');
    if (
      req.auth.allowedFormIds &&
      !req.auth.allowedFormIds.includes(form.id) &&
      !hasPermission(req.auth.permissions, 'qa.forms.manage')
    ) {
      throw new ForbiddenError('This evaluation method is not assigned to you');
    }
    if (!(await canReviewTransfer(req.auth, transfer))) {
      throw new ForbiddenError("This call's agent is not assigned to you");
    }
    if (form.state !== 'published' || form.currentVersion === 0) {
      throw new ValidationError('Form has no published version');
    }
    const [version] = await db
      .select()
      .from(qaFormVersions)
      .where(and(eq(qaFormVersions.formId, form.id), eq(qaFormVersions.version, form.currentVersion)));
    if (!version) throw new ValidationError('Published version missing');

    const [row] = await db
      .insert(evaluations)
      .values({
        companyId: transfer.companyId,
        transferId: transfer.id,
        // the leg the form reviews: a fronter form scores the fronter's call
        callId:
          body.callId ??
          (form.target === 'fronter'
            ? (transfer.fronterCallId ?? transfer.closerCallId)
            : (transfer.closerCallId ?? transfer.saleCallId ?? transfer.fronterCallId)),
        formVersionId: version.id,
        targetAgentId: body.targetAgentId ?? null,
        reviewerId: req.auth.userId,
        status: 'draft',
        answers: {},
      })
      .returning();
    // starting the evaluation starts the reviewer's task for this call and
    // method — a TRA evaluation does not touch the call's Unclosed task
    const method = formMethod(form, transfer.queueStatus);
    await db.execute(sql`
      update qa_assignments set status = 'in_progress', updated_at = now()
       where transfer_id = ${transfer.id} and assigned_to = ${req.auth.userId} and status = 'open'
         and (queue = ${method} or queue is null)`);
    await audit(req, { action: 'evaluation.create', entityType: 'evaluation', entityId: row.id, companyId: transfer.companyId });
    return reply.status(201).send({ evaluation: row });
  });

  app.patch('/:id', { preHandler: [requirePermission('qa.view')] }, async (req) => {
    const { id } = req.params as { id: string };
    const mayEvaluate = hasPermission(req.auth.permissions, 'qa.evaluate');
    const mayReevaluate = hasPermission(req.auth.permissions, 'qa.reevaluate');
    if (!mayEvaluate && !mayReevaluate) throw new ForbiddenError('Missing permission: qa.evaluate');
    // comments, coaching notes and text answers come from the rich text
    // editor as HTML (room for its markup); only its own formatting is kept
    const rich = z.string().max(20000).transform(sanitizeRichText);
    const body = z
      .object({
        answers: answersSchema.transform(sanitizeAnswers).optional(),
        comments: rich.optional(),
        coachingNotes: rich.optional(),
      })
      .parse(req.body);
    const [before] = await db.select().from(evaluations).where(eq(evaluations.id, id));
    if (!before) throw new NotFoundError('Evaluation not found');
    companyScope(req, before.companyId);
    // A completed evaluation stays editable for the company's edit window
    // (set by a manager), by its reviewer or a manager, and is re-scored on
    // every change against the same frozen form version. After the window it
    // is locked for good.
    let rescore: Partial<typeof before> = {};
    // a draft is the reviewer's own work: a re-evaluator only touches finished ones
    if (before.status !== 'completed' && !mayEvaluate) {
      throw new ForbiddenError('This evaluation is not completed yet — only completed evaluations can be re-evaluated');
    }
    // Re-evaluation: any completed evaluation, no time limit. The original
    // reviewer stays on the record; the re-evaluator is kept beside it.
    // ...and so does the reviewer a score ticket was sent to, for that evaluation
    const reevaluating =
      before.status === 'completed' && (mayReevaluate || (mayEvaluate && (await hasRescoreTicket(id, req.auth.userId))));
    if (before.status === 'completed') {
      if (!reevaluating) {
        const qa = await getQaSettings(before.companyId);
        const until = editableUntil(before.completedAt, qa);
        if (before.reviewerId !== req.auth.userId && !hasPermission(req.auth.permissions, 'qa.forms.manage')) {
          throw new ForbiddenError('Only the reviewer who completed this evaluation, or a manager, can change it');
        }
        if (!until || until.getTime() <= Date.now()) {
          throw new ConflictError(
            qa.evaluationEditWindowMinutes > 0
              ? 'The edit window for this evaluation has closed — it is locked'
              : 'Completed evaluations are locked the moment they are completed',
          );
        }
      }
      if (body.answers) {
        const [version] = await db.select().from(qaFormVersions).where(eq(qaFormVersions.id, before.formVersionId));
        if (!version) throw new NotFoundError('Form version missing');
        const form = formDefinitionSchema.parse(version.schema);
        const result = scoreEvaluation(form, body.answers, Number(version.passThreshold));
        if (result.missingRequired.length > 0) {
          throw new ValidationError(`Required questions unanswered: ${result.missingRequired.join(', ')}`);
        }
        rescore = {
          score: String(result.score),
          maxScore: String(result.maxScore),
          percent: String(result.percent),
          passed: result.passed,
          autoFailed: result.autoFailed,
        };
      }
    }
    const [row] = await db
      .update(evaluations)
      .set({
        answers: body.answers ?? before.answers,
        comments: body.comments ?? before.comments,
        coachingNotes: body.coachingNotes ?? before.coachingNotes,
        ...rescore,
        // correcting your own evaluation is not a re-evaluation
        ...(reevaluating && before.reviewerId !== req.auth.userId
          ? { reEvaluatedBy: req.auth.userId, reEvaluatedAt: new Date() }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(evaluations.id, id))
      .returning();
    if (before.status === 'completed') {
      await audit(req, {
        action: reevaluating ? 'evaluation.reevaluate' : 'evaluation.edit_after_complete',
        entityType: 'evaluation',
        entityId: id,
        // the result as the original reviewer left it stays readable here
        before: {
          percent: before.percent,
          passed: before.passed,
          autoFailed: before.autoFailed,
          answers: before.answers,
          comments: before.comments,
          coachingNotes: before.coachingNotes,
          reviewerId: before.reviewerId,
        },
        after: { percent: row.percent, passed: row.passed, autoFailed: row.autoFailed },
        companyId: before.companyId,
      });
    }
    return { evaluation: row };
  });

  /** Completion scores server-side against the frozen form version. */
  app.post('/:id/complete', { preHandler: [requirePermission('qa.evaluate')] }, async (req) => {
    const { id } = req.params as { id: string };
    const [evalRow] = await db.select().from(evaluations).where(eq(evaluations.id, id));
    if (!evalRow) throw new NotFoundError('Evaluation not found');
    companyScope(req, evalRow.companyId);
    if (evalRow.status === 'completed') throw new ConflictError('Already completed');

    const [version] = await db
      .select()
      .from(qaFormVersions)
      .where(eq(qaFormVersions.id, evalRow.formVersionId));
    if (!version) throw new NotFoundError('Form version missing');
    const form = formDefinitionSchema.parse(version.schema);
    const answers = answersSchema.parse(evalRow.answers ?? {});

    const result = scoreEvaluation(form, answers, Number(version.passThreshold));
    if (result.missingRequired.length > 0) {
      throw new ValidationError(`Required questions unanswered: ${result.missingRequired.join(', ')}`);
    }

    const [row] = await db
      .update(evaluations)
      .set({
        status: 'completed',
        score: String(result.score),
        maxScore: String(result.maxScore),
        percent: String(result.percent),
        passed: result.passed,
        autoFailed: result.autoFailed,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(evaluations.id, id))
      .returning();
    // the reviewer's task for this call and method is done
    if (evalRow.transferId) {
      const [meta] = await db
        .select({ queue: qaForms.queue, target: qaForms.target, queueStatus: transfers.queueStatus })
        .from(qaForms)
        .innerJoin(transfers, eq(transfers.id, evalRow.transferId))
        .where(eq(qaForms.id, version.formId));
      const method = meta ? formMethod(meta, meta.queueStatus) : null;
      await db.execute(sql`
        update qa_assignments set status = 'done', completed_at = now(), updated_at = now()
         where transfer_id = ${evalRow.transferId} and assigned_to = ${evalRow.reviewerId}
           and status in ('open', 'in_progress')
           and (${method}::queue_status is null or queue = ${method} or queue is null)`);
    }
    await audit(req, {
      action: 'evaluation.complete',
      entityType: 'evaluation',
      entityId: id,
      after: { score: result.score, percent: result.percent, passed: result.passed, autoFailed: result.autoFailed },
      companyId: evalRow.companyId,
    });
    return { evaluation: row, result };
  });
}
