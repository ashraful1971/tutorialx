import {
  type ApprovalRecord,
  type ArtifactManifest,
  approvalRecordSchema,
  artifactManifestSchema,
  type BundleManifest,
  bundleManifestSchema,
  type EvidenceRecord,
  type ExecutionEvent,
  evidenceRecordSchema,
  type InputReference,
  type JobMutation,
  type JobRecord,
  jobBriefSchema,
  jobStatusSchema,
  type OperationRecord,
  operationRecordSchema,
  type PlanRevision,
  planRevisionSchema,
  type SourceManifest,
  sourceManifestSchema,
  type WorkflowSnapshot,
  workflowSnapshotSchema,
} from '@tutorialx/contracts';
import { approvalDigests } from '../planning/approval.js';

export class BundlePolicyError extends Error {
  constructor(
    readonly code:
      | 'BUNDLE_CHECKSUM_MISMATCH'
      | 'BUNDLE_SECRET_DETECTED'
      | 'BUNDLE_EXCLUDED_PATH'
      | 'BUNDLE_HISTORY_INVALID'
      | 'BUNDLE_IDENTITY_MISMATCH',
    message: string,
  ) {
    super(message);
  }
}

type Fingerprint = (value: unknown) => string;

function withoutChecksum(manifest: BundleManifest) {
  const { checksum: _checksum, ...rest } = manifest;
  return rest;
}

/** Computes the manifest checksum; callers supply the SHA-256 canonical-JSON fingerprint. */
export function sealBundleManifest(
  draft: Omit<BundleManifest, 'checksum'>,
  fingerprint: Fingerprint,
): BundleManifest {
  return bundleManifestSchema.parse({ ...draft, checksum: fingerprint(draft) });
}

export function verifyBundleManifest(value: unknown, fingerprint: Fingerprint): BundleManifest {
  const manifest = bundleManifestSchema.parse(value);
  if (fingerprint(withoutChecksum(manifest)) !== manifest.checksum)
    throw new BundlePolicyError(
      'BUNDLE_CHECKSUM_MISMATCH',
      'The bundle manifest does not match its checksum.',
    );
  return manifest;
}

/** Paths that must never travel in a bundle, whatever an artifact record claims. */
const excludedSegments =
  /^(?:\.tutorialx|\.git|\.ssh|sessions|\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|storage-state(?:\..*)?|cookies?(?:\..*)?|.*\.(?:sqlite|sqlite3|db)(?:-wal|-shm)?|.*\.(?:pem|key|p12))$/i;
export function isExcludedBundlePath(path: string): boolean {
  return path.split('/').some((segment) => excludedSegments.test(segment));
}

const secretKey =
  /(?:password|passwd|secret|token|authorization|cookie|api[-_]?key|credential[-_]?value|private[-_]?key)/i;
const secretValue =
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}|\bsk-[A-Za-z0-9]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** Returns record-relative paths that look like credentials. Export fails closed rather than editing history. */
export function findBundleSecrets(
  value: unknown,
  knownSecrets: readonly string[] = [],
  path = '$',
  found: string[] = [],
): string[] {
  if (found.length >= 20) return found;
  if (typeof value === 'string') {
    if (secretValue.test(value) || knownSecrets.some((secret) => secret && value.includes(secret)))
      found.push(path);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => {
      findBundleSecrets(item, knownSecrets, `${path}[${index}]`, found);
    });
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (secretKey.test(key) && child !== null && child !== '' && child !== false)
        found.push(`${path}.${key}`);
      else findBundleSecrets(child, knownSecrets, `${path}.${key}`, found);
    }
  }
  return found;
}

const SOURCE_ROOT = 'tutorialx-source-root:';
const EXTERNAL = 'tutorialx-external:';

/** Replaces a device path with a portable token. `roots` are absolute, normalized source roots. */
export function portableSourceReference(
  input: InputReference,
  roots: readonly string[],
): { input: InputReference; token: string | null; portable: boolean } {
  if (!('path' in input)) return { input, token: null, portable: true };
  const normalized = input.path.replaceAll('\\', '/');
  for (const [index, root] of roots.entries()) {
    const base = root.replaceAll('\\', '/').replace(/\/+$/, '');
    if (normalized === base || normalized.startsWith(`${base}/`)) {
      const token = `${SOURCE_ROOT}${index}${normalized.slice(base.length)}`;
      return { input: { ...input, path: token }, token, portable: true };
    }
  }
  const name = normalized.split('/').filter(Boolean).at(-1) ?? 'source';
  const token = `${EXTERNAL}${name}`;
  return { input: { ...input, path: token }, token, portable: false };
}

/** Maps a source token to this device. Unmapped roots or external tokens return null. */
export function resolveSourceReference(
  path: string,
  rootMap: Readonly<Record<string, string>>,
): string | null {
  if (!path.startsWith(SOURCE_ROOT)) return null;
  const rest = path.slice(SOURCE_ROOT.length);
  const slash = rest.indexOf('/');
  const index = slash === -1 ? rest : rest.slice(0, slash);
  const root = rootMap[index];
  if (!root) return null;
  const relative = slash === -1 ? '' : rest.slice(slash + 1);
  if (relative.split(/[\\/]/).some((part) => part === '..')) return null;
  return relative ? `${root.replace(/[\\/]+$/, '')}/${relative}` : root;
}

export interface ApprovalDecision {
  approvalId: string;
  accepted: boolean;
  reason: string;
}

/**
 * An imported approval is evidence about another device, not authority here. It is kept only when
 * the operator names its origin as trusted and it still binds the exact imported plan content.
 */
export function evaluateBundleApprovals(input: {
  approvals: readonly ApprovalRecord[];
  plans: readonly PlanRevision[];
  evidenceDigests: Readonly<Record<string, string>>;
  trustedOrigins: readonly string[];
  fingerprint: Fingerprint;
}): { accepted: ApprovalRecord[]; decisions: ApprovalDecision[] } {
  const accepted: ApprovalRecord[] = [];
  const decisions: ApprovalDecision[] = [];
  for (const candidate of input.approvals) {
    const approval = approvalRecordSchema.parse(candidate);
    const deny = (reason: string) =>
      decisions.push({ approvalId: approval.id, accepted: false, reason });
    const plan = input.plans.find(
      (entry) => entry.revision === approval.planRevision && entry.id === approval.planId,
    );
    if (!plan) {
      deny('The approved plan revision is not in the bundle.');
      continue;
    }
    if (!input.trustedOrigins.includes(approval.actor.origin)) {
      deny(`Approval origin "${approval.actor.origin}" is not trusted on this device.`);
      continue;
    }
    try {
      const digests = approvalDigests(plan, plan.evidenceDigest, input.fingerprint);
      if (
        digests.planDigest !== approval.planDigest ||
        digests.settingsDigest !== approval.settingsDigest ||
        digests.providersDigest !== approval.providersDigest ||
        digests.evidenceDigest !== approval.evidenceDigest
      ) {
        deny('The approval does not match the imported plan content.');
        continue;
      }
    } catch {
      deny('The approval digests could not be verified.');
      continue;
    }
    accepted.push(approval);
    decisions.push({
      approvalId: approval.id,
      accepted: true,
      reason: 'Trusted origin and exact plan digests.',
    });
  }
  return { accepted, decisions };
}

export interface BundleRecords {
  job: JobRecord;
  revisions: readonly JobRecord[];
  plans: readonly PlanRevision[];
  approvals: readonly ApprovalRecord[];
  artifacts: readonly ArtifactManifest[];
  sources: readonly SourceManifest[];
  evidence: readonly EvidenceRecord[];
  workflows: readonly WorkflowSnapshot[];
  operations: readonly OperationRecord[];
}

export interface ImportStep {
  mutation: {
    -readonly [K in keyof JobMutation]: JobMutation[K] extends readonly (infer U)[]
      ? U[]
      : JobMutation[K];
  };
  sources: SourceManifest[];
  evidence: EvidenceRecord[];
  workflow: WorkflowSnapshot | null;
}

export interface BundleImportPreparation {
  create: JobRecord;
  steps: ImportStep[];
  report: {
    jobId: string;
    importedRevisions: number;
    plans: number;
    artifacts: number;
    approvals: ApprovalDecision[];
    attestedApprovals: string[];
    uncertainOperations: string[];
    clearedLifecycle: string | null;
    remoteArtifacts: string[];
    remappedSources: string[];
    unresolvedSources: string[];
    droppedWorkflowRevisions: number[];
  };
}

/**
 * Pure planning of an import: validates history coherence, rewrites ownership to the destination
 * workspace, clears execution state, applies approval-origin policy, and distributes records over
 * revision-advancing repository mutations. Nothing here reads or writes files.
 */
export function prepareBundleImport(input: {
  records: BundleRecords;
  destinationWorkspaceId: string;
  now: string;
  newId(prefix: string): string;
  fingerprint: Fingerprint;
  trustedApprovalOrigins: readonly string[];
  /** Operator identity recorded when trusted approvals are carried over. Null keeps them untrusted by the CLI gate. */
  attestation: { actorId: string; requestId: string } | null;
  /** Resolves a source token to a destination path when it exists on this device. */
  resolveSource(path: string): string | null;
}): BundleImportPreparation {
  const { records } = input;
  const revisions = records.revisions.map((entry) => ({
    brief: jobBriefSchema.parse(entry.brief),
    status: jobStatusSchema.parse(entry.status),
  }));
  revisions.sort((a, b) => a.status.revision - b.status.revision);
  if (!revisions.length || revisions.some((entry, index) => entry.status.revision !== index + 1))
    throw new BundlePolicyError(
      'BUNDLE_HISTORY_INVALID',
      'Job revision history is not contiguous.',
    );
  const jobId = revisions[0]!.brief.id;
  if (revisions.some((entry) => entry.brief.id !== jobId))
    throw new BundlePolicyError('BUNDLE_IDENTITY_MISMATCH', 'Revision history mixes jobs.');
  const own = (value: { jobId: string }) => {
    if (value.jobId !== jobId)
      throw new BundlePolicyError('BUNDLE_IDENTITY_MISMATCH', 'A record belongs to another job.');
  };
  const plans = records.plans.map((value) => planRevisionSchema.parse(value));
  const approvals = records.approvals.map((value) => approvalRecordSchema.parse(value));
  const artifacts = records.artifacts.map((value) => artifactManifestSchema.parse(value));
  const sources = records.sources.map((value) => sourceManifestSchema.parse(value));
  const evidence = records.evidence.map((value) => evidenceRecordSchema.parse(value));
  const workflows = records.workflows.map((value) => workflowSnapshotSchema.parse(value));
  const operations = records.operations.map((value) => operationRecordSchema.parse(value));
  for (const value of [
    ...plans,
    ...approvals,
    ...artifacts,
    ...sources,
    ...evidence,
    ...workflows,
    ...operations,
  ])
    own(value);
  plans.sort((a, b) => a.revision - b.revision);
  if (plans.some((plan, index) => plan.revision !== index + 1))
    throw new BundlePolicyError('BUNDLE_HISTORY_INVALID', 'Plan history has gaps or duplicates.');

  const evidenceDigests = Object.fromEntries(plans.map((plan) => [plan.id, plan.evidenceDigest]));
  const decision = evaluateBundleApprovals({
    approvals,
    plans,
    evidenceDigests,
    trustedOrigins: input.trustedApprovalOrigins,
    fingerprint: input.fingerprint,
  });

  const remapped: string[] = [];
  const unresolved: string[] = [];
  const destinationSources = sources.map((source) => {
    if (!('path' in source.input)) return source;
    const resolved = input.resolveSource(source.input.path);
    if (resolved) {
      remapped.push(source.id);
      return { ...source, input: { ...source.input, path: resolved } } as SourceManifest;
    }
    unresolved.push(source.id);
    if (source.input.copy) return source;
    return {
      ...source,
      status: 'missing',
      reason:
        'The original path is not available on this device; remap it or re-register the source.',
    } as SourceManifest;
  });

  const destinationArtifacts = artifacts.map((artifact) => ({
    ...artifact,
    workspaceId: input.destinationWorkspaceId,
  }));
  const uncertain: string[] = [];
  const destinationOperations = operations.map((operation) => {
    if (operation.status === 'reserved' || operation.status === 'in-flight') {
      uncertain.push(operation.id);
      return {
        ...operation,
        status: 'uncertain',
        diagnostic: {
          code: 'BUNDLE_IMPORT_UNCERTAIN',
          message:
            'Transferred while in flight. Reconcile any provider-side effect and charge before retrying.',
          classification: 'uncertain',
          retryable: false,
        },
      } as OperationRecord;
    }
    return operation;
  });

  const retarget = (record: JobRecord, revision: number): JobRecord => ({
    brief: { ...record.brief, workspaceId: input.destinationWorkspaceId },
    status: { ...record.status, revision },
  });
  const original = revisions.map((entry) => retarget(entry, entry.status.revision));
  const last = original.at(-1)!;
  const clearedLifecycle = ['running', 'queued'].includes(last.status.lifecycle)
    ? last.status.lifecycle
    : null;
  const importedStatus = {
    ...last.status,
    revision: revisions.length + 1,
    lifecycle: clearedLifecycle ? ('paused' as const) : last.status.lifecycle,
    waitReason: clearedLifecycle ? null : last.status.waitReason,
    // The delivery pointer is device-local state and is not transferred.
    delivery: null,
  };
  const importedRecord: JobRecord = { brief: last.brief, status: importedStatus };
  const jobRecords = [...original.slice(1), importedRecord];

  const steps: ImportStep[] = jobRecords.map((job) => ({
    mutation: {
      jobId,
      expectedRevision: job.status.revision - 1,
      job,
      fence: null,
      attempts: [],
      artifacts: [],
      plans: [],
      approvals: [],
      operations: [],
      events: [],
      dispatch: [],
    },
    sources: [],
    evidence: [],
    workflow: null,
  }));
  const stepFor = (revision: number) => steps[Math.max(2, revision) - 2]!;
  const first = steps[0]!;
  first.mutation.artifacts.push(...destinationArtifacts);
  first.mutation.operations.push(...destinationOperations);
  first.sources.push(...destinationSources);
  first.evidence.push(...evidence);
  for (const plan of plans)
    stepFor(Math.min(plan.basedOnJobRevision, steps.length + 1)).mutation.plans.push(plan);
  for (const approval of decision.accepted)
    stepFor(
      Math.min(
        plans.find((plan) => plan.id === approval.planId)!.basedOnJobRevision,
        steps.length + 1,
      ),
    ).mutation.approvals.push(approval);
  const dropped: number[] = [];
  for (const workflow of workflows) {
    if (workflow.jobRevision < 2 || workflow.jobRevision > revisions.length) {
      dropped.push(workflow.jobRevision);
      continue;
    }
    stepFor(workflow.jobRevision).workflow = workflow;
  }

  const attested: string[] = [];
  const events: ExecutionEvent[] = [];
  const eventBase = {
    schemaVersion: 1 as const,
    createdAt: input.now,
    workspaceId: input.destinationWorkspaceId,
    jobId,
    attemptId: null,
    cursor: 1,
    level: 'info' as const,
  };
  const requestId = input.attestation?.requestId ?? input.newId('request');
  if (input.attestation)
    for (const approval of decision.accepted) {
      attested.push(approval.id);
      events.push({
        ...eventBase,
        id: input.newId('event'),
        requestId,
        traceId: requestId,
        kind: 'submission',
        data: {
          kind: 'operator-approval',
          approvalId: approval.id,
          actorId: approval.actor.id,
          origin: approval.actor.origin,
          imported: true,
        },
      });
    }
  events.push({
    ...eventBase,
    id: input.newId('event'),
    requestId,
    traceId: requestId,
    kind: 'bundle-import',
    data: {
      kind: 'bundle-import',
      uncertainOperations: uncertain.length,
      clearedLifecycle,
      approvalsKept: decision.accepted.length,
      approvalsRejected: decision.decisions.filter((entry) => !entry.accepted).length,
    },
  });
  steps.at(-1)!.mutation.events.push(...events);

  return {
    create: original[0]!,
    steps,
    report: {
      jobId,
      importedRevisions: revisions.length,
      plans: plans.length,
      artifacts: artifacts.length,
      approvals: decision.decisions,
      attestedApprovals: attested,
      uncertainOperations: uncertain,
      clearedLifecycle,
      remoteArtifacts: artifacts.filter((a) => a.storage.kind !== 'local').map((a) => a.id),
      remappedSources: remapped,
      unresolvedSources: unresolved,
      droppedWorkflowRevisions: dropped,
    },
  };
}
