import { z } from 'zod';
import { idSchema } from './common.js';

/**
 * Narration/scene writer contract. A writer (an LLM through the AgentRunner port, or the built-in
 * offline planner) turns an evidence-backed research pack into a scene plan. Output is a candidate:
 * `video create` still validates it, maps it to a plan revision, and the operator approves it.
 */
export const writerRoleSchema = z.enum(['hook', 'content', 'summary']);

export const writerVisualSchema = z.discriminatedUnion('kind', [
  /** A title or text card; headline plus up to a few bullets. */
  z.strictObject({ kind: z.literal('text') }),
  /** A supplied image, named by its material name. */
  z.strictObject({ kind: z.literal('image'), material: z.string().min(1).max(200) }),
  /** A generated node/edge diagram. */
  z.strictObject({
    kind: z.literal('diagram'),
    nodes: z
      .array(z.strictObject({ id: idSchema, label: z.string().min(1).max(60) }))
      .min(2)
      .max(8),
    edges: z
      .array(z.strictObject({ from: idSchema, to: idSchema, label: z.string().max(40) }))
      .max(16),
  }),
]);

export const writerSceneSchema = z.strictObject({
  id: idSchema,
  role: writerRoleSchema,
  title: z.string().min(1).max(120),
  /** Spoken text only: short sentences, no markdown, URLs, or code. */
  narration: z.string().min(1).max(1500),
  onScreen: z.strictObject({
    headline: z.string().min(1).max(80),
    bullets: z.array(z.string().min(1).max(90)).max(4),
  }),
  visual: writerVisualSchema,
  /** Evidence ids that support every factual claim in the narration. At least one. */
  evidenceIds: z.array(idSchema).min(1).max(20),
  seconds: z.number().min(2).max(60),
  transition: z.enum(['cut', 'fade', 'slide']),
  callouts: z.array(z.string().min(1).max(120)).max(5),
});

export const writerOutputSchema = z.strictObject({
  tone: z.string().min(1).max(100),
  /** Short text for the thumbnail and title card, at most eight words. */
  thumbnailText: z.string().min(1).max(60),
  /** Respelling hints for the voice engine, e.g. {"nginx": "engine X"}. */
  pronunciations: z.record(z.string().min(1).max(60), z.string().min(1).max(120)),
  /** Narration for scenes recorded from a capture script, keyed by capture scene id. */
  captureNarration: z.record(idSchema, z.string().min(1).max(1500)),
  scenes: z.array(writerSceneSchema).min(2).max(60),
});

export const writerKindSchema = z.enum([
  'llm',
  'offline-deterministic',
  'offline-fallback',
  'supplied-plan',
]);

/** Honest provenance of a generated plan, stored beside the workspace and echoed in plan limitations. */
export const writerReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  writer: writerKindSchema,
  runner: z.string().max(200).nullable(),
  attempts: z.number().int().min(0).max(20),
  fallbackReason: z.string().max(2000).nullable(),
  tone: z.string().max(100),
  thumbnailText: z.string().max(60),
  sceneCount: z.number().int().min(0).max(2000),
  spokenWords: z.number().int().min(0),
  estimatedSeconds: z.number().min(0),
  checks: z.array(z.string().max(300)).max(40),
  limitations: z.array(z.string().max(600)).max(20),
});

export type WriterScene = z.infer<typeof writerSceneSchema>;
export type WriterOutput = z.infer<typeof writerOutputSchema>;
export type WriterReport = z.infer<typeof writerReportSchema>;
export type WriterKind = z.infer<typeof writerKindSchema>;

/** Optional LLM editorial review of the written script (a fresh-context `reviewer` role task). */
export const scriptReviewSchema = z.strictObject({
  verdict: z.enum(['pass', 'revise']),
  issues: z
    .array(
      z.strictObject({
        sceneId: idSchema,
        problem: z.string().min(1).max(500),
        /** A full replacement for the scene narration; must cite no new facts. */
        replacementNarration: z.string().min(1).max(1500).nullable(),
      }),
    )
    .max(40),
});
export type ScriptReview = z.infer<typeof scriptReviewSchema>;

/** JSON Schema handed to writer runners as the task's output contract. */
export const writerOutputJsonSchema = z.toJSONSchema(writerOutputSchema) as Record<string, unknown>;

export const scriptReviewJsonSchema = z.toJSONSchema(scriptReviewSchema) as Record<string, unknown>;
