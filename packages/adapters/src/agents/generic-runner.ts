import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  type AgentRunner,
  type AgentRunnerProfile,
  type AgentTask,
  type AgentTaskResult,
  agentRunnerProfileSchema,
  agentTaskResultSchema,
  type CapabilityProbeResult,
  type CostEstimate,
  canonicalJson,
  idSchema,
  type JsonObject,
  jsonObjectSchema,
  type OperationContext,
  type ProviderDescriptor,
  type ProviderReadiness,
} from '@tutorialx/contracts';
import {
  assertLocalOnly,
  narrowCapabilities,
  profileEndpoint,
  profileProcessingLocation,
  validateTaskScope,
} from '@tutorialx/core';

/*
 * Generic headless AgentRunner adapters.
 *
 * The design names "eve" as the optional reference runner. Its package and API are not available
 * to this repository, so nothing here imports or claims eve compatibility. These adapters
 * implement the AgentRunner port for (a) any command that reads one task JSON object on stdin and
 * writes one result JSON object on stdout, and (b) any service speaking the small HTTP protocol
 * documented in docs/headless-agents.md. An eve wrapper can be added as another adapter behind
 * the same port without changing core.
 */

const MAX_RESULT_BYTES = 1024 * 1024;
const VERSION = '1.0.0';

export const operationIdForTask = (taskId: string): string =>
  `agentop_${createHash('sha256').update(taskId).digest('hex').slice(0, 40)}`;
const taskDigest = (task: AgentTask) =>
  createHash('sha256')
    .update(canonicalJson(task as unknown as JsonObject))
    .digest('hex');

function describe(id: string, transport: 'command' | 'http', location: 'local' | 'remote') {
  return {
    id,
    kind: 'agent',
    version: VERSION,
    contractVersion: 1,
    configurationSchema: { type: 'object', description: 'An AgentRunnerProfile.' },
    capabilities: {
      features: [`runner:${transport}`, 'schema-output', 'cancel'],
      languages: [],
      formats: ['application/json'],
      modalities: ['text'],
    },
    runtime: {
      platforms: ['darwin', 'linux', 'win32'],
      dependencies: [],
      memoryMiB: 128,
      gpu: false,
    },
    execution: {
      location,
      maxDurationMs: 24 * 60 * 60 * 1000,
      cancellation: 'best-effort',
      sideEffect: 'reconcilable',
      idempotency: 'reconcilable',
      permissions: transport === 'command' ? ['subprocess', 'network'] : ['network'],
    },
    pricing: 'unknown',
  } satisfies ProviderDescriptor & { kind: 'agent' };
}

function baseProvider(
  profile: AgentRunnerProfile,
  id: string,
  transport: 'command' | 'http',
): Pick<AgentRunner, 'descriptor' | 'validateConfiguration' | 'readiness' | 'estimate'> {
  const location = profileProcessingLocation(profile) === 'local' ? 'local' : 'remote';
  return {
    descriptor: describe(id, transport, location),
    validateConfiguration(config: JsonObject): ProviderReadiness {
      const parsed = agentRunnerProfileSchema.safeParse(config);
      return {
        ready: parsed.success,
        diagnostics: parsed.success
          ? []
          : [
              {
                code: 'AGENT_PROFILE_INVALID',
                message: 'The runner profile failed schema validation.',
                classification: 'permanent',
                retryable: false,
              },
            ],
      };
    },
    async readiness() {
      return { ready: true, diagnostics: [] };
    },
    async estimate(): Promise<CostEstimate> {
      const free = profile.kind === 'local-model';
      return {
        expectedUsdMicros: 0,
        upperBoundUsdMicros: free ? 0 : null,
        validUntil: null,
        uncertainty: free ? [] : ['Hosted model pricing is not known to this runner.'],
      };
    },
  };
}

function checkTask(task: AgentTask, profile: AgentRunnerProfile) {
  idSchema.parse(task.id);
  const problems = validateTaskScope(task);
  if (problems.length) throw new Error(`AGENT_TASK_OUT_OF_SCOPE: ${problems.join(' ')}`);
  if (task.maxToolCalls > profile.limits.maxToolCalls)
    throw new Error('AGENT_TASK_EXCEEDS_PROFILE_LIMITS');
  if (
    task.maxInputTokens > profile.limits.maxInputTokens ||
    task.maxOutputTokens > profile.limits.maxOutputTokens
  )
    throw new Error('AGENT_TASK_EXCEEDS_PROFILE_LIMITS');
}

interface Correlation {
  taskId: string;
  operationId: string;
  taskDigest: string;
  status: 'started' | 'completed' | 'failed' | 'cancelled';
  result?: JsonObject;
  message?: string;
}

async function writeAtomic(path: string, value: unknown) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(temporary, path);
    } catch (error) {
      // Windows briefly refuses to replace a file that another reader has open.
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
      await new Promise((resolveWait) => setTimeout(resolveWait, 20 * attempt));
    }
  }
}

export interface CommandAgentRunnerOptions {
  id: string;
  profile: AgentRunnerProfile;
  command: string;
  args?: readonly string[];
  /** Durable task/session correlation directory (private, outside Git). */
  stateDirectory: string;
  /** Environment variable names copied from the host; nothing else (e.g. credentials) leaks. */
  passthroughEnvironment?: readonly string[];
}

/** Runs `command args...` once per task: task JSON on stdin, one result JSON object on stdout. */
export function createCommandAgentRunner(options: CommandAgentRunnerOptions): AgentRunner {
  idSchema.parse(options.id);
  const live = new Map<string, { kill(): Promise<void> }>();
  const pathFor = (operationId: string) => resolve(options.stateDirectory, `${operationId}.json`);
  async function load(operationId: string): Promise<Correlation | null> {
    try {
      return JSON.parse(await readFile(pathFor(operationId), 'utf8')) as Correlation;
    } catch {
      return null;
    }
  }
  return {
    ...baseProvider(options.profile, options.id, 'command'),
    async start(task, context) {
      checkTask(task, options.profile);
      const operationId = operationIdForTask(task.id);
      const digest = taskDigest(task);
      await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
      const existing = await load(operationId);
      if (existing) {
        // Restarted reasoning observes the same operation; it never starts a second one.
        if (existing.taskDigest !== digest) throw new Error('AGENT_TASK_ID_REUSED_WITH_NEW_INPUT');
        return { operationId };
      }
      const record: Correlation = {
        taskId: task.id,
        operationId,
        taskDigest: digest,
        status: 'started',
      };
      await writeAtomic(pathFor(operationId), record);
      const env: Record<string, string> = {};
      for (const name of ['PATH', ...(options.passthroughEnvironment ?? [])])
        if (process.env[name] !== undefined) env[name] = process.env[name]!;
      const child = spawn(options.command, [...(options.args ?? [])], {
        cwd: context.outputDirectory,
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let overflow = false;
      let finished = false;
      const finish = async (next: Correlation) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        await writeAtomic(pathFor(operationId), next).catch(() => undefined);
        live.delete(operationId);
      };
      const milliseconds = Math.max(1, Date.parse(context.deadlineAt) - Date.now());
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        void finish({ ...record, status: 'failed', message: 'DEADLINE_EXCEEDED' });
      }, milliseconds);
      live.set(operationId, {
        kill: () => {
          child.kill('SIGKILL');
          return finish({ ...record, status: 'cancelled', message: 'Cancelled by the engine.' });
        },
      });
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESULT_BYTES) {
          overflow = true;
          child.kill('SIGKILL');
        } else chunks.push(chunk);
      });
      child.on('error', () =>
        finish({ ...record, status: 'failed', message: 'RUNNER_COMMAND_UNAVAILABLE' }),
      );
      child.on('close', (code) => {
        if (overflow)
          return void finish({ ...record, status: 'failed', message: 'RESULT_TOO_LARGE' });
        if (code !== 0)
          return void finish({ ...record, status: 'failed', message: `RUNNER_EXIT_${code}` });
        try {
          const parsed = jsonObjectSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          void finish({ ...record, status: 'completed', result: parsed });
        } catch {
          void finish({ ...record, status: 'failed', message: 'RESULT_NOT_JSON_OBJECT' });
        }
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(JSON.stringify(task));
      context.signal.addEventListener('abort', () => void live.get(operationId)?.kill(), {
        once: true,
      });
      return { operationId };
    },
    async inspect(operationId): Promise<AgentTaskResult> {
      // Read before the record: the task may finish, and leave `live`, while the record loads.
      const running = live.has(operationId);
      const record = await load(operationId);
      const failure = (message: string, retryable: boolean) => ({
        status: 'failed' as const,
        operationId,
        diagnostic: {
          code: 'AGENT_RUNNER_FAILED',
          message,
          classification: retryable ? ('uncertain' as const) : ('permanent' as const),
          retryable,
        },
      });
      if (running && (!record || record.status === 'started'))
        return { status: 'running', operationId, reason: null };
      if (!record) return failure('Unknown agent operation.', false);
      if (record.status === 'completed')
        return { status: 'completed', operationId, result: record.result ?? {} };
      if (record.status === 'cancelled')
        return {
          status: 'cancelled',
          operationId,
          diagnostic: {
            code: 'AGENT_CANCELLED',
            message: record.message ?? 'Cancelled.',
            classification: 'policy',
            retryable: false,
          },
        };
      if (record.status === 'failed') return failure(record.message ?? 'Runner failed.', true);
      // Started by a process that no longer exists: outcome is uncertain, never silently rerun.
      return failure(
        'The runner process was lost across a restart; its outcome is uncertain.',
        true,
      );
    },
    async cancel(operationId) {
      await live.get(operationId)?.kill();
    },
  };
}

export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface HttpAgentRunnerOptions {
  id: string;
  profile: AgentRunnerProfile;
  /** Base URL of a service implementing the documented HTTP runner protocol. */
  baseUrl: string;
  fetch: FetchLike;
  headers?: Readonly<Record<string, string>>;
  /** When true, refuses any non-local destination before sending a byte. */
  localOnly?: boolean;
}

export function createHttpAgentRunner(options: HttpAgentRunnerOptions): AgentRunner {
  idSchema.parse(options.id);
  const base = options.baseUrl.replace(/\/+$/, '');
  const guard = () => {
    if (options.localOnly) {
      assertLocalOnly(options.profile);
      const host = new URL(base).hostname;
      if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(host))
        throw new Error('LOCAL_ONLY_VIOLATION: runner endpoint is not loopback.');
    }
  };
  const call = async (
    method: string,
    path: string,
    context: OperationContext,
    body?: unknown,
    key?: string,
  ) => {
    guard();
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout(Math.max(1, Date.parse(context.deadlineAt) - Date.now())),
    ]);
    const response = await options.fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {}),
        ...options.headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    return response;
  };
  return {
    ...baseProvider(options.profile, options.id, 'http'),
    async start(task, context) {
      checkTask(task, options.profile);
      const operationId = operationIdForTask(task.id);
      const response = await call('POST', '/tasks', context, { operationId, task }, operationId);
      if (!response.ok) throw new Error(`AGENT_RUNNER_HTTP_${response.status}`);
      return { operationId };
    },
    async inspect(operationId, context): Promise<AgentTaskResult> {
      const response = await call('GET', `/tasks/${encodeURIComponent(operationId)}`, context);
      if (!response.ok)
        return {
          status: 'failed',
          operationId,
          diagnostic: {
            code: 'AGENT_RUNNER_HTTP_ERROR',
            message: `Runner responded with HTTP ${response.status}.`,
            classification: response.status >= 500 ? 'transient' : 'permanent',
            retryable: response.status >= 500,
          },
        };
      const parsed = agentTaskResultSchema.safeParse(await response.json());
      if (!parsed.success || parsed.data.operationId !== operationId)
        return {
          status: 'failed',
          operationId,
          diagnostic: {
            code: 'AGENT_RESULT_INVALID',
            message: 'The runner response did not match the AgentTaskResult contract.',
            classification: 'permanent',
            retryable: false,
          },
        };
      return parsed.data;
    },
    async cancel(operationId, context) {
      await call('DELETE', `/tasks/${encodeURIComponent(operationId)}`, context);
    },
  };
}

/**
 * Probes an OpenAI-compatible `/models` endpoint. Reports can only narrow declared capabilities.
 * With `localOnly`, a hosted profile is rejected before any request is made.
 */
export async function probeAgentProfile(
  profile: AgentRunnerProfile,
  options: {
    fetch: FetchLike;
    now: () => string;
    localOnly?: boolean;
    headers?: Readonly<Record<string, string>>;
    timeoutMs?: number;
  },
): Promise<CapabilityProbeResult> {
  if (options.localOnly) assertLocalOnly(profile);
  const unreachable = (message: string): CapabilityProbeResult => ({
    profileId: profile.id,
    probedAt: options.now(),
    reachable: false,
    effective: null,
    diagnostics: [
      { code: 'AGENT_PROFILE_UNREACHABLE', message, classification: 'transient', retryable: true },
    ],
  });
  try {
    const response = await options.fetch(`${profileEndpoint(profile).replace(/\/+$/, '')}/models`, {
      method: 'GET',
      headers: { ...options.headers },
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    if (!response.ok) return unreachable(`Endpoint responded with HTTP ${response.status}.`);
    const body = (await response.json()) as { data?: Record<string, unknown>[] };
    const model = body.data?.find((entry) => entry.id === profile.modelId);
    if (!model) return unreachable('The configured model is not served by the endpoint.');
    const context = model.context_length ?? model.max_model_len;
    return {
      profileId: profile.id,
      probedAt: options.now(),
      reachable: true,
      effective: narrowCapabilities(profile.declared, {
        ...(typeof context === 'number' && context > 0 ? { contextTokens: context } : {}),
      }),
      diagnostics: [],
    };
  } catch {
    return unreachable('The endpoint could not be reached.');
  }
}
