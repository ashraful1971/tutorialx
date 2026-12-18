import {
  type AgentRole,
  type AgentRunLimits,
  type AgentRunner,
  type AgentTask,
  type AgentTaskResult,
  type JsonObject,
  type OperationContext,
} from '@tutorialx/contracts';
import { PRODUCTION_ACTIONS, ROLE_TOOL_SCOPES } from './role-scopes.js';

export interface RoleRunPorts {
  runner: AgentRunner;
  /** Current authoritative job revision; results for any other revision are stale. */
  currentJobRevision(): Promise<number>;
  /** Schema validation of a completed result for the role's output contract. */
  validate(result: JsonObject): { ok: true } | { ok: false; issues: string[] };
  context(attempt: number): OperationContext;
  now(): number;
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
  pollMilliseconds?: number;
}

export type RoleRunOutcome =
  | { status: 'candidate'; result: JsonObject; attempts: number; taskIds: string[] }
  | { status: 'stale'; attempts: number; taskIds: string[]; expected: number; actual: number }
  | {
      status: 'failed' | 'cancelled' | 'deadline' | 'schema-exhausted' | 'out-of-scope';
      attempts: number;
      taskIds: string[];
      reasons: string[];
    };

/** A task may only ever be allowed read/submission actions of its role. */
export function validateTaskScope(task: Pick<AgentTask, 'role' | 'allowedActions'>): string[] {
  const scope = ROLE_TOOL_SCOPES[task.role];
  return task.allowedActions
    .filter((action) => !scope.actions.includes(action) || PRODUCTION_ACTIONS.includes(action))
    .map((action) => `Action ${action} is outside the ${task.role} scope.`);
}

export interface RoleTaskTemplate {
  role: AgentRole;
  task: Omit<AgentTask, 'id' | 'objective' | 'maxToolCalls'> & {
    baseId: string;
    objective: string;
  };
  limits: AgentRunLimits;
}

/**
 * Runs one role with fresh context per attempt: each attempt is a new task id built only from
 * current job state plus the bounded validation issues of the previous attempt, never prior
 * transcripts. The result is a candidate submission; it never authorizes production.
 */
export async function runRoleTask(
  template: RoleTaskTemplate,
  ports: RoleRunPorts,
): Promise<RoleRunOutcome> {
  const { task: base, limits } = template;
  const taskIds: string[] = [];
  const scopeProblems = validateTaskScope({
    role: template.role,
    allowedActions: base.allowedActions,
  });
  if (scopeProblems.length)
    return { status: 'out-of-scope', attempts: 0, taskIds, reasons: scopeProblems };
  const startedAt = ports.now();
  let issues: string[] = [];
  for (let attempt = 0; attempt <= limits.maxSchemaCorrections; attempt++) {
    const id = `${base.baseId}_a${attempt}`;
    taskIds.push(id);
    const context = ports.context(attempt);
    const task: AgentTask = {
      ...base,
      id,
      role: template.role,
      objective: issues.length
        ? `${base.objective}\nCorrect these schema problems and resubmit only the corrected result:\n${issues.join('\n').slice(0, 4000)}`
        : base.objective,
      maxToolCalls: limits.maxToolCalls,
      maxInputTokens: Math.min(base.maxInputTokens, limits.maxInputTokens),
      maxOutputTokens: Math.min(base.maxOutputTokens, limits.maxOutputTokens),
    };
    const { operationId } = await ports.runner.start(task, context);
    let result: AgentTaskResult = await ports.runner.inspect(operationId, context);
    while (result.status === 'running' || result.status === 'waiting') {
      if (ports.now() - startedAt >= limits.deadlineMs || context.signal.aborted) {
        await ports.runner.cancel(operationId, context).catch(() => undefined);
        return {
          status: 'deadline',
          attempts: attempt + 1,
          taskIds,
          reasons: ['The overall role deadline elapsed; the task was cancelled.'],
        };
      }
      await ports.sleep(ports.pollMilliseconds ?? 1000, context.signal);
      result = await ports.runner.inspect(operationId, context);
    }
    if (result.status === 'failed' || result.status === 'cancelled')
      return {
        status: result.status,
        attempts: attempt + 1,
        taskIds,
        reasons: [result.diagnostic.message],
      };
    if (result.status !== 'completed') continue;
    const actual = await ports.currentJobRevision();
    if (actual !== task.jobRevision)
      return {
        status: 'stale',
        attempts: attempt + 1,
        taskIds,
        expected: task.jobRevision,
        actual,
      };
    const verdict = ports.validate(result.result);
    if (verdict.ok)
      return { status: 'candidate', result: result.result, attempts: attempt + 1, taskIds };
    issues = verdict.issues.slice(0, 20);
  }
  return {
    status: 'schema-exhausted',
    attempts: limits.maxSchemaCorrections + 1,
    taskIds,
    reasons: issues,
  };
}
