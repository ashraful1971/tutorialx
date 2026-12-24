import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  type AgentRunner,
  type AgentRunnerProfile,
  type AgentTask,
  type AgentTaskResult,
  agentRunnerProfileSchema,
  type JsonObject,
  type OperationContext,
} from '@tutorialx/contracts';
import {
  assertLocalOnly,
  assessProfile,
  authorizeRoleToolCall,
  LocalOnlyViolation,
  profileProcessingLocation,
  ROLE_TOOL_SCOPES,
  runRoleTask,
} from '@tutorialx/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCommandAgentRunner,
  createHttpAgentRunner,
  type FetchLike,
  operationIdForTask,
  probeAgentProfile,
} from '../../packages/adapters/src/index.js';
import { sampleBrief } from '../fixtures/contracts.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const limits = {
  maxInputTokens: 8000,
  maxOutputTokens: 2000,
  maxToolCalls: 5,
  maxSchemaCorrections: 2,
  deadlineMs: 60_000,
};
const declared = {
  contextTokens: 16_000,
  structuredOutput: true,
  toolCalls: true,
  reviewerGrade: true,
  vision: false,
};
const local = (overrides: Partial<AgentRunnerProfile> = {}): AgentRunnerProfile =>
  agentRunnerProfileSchema.parse({
    id: 'local_profile',
    kind: 'local-model',
    modelId: 'qwen-local',
    endpoint: 'http://127.0.0.1:11434/v1',
    limits,
    declared,
    ...overrides,
  });
const hosted = (): AgentRunnerProfile =>
  agentRunnerProfileSchema.parse({
    id: 'hosted_profile',
    kind: 'hosted-gateway',
    modelId: 'vendor/model',
    gatewayUrl: 'https://gateway.example.com/v1',
    credentialRef: 'gateway_key',
    limits,
    declared,
  });
const task = (
  id: string,
  role: AgentTask['role'] = 'researcher',
  extra: Partial<AgentTask> = {},
): AgentTask => ({
  id,
  role,
  objective: 'Research the topic.',
  jobRevision: 1,
  planRevision: null,
  brief: sampleBrief(),
  effective: null,
  evidenceIds: [],
  artifactIds: [],
  allowedActions: ['job.context', 'job.submit'],
  outputSchemaId: 'ResearchReport',
  outputSchema: {},
  maxInputTokens: 4000,
  maxOutputTokens: 1000,
  maxToolCalls: 3,
  ...extra,
});
const context = (signal = new AbortController().signal, ms = 30_000): OperationContext => ({
  operationId: 'operation_1',
  jobId: 'job_1',
  attemptId: 'attempt_1',
  outputDirectory: tmpdir(),
  deadlineAt: new Date(Date.now() + ms).toISOString(),
  reservationId: null,
  signal,
});

describe('profiles and capability probes', () => {
  it('classifies processing location and rejects hosted profiles in local-only mode', async () => {
    expect(profileProcessingLocation(local())).toBe('local');
    expect(profileProcessingLocation(local({ endpoint: 'http://gpu.lan:8000/v1' } as never))).toBe(
      'hosted',
    );
    expect(profileProcessingLocation(hosted())).toBe('hosted');
    expect(() => assertLocalOnly(hosted())).toThrow(LocalOnlyViolation);
  });

  it('sends nothing to hosted services for a local-only fixture', async () => {
    const fetch = vi.fn<FetchLike>(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    await expect(
      probeAgentProfile(hosted(), { fetch, now: () => '2026-11-11T10:00:00Z', localOnly: true }),
    ).rejects.toBeInstanceOf(LocalOnlyViolation);
    expect(fetch).not.toHaveBeenCalled();
    const runner = createHttpAgentRunner({
      id: 'http_runner',
      profile: hosted(),
      baseUrl: 'https://gateway.example.com',
      fetch,
      localOnly: true,
    });
    await expect(runner.start(task('task_1'), context())).rejects.toThrow(/local-only/);
    expect(fetch).not.toHaveBeenCalled();
    const ok = await probeAgentProfile(local(), {
      fetch: async (url) => {
        expect(url).toBe('http://127.0.0.1:11434/v1/models');
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: 'qwen-local', context_length: 4096 }] }),
        };
      },
      now: () => '2026-11-11T10:00:00Z',
      localOnly: true,
    });
    expect(ok.effective?.contextTokens).toBe(4096);
  });

  it('turns an incapable reviewer into needs-attention and never widens declared claims', async () => {
    const probe = await probeAgentProfile(local(), {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: 'qwen-local', context_length: 99_999_999 }] }),
      }),
      now: () => '2026-11-11T10:00:00Z',
    });
    expect(probe.effective?.contextTokens).toBe(16_000);
    const weak = local({ declared: { ...declared, reviewerGrade: false } } as never);
    const verdicts = assessProfile(weak, null);
    expect(verdicts.find((v) => v.role === 'reviewer')?.status).toBe('needs-attention');
    expect(verdicts.find((v) => v.role === 'writer-director')?.status).toBe('ready');
    const small = await probeAgentProfile(local(), {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: 'qwen-local', context_length: 2000 }] }),
      }),
      now: () => '2026-11-11T10:00:00Z',
    });
    expect(assessProfile(local(), small).every((v) => v.status === 'needs-attention')).toBe(true);
    const down = await probeAgentProfile(local(), {
      fetch: async () => {
        throw new Error('refused');
      },
      now: () => '2026-11-11T10:00:00Z',
    });
    expect(down.reachable).toBe(false);
    expect(assessProfile(local(), down)[0]?.status).toBe('needs-attention');
  });
});

describe('role scopes', () => {
  it('never grants approval, production, export or skill actions to any role', () => {
    for (const scope of Object.values(ROLE_TOOL_SCOPES))
      for (const forbidden of ['plan.approve', 'job.run', 'job.export', 'skill.install'])
        expect(scope.actions).not.toContain(forbidden);
    expect(authorizeRoleToolCall('reviewer', 'job.submit', { kind: 'plan' }).allowed).toBe(false);
    expect(authorizeRoleToolCall('writer-director', 'job.submit', { kind: 'plan' }).allowed).toBe(
      true,
    );
    expect(authorizeRoleToolCall('researcher', 'plan.revise', {}).allowed).toBe(false);
  });
});

function scripted(results: AgentTaskResult[], revision = () => 1) {
  const started: AgentTask[] = [];
  const runner = {
    async start(t: AgentTask) {
      started.push(t);
      return { operationId: `op_${started.length}` };
    },
    async inspect(operationId: string): Promise<AgentTaskResult> {
      const index = Number(operationId.slice(3)) - 1;
      return results[index] ?? { status: 'running', operationId, reason: null };
    },
    cancel: vi.fn(async () => undefined),
  };
  return { runner: runner as unknown as AgentRunner, started, revision };
}
const completed = (n: number, result: JsonObject): AgentTaskResult => ({
  status: 'completed',
  operationId: `op_${n}`,
  result,
});
const ports = (s: ReturnType<typeof scripted>, now = () => 0) => ({
  runner: s.runner,
  currentJobRevision: async () => s.revision(),
  validate: (r: JsonObject) =>
    r.valid === true
      ? { ok: true as const }
      : { ok: false as const, issues: ['valid must be true'] },
  context: () => context(),
  now,
  sleep: async () => undefined,
});
const template = (role: AgentTask['role'] = 'researcher') => ({
  role,
  limits,
  task: { ...task('x', role), baseId: 'task_base' },
});

describe('role runs', () => {
  it('uses fresh tasks with bounded schema corrections and stops at the limit', async () => {
    const s = scripted([completed(1, {}), completed(2, {}), completed(3, {})]);
    const outcome = await runRoleTask(template(), ports(s));
    expect(outcome.status).toBe('schema-exhausted');
    expect(s.started).toHaveLength(3);
    expect(new Set(s.started.map((t) => t.id)).size).toBe(3);
    expect(s.started[1]!.objective).toContain('valid must be true');
    expect(
      s.started.every((t) => t.maxToolCalls === 5 || t.maxToolCalls <= limits.maxToolCalls),
    ).toBe(true);
    const fixed = scripted([completed(1, {}), completed(2, { valid: true })]);
    const result = await runRoleTask(template(), ports(fixed));
    expect(result).toMatchObject({ status: 'candidate', attempts: 2 });
  });

  it('runs research, write and review in sequence within limits', async () => {
    for (const role of ['researcher', 'writer-director', 'reviewer'] as const) {
      const s = scripted([completed(1, { valid: true })]);
      const outcome = await runRoleTask(template(role), ports(s));
      expect(outcome.status).toBe('candidate');
      expect(s.started[0]!.role).toBe(role);
      expect(s.started[0]!.maxOutputTokens).toBeLessThanOrEqual(limits.maxOutputTokens);
    }
  });

  it('rejects stale results, out-of-scope tasks, and enforces the deadline', async () => {
    const stale = scripted([completed(1, { valid: true })], () => 2);
    expect((await runRoleTask(template(), ports(stale))).status).toBe('stale');
    const bad = scripted([]);
    const scoped = { ...template(), task: { ...template().task, allowedActions: ['job.run'] } };
    expect((await runRoleTask(scoped, ports(bad))).status).toBe('out-of-scope');
    expect(bad.started).toHaveLength(0);
    let clock = 0;
    const slow = scripted([]);
    const outcome = await runRoleTask(template(), {
      ...ports(slow, () => clock),
      sleep: async () => {
        clock += 40_000;
      },
    });
    expect(outcome.status).toBe('deadline');
    expect(slow.runner.cancel).toHaveBeenCalled();
  });
});

describe('generic command runner', () => {
  async function fixture() {
    const directory = await mkdtemp(resolve(tmpdir(), 'tutorialx-agent-'));
    roots.push(directory);
    const script = resolve(directory, 'agent.mjs');
    const counter = resolve(directory, 'runs.txt');
    await writeFile(
      script,
      `import { appendFileSync } from 'node:fs';
let input = ''; for await (const c of process.stdin) input += c;
const task = JSON.parse(input);
appendFileSync(${JSON.stringify(counter)}, 'run\\n');
if (task.objective.includes('SLOW')) await new Promise((r) => setTimeout(r, 60000));
process.stdout.write(JSON.stringify({ valid: true, taskId: task.id }));`,
    );
    const make = () =>
      createCommandAgentRunner({
        id: 'command_runner',
        profile: local(),
        command: process.execPath,
        args: [script],
        stateDirectory: resolve(directory, 'state'),
      });
    return { directory, counter, make };
  }
  async function settle(runner: AgentRunner, id: string) {
    for (let i = 0; i < 100; i++) {
      const r = await runner.inspect(id, context());
      if (r.status !== 'running') return r;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timeout');
  }

  it('correlates durably, validates results and does not rerun after a restart', async () => {
    const f = await fixture();
    const first = f.make();
    const { operationId } = await first.start(task('task_a'), context());
    expect(operationId).toBe(operationIdForTask('task_a'));
    const done = await settle(first, operationId);
    expect(done).toMatchObject({ status: 'completed', result: { valid: true, taskId: 'task_a' } });
    const restarted = f.make();
    expect((await restarted.start(task('task_a'), context())).operationId).toBe(operationId);
    expect(await restarted.inspect(operationId, context())).toMatchObject({ status: 'completed' });
    expect((await readFile(f.counter, 'utf8')).trim().split('\n')).toHaveLength(1);
    await expect(
      restarted.start(task('task_a', 'researcher', { objective: 'changed' }), context()),
    ).rejects.toThrow(/REUSED/);
    await expect(
      restarted.start(task('task_b', 'researcher', { allowedActions: ['job.run'] }), context()),
    ).rejects.toThrow(/OUT_OF_SCOPE/);
  });

  it('reports an uncertain lost process after restart and supports cancellation', async () => {
    const f = await fixture();
    const first = f.make();
    const { operationId } = await first.start(
      task('task_slow', 'researcher', { objective: 'SLOW' }),
      context(),
    );
    const restarted = f.make();
    const lost = await restarted.inspect(operationId, context());
    expect(lost).toMatchObject({ status: 'failed', diagnostic: { classification: 'uncertain' } });
    expect((await first.inspect(operationId, context())).status).toBe('running');
    await first.cancel(operationId, context());
    expect((await settle(first, operationId)).status).toBe('cancelled');
  });

  it('never reports a finishing task as lost, however closely it is polled', async () => {
    const runner = (await fixture()).make();
    for (let round = 0; round < 5; round++) {
      const { operationId } = await runner.start(task(`task_poll_${round}`), context());
      let result = await runner.inspect(operationId, context());
      while (result.status === 'running') result = await runner.inspect(operationId, context());
      expect(result.status, JSON.stringify(result)).toBe('completed');
    }
  });
});

describe('generic HTTP runner', () => {
  it('uses idempotent start, validates results and rejects mismatched operations', async () => {
    const calls: { method: string; url: string; key?: string }[] = [];
    const id = operationIdForTask('task_h');
    const fetch: FetchLike = async (url, init) => {
      calls.push({
        method: init?.method ?? 'GET',
        url,
        ...(init?.headers?.['idempotency-key'] ? { key: init.headers['idempotency-key'] } : {}),
      });
      if (init?.method === 'GET' && url.endsWith('/bad'))
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: 'completed', operationId: 'other', result: {} }),
        };
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'completed', operationId: id, result: { valid: true } }),
      };
    };
    const runner = createHttpAgentRunner({
      id: 'http_runner',
      profile: local(),
      baseUrl: 'http://127.0.0.1:9000/',
      fetch,
      localOnly: true,
    });
    expect((await runner.start(task('task_h'), context())).operationId).toBe(id);
    expect(calls[0]).toMatchObject({ method: 'POST', key: id, url: 'http://127.0.0.1:9000/tasks' });
    expect(await runner.inspect(id, context())).toMatchObject({ status: 'completed' });
    expect((await runner.inspect('bad', context())).status).toBe('failed');
    await runner.cancel(id, context());
    expect(calls.at(-1)!.method).toBe('DELETE');
    expect(runner.validateConfiguration(local() as never).ready).toBe(true);
    expect(runner.validateConfiguration({ nope: 1 }).ready).toBe(false);
  });
});
