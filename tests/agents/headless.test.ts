import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { agentRunnerProfileSchema, type JsonObject } from '@tutorialx/contracts';
import { runRoleTask } from '@tutorialx/core';
import { afterEach, describe, expect, it } from 'vitest';
import { createCommandAgentRunner } from '../../packages/adapters/src/index.js';
import { diagnoseRecipe } from '../../packages/cli/src/doctor.js';
import { sampleBrief, sampleSettings } from '../fixtures/contracts.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const profile = agentRunnerProfileSchema.parse({
  id: 'local_profile',
  kind: 'local-model',
  modelId: 'local',
  endpoint: 'http://127.0.0.1:11434/v1',
  limits: {
    maxInputTokens: 8000,
    maxOutputTokens: 2000,
    maxToolCalls: 5,
    maxSchemaCorrections: 1,
    deadlineMs: 20_000,
  },
  declared: {
    contextTokens: 16_000,
    structuredOutput: true,
    toolCalls: true,
    reviewerGrade: true,
    vision: false,
  },
});

async function headlessRunner() {
  const directory = await mkdtemp(resolve(tmpdir(), 'tutorialx-headless-'));
  roots.push(directory);
  const script = resolve(directory, 'agent.mjs');
  // A stand-in third-party agent: reads one task, emits one JSON result, no interactive prompt.
  await writeFile(
    script,
    `let s=''; for await (const c of process.stdin) s+=c; const t=JSON.parse(s);
process.stdout.write(JSON.stringify({ role: t.role, valid: !t.objective.includes('Correct'), evidence: t.evidenceIds }));`,
  );
  return createCommandAgentRunner({
    id: 'command_runner',
    profile,
    command: process.execPath,
    args: [script],
    stateDirectory: resolve(directory, 'state'),
  });
}
const runnerProvider = (runner: Awaited<ReturnType<typeof headlessRunner>>) => ({
  descriptor: runner.descriptor,
  validateConfiguration: runner.validateConfiguration,
  readiness: runner.readiness,
});
const renderer = (): never =>
  ({
    descriptor: {
      id: 'hyperframes',
      kind: 'renderer',
      version: '1',
      contractVersion: 1,
      configurationSchema: {},
      capabilities: {
        features: [],
        formats: ['codec:h264', 'container:mp4'],
        languages: [],
        modalities: [],
      },
      runtime: {
        platforms: ['darwin', 'linux', 'win32'],
        dependencies: [],
        memoryMiB: 1,
        gpu: false,
      },
      execution: {
        location: 'local',
        maxDurationMs: 1000,
        cancellation: 'cooperative',
        sideEffect: 'pure',
        idempotency: 'supported',
        permissions: [],
      },
      pricing: 'free',
    },
    validateConfiguration: () => ({ ready: true, diagnostics: [] }),
    readiness: async () => ({ ready: true, diagnostics: [] }),
  }) as never;

describe('headless operation without an open chat', () => {
  it('drives a topic-only explainer through research, write and review roles via a configured runner', async () => {
    const runner = await headlessRunner();
    const settings = sampleSettings();
    settings.recipe = 'explainer';
    settings.captions = { ...settings.captions, mode: 'none', formats: [] };
    settings.providers = {
      ...settings.providers,
      agent: {
        id: 'command_runner',
        version: '1.0.0',
        config: profile as never,
        credentialRef: null,
      },
    } as never;
    const report = await diagnoseRecipe(
      { settings, headless: true },
      { installedProviders: [renderer(), runnerProvider(runner) as never] },
    );
    expect(report.checks.find((check) => check.id.startsWith('agent'))?.status).toBe('ready');
    const candidates: JsonObject[] = [];
    for (const role of ['researcher', 'writer-director', 'reviewer'] as const) {
      const outcome = await runRoleTask(
        {
          role,
          limits: profile.limits,
          task: {
            baseId: `task_${role.replace('-', '_')}`,
            role,
            objective: 'Topic-only explainer.',
            jobRevision: 1,
            planRevision: null,
            brief: sampleBrief(),
            effective: null,
            evidenceIds: [],
            artifactIds: [],
            allowedActions: ['job.context', 'job.submit'],
            outputSchemaId: 'Candidate',
            outputSchema: {},
            maxInputTokens: 4000,
            maxOutputTokens: 1000,
          },
        },
        {
          runner,
          currentJobRevision: async () => 1,
          validate: (result) =>
            result.valid ? { ok: true } : { ok: false, issues: ['not valid'] },
          context: (attempt) => ({
            operationId: `operation_${role.replace('-', '_')}_${attempt}`,
            jobId: 'job_1',
            attemptId: 'attempt_1',
            outputDirectory: tmpdir(),
            deadlineAt: new Date(Date.now() + 20_000).toISOString(),
            reservationId: null,
            signal: new AbortController().signal,
          }),
          now: () => Date.now(),
          sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 25))),
          pollMilliseconds: 25,
        },
      );
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'candidate' });
      if (outcome.status === 'candidate') candidates.push(outcome.result);
    }
    expect(candidates.map((c) => c.role)).toEqual(['researcher', 'writer-director', 'reviewer']);
  });

  it('blocks a tutorial honestly when app capture access is not configured', async () => {
    const runner = await headlessRunner();
    const settings = sampleSettings();
    settings.recipe = 'tutorial';
    const report = await diagnoseRecipe(
      { settings, headless: true },
      { installedProviders: [renderer(), runnerProvider(runner) as never] },
    );
    expect(report.ready).toBe(false);
    expect(report.checks).toContainEqual(
      expect.objectContaining({ id: 'capture', status: 'missing', required: true }),
    );
  });
});
