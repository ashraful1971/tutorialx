import { z } from 'zod';
import { idSchema } from './common.js';

/*
 * Hand-offs between the roles of the studio crew. Every role returns exactly one of these; the next
 * role receives it as its only account of what was decided and why.
 */

const line = (max: number) => z.string().min(1).max(max);
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const musicMoodSchema = z.enum(['calm', 'upbeat', 'tech', 'warm', 'dramatic', 'playful']);

/** Producer: what this video is for and how success is judged. */
export const productionBriefSchema = z.strictObject({
  title: line(100),
  format: z.enum(['tutorial', 'explainer', 'reel', 'promo']),
  aspect: z.enum(['landscape', 'portrait']),
  targetSeconds: z.number().int().min(12).max(900),
  audience: line(300),
  viewerNeed: line(400),
  coreMessage: line(300),
  takeaways: z.array(line(200)).min(1).max(5),
  tone: line(120),
  hookStrategy: line(400),
  callToAction: line(200).nullable(),
  mustInclude: z.array(line(200)).max(10),
  mustAvoid: z.array(line(200)).max(10),
  needsResearch: z.boolean(),
  researchQuestions: z.array(line(250)).max(6),
  musicMood: musicMoodSchema,
  successCriteria: z.array(line(250)).min(3).max(6),
  assumptions: z.array(line(250)).max(8),
});

export const researchFindingsSchema = z.strictObject({
  facts: z
    .array(
      z.strictObject({
        id: z.string().regex(/^f[0-9]{1,2}$/),
        claim: line(400),
        quote: line(700),
        url: z.httpUrl(),
        publisher: line(120),
      }),
    )
    .max(16),
  gaps: z.array(line(300)).max(8),
});

export const factCheckSchema = z.strictObject({
  checks: z
    .array(
      z.strictObject({
        id: z.string().regex(/^f[0-9]{1,2}$/),
        verdict: z.enum(['supported', 'corrected', 'unsupported']),
        correctedClaim: line(400).nullable(),
        reason: line(300),
      }),
    )
    .max(16),
});

/** Visual director: one look for the whole video and one idea per scene. */
export const visualTreatmentSchema = z.strictObject({
  concept: line(500),
  palette: z.strictObject({
    bg: hex,
    surface: hex,
    text: hex,
    muted: hex,
    accent: hex,
    accent2: hex,
  }),
  fonts: z.strictObject({ display: line(60), body: line(60) }),
  motif: line(500),
  motion: line(500),
  avoid: z.array(line(200)).max(8),
  scenes: z
    .array(
      z.strictObject({
        sceneId: idSchema,
        shot: line(60),
        idea: line(900),
        why: line(300),
        onScreenText: z.array(line(100)).max(8),
        beats: z.array(z.strictObject({ phrase: line(80), action: line(300) })).max(6),
        assetIds: z.array(idSchema).max(4),
        transition: z.enum(['cut', 'fade', 'slide']),
      }),
    )
    .min(1)
    .max(60),
});

export const soundCueSchema = z.strictObject({
  at: z.string().regex(/^(?:start|b[1-8]|[a-z][a-z0-9-]{0,24})$/),
  kind: z.enum(['whoosh', 'pop', 'tick', 'rise', 'impact', 'shimmer']),
});

export const sceneCuesSchema = z.strictObject({
  cues: z
    .array(z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9-]{0,24}$/), phrase: line(80) }))
    .max(10),
  sounds: z.array(soundCueSchema).max(6),
});

/** Art critic (stills) and final reviewer (finished cut) both answer in this shape. */
export const visualReviewSchema = z.strictObject({
  scenes: z
    .array(
      z.strictObject({
        sceneId: idSchema,
        score: z.number().int().min(1).max(5),
        problems: z.array(line(800)).max(6),
      }),
    )
    .max(60),
});

export const finalReviewSchema = z.strictObject({
  scores: z.strictObject({
    hook: z.number().int().min(1).max(5),
    clarity: z.number().int().min(1).max(5),
    visuals: z.number().int().min(1).max(5),
    pacing: z.number().int().min(1).max(5),
    brief: z.number().int().min(1).max(5),
  }),
  criteria: z
    .array(z.strictObject({ criterion: line(250), met: z.boolean(), note: z.string().max(300) }))
    .max(6),
  notes: z
    .array(
      z.strictObject({
        sceneId: idSchema,
        area: z.enum(['visual', 'narration']),
        severity: z.enum(['must-fix', 'nice-to-have']),
        problem: line(800),
        fix: line(800),
      }),
    )
    .max(20),
  verdict: z.enum(['approve', 'revise']),
  summary: line(600),
});

/** Post supervisor: the owner's words turned into the smallest set of edits. */
export const revisionOrderSchema = z.strictObject({
  understood: line(600),
  scenes: z
    .array(
      z.strictObject({
        sceneId: idSchema,
        narration: z.string().max(1500).nullable(),
        visualNote: z.string().max(900).nullable(),
        remove: z.boolean(),
      }),
    )
    .max(60),
  add: z
    .array(
      z.strictObject({
        afterSceneId: idSchema,
        sceneId: idSchema,
        title: line(120),
        narration: line(1500),
        evidenceIds: z.array(idSchema).min(1).max(20),
        visualNote: line(900),
      }),
    )
    .max(8),
  lookNote: z.string().max(900).nullable(),
  music: z.union([musicMoodSchema, z.literal('none')]).nullable(),
  cannotDo: z.array(line(300)).max(8),
});

/** Publicist: what goes with the file when it is uploaded. */
export const publishingKitSchema = z.strictObject({
  titles: z.array(line(100)).min(2).max(4),
  description: line(2000),
  hashtags: z.array(z.string().regex(/^#[\p{L}\p{N}_]{2,40}$/u)).max(12),
});

export type PublishingKit = z.infer<typeof publishingKitSchema>;
export type ProductionBrief = z.infer<typeof productionBriefSchema>;
export type ResearchFindings = z.infer<typeof researchFindingsSchema>;
export type FactCheck = z.infer<typeof factCheckSchema>;
export type VisualTreatment = z.infer<typeof visualTreatmentSchema>;
export type SceneCues = z.infer<typeof sceneCuesSchema>;
export type VisualReview = z.infer<typeof visualReviewSchema>;
export type FinalReview = z.infer<typeof finalReviewSchema>;
export type RevisionOrder = z.infer<typeof revisionOrderSchema>;

/** Compact JSON Schema text for a role prompt. */
export const schemaText = (schema: z.ZodType): string => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return JSON.stringify(rest);
};

export type HandOffSchema<T> = z.ZodType<T>;

/** Validate a hand-off; throws one line per fault so the role can correct them. */
export function readHandOff<T>(schema: HandOffSchema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(
    parsed.error.issues
      .slice(0, 12)
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n'),
  );
}
