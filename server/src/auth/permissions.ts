/**
 * Flat permission catalogue. Roles carry arrays of these strings; '*' grants
 * everything (super admin). Checks always happen server-side.
 */
export const PERMISSIONS = [
  'dashboard.view',
  'queues.view',
  'calls.view',
  'recordings.play',
  'qa.forms.manage',
  'qa.evaluate',
  'qa.reevaluate',
  'qa.assign',
  'qa.view',
  'reports.view',
  'reports.export',
  'admin.companies',
  'admin.dialers',
  'admin.agents',
  'admin.dispositions',
  'admin.users',
  'admin.audit',
  'admin.sync',
  // random call monitoring by team leads
  'rcm.review',
  'rcm.manage',
  // random call monitoring by the QA team, on the QA sheet
  'rcm.qa',
  // who is on a call right now, read live from the dialer
  'live.view',
  // have the dialer ring your phone and put you, muted, on an agent's call
  'live.listen',
  // a dialer agent's own QA report (the agent portal)
  'agent.portal',
  // score tickets raised by agents: a team lead answers first…
  'tickets.handle',
  // …then the QA manager, who can also send one for re-scoring
  'tickets.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PRESETS: Record<string, { description: string; permissions: string[] }> = {
  super_admin: {
    description: 'Platform-wide administrator (all companies)',
    permissions: ['*'],
  },
  company_admin: {
    description: 'Full administration of one company',
    permissions: PERMISSIONS.filter((p) => p !== 'admin.companies' && p !== 'qa.reevaluate' && p !== 'agent.portal' && p !== 'tickets.handle'),
  },
  qa_manager: {
    description: 'Manages QA forms, assignments, reviewers and reporting',
    permissions: [
      'dashboard.view',
      'queues.view',
      'calls.view',
      'recordings.play',
      'qa.forms.manage',
      'qa.evaluate',
      'qa.assign',
      'qa.view',
      'reports.view',
      'reports.export',
      'admin.agents',
      'admin.dispositions',
      'admin.sync',
      'rcm.manage',
      'rcm.qa',
      'live.view',
      'live.listen',
      'tickets.manage',
    ],
  },
  qa_reviewer: {
    description: 'Reviews and scores calls',
    permissions: ['dashboard.view', 'queues.view', 'calls.view', 'recordings.play', 'qa.evaluate', 'qa.view', 'rcm.qa'],
  },
  re_evaluator: {
    description: 'Everything a QA manager can do, plus re-scoring completed evaluations; the original reviewer stays on record',
    permissions: [
      'dashboard.view',
      'queues.view',
      'calls.view',
      'recordings.play',
      'qa.forms.manage',
      'qa.evaluate',
      'qa.reevaluate',
      'qa.assign',
      'qa.view',
      'reports.view',
      'reports.export',
      'admin.agents',
      'admin.dispositions',
      'admin.sync',
      'rcm.manage',
      'rcm.qa',
      'live.view',
      'live.listen',
      'tickets.manage',
    ],
  },
  team_lead: {
    description: 'Listens to random calls of their agents and fills the call monitoring sheet',
    permissions: ['recordings.play', 'rcm.review', 'live.view', 'live.listen', 'tickets.handle'],
  },
  agent: {
    description: 'A dialer agent: sees their own QA report after signing in with their dialer id',
    permissions: ['agent.portal'],
  },
};

export function hasPermission(granted: string[], needed: Permission): boolean {
  return granted.includes('*') || granted.includes(needed);
}
