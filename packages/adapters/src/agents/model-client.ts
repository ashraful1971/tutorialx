import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';

/*
 * One completion call for a crew role: text in, text out, optionally with images or live web
 * research, and always with usage. Two clients: the signed-in `claude` CLI and the Anthropic API.
 * A role asks for a tier, never a model, so the model choice lives in one place.
 */

export type ModelTier = 'best' | 'standard' | 'fast';
export type ModelEffort = 'low' | 'medium' | 'high';

export interface ModelRequest {
  tier: ModelTier;
  effort: ModelEffort;
  /** Identical for every call of a role, so it is served from the prompt cache. */
  system: string;
  user: string;
  /** Absolute paths of PNG or JPEG files. */
  images?: readonly string[];
  /** Allow live web search and page reading. */
  web?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ModelUsage {
  model: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** Null when the client cannot tell. */
  costUsd: number | null;
}

export interface ModelReply {
  text: string;
  usage: ModelUsage;
}

export interface ModelClient {
  label: string;
  complete(request: ModelRequest): Promise<ModelReply>;
}

const DEFAULT_MODELS: Record<ModelTier, string> = {
  best: 'claude-opus-5-6',
  standard: 'claude-sonnet-5-6',
  fast: 'claude-haiku-5-5',
};
/** USD per million tokens (input, cached input, output), for estimates on the API path. */
const PRICES: Record<string, readonly [number, number, number]> = {
  'claude-opus-5-6': [4, 0.2, 20],
  'claude-sonnet-5-6': [2, 0.1, 10],
  'claude-haiku-5-5': [0.1, 0.01, 0.5],
};

/** `TUTORIALX_MODEL_BEST|STANDARD|FAST` override the model of a tier. */
export function modelForTier(tier: ModelTier): string {
  return process.env[`TUTORIALX_MODEL_${tier.toUpperCase()}`] || DEFAULT_MODELS[tier];
}

const DEFAULT_TIMEOUT_MS = 15 * 60_000;

export interface ClaudeCliClientOptions {
  /** Default `claude`. */
  command?: string;
}

export function createClaudeCliModelClient(options: ClaudeCliClientOptions = {}): ModelClient {
  const command = options.command ?? process.env.TUTORIALX_CLAUDE_COMMAND ?? 'claude';
  return {
    label: 'claude-cli',
    complete(request) {
      const images = request.images ?? [];
      const tools = [
        ...(images.length ? ['Read'] : []),
        ...(request.web ? ['WebSearch', 'WebFetch'] : []),
      ];
      const args = [
        '-p',
        '--output-format',
        'json',
        '--model',
        modelForTier(request.tier),
        '--effort',
        request.effort,
        '--system-prompt',
        request.system,
        // Only the tools this call needs; no project settings, memory, or MCP servers.
        '--tools',
        tools.join(','),
        ...(tools.length ? ['--allowedTools', tools.join(',')] : []),
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--no-session-persistence',
      ];
      const prompt = images.length
        ? `First read these image files, in this order:\n${images.join('\n')}\n\n${request.user}`
        : request.user;
      const timeout = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
      return new Promise<ModelReply>((resolve, reject) => {
        const child = spawn(command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          ...(images.length ? { cwd: dirname(images[0]!) } : {}),
          env: { ...process.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000' },
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        const stop = () => child.kill('SIGKILL');
        signal.addEventListener('abort', stop, { once: true });
        child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
        child.on('error', (error) =>
          reject(new Error(`Could not start ${command}: ${error.message}`)),
        );
        child.on('close', (code) => {
          signal.removeEventListener('abort', stop);
          if (signal.aborted) return reject(new Error('The model call was stopped or timed out.'));
          const stdout = Buffer.concat(out).toString('utf8');
          let body: {
            is_error?: boolean;
            result?: string;
            total_cost_usd?: number;
            modelUsage?: Record<
              string,
              {
                inputTokens?: number;
                outputTokens?: number;
                cacheReadInputTokens?: number;
                cacheCreationInputTokens?: number;
              }
            >;
          };
          try {
            body = JSON.parse(stdout) as typeof body;
          } catch {
            return reject(
              new Error(
                `${command} exited ${code}: ${(Buffer.concat(err).toString('utf8') || stdout).slice(0, 400)}`,
              ),
            );
          }
          if (body.is_error || typeof body.result !== 'string')
            return reject(
              new Error(`${command} failed: ${String(body.result ?? 'no result').slice(0, 400)}`),
            );
          const used = Object.values(body.modelUsage ?? {});
          const sum = (pick: (item: (typeof used)[number]) => number | undefined) =>
            used.reduce((total, item) => total + (pick(item) ?? 0), 0);
          resolve({
            text: body.result,
            usage: {
              model: modelForTier(request.tier),
              inputTokens:
                sum((item) => item.inputTokens) + sum((item) => item.cacheCreationInputTokens),
              cachedTokens: sum((item) => item.cacheReadInputTokens),
              outputTokens: sum((item) => item.outputTokens),
              costUsd: body.total_cost_usd ?? null,
            },
          });
        });
        child.stdin.on('error', () => undefined);
        child.stdin.end(prompt);
      });
    },
  };
}

/** Anthropic API client. Returns null when ANTHROPIC_API_KEY is not set. */
export function createAnthropicModelClient(): ModelClient | null {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  return {
    label: 'anthropic',
    async complete(request) {
      const { default: Anthropic } = await import('@anthropic-ai/sdk');
      const client = new Anthropic();
      const model = modelForTier(request.tier);
      const images = await Promise.all(
        (request.images ?? []).map(async (path) => ({
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: /\.jpe?g$/i.test(extname(path))
              ? ('image/jpeg' as const)
              : ('image/png' as const),
            data: (await readFile(path)).toString('base64'),
          },
        })),
      );
      const messages: import('@anthropic-ai/sdk').default.Beta.BetaMessageParam[] = [
        { role: 'user', content: [...images, { type: 'text', text: request.user }] },
      ];
      const usage: ModelUsage = {
        model,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costUsd: null,
      };
      let text = '';
      // Long research turns can pause; continue them, within a bound.
      for (let turn = 0; turn < 6; turn++) {
        const message = await client.beta.messages
          .stream(
            {
              model,
              // A wrongly declined request is answered by the provider's fallback model.
              betas: ['server-side-fallback-2026-07-01'],
              fallbacks: 'default',
              max_tokens: 64_000,
              output_config: { effort: request.effort },
              system: [
                { type: 'text', text: request.system, cache_control: { type: 'ephemeral' } },
              ],
              messages,
              ...(request.web
                ? {
                    tools: [
                      { type: 'web_search_20260318', name: 'web_search', max_uses: 8 },
                      { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 12 },
                    ],
                  }
                : {}),
            },
            {
              timeout: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
              ...(request.signal ? { signal: request.signal } : {}),
            },
          )
          .finalMessage();
        usage.inputTokens +=
          message.usage.input_tokens + (message.usage.cache_creation_input_tokens ?? 0);
        usage.cachedTokens += message.usage.cache_read_input_tokens ?? 0;
        usage.outputTokens += message.usage.output_tokens;
        for (const block of message.content) if (block.type === 'text') text += block.text;
        if (message.stop_reason === 'pause_turn') {
          messages.push({ role: 'assistant', content: message.content });
          continue;
        }
        if (message.stop_reason === 'refusal')
          throw new Error('The model declined this request; rephrase the topic.');
        if (message.stop_reason === 'max_tokens')
          throw new Error('The model reply was cut off at the output limit.');
        break;
      }
      const price = PRICES[model];
      if (price)
        usage.costUsd =
          (usage.inputTokens * price[0] +
            usage.cachedTokens * price[1] +
            usage.outputTokens * price[2]) /
          1_000_000;
      return { text, usage };
    },
  };
}
