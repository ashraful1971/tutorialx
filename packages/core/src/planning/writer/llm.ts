import {
  type AgentRunLimits,
  type AgentRunner,
  type AgentTask,
  type JobBrief,
  type JsonObject,
  type OperationContext,
  type WriterOutput,
} from '@tutorialx/contracts';
import { runRoleTask } from '../../agents/role-run.js';
import type { WriterInput } from './types.js';
import { DEFAULT_CONSTRAINTS, validateWriterOutput, type WriterConstraints } from './validate.js';

const MAX_EXTRACT = 1800;
const MAX_INPUT_CHARS = 36_000;

/** Bounded JSON the writer sees. Only this evidence may support claims. */
export function writerPromptInput(input: WriterInput): JsonObject {
  const budget = { left: MAX_INPUT_CHARS };
  const take = (text: string, limit: number) => {
    const value = text.slice(0, Math.min(limit, Math.max(0, budget.left)));
    budget.left -= value.length;
    return value;
  };
  return {
    title: input.title,
    topic: input.topic,
    audience: input.audience,
    language: input.language,
    toneHint: input.tone ?? null,
    wordsPerSecond: input.wordsPerSecond ?? 2.6,
    targetSeconds: input.targetSeconds ?? null,
    evidence: input.evidence.map((item) => ({
      id: item.id,
      claim: item.claim.slice(0, 300),
      extract: take(item.extract, MAX_EXTRACT),
    })),
    materials: input.materials.map((material) => ({
      name: material.name,
      kind: material.kind,
      evidenceId: material.evidenceId,
      caption: material.caption ?? null,
    })),
    captureScenes: input.capture.map((scene) => ({
      id: scene.id,
      title: scene.title,
      steps: scene.steps.slice(0, 12),
      suppliedNarration: scene.narration || null,
    })),
  };
}

export function writerObjective(input: WriterInput, constraints: WriterConstraints): string {
  return [
    'You are the writer-director of a narrated tutorial/explainer video. Write the scene plan as ONE JSON object matching the output schema. Output JSON only.',
    'Rules:',
    '- Facts: use ONLY the evidence in the input. Never invent product features, numbers, names, prices, or claims. If the evidence is thin, write less, not more. Every scene cites the evidence ids that support it.',
    '- Structure: first scene role "hook" (grab attention in one or two sentences, state what the viewer gets), then "content" scenes, last scene role "summary" (short recap of what was shown).',
    `- Narration is spoken aloud: short sentences (at most ${constraints.maxSentenceWords} words, aim for 8-18), at most ${constraints.maxSceneWords} words per scene, natural spoken style, contractions fine. No markdown, bullets, URLs, code, emoji or parentheses. Write numbers and URLs for speech ("example dot com"). Keep acronyms as written and add respellings to "pronunciations" for anything a speech engine may mispronounce.`,
    '- Every digit sequence in narration or on-screen text must appear in the cited evidence.',
    '- On-screen text is short: headline at most 8 words, at most 4 bullets of at most 9 words. Use "image" visuals only for listed image materials (by name); use "diagram" for simple flows (2-8 nodes); otherwise "text".',
    `- Pace: about ${input.wordsPerSecond ?? 2.6} words per second; set "seconds" from the word count plus about one second. ${input.targetSeconds ? `Total target: about ${input.targetSeconds} seconds.` : 'Keep it concise.'}`,
    '- "captureNarration" gives narration for each capture scene id listed in captureScenes (keep it faithful to the steps; do not claim anything the steps do not show). Do not create scenes for capture scenes.',
    '- "thumbnailText" is at most eight words. Pick a "tone" that suits the audience.',
    `- Write in language ${input.language}.`,
    'INPUT:',
    JSON.stringify(writerPromptInput(input)),
  ].join('\n');
}

export interface LlmWriterPorts {
  runner: AgentRunner;
  brief: JobBrief;
  limits: AgentRunLimits;
  outputSchema: JsonObject;
  context(attempt: number): OperationContext;
  now(): number;
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
  pollMilliseconds?: number;
  constraints?: WriterConstraints;
}

export type LlmWriterOutcome =
  | { ok: true; output: WriterOutput; attempts: number }
  | { ok: false; attempts: number; reasons: string[] };

/**
 * Ask an AgentRunner (the same port every headless role uses) for the scene plan. Each attempt is a
 * fresh task carrying only bounded validation issues from the previous one; the result is a
 * candidate that must pass strict schema, speakability, citation and numeric-grounding checks.
 */
export async function runLlmWriter(
  input: WriterInput,
  ports: LlmWriterPorts,
): Promise<LlmWriterOutcome> {
  const constraints = ports.constraints ?? DEFAULT_CONSTRAINTS;
  let accepted: WriterOutput | null = null;
  const outcome = await runRoleTask(
    {
      role: 'writer-director',
      limits: ports.limits,
      task: {
        baseId: `writer_${Math.abs(hash(JSON.stringify(writerPromptInput(input)))).toString(36)}`,
        role: 'writer-director',
        objective: writerObjective(input, constraints),
        jobRevision: 1,
        planRevision: null,
        brief: ports.brief,
        effective: null,
        evidenceIds: input.evidence.map((item) => item.id),
        artifactIds: [],
        allowedActions: ['job.submit'],
        outputSchemaId: 'urn:tutorialx:schema:1:WriterOutput',
        outputSchema: ports.outputSchema,
        maxInputTokens: ports.limits.maxInputTokens,
        maxOutputTokens: ports.limits.maxOutputTokens,
      } satisfies Omit<AgentTask, 'id' | 'maxToolCalls'> & { baseId: string },
    },
    {
      runner: ports.runner,
      currentJobRevision: async () => 1,
      validate: (result) => {
        const verdict = validateWriterOutput(result, input, constraints);
        if (verdict.ok) accepted = verdict.output;
        return verdict.ok ? { ok: true } : { ok: false, issues: verdict.issues };
      },
      context: ports.context,
      now: ports.now,
      sleep: ports.sleep,
      ...(ports.pollMilliseconds !== undefined ? { pollMilliseconds: ports.pollMilliseconds } : {}),
    },
  );
  if (outcome.status === 'candidate' && accepted)
    return { ok: true, output: accepted, attempts: outcome.attempts };
  return {
    ok: false,
    attempts: outcome.attempts,
    reasons: 'reasons' in outcome ? outcome.reasons : [`The writer result was ${outcome.status}.`],
  };
}

function hash(text: string): number {
  let value = 0;
  for (let index = 0; index < text.length; index++)
    value = (Math.imul(31, value) + text.charCodeAt(index)) | 0;
  return value;
}
