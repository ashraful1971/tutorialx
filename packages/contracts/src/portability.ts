import { z } from 'zod';
import { relativeArtifactPathSchema } from './artifacts.js';
import { digestSchema, idSchema, nonnegativeIntegerSchema, timestampSchema } from './common.js';

export const BUNDLE_FORMAT = 'tutorialx-job-bundle' as const;

const bundleFileSchema = z.strictObject({
  path: relativeArtifactPathSchema,
  sha256: digestSchema,
  sizeBytes: nonnegativeIntegerSchema,
});

export const bundlePayloadSchema = z.strictObject({
  artifactId: idSchema,
  /** Location inside the bundle (`files/<artifact-id>`). */
  path: relativeArtifactPathSchema,
  /** Portable job-relative location restored on import; never an absolute device path. */
  storagePath: relativeArtifactPathSchema,
  sha256: digestSchema,
  sizeBytes: nonnegativeIntegerSchema,
});

export const bundleSkippedPayloadSchema = z.strictObject({
  artifactId: idSchema,
  reason: z.enum(['remote-reference', 'excluded-path', 'not-present', 'too-large']),
});

/** Copied-source tree files under `input/sources/<id>/files/` that artifacts do not describe. */
export const bundleSourceFileSchema = z.strictObject({
  sourceId: idSchema,
  path: relativeArtifactPathSchema,
  storagePath: relativeArtifactPathSchema,
  sha256: digestSchema,
  sizeBytes: nonnegativeIntegerSchema,
});

export const bundleSourceReferenceSchema = z.strictObject({
  sourceId: idSchema,
  kind: z.enum(['text', 'url', 'file', 'directory', 'codebase', 'media']),
  /** `tutorialx-source-root:<index>/<relative>` or `tutorialx-external:<name>`; null for non-path inputs. */
  token: z.string().min(1).max(4096).nullable(),
  portable: z.boolean(),
});

/** Closed, versioned description of a transferable job. Contains no credentials or live execution state. */
export const bundleManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  format: z.literal(BUNDLE_FORMAT),
  id: idSchema,
  createdAt: timestampSchema,
  engineVersion: z.string().min(1).max(100),
  sourceWorkspaceId: idSchema,
  jobId: idSchema,
  records: z.strictObject({
    job: bundleFileSchema,
    revisions: bundleFileSchema,
    plans: bundleFileSchema,
    approvals: bundleFileSchema,
    artifacts: bundleFileSchema,
    sources: bundleFileSchema,
    evidence: bundleFileSchema,
    workflows: bundleFileSchema,
    operations: bundleFileSchema,
    attempts: bundleFileSchema,
  }),
  payloads: z.array(bundlePayloadSchema).max(100_000),
  skippedPayloads: z.array(bundleSkippedPayloadSchema).max(100_000),
  sourceFiles: z.array(bundleSourceFileSchema).max(1_000_000),
  sourceReferences: z.array(bundleSourceReferenceSchema).max(100_000),
  /** Original plan history, in revision order, so tampering with any plan is detectable. */
  planHistory: z
    .array(
      z.strictObject({
        revision: z.number().int().positive(),
        planId: idSchema,
        digest: digestSchema,
      }),
    )
    .max(100_000),
  approvalOrigins: z.array(z.string().min(1).max(1000)).max(1000),
  /** Policy statements verified at export time; see docs/bundles.md. */
  exclusions: z.strictObject({
    credentials: z.literal(true),
    browserSessions: z.literal(true),
    liveDatabaseFiles: z.literal(true),
    executionEvents: z.literal(true),
    leasesAndDispatch: z.literal(true),
  }),
  /** SHA-256 of the canonical manifest with this field removed. */
  checksum: digestSchema,
});

export const bundleExportInputSchema = z.strictObject({
  jobId: idSchema,
  /** Parent directory that will receive `<bundle-id>.tutorialx-bundle`. */
  destination: z.string().min(1).max(4096),
});
export const bundleImportInputSchema = z.strictObject({
  bundlePath: z.string().min(1).max(4096),
  /** Maps `tutorialx-source-root:<index>` tokens to directories on this device. */
  sourceRootMap: z.record(z.string().regex(/^\d{1,3}$/), z.string().min(1).max(4096)).default({}),
  /** Approval origins the operator vouches for. Empty means every approval must be re-issued. */
  trustedApprovalOrigins: z.array(z.string().min(1).max(1000)).max(100).default([]),
  /** Preview only validates and reports; nothing is written. */
  dryRun: z.boolean().default(true),
});

export const cleanupCategorySchema = z.enum([
  'cache',
  'abandoned-staging',
  'partial-output',
  'orphan-artifact-object',
  'old-backup',
]);
export const cleanupInputSchema = z.strictObject({
  maxAgeDays: z.number().int().min(0).max(3650).default(14),
  categories: z.array(cleanupCategorySchema).max(5).default([]),
  /** Digest returned by the preview. Omit to preview only; supply to apply exactly that plan. */
  confirmPlanDigest: digestSchema.nullable().default(null),
});
export const backupInputSchema = z.strictObject({
  destination: z.string().min(1).max(4096),
});
export const migrateInputSchema = z.strictObject({
  /** Preview unless a backup directory is supplied. */
  backupDestination: z.string().min(1).max(4096).nullable().default(null),
  relocateContentRoot: z.string().min(1).max(4096).nullable().default(null),
});

export const backupManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: idSchema,
  createdAt: timestampSchema,
  workspaceId: idSchema,
  metadataSchemaVersion: z.number().int().nonnegative(),
  files: z.array(bundleFileSchema).max(100),
  checksum: digestSchema,
});

export const PORTABILITY_ACTION_SCHEMAS = {
  'bundle.export': bundleExportInputSchema,
  'bundle.import': bundleImportInputSchema,
  'workspace.clean': cleanupInputSchema,
  'workspace.backup': backupInputSchema,
  'workspace.migrate': migrateInputSchema,
} as const;

export type BundleManifest = z.infer<typeof bundleManifestSchema>;
export type BundlePayload = z.infer<typeof bundlePayloadSchema>;
export type BackupManifest = z.infer<typeof backupManifestSchema>;
export type CleanupCategory = z.infer<typeof cleanupCategorySchema>;
