import type {
  QualityFinding,
  StageAttempt,
  StageDefinition,
  WorkflowGraph,
} from '@tutorialx/contracts';
import {
  createNarrationQualityProfile,
  invalidateRepairAttempts,
  planRepair,
} from '@tutorialx/core';
import { expect, it } from 'vitest';
import { digest, timestamp } from '../fixtures/contracts.js';

const phases: Record<string, StageDefinition['phase']> = {
  research: 'planning',
  plan: 'planning',
  'technical-qa': 'quality',
  'editorial-review': 'quality',
  deliver: 'delivery',
};

function stage(id: string, dependencies: string[]): StageDefinition {
  return {
    id,
    kind: id,
    phase: phases[id] ?? 'production',
    inputDigest: digest,
    dependencies,
    requiredArtifactIds: [],
    required: true,
  };
}

const graph: WorkflowGraph = {
  schemaVersion: 1,
  stages: [
    stage('research', []),
    stage('plan', ['research']),
    stage('capture', ['plan']),
    stage('voice', ['plan']),
    stage('alignment', ['voice']),
    stage('timeline', ['alignment', 'capture']),
    stage('composition', ['timeline']),
    stage('mix', ['timeline']),
    stage('render', ['composition', 'mix']),
    stage('technical-qa', ['render']),
    stage('editorial-review', ['technical-qa']),
    stage('deliver', ['editorial-review']),
  ],
};

function attempts(status: StageAttempt['status'] = 'succeeded'): StageAttempt[] {
  return graph.stages.map((definition) => ({
    schemaVersion: 1,
    id: `attempt_${definition.id}`,
    createdAt: timestamp,
    jobId: 'job_repair',
    jobRevision: 1,
    stageId: definition.id,
    stageKind: definition.kind,
    attempt: 1,
    inputDigest: digest,
    status,
    lease: null,
    waitReason: null,
    startedAt: timestamp,
    finishedAt: timestamp,
    outputArtifactIds: [],
    diagnostic: null,
  }));
}

function finding(overrides: Partial<QualityFinding> = {}): QualityFinding {
  return {
    schemaVersion: 1,
    id: 'finding_mix',
    createdAt: timestamp,
    jobId: 'job_repair',
    sceneId: 'intro',
    variantId: 'landscape',
    code: 'MUSIC_TOO_LOUD',
    severity: 'error',
    message: 'Music masks narration.',
    range: { startUs: 0, endUs: 1_000_000 },
    evidenceArtifactIds: ['clip_intro'],
    repair: 'mix',
    materialChange: false,
    ...overrides,
  };
}

const profile = createNarrationQualityProfile({
  id: 'standard',
  createdAt: timestamp,
  channels: 2,
});
const base = {
  jobId: 'job_repair',
  variantId: 'landscape',
  graph,
  profile,
  attempts: attempts(),
  repairsUsed: 0,
  authorization: { repair: true, renewedPlan: false },
};

it('reuses valid research, capture, and voice for a music-level repair and rechecks quality', () => {
  const plan = planRepair({ ...base, findings: [finding()] });
  expect(plan.decision).toBe('repair');
  if (plan.decision !== 'repair') return;
  expect(plan.round).toBe(1);
  expect(plan.mappings).toEqual([
    {
      findingId: 'finding_mix',
      code: 'MUSIC_TOO_LOUD',
      sceneId: 'intro',
      category: 'mix',
      stageIds: ['mix'],
    },
  ]);
  expect(plan.rerunStageIds).toEqual([
    'mix',
    'render',
    'technical-qa',
    'editorial-review',
    'deliver',
  ]);
  expect(plan.recheckStageIds).toEqual(['technical-qa', 'editorial-review']);
  for (const reused of ['research', 'plan', 'capture', 'voice', 'alignment', 'timeline'])
    expect(plan.reusedStageIds).toContain(reused);
  expect(plan.reusedStageIds).toContain('composition');

  const invalidated = invalidateRepairAttempts({ plan, attempts: attempts(), now: timestamp });
  expect(invalidated.map((attempt) => attempt.stageId).sort()).toEqual(
    [...plan.rerunStageIds].sort(),
  );
  expect(invalidated.every((attempt) => attempt.status === 'invalidated')).toBe(true);
});

it('reuses capture, research, voice, and the mix for a caption-layout repair', () => {
  const plan = planRepair({
    ...base,
    findings: [
      finding({
        id: 'finding_caption',
        code: 'CAPTION_OVERLAP',
        repair: 'composition',
        message: 'Caption covers the control.',
      }),
    ],
  });
  expect(plan.decision).toBe('repair');
  if (plan.decision !== 'repair') return;
  expect(plan.rerunStageIds).toEqual([
    'composition',
    'render',
    'technical-qa',
    'editorial-review',
    'deliver',
  ]);
  for (const reused of ['research', 'capture', 'voice', 'alignment', 'timeline', 'mix'])
    expect(plan.reusedStageIds).toContain(reused);
});

it('does not treat stale or invalid prior work as reusable', () => {
  const stale = attempts().map((attempt) =>
    attempt.stageId === 'capture' ? { ...attempt, inputDigest: 'b'.repeat(64) } : attempt,
  );
  const plan = planRepair({ ...base, attempts: stale, findings: [finding()] });
  expect(plan.decision === 'repair' && plan.reusedStageIds).not.toContain('capture');
});

it('scopes repairs to the variant that owns the finding', () => {
  const variants = {
    mix: 'landscape',
    render: 'landscape',
  };
  const multi: WorkflowGraph = {
    schemaVersion: 1,
    stages: [
      ...graph.stages,
      { ...stage('mix', ['timeline']), id: 'mix_portrait' },
      { ...stage('render', ['mix_portrait']), id: 'render_portrait' },
    ].map((definition) =>
      definition.id === 'mix_portrait'
        ? { ...definition, kind: 'mix' }
        : definition.id === 'render_portrait'
          ? { ...definition, kind: 'render' }
          : definition,
    ),
  };
  const plan = planRepair({
    ...base,
    graph: multi,
    attempts: [],
    findings: [finding()],
    stageVariants: { ...variants, mix_portrait: 'portrait', render_portrait: 'portrait' },
  });
  expect(plan.decision === 'repair' && plan.rerunStageIds).not.toContain('mix_portrait');
  expect(plan.decision === 'repair' && plan.rerunStageIds).toContain('mix');
});

it('ignores non-blocking findings and requires matching job and variant scope', () => {
  const warning = finding({ severity: 'warning' });
  expect(planRepair({ ...base, findings: [warning] }).decision).toBe('clear');
  expect(planRepair({ ...base, findings: [] }).decision).toBe('clear');
  expect(() => planRepair({ ...base, findings: [finding({ variantId: 'portrait' })] })).toThrow(
    'REPAIR_FINDING_SCOPE_MISMATCH',
  );
});

it('returns material changes to plan approval and reruns downstream stages only after renewal', () => {
  const material = finding({
    id: 'finding_claim',
    code: 'NARRATION_CLAIM_CHANGED',
    repair: 'voice',
    materialChange: true,
  });
  const pending = planRepair({ ...base, findings: [material] });
  expect(pending).toMatchObject({
    decision: 'renewed-approval',
    approvalScope: 'production',
    materialFindingIds: ['finding_claim'],
  });
  expect(pending.decision === 'renewed-approval' && pending.rerunStageIds[0]).toBe('plan');
  // A repair-scope approval does not authorize material changes.
  expect(
    planRepair({
      ...base,
      findings: [material],
      authorization: { repair: true, renewedPlan: false },
    }).decision,
  ).toBe('renewed-approval');

  const renewed = planRepair({
    ...base,
    findings: [material],
    authorization: { repair: false, renewedPlan: true },
  });
  expect(renewed.decision).toBe('repair');
  if (renewed.decision !== 'repair') return;
  expect(renewed.rerunStageIds).toContain('capture');
  expect(renewed.reusedStageIds).toEqual(['research']);
});

it('requires repair authorization for non-material repairs when none is held', () => {
  expect(
    planRepair({
      ...base,
      findings: [finding()],
      authorization: { repair: false, renewedPlan: false },
    }),
  ).toMatchObject({
    decision: 'renewed-approval',
    approvalScope: 'repair',
    materialFindingIds: [],
  });
});

it('ends in needs-attention with the preview retained when repairs are exhausted', () => {
  const caption = finding({
    id: 'finding_caption',
    code: 'CAPTION_OVERLAP',
    repair: 'composition',
  });
  expect(
    planRepair({ ...base, repairsUsed: profile.maxRepairs - 1, findings: [caption] }).decision,
  ).toBe('repair');
  expect(
    planRepair({ ...base, repairsUsed: profile.maxRepairs, findings: [caption] }),
  ).toMatchObject({
    decision: 'needs-attention',
    reason: 'REPAIRS_EXHAUSTED',
    unresolvedFindingIds: ['finding_caption'],
    delivery: 'needs-attention',
    previewRetained: true,
  });
  const strict = { ...profile, maxRepairs: 0 };
  expect(planRepair({ ...base, profile: strict, findings: [caption] }).decision).toBe(
    'needs-attention',
  );
});

it('ends in needs-attention for unrepairable findings and categories with no stage', () => {
  expect(
    planRepair({ ...base, findings: [finding({ id: 'finding_none', repair: 'none' })] }),
  ).toMatchObject({ decision: 'needs-attention', reason: 'FINDING_NOT_REPAIRABLE' });
  const trimmed: WorkflowGraph = {
    schemaVersion: 1,
    stages: graph.stages
      .filter((definition) => definition.id !== 'mix')
      .map((definition) =>
        definition.id === 'render' ? { ...definition, dependencies: ['composition'] } : definition,
      ),
  };
  expect(planRepair({ ...base, graph: trimmed, findings: [finding()] })).toMatchObject({
    decision: 'needs-attention',
    reason: 'REPAIR_STAGE_MISSING',
  });
});

it('walks a bounded repair loop to needs-attention when the defect persists', () => {
  const caption = finding({
    id: 'finding_caption',
    code: 'CAPTION_OVERLAP',
    repair: 'composition',
  });
  const outcomes: string[] = [];
  for (let used = 0; used <= profile.maxRepairs; used++)
    outcomes.push(planRepair({ ...base, repairsUsed: used, findings: [caption] }).decision);
  expect(outcomes).toEqual(['repair', 'repair', 'needs-attention']);
  expect(planRepair({ ...base, repairsUsed: 1, findings: [] }).decision).toBe('clear');
});

it('refuses to invalidate attempts for a plan that is not an executable repair', () => {
  const pending = planRepair({
    ...base,
    findings: [finding()],
    authorization: { repair: false, renewedPlan: false },
  });
  expect(() =>
    invalidateRepairAttempts({ plan: pending, attempts: attempts(), now: timestamp }),
  ).toThrow('REPAIR_PLAN_NOT_EXECUTABLE');
});
