import { resolve } from 'node:path';
import {
  createAnthropicAgentRunner,
  createCliPromptAgentRunner,
  createCommandAgentRunner,
} from '@tutorialx/adapters';
import {
  type AgentRunLimits,
  type AgentRunner,
  type AgentRunnerProfile,
  agentRunnerProfileSchema,
  type JobBrief,
  type JsonObject,
  type OperationContext,
  type ScriptReview,
  scriptReviewJsonSchema,
  scriptReviewSchema,
  type WriterOutput,
  type WriterReport,
  writerOutputJsonSchema,
} from '@tutorialx/contracts';
import {
  offlineLimitations,
  runLlmWriter,
  runRoleTask,
  speechSeconds,
  validateWriterOutput,
  type WriterInput,
  wordCount,
  writeOfflinePlan,
  writerPromptInput,
} from '@tutorialx/core';

export interface ResolvedWriter {
  runner: AgentRunner;
  profile: AgentRunnerProfile;
  label: string;
}

export interface WriterRun {
  output: WriterOutput;
  report: WriterReport;
}

const DEFAULT_LIMITS: AgentRunLimits = {
  maxInputTokens: 60_000,
  maxOutputTokens: 12_000,
  maxToolCalls: 0,
  maxSchemaCorrections: 2,
  deadlineMs: 5 * 60_000,
};

/**
 * Choose the plan writer. `auto` uses the Anthropic Messages API when ANTHROPIC_API_KEY is set and
 * otherwise the offline writer; `offline` never calls a model; `command:<cmd> [args]` runs any
 * command that reads one task JSON on stdin and prints one result JSON.
 */
export function resolveWriter(
  choice: string | undefined,
  stateDirectory: string,
): ResolvedWriter | null {
  const value = (choice ?? 'auto').trim();
  if (value === 'offline') return null;
  if (value === 'auto' || value === 'anthropic') {
    const made = createAnthropicAgentRunner();
    if (!made) {
      if (value === 'anthropic')
        throw new Error('--writer anthropic needs the ANTHROPIC_API_KEY environment variable.');
      return null;
    }
    return { ...made, label: `anthropic:${made.profile.modelId}` };
  }
  if (value === 'claude-cli') {
    const made = createCliPromptAgentRunner();
    return { ...made, label: 'claude-cli' };
  }
  if (value.startsWith('command:')) {
    const [command, ...args] = value.slice('command:'.length).trim().split(/\s+/);
    if (!command) throw new Error('--writer command:<program> [args...] needs a program.');
    const profile = agentRunnerProfileSchema.parse({
      id: 'writer_command',
      kind: 'direct-provider',
      provider: 'command',
      endpoint: 'https://command.invalid/',
      credentialRef: 'command',
      modelId: command,
      limits: DEFAULT_LIMITS,
      declared: {
        contextTokens: 200_000,
        structuredOutput: true,
        toolCalls: false,
        reviewerGrade: false,
        vision: false,
      },
    });
    return {
      runner: createCommandAgentRunner({
        id: 'writer_command',
        profile,
        command,
        args,
        stateDirectory: resolve(stateDirectory),
        passthroughEnvironment: ['HOME', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
      }),
      profile,
      label: `command:${command}`,
    };
  }
  throw new Error(
    '--writer must be auto, offline, anthropic, claude-cli, or command:<program> [args].',
  );
}

const placeholderBrief = (input: WriterInput): JobBrief => ({
  schemaVersion: 1,
  id: 'brief_writer',
  createdAt: new Date().toISOString(),
  workspaceId: 'workspace_writer',
  revision: 1,
  title: input.title.slice(0, 200) || 'Untitled',
  topic: input.topic.slice(0, 20_000) || 'Untitled',
  audience: input.audience.slice(0, 1000) || 'General viewers',
  instructions: '',
  sourceIds: [],
  profiles: [],
  overrides: {},
});

let operationCounter = 0;
const contextFor =
  (directory: string, deadlineMs: number) =>
  (attempt: number): OperationContext => ({
    operationId: `operation_writer_${Date.now().toString(36)}_${operationCounter++}_${attempt}`,
    jobId: 'job_writer',
    attemptId: `attempt_writer_${attempt}`,
    outputDirectory: directory,
    deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
    reservationId: null,
    signal: new AbortController().signal,
  });

const sleep = (milliseconds: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true });
  });

export function spokenWordTotal(output: WriterOutput): number {
  return (
    output.scenes.reduce((sum, scene) => sum + wordCount(scene.narration), 0) +
    Object.values(output.captureNarration).reduce((sum, text) => sum + wordCount(text), 0)
  );
}

function reportFor(
  kind: WriterReport['writer'],
  output: WriterOutput,
  input: WriterInput,
  extra: Partial<WriterReport>,
): WriterReport {
  const checks =
    kind === 'llm'
      ? [
          'strict output schema',
          'speakable narration (no markdown, URLs, code; sentence and scene length bounds)',
          'every scene cites evidence ids from the research pack',
          'numeric grounding: digits must appear in the cited evidence',
        ]
      : ['strict output schema', 'deterministic rules; all text derives from supplied materials'];
  return {
    schemaVersion: 1,
    writer: kind,
    runner: null,
    attempts: 0,
    fallbackReason: null,
    tone: output.tone,
    thumbnailText: output.thumbnailText,
    sceneCount: output.scenes.length + input.capture.length,
    spokenWords: spokenWordTotal(output),
    estimatedSeconds: Math.round(
      output.scenes.reduce((sum, scene) => sum + scene.seconds, 0) +
        Object.values(output.captureNarration).reduce(
          (sum, text) => sum + speechSeconds(text, input.wordsPerSecond ?? 2.6),
          0,
        ),
    ),
    checks,
    limitations:
      kind === 'llm'
        ? [
            'Written by a language model from the supplied evidence. Mechanical checks catch invented numbers and uncited scenes, not every unsupported prose claim; review the script before publishing.',
          ]
        : offlineLimitations(output, input),
    ...extra,
  };
}

/** Write the scene plan: LLM when a runner is configured, else (or on failure) the offline writer. */
export async function writeScript(
  input: WriterInput,
  options: {
    writer: ResolvedWriter | null;
    outputDirectory: string;
    log?: (line: string) => void;
    limits?: Partial<AgentRunLimits>;
  },
): Promise<WriterRun> {
  const log = options.log ?? (() => undefined);
  let fallbackReason: string | null = null;
  if (options.writer) {
    const limits = { ...DEFAULT_LIMITS, ...options.limits };
    log(`Writing the script with ${options.writer.label}`);
    try {
      const outcome = await runLlmWriter(input, {
        runner: options.writer.runner,
        brief: placeholderBrief(input),
        limits,
        outputSchema: writerOutputJsonSchema as JsonObject,
        context: contextFor(options.outputDirectory, limits.deadlineMs),
        now: () => Date.now(),
        sleep,
        pollMilliseconds: 500,
      });
      if (outcome.ok)
        return {
          output: outcome.output,
          report: reportFor('llm', outcome.output, input, {
            runner: options.writer.label,
            attempts: outcome.attempts,
          }),
        };
      fallbackReason = `The ${options.writer.label} writer did not produce a valid script after ${outcome.attempts} attempt(s): ${outcome.reasons.join(' | ').slice(0, 600)}`;
    } catch (error) {
      fallbackReason = `The ${options.writer.label} writer failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 600)}`;
    }
    log(`${fallbackReason} Falling back to the offline writer.`);
  }
  const output = writeOfflinePlan(input);
  const verdict = validateWriterOutput(output, input, {
    maxSceneWords: 200,
    maxSentenceWords: 60,
    maxTotalWords: 100_000,
  });
  const checked = verdict.ok ? [] : verdict.issues.map((issue) => `offline output note: ${issue}`);
  return {
    output,
    report: reportFor(
      fallbackReason ? 'offline-fallback' : 'offline-deterministic',
      output,
      input,
      {
        attempts: 0,
        fallbackReason,
        limitations: [
          ...offlineLimitations(output, input),
          ...(options.writer
            ? []
            : ['No LLM writer is configured (set ANTHROPIC_API_KEY or use --writer).']),
          ...checked.slice(0, 5),
        ],
      },
    ),
  };
}

/**
 * Optional editorial pass: a fresh-context `reviewer` task reads the script and may replace
 * narration. Replacements are accepted only if they keep the scene valid (speakable, grounded).
 */
export async function reviewScriptWithLlm(
  input: WriterInput,
  run: WriterRun,
  options: { writer: ResolvedWriter; outputDirectory: string; log?: (line: string) => void },
): Promise<{ run: WriterRun; review: ScriptReview | null; applied: string[] }> {
  const limits = { ...DEFAULT_LIMITS };
  const script = run.output.scenes.map((scene) => ({
    sceneId: scene.id,
    role: scene.role,
    narration: scene.narration,
    onScreen: scene.onScreen,
    evidenceIds: scene.evidenceIds,
  }));
  let accepted: ScriptReview | null = null;
  const outcome = await runRoleTask(
    {
      role: 'reviewer',
      limits,
      task: {
        baseId: `script_review_${Date.now().toString(36)}`,
        role: 'reviewer',
        objective: [
          'You are an independent editorial reviewer. You did not write this script. Judge it as a viewer would hear it: clarity, flow between scenes, hook strength, repetition, jargon, claims the evidence does not support, sentences hard to speak aloud.',
          'Return JSON {verdict, issues}. Use verdict "pass" with no issues if it is good. For each real problem give sceneId and, when a rewrite fixes it, replacementNarration (spoken style, short sentences, no new facts, no markdown/URLs). Do not nitpick.',
          'SCRIPT:',
          JSON.stringify(script),
          'EVIDENCE:',
          JSON.stringify(writerPromptInput(input).evidence),
        ].join('\n'),
        jobRevision: 1,
        planRevision: null,
        brief: placeholderBrief(input),
        effective: null,
        evidenceIds: input.evidence.map((item) => item.id),
        artifactIds: [],
        allowedActions: ['job.submit'],
        outputSchemaId: 'urn:tutorialx:schema:1:ScriptReview',
        outputSchema: scriptReviewJsonSchema as JsonObject,
        maxInputTokens: limits.maxInputTokens,
        maxOutputTokens: limits.maxOutputTokens,
      },
    },
    {
      runner: options.writer.runner,
      currentJobRevision: async () => 1,
      validate: (result) => {
        const parsed = scriptReviewSchema.safeParse(result);
        if (!parsed.success)
          return {
            ok: false,
            issues: parsed.error.issues
              .slice(0, 10)
              .map((issue) => `${issue.path.join('.')}: ${issue.message}`),
          };
        accepted = parsed.data;
        return { ok: true };
      },
      context: contextFor(options.outputDirectory, limits.deadlineMs),
      now: () => Date.now(),
      sleep,
      pollMilliseconds: 500,
    },
  ).catch(() => null);
  if (!outcome || outcome.status !== 'candidate' || !accepted)
    return { run, review: null, applied: [] };
  const review: ScriptReview = accepted;
  const applied: string[] = [];
  let scenes = run.output.scenes;
  for (const issue of review.issues) {
    if (!issue.replacementNarration) continue;
    const next = scenes.map((scene) =>
      scene.id === issue.sceneId ? { ...scene, narration: issue.replacementNarration! } : scene,
    );
    const verdict = validateWriterOutput({ ...run.output, scenes: next }, input);
    if (verdict.ok) {
      scenes = next;
      applied.push(issue.sceneId);
    }
  }
  return {
    run: { ...run, output: { ...run.output, scenes } },
    review,
    applied,
  };
}
