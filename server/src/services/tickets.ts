import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import { evaluations, qaFormVersions, qaForms, qaTickets, transfers } from '../db/schema.js';
import { evaluatedAgentId, evaluationAliases, evaluationMethod } from './evaluationFilters.js';
import { formDefinitionSchema, type Answers } from './formSchema.js';
import { scoreEvaluation } from './scoring.js';

/**
 * Score tickets and the agent's view of an evaluation.
 *
 * A ticket moves: team_lead → (resolved | manager) → (resolved | rescore) →
 * closed. An agent with no team lead starts at the manager.
 */

export type TicketStatus = 'team_lead' | 'manager' | 'rescore' | 'closed';
export type TicketActorRole = 'agent' | 'team_lead' | 'manager' | 'reviewer';

/** One line of an evaluation as the scored agent (or whoever answers their ticket) reads it. */
export interface ReportQuestion {
  id: string;
  text: string;
  type: string;
  /** the answer as words: "Yes", "4 / 5", the chosen option's label… */
  answer: string | null;
  /** text answers come from the rich text editor (already sanitised HTML) */
  rich: boolean;
  earned: number;
  possible: number;
  critical: boolean;
}

export interface EvaluationReport {
  id: string;
  companyId: string;
  /** the agent the evaluation is about */
  agentId: string | null;
  status: 'draft' | 'completed';
  completedAt: Date | null;
  callTime: Date | null;
  phone: string | null;
  formName: string;
  method: string | null;
  /** the leg that was scored */
  role: 'fronter' | 'closer';
  score: number | null;
  maxScore: number | null;
  percent: number | null;
  passed: boolean | null;
  autoFailed: boolean;
  passThreshold: number;
  comments: string | null;
  coachingNotes: string | null;
  reviewerId: string;
  sections: { title: string; questions: ReportQuestion[] }[];
}

const num = (v: string | null): number | null => (v === null ? null : Number(v));

function answerWords(q: { type: string; scaleMax?: number; options?: { value: string; label: string }[] }, value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  switch (q.type) {
    case 'yes_no':
    case 'pass_fail': {
      const s = String(value);
      return s === 'na' ? 'N/A' : s.charAt(0).toUpperCase() + s.slice(1);
    }
    case 'rating':
      return `${Number(value)} / ${q.scaleMax ?? 5}`;
    case 'dropdown':
      return q.options?.find((o) => o.value === String(value))?.label ?? String(value);
    default:
      return String(value);
  }
}

/** The evaluation with its questions, answers and points — no reviewer names. */
export async function evaluationReport(evaluationId: string): Promise<EvaluationReport | null> {
  const a = evaluationAliases();
  const [row] = await db
    .select({
      evaluation: evaluations,
      schema: qaFormVersions.schema,
      passThreshold: qaFormVersions.passThreshold,
      formName: qaForms.name,
      formTarget: qaForms.target,
      method: sql<string | null>`${evaluationMethod()}`,
      phone: transfers.phoneNumber,
      xferTime: transfers.xferTime,
      agentId: sql<string | null>`${evaluatedAgentId(a)}`,
      closerAgentId: a.cc.viciAgentId,
    })
    .from(evaluations)
    .innerJoin(qaFormVersions, eq(evaluations.formVersionId, qaFormVersions.id))
    .innerJoin(qaForms, eq(qaFormVersions.formId, qaForms.id))
    .leftJoin(transfers, eq(evaluations.transferId, transfers.id))
    .leftJoin(a.fc, eq(transfers.fronterCallId, a.fc.id))
    .leftJoin(a.cc, eq(transfers.closerCallId, a.cc.id))
    .where(eq(evaluations.id, evaluationId));
  if (!row) return null;
  const form = formDefinitionSchema.parse(row.schema);
  const answers = (row.evaluation.answers ?? {}) as Answers;
  const scored = scoreEvaluation(form, answers, Number(row.passThreshold));
  const points = new Map(scored.perQuestion.map((p) => [p.questionId, p]));
  const sections = form.sections
    .map((s) => ({
      title: s.title,
      questions: s.questions
        .filter((q) => points.get(q.id)?.visible !== false)
        .map((q) => ({
          id: q.id,
          text: q.text,
          type: q.type,
          answer: answerWords(q, answers[q.id]),
          rich: q.type === 'text',
          earned: points.get(q.id)?.earned ?? 0,
          possible: points.get(q.id)?.possible ?? 0,
          critical: q.critical,
        })),
    }))
    .filter((s) => s.questions.length > 0);
  const e = row.evaluation;
  return {
    id: e.id,
    companyId: e.companyId,
    agentId: row.agentId,
    status: e.status,
    completedAt: e.completedAt,
    callTime: row.xferTime,
    phone: row.phone,
    formName: row.formName,
    method: row.method,
    role: row.formTarget === 'fronter' || !row.agentId || row.agentId !== row.closerAgentId ? 'fronter' : 'closer',
    score: num(e.score),
    maxScore: num(e.maxScore),
    percent: num(e.percent),
    passed: e.passed,
    autoFailed: e.autoFailed,
    passThreshold: Number(row.passThreshold),
    comments: e.comments,
    coachingNotes: e.coachingNotes,
    reviewerId: e.reviewerId,
    sections,
  };
}

/**
 * SQL condition on qa_tickets: this team lead covers the ticket's agent in
 * the ticket's company — every agent when no agents were picked for them
 * there, otherwise only the picked ones (the call monitoring setup).
 */
export function teamLeadCovers(userId: string): SQL {
  return sql`(not exists (select 1 from rcm_team_lead_agents r
                           where r.company_id = ${qaTickets.companyId} and r.team_lead_user_id = ${userId})
           or exists (select 1 from rcm_team_lead_agents r
                       where r.company_id = ${qaTickets.companyId} and r.team_lead_user_id = ${userId}
                         and r.vici_agent_id = ${qaTickets.viciAgentId}))`;
}

/**
 * Whether any active team lead of the company covers this agent — where a
 * new ticket starts. People count by the role they hold in that company.
 */
export async function agentHasTeamLead(companyId: string, viciAgentId: string): Promise<boolean> {
  const result = await db.execute(sql`
    select 1
      from (
        select u.id, r.permissions from users u join roles r on r.id = u.role_id
         where u.company_id = ${companyId} and u.status = 'active' and u.vici_agent_id is null
        union all
        select u.id, r.permissions from company_memberships m
          join users u on u.id = m.user_id join roles r on r.id = m.role_id
         where m.company_id = ${companyId} and u.status = 'active'
      ) p
     where p.permissions ? 'tickets.handle' and not p.permissions ? 'tickets.manage'
       and (not exists (select 1 from rcm_team_lead_agents t
                         where t.company_id = ${companyId} and t.team_lead_user_id = p.id)
         or exists (select 1 from rcm_team_lead_agents t
                     where t.company_id = ${companyId} and t.team_lead_user_id = p.id
                       and t.vici_agent_id = ${viciAgentId}))
     limit 1`);
  return (result.rowCount ?? 0) > 0;
}

/** The open "score it again" ticket that lets this reviewer change a finished evaluation. */
export async function hasRescoreTicket(evaluationId: string, userId: string): Promise<boolean> {
  const [t] = await db
    .select({ id: qaTickets.id })
    .from(qaTickets)
    .where(
      and(eq(qaTickets.evaluationId, evaluationId), eq(qaTickets.status, 'rescore'), eq(qaTickets.rescoreReviewerId, userId)),
    )
    .limit(1);
  return !!t;
}
