import type { AgentRole } from '@tutorialx/contracts';

type SubmitKind = 'research' | 'plan' | 'review' | 'feedback';

const READ = [
  'job.context',
  'job.inspect',
  'job.list',
  'source.list',
  'source.inspect',
  'artifact.list',
  'artifact.read',
  'events',
  'schema',
  'capabilities',
] as const;

export interface RoleScope {
  actions: readonly string[];
  submitKinds: readonly SubmitKind[];
}

/**
 * Per-role tool scopes. No role may approve plans, request production, export, or manage skills:
 * those remain operator/worker authority. Reasoning output is a candidate submission only.
 */
export const ROLE_TOOL_SCOPES: Readonly<Record<AgentRole, RoleScope>> = {
  researcher: {
    actions: [...READ, 'source.create', 'job.submit'],
    submitKinds: ['research'],
  },
  'writer-director': {
    actions: [...READ, 'plan.show', 'plan.diff', 'plan.revise', 'job.submit'],
    submitKinds: ['plan'],
  },
  reviewer: {
    actions: [...READ, 'plan.show', 'plan.diff', 'job.submit'],
    submitKinds: ['review'],
  },
  repair: {
    actions: [...READ, 'plan.show', 'plan.diff', 'job.submit'],
    submitKinds: ['feedback'],
  },
};

export const PRODUCTION_ACTIONS: readonly string[] = [
  'plan.approve',
  'job.run',
  'job.pause',
  'job.resume',
  'job.cancel',
  'job.retry',
  'job.check',
  'job.export',
  'skill.install',
  'skill.update',
  'skill.remove',
  'workspace.init',
  'job.create',
];

export function roleActions(roles: readonly AgentRole[]): string[] {
  return [...new Set(roles.flatMap((role) => ROLE_TOOL_SCOPES[role].actions))].sort();
}

export type ScopeDecision = { allowed: true } | { allowed: false; reason: string };

/** Checks one tool call (action + params) against one role's scope. */
export function authorizeRoleToolCall(
  role: AgentRole,
  action: string,
  params: Readonly<Record<string, unknown>>,
): ScopeDecision {
  const scope = ROLE_TOOL_SCOPES[role];
  if (!scope.actions.includes(action))
    return { allowed: false, reason: `Role ${role} may not call ${action}.` };
  if (action === 'job.submit' && !scope.submitKinds.includes(params.kind as SubmitKind))
    return { allowed: false, reason: `Role ${role} may not submit kind ${String(params.kind)}.` };
  return { allowed: true };
}
