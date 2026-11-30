import {
  type QualityFinding,
  type QualityProfile,
  qualityFindingSchema,
  qualityProfileSchema,
  type RepairCategory,
  type RepairPlan,
  repairPlanSchema,
  type StageAttempt,
  type StageDefinition,
  stageAttemptSchema,
  timestampSchema,
  type WorkflowGraph,
} from '@tutorialx/contracts';
import { validateWorkflowGraph } from '../jobs/workflow.js';

export interface RepairAuthorization {
  /** A trusted approval with the `repair` scope covers the current plan revision. */
  repair: boolean;
  /** A fresh trusted `production` approval covers the revised plan that the material change needs. */
  renewedPlan: boolean;
}

/** Descendants of the given stages in the dependency graph, including the stages themselves. */
function withDependents(graph: WorkflowGraph, roots: readonly string[]): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const stage of graph.stages)
    for (const dependency of stage.dependencies)
      dependents.set(dependency, [...(dependents.get(dependency) ?? []), stage.id]);
  const affected = new Set(roots);
  const queue = [...roots];
  for (let index = 0; index < queue.length; index++)
    for (const child of dependents.get(queue[index]!) ?? [])
      if (!affected.has(child)) {
        affected.add(child);
        queue.push(child);
      }
  return affected;
}

function dependencyOrder(graph: WorkflowGraph, ids: ReadonlySet<string>): string[] {
  const stages = new Map(graph.stages.map((stage) => [stage.id, stage]));
  const depth = new Map<string, number>();
  const depthOf = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    const value = Math.max(-1, ...stages.get(id)!.dependencies.map(depthOf)) + 1;
    depth.set(id, value);
    return value;
  };
  return [...ids].sort((left, right) => depthOf(left) - depthOf(right) || (left < right ? -1 : 1));
}

function latestAttempts(attempts: readonly StageAttempt[]) {
  const latest = new Map<string, StageAttempt>();
  for (const attempt of attempts.map((value) => stageAttemptSchema.parse(value))) {
    const current = latest.get(attempt.stageId);
    if (!current || attempt.attempt > current.attempt) latest.set(attempt.stageId, attempt);
  }
  return latest;
}

/**
 * Map blocking findings onto the workflow graph and choose the narrowest authorized next step.
 * Only error findings block delivery. A repair reruns the stage that owns the defect plus its
 * dependents and leaves every other valid stage (research, capture, voice, ...) untouched.
 * Material or plan-level findings return to plan authorization; exhausted, unrepairable, or
 * unmappable findings end in needs-attention with the preview retained.
 */
export function planRepair(input: {
  jobId: string;
  variantId: string;
  graph: WorkflowGraph;
  profile: QualityProfile;
  findings: readonly QualityFinding[];
  /** Attempts already recorded for the job; used to decide which stages remain valid. */
  attempts: readonly StageAttempt[];
  /** Repair rounds already spent on this variant. */
  repairsUsed: number;
  authorization: RepairAuthorization;
  /** Variant-specific stages; stages absent from the map are shared by every variant. */
  stageVariants?: Readonly<Record<string, string>>;
}): RepairPlan {
  const graph = validateWorkflowGraph(input.graph);
  const profile = qualityProfileSchema.parse(input.profile);
  const findings = input.findings.map((finding) => qualityFindingSchema.parse(finding));
  if (
    findings.some(
      (finding) => finding.jobId !== input.jobId || finding.variantId !== input.variantId,
    )
  )
    throw new Error('REPAIR_FINDING_SCOPE_MISMATCH');
  if (!Number.isInteger(input.repairsUsed) || input.repairsUsed < 0)
    throw new Error('REPAIR_ATTEMPTS_INVALID');
  const blocking = findings.filter((finding) => finding.severity === 'error');
  const base = {
    schemaVersion: 1 as const,
    jobId: input.jobId,
    variantId: input.variantId,
    profileId: profile.id,
    profileRevision: profile.revision,
    repairsUsed: input.repairsUsed,
    maxRepairs: profile.maxRepairs,
    blockingFindingIds: blocking.map((finding) => finding.id),
  };
  if (blocking.length === 0) return repairPlanSchema.parse({ ...base, decision: 'clear' });
  const attention = (
    reason: 'REPAIRS_EXHAUSTED' | 'FINDING_NOT_REPAIRABLE' | 'REPAIR_STAGE_MISSING',
    findingIds: readonly string[],
  ) =>
    repairPlanSchema.parse({
      ...base,
      decision: 'needs-attention',
      reason,
      unresolvedFindingIds: findingIds,
      delivery: 'needs-attention',
      previewRetained: true,
    });

  if (input.repairsUsed >= profile.maxRepairs)
    return attention('REPAIRS_EXHAUSTED', base.blockingFindingIds);
  const unrepairable = blocking.filter(
    (finding) => finding.repair === 'none' && !finding.materialChange,
  );
  if (unrepairable.length > 0)
    return attention(
      'FINDING_NOT_REPAIRABLE',
      unrepairable.map((finding) => finding.id),
    );

  const stagesOfKind = (kind: string, variantId: string): StageDefinition[] =>
    graph.stages.filter(
      (stage) =>
        stage.kind === kind &&
        (input.stageVariants?.[stage.id] === undefined ||
          input.stageVariants[stage.id] === variantId),
    );
  // A material change revises the plan, so its owner is the plan stage even when the defect
  // surfaced in a later stage; the revised plan then fans out through every dependent stage.
  const owner = (
    finding: QualityFinding,
  ): { category: RepairCategory; stages: StageDefinition[] } => {
    const planStages = stagesOfKind('plan', finding.variantId);
    if ((finding.materialChange || finding.repair === 'plan') && planStages.length > 0)
      return { category: 'plan', stages: planStages };
    const category = (finding.repair === 'none' ? 'plan' : finding.repair) as RepairCategory;
    return { category, stages: stagesOfKind(category, finding.variantId) };
  };
  const mappings = blocking.map((finding) => ({ finding, ...owner(finding) }));
  const unmapped = mappings.filter((mapping) => mapping.stages.length === 0);
  if (unmapped.length > 0)
    return attention(
      'REPAIR_STAGE_MISSING',
      unmapped.map((mapping) => mapping.finding.id),
    );

  const affected = withDependents(
    graph,
    mappings.flatMap((mapping) => mapping.stages.map((stage) => stage.id)),
  );
  const rerunStageIds = dependencyOrder(graph, affected);
  const material = blocking.filter(
    (finding) => finding.materialChange || finding.repair === 'plan',
  );
  const approvalScope = material.length > 0 ? 'production' : 'repair';
  const authorized =
    input.authorization.renewedPlan || (material.length === 0 && input.authorization.repair);
  if (!authorized)
    return repairPlanSchema.parse({
      ...base,
      decision: 'renewed-approval',
      approvalScope,
      materialFindingIds: material.map((finding) => finding.id),
      rerunStageIds,
    });

  const stages = new Map(graph.stages.map((stage) => [stage.id, stage]));
  const latest = latestAttempts(input.attempts);
  const reusedStageIds = graph.stages
    .filter((stage) => {
      const attempt = latest.get(stage.id);
      return (
        !affected.has(stage.id) &&
        attempt?.status === 'succeeded' &&
        attempt.inputDigest === stage.inputDigest
      );
    })
    .map((stage) => stage.id);
  return repairPlanSchema.parse({
    ...base,
    decision: 'repair',
    round: input.repairsUsed + 1,
    mappings: mappings.map(({ finding, category, stages: owned }) => ({
      findingId: finding.id,
      code: finding.code,
      sceneId: finding.sceneId,
      category,
      stageIds: owned.map((stage) => stage.id),
    })),
    rerunStageIds,
    recheckStageIds: rerunStageIds.filter((id) => stages.get(id)!.phase === 'quality'),
    reusedStageIds,
  });
}

/** Invalidate only the attempts a repair reruns; capture, research, and other valid work stays accepted. */
export function invalidateRepairAttempts(input: {
  plan: RepairPlan;
  attempts: readonly StageAttempt[];
  now: string;
}): StageAttempt[] {
  const plan = repairPlanSchema.parse(input.plan);
  if (plan.decision !== 'repair') throw new Error('REPAIR_PLAN_NOT_EXECUTABLE');
  const now = timestampSchema.parse(input.now);
  const rerun = new Set(plan.rerunStageIds);
  return input.attempts
    .map((attempt) => stageAttemptSchema.parse(attempt))
    .filter((attempt) => rerun.has(attempt.stageId) && attempt.status !== 'invalidated')
    .map((attempt) =>
      stageAttemptSchema.parse({
        ...attempt,
        status: 'invalidated',
        lease: null,
        waitReason: null,
        finishedAt: attempt.finishedAt ?? now,
      }),
    );
}
