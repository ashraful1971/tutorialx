import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  type AgentRunner,
  type AgentRunnerProfile,
  type AgentTask,
  type AgentTaskResult,
  agentRunnerProfileSchema,
  type CostEstimate,
  type JsonObject,
  jsonObjectSchema,
  type OperationContext,
  type ProviderDescriptor,
} from '@tutorialx/contracts';
import { validateTaskScope } from '@tutorialx/core';

/*
 * Prompt-completion AgentRunners: the task objective becomes a prompt, a model replies with one
 * JSON object, and that object is the candidate result. Two completions are provided: the
 * Anthropic Messages API (ANTHROPIC_API_KEY) and a `claude -p` style command. Operations live in
 * this process only (a writer call is short and idempotent; a lost one is simply asked again).
 */

export interface PromptCompletionRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
  signal: AbortSignal;
}
export type PromptCompletion = (request: PromptCompletionRequest) => Promise<string>;

const SYSTEM =
  'You are a careful scriptwriter for narrated videos. Reply with exactly one JSON object that matches the given JSON Schema. No prose before or after it, no markdown fences.';

/** Pull the JSON object out of a model reply, tolerating fences or surrounding prose. */
export function extractJsonObject(text: string): JsonObject {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1];
  const candidates = [trimmed, fenced?.trim()].filter((value): value is string => Boolean(value));
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      return jsonObjectSchema.parse(JSON.parse(candidate));
    } catch {
      /* try the next candidate */
    }
  }
  throw new Error('The reply did not contain a JSON object.');
}

function describe(
  id: string,
  location: 'local' | 'remote',
): ProviderDescriptor & { kind: 'agent' } {
  return {
    id,
    kind: 'agent',
    version: '1.0.0',
    contractVersion: 1,
    configurationSchema: { type: 'object', description: 'An AgentRunnerProfile.' },
    capabilities: {
      features: ['runner:prompt', 'schema-output', 'cancel'],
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
      maxDurationMs: 60 * 60 * 1000,
      cancellation: 'best-effort',
      sideEffect: 'pure',
      idempotency: 'reconcilable',
      permissions: ['network'],
    },
    pricing: 'unknown',
  } satisfies ProviderDescriptor & { kind: 'agent' };
}

export interface PromptAgentRunnerOptions {
  id: string;
  profile: AgentRunnerProfile;
  complete: PromptCompletion;
}

export function createPromptAgentRunner(options: PromptAgentRunnerOptions): AgentRunner {
  const operations = new Map<
    string,
    { settled: AgentTaskResult | null; controller: AbortController }
  >();
  const operationIdOf = (taskId: string) =>
    `agentop_${createHash('sha256').update(taskId).digest('hex').slice(0, 40)}`;
  return {
    descriptor: describe(options.id, 'remote'),
    validateConfiguration(config: JsonObject) {
      const parsed = agentRunnerProfileSchema.safeParse(config);
      return {
        ready: parsed.success,
        diagnostics: parsed.success
          ? []
          : [
              {
                code: 'AGENT_PROFILE_INVALID',
                message: 'The runner profile failed schema validation.',
                classification: 'permanent' as const,
                retryable: false,
              },
            ],
      };
    },
    async readiness() {
      return { ready: true, diagnostics: [] };
    },
    async estimate(): Promise<CostEstimate> {
      return {
        expectedUsdMicros: 0,
        upperBoundUsdMicros: null,
        validUntil: null,
        uncertainty: ['Hosted model pricing is not known to this runner.'],
      };
    },
    async start(task: AgentTask, context: OperationContext) {
      const problems = validateTaskScope(task);
      if (problems.length) throw new Error(`AGENT_TASK_OUT_OF_SCOPE: ${problems.join(' ')}`);
      const operationId = operationIdOf(task.id);
      if (operations.has(operationId)) return { operationId };
      const controller = new AbortController();
      context.signal.addEventListener('abort', () => controller.abort(), { once: true });
      const entry = { settled: null as AgentTaskResult | null, controller };
      operations.set(operationId, entry);
      const failure = (message: string, retryable: boolean): AgentTaskResult => ({
        status: 'failed',
        operationId,
        diagnostic: {
          code: 'AGENT_RUNNER_FAILED',
          message: message.slice(0, 900),
          classification: retryable ? 'transient' : 'permanent',
          retryable,
        },
      });
      void options
        .complete({
          system: SYSTEM,
          user: `${task.objective}\n\nOUTPUT JSON SCHEMA:\n${JSON.stringify(task.outputSchema)}`,
          maxOutputTokens: task.maxOutputTokens,
          signal: controller.signal,
        })
        .then((text) => {
          try {
            entry.settled = { status: 'completed', operationId, result: extractJsonObject(text) };
          } catch (error) {
            entry.settled = failure(
              error instanceof Error ? error.message : 'Unparseable reply.',
              false,
            );
          }
        })
        .catch((error: unknown) => {
          entry.settled = controller.signal.aborted
            ? {
                status: 'cancelled',
                operationId,
                diagnostic: {
                  code: 'AGENT_CANCELLED',
                  message: 'Cancelled.',
                  classification: 'policy',
                  retryable: false,
                },
              }
            : failure(error instanceof Error ? error.message : 'The model call failed.', true);
        });
      return { operationId };
    },
    async inspect(operationId): Promise<AgentTaskResult> {
      const entry = operations.get(operationId);
      if (!entry)
        return {
          status: 'failed',
          operationId,
          diagnostic: {
            code: 'AGENT_RUNNER_FAILED',
            message: 'Unknown agent operation.',
            classification: 'permanent',
            retryable: false,
          },
        };
      return entry.settled ?? { status: 'running', operationId, reason: null };
    },
    async cancel(operationId) {
      operations.get(operationId)?.controller.abort();
    },
  };
}

export type FetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-6';
const ANTHROPIC_ENDPOINT = 'https://api.anthropic.com/v1/messages';

const baseProfile = (id: string, modelId: string, provider: string): AgentRunnerProfile =>
  agentRunnerProfileSchema.parse({
    id,
    kind: 'direct-provider',
    provider,
    endpoint: ANTHROPIC_ENDPOINT,
    credentialRef: 'anthropic_api_key',
    modelId,
    limits: {
      maxInputTokens: 60_000,
      maxOutputTokens: 12_000,
      maxToolCalls: 0,
      maxSchemaCorrections: 2,
      deadlineMs: 5 * 60_000,
    },
    declared: {
      contextTokens: 200_000,
      structuredOutput: true,
      toolCalls: false,
      reviewerGrade: false,
      vision: false,
    },
  });

export interface AnthropicRunnerOptions {
  /** Defaults to the ANTHROPIC_API_KEY environment variable. */
  apiKey?: string;
  model?: string;
  endpoint?: string;
  fetch?: FetchFn;
}

/** Anthropic Messages API runner. Returns null when no API key is available. */
export function createAnthropicAgentRunner(
  options: AnthropicRunnerOptions = {},
): { runner: AgentRunner; profile: AgentRunnerProfile } | null {
  const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  const model = options.model ?? process.env.TUTORIALX_WRITER_MODEL ?? DEFAULT_ANTHROPIC_MODEL;
  const endpoint = options.endpoint ?? ANTHROPIC_ENDPOINT;
  const send: FetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  const profile = baseProfile('anthropic_messages', model, 'anthropic');
  const runner = createPromptAgentRunner({
    id: 'anthropic_messages',
    profile,
    async complete(request) {
      const response = await send(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: Math.min(request.maxOutputTokens, 16_000),
          system: request.system,
          messages: [{ role: 'user', content: request.user }],
        }),
        signal: request.signal,
      });
      const body = await response.text();
      if (!response.ok) throw new Error(`Anthropic API ${response.status}: ${body.slice(0, 300)}`);
      const parsed = JSON.parse(body) as { content?: { type: string; text?: string }[] };
      const text = (parsed.content ?? [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text ?? '')
        .join('');
      if (!text) throw new Error('The Anthropic reply had no text content.');
      return text;
    },
  });
  return { runner, profile };
}

export interface CliPromptRunnerOptions {
  /** Default `claude`. */
  command?: string;
  /** Default `-p`: print mode, prompt on stdin. */
  args?: readonly string[];
  /** Environment names passed through to the command besides PATH/HOME. */
  passthroughEnvironment?: readonly string[];
}

/** `claude -p`-style runner: the prompt goes to stdin, the reply comes from stdout. */
export function createCliPromptAgentRunner(options: CliPromptRunnerOptions = {}): {
  runner: AgentRunner;
  profile: AgentRunnerProfile;
} {
  const command = options.command ?? 'claude';
  const args = options.args ?? ['-p'];
  const profile = baseProfile('claude_cli', 'claude-cli', 'claude_cli');
  const names = [
    'PATH',
    'HOME',
    'USER',
    'LANG',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    ...(options.passthroughEnvironment ?? []),
  ];
  const runner = createPromptAgentRunner({
    id: 'claude_cli',
    profile,
    complete(request) {
      return new Promise<string>((resolve, reject) => {
        const env: Record<string, string> = {};
        for (const name of names)
          if (process.env[name] !== undefined) env[name] = process.env[name]!;
        const child = spawn(command, [...args], {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
        child.on('error', (error) =>
          reject(new Error(`Could not start ${command}: ${error.message}`)),
        );
        child.on('close', (code) =>
          code === 0
            ? resolve(Buffer.concat(out).toString('utf8'))
            : reject(
                new Error(
                  `${command} exited ${code}: ${Buffer.concat(err).toString('utf8').slice(0, 300)}`,
                ),
              ),
        );
        request.signal.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
        child.stdin.on('error', () => undefined);
        child.stdin.end(`${request.system}\n\n${request.user}`);
      });
    },
  });
  return { runner, profile };
}
