import { z } from 'zod';
import {
  digestSchema,
  frameRateSchema,
  idSchema,
  microsecondsSchema,
  positiveIntegerSchema,
  recordShape,
} from './common.js';
import { editorialReviewCheckSchema } from './quality.js';

/**
 * Package-local quality evidence for one ready variant. Failed, partial, or preview-only
 * results are never represented here: the only outcome is `ready`.
 */
export const deliveryQualityManifestSchema = z.strictObject({
  ...recordShape,
  jobId: idSchema,
  planId: idSchema,
  planRevision: positiveIntegerSchema,
  variantId: idSchema,
  settingsDigest: digestSchema,
  profileId: idSchema,
  profileRevision: positiveIntegerSchema,
  outcome: z.literal('ready'),
  format: z.strictObject({
    container: z.enum(['mp4', 'webm']),
    codec: z.enum(['h264', 'h265', 'vp9', 'av1']),
    videoCodec: z.string().min(1).max(100),
    width: positiveIntegerSchema,
    height: positiveIntegerSchema,
    frameRate: frameRateSchema,
    durationUs: microsecondsSchema.min(1),
    audioCodec: z.string().min(1).max(100).nullable(),
    sampleRate: positiveIntegerSchema.nullable(),
    channels: positiveIntegerSchema.max(64).nullable(),
  }),
  technical: z.strictObject({
    videoArtifactId: idSchema,
    videoDigest: digestSchema,
    checks: z
      .array(z.strictObject({ id: idSchema, outcome: z.literal('pass') }))
      .min(1)
      .max(100),
  }),
  editorial: z.strictObject({
    reviewPackId: idSchema,
    checks: z.array(editorialReviewCheckSchema).min(1).max(7),
    reviews: z
      .array(
        z.strictObject({
          reviewResultId: idSchema,
          reviewerId: idSchema,
          outcome: z.literal('pass'),
        }),
      )
      .min(1)
      .max(100),
    coveredSceneIds: z.array(idSchema).min(1).max(2000),
  }),
  /** Non-blocking observations only; error findings prevent packaging. */
  warnings: z
    .array(
      z.strictObject({
        findingId: idSchema,
        code: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/),
        severity: z.enum(['info', 'warning']),
        message: z.string().min(1).max(4000),
      }),
    )
    .max(10_000),
  limitations: z.array(z.string().min(1).max(2000)).max(1000),
});

export type DeliveryQualityManifest = z.infer<typeof deliveryQualityManifestSchema>;
