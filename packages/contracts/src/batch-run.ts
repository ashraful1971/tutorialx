import { z } from 'zod';
import { cursorSchema } from './actions.js';
import {
  digestSchema,
  idSchema,
  nonnegativeIntegerSchema,
  positiveIntegerSchema,
  profileReferenceSchema,
  timestampSchema,
  usdMicrosSchema,
} from './common.js';
import { jobCreationSchema } from './planning.js';
import { settingsOverridesSchema } from './settings.js';

/** Additive batch execution contracts. The version-one BatchManifest remains unchanged. */
export const batchIdSchema = idSchema.regex(/^batch_/);
export const batchPolicySchema = z.enum(['review', 'autonomous']);

/** Per-job local resource needs used only for dispatch decisions. */
export const resourceRequirementSchema = z.strictObject({
  cpuCores: positiveIntegerSchema.max(1024),
  memoryMiB: positiveIntegerSchema.max(16_777_216),
  gpuCount: nonnegativeIntegerSchema.max(64),
  diskMiB: positiveIntegerSchema.max(268_435_456),
  /** Exclusive mutable browser fixture; two jobs naming one fixture never run together. */
  browserFixture: idSchema.nullable(),
  /** Rate-limited providers this job calls. */
  providers: z.array(idSchema).max(50),
  /** Planning estimate for admission; durable reservations remain the authoritative limit. */
  estimatedUsdMicros: usdMicrosSchema,
});
export const DEFAULT_RESOURCE_REQUIREMENT = {
  cpuCores: 1,
  memoryMiB: 1024,
  gpuCount: 0,
  diskMiB: 1024,
  browserFixture: null,
  providers: [],
  estimatedUsdMicros: 0,
} as const;

export const batchTopicSchema = z.strictObject({
  /** Stable external identity. Omit only when the normalized title is a sufficient identity. */
  key: z.string().min(1).max(200).optional(),
  title: z.string().min(1).max(200),
  topic: z.string().min(1).max(20_000),
  audience: z.string().min(1).max(1000).optional(),
  instructions: z.string().max(30_000).optional(),
  overrides: settingsOverridesSchema.optional(),
  requirements: resourceRequirementSchema.partial().optional(),
});

export const batchSourceSchema = z.discriminatedUnion('format', [
  z.strictObject({ format: z.literal('csv'), csv: z.string().min(1).max(2_000_000) }),
  z.strictObject({ format: z.literal('json'), json: z.string().min(1).max(2_000_000) }),
  z.strictObject({ format: z.literal('agent'), items: z.array(batchTopicSchema).min(1).max(1000) }),
]);

export const batchSettingsInputShape = {
  audience: z.string().min(1).max(1000).default('General audience'),
  profiles: z.array(profileReferenceSchema).max(100).default([]),
  defaults: settingsOverridesSchema.default({}),
  defaultRequirements: resourceRequirementSchema.partial().default({}),
  budgetUsdMicros: usdMicrosSchema,
  deadlineAt: timestampSchema.nullable().default(null),
  concurrency: positiveIntegerSchema.max(1000).default(1),
  failurePolicy: z.enum(['continue', 'stop']).default('continue'),
  duplicates: z.enum(['reject', 'skip-existing']).default('reject'),
  policy: batchPolicySchema.default('review'),
};
export const batchCreateInputSchema = z.strictObject({
  batchId: batchIdSchema,
  source: batchSourceSchema,
  ...batchSettingsInputShape,
});

export const batchItemRecordSchema = z.strictObject({
  itemId: idSchema,
  key: z.string().min(1).max(200),
  position: nonnegativeIntegerSchema,
  fingerprint: digestSchema,
  jobId: idSchema,
  brief: jobCreationSchema,
  requirements: resourceRequirementSchema,
  assignedWorkerId: idSchema.nullable(),
  dispatchedAt: timestampSchema.nullable(),
  skippedReason: z.string().min(1).max(500).nullable(),
});

export const batchRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: batchIdSchema,
  workspaceId: idSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  /** Optimistic version for compare-and-swap commits. */
  version: positiveIntegerSchema,
  settingsDigest: digestSchema,
  audience: z.string().min(1).max(1000),
  profiles: z.array(profileReferenceSchema).max(100),
  defaults: settingsOverridesSchema,
  budgetUsdMicros: usdMicrosSchema,
  deadlineAt: timestampSchema.nullable(),
  concurrency: positiveIntegerSchema.max(1000),
  failurePolicy: z.enum(['continue', 'stop']),
  duplicates: z.enum(['reject', 'skip-existing']),
  policy: batchPolicySchema,
  cancelledAt: timestampSchema.nullable(),
  items: z.array(batchItemRecordSchema).min(1).max(10_000),
});

export const workerCapabilitySchema = z.strictObject({
  workerId: idSchema,
  advertisedAt: timestampSchema,
  expiresAt: timestampSchema,
  cpuCores: positiveIntegerSchema.max(1024),
  memoryMiB: positiveIntegerSchema.max(16_777_216),
  gpuCount: nonnegativeIntegerSchema.max(64),
  diskMiB: positiveIntegerSchema.max(268_435_456),
  maxConcurrentJobs: positiveIntegerSchema.max(1000),
  browserFixtures: z.array(idSchema).max(100),
  /** Provider id to maximum simultaneous jobs this worker may run against it. */
  providerRates: z.record(idSchema, positiveIntegerSchema.max(1000)),
});

export const batchRunInputSchema = z.strictObject({
  batchId: batchIdSchema,
  /** Report the scheduling decision without dispatching. */
  dryRun: z.boolean().default(false),
});
export const batchShowInputSchema = z.strictObject({
  batchId: batchIdSchema,
  offset: nonnegativeIntegerSchema.default(0),
  limit: z.number().int().min(1).max(100).default(50),
});
export const batchCancelInputSchema = z.strictObject({ batchId: batchIdSchema });
export const batchListInputSchema = z.strictObject({
  cursor: cursorSchema.nullable().default(null),
  limit: z.number().int().min(1).max(100).default(10),
});
export const workerAdvertiseInputSchema = z.strictObject({
  worker: workerCapabilitySchema.omit({ advertisedAt: true, expiresAt: true }),
  ttlMs: positiveIntegerSchema.min(1000).max(3_600_000).default(60_000),
});
export const workerListInputSchema = z.strictObject({});

export const BATCH_ACTION_SCHEMAS = {
  'batch.create': batchCreateInputSchema,
  'batch.show': batchShowInputSchema,
  'batch.list': batchListInputSchema,
  'batch.run': batchRunInputSchema,
  'batch.cancel': batchCancelInputSchema,
  'worker.advertise': workerAdvertiseInputSchema,
  'worker.list': workerListInputSchema,
} as const;

export const queuedReasonSchema = z.strictObject({
  code: z.enum([
    'awaiting-plan',
    'awaiting-approval',
    'job-waiting',
    'batch-cancelled',
    'stopped-by-policy',
    'deadline',
    'budget',
    'batch-concurrency',
    'no-workers',
    'capability-unavailable',
    'resources-busy',
    'fixture-busy',
    'provider-rate',
  ]),
  message: z.string().min(1).max(1000),
  action: z.string().min(1).max(500),
});

export type BatchTopic = z.infer<typeof batchTopicSchema>;
export type BatchCreateInput = z.infer<typeof batchCreateInputSchema>;
export type BatchItemRecord = z.infer<typeof batchItemRecordSchema>;
export type BatchRecord = z.infer<typeof batchRecordSchema>;
export type ResourceRequirement = z.infer<typeof resourceRequirementSchema>;
export type WorkerCapability = z.infer<typeof workerCapabilitySchema>;
export type QueuedReason = z.infer<typeof queuedReasonSchema>;

/** Durable batch registry port. Commits are compare-and-swap on `version`. */
export interface BatchRepository {
  read(batchId: string): Promise<BatchRecord | null>;
  list(
    cursor: string | null,
    limit: number,
  ): Promise<{ batches: readonly BatchRecord[]; nextCursor: string | null }>;
  /** Insert with expectedVersion null, otherwise replace exactly that version with version + 1. */
  commit(record: BatchRecord, expectedVersion: number | null): Promise<void>;
  /** Resolve the batch and item owning a job, for shared-budget scoping. */
  membership(jobId: string): Promise<{ batchId: string; itemId: string } | null>;
  advertise(worker: WorkerCapability): Promise<void>;
  /** Unexpired advertisements at `now`, sorted by worker id. */
  workers(now: string): Promise<readonly WorkerCapability[]>;
}
