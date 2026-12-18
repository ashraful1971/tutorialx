import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  applyCleanup,
  applyWorkspaceMigration,
  BundleError,
  createLocalWorkspaceLayout,
  createWorkspaceBackup,
  exportJobBundle,
  importJobBundle,
  planWorkspaceMigration,
  previewCleanup,
  type SqlitePersistence,
} from '@tutorialx/adapters';
import {
  backupInputSchema,
  bundleExportInputSchema,
  bundleImportInputSchema,
  cleanupInputSchema,
  type JsonObject,
  migrateInputSchema,
  type WorkspaceConfig,
} from '@tutorialx/contracts';
import { BundlePolicyError } from '@tutorialx/core';
import { ActionFailure, type ActionServiceOptions, json, next } from './action-support.js';
import { jobDirectory } from './files.js';

export const PORTABILITY_ACTIONS = [
  'bundle.export',
  'bundle.import',
  'workspace.clean',
  'workspace.backup',
  'workspace.migrate',
] as const;
export type PortabilityAction = (typeof PORTABILITY_ACTIONS)[number];

const ENGINE_VERSION = '0.1.0';
const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`;

export interface PortabilityContext {
  options: ActionServiceOptions;
  now(): string;
  open(): Promise<{ workspace: WorkspaceConfig; persistence: SqlitePersistence }>;
}

/** Operator-only workspace maintenance. Previews are the default; applying requires explicit input. */
export async function executePortabilityAction(
  action: PortabilityAction,
  params: JsonObject,
  context: PortabilityContext,
): Promise<JsonObject> {
  const { options } = context;
  if (options.authority.principalRole !== 'operator')
    throw new ActionFailure('POLICY_DENIED', 'Workspace portability requires operator authority.');
  const project = await realpath(options.projectDirectory);
  const { workspace, persistence } = await context.open();
  try {
    const sourceRoots = workspace.sourceRoots.map((root) => resolve(project, root));
    if (action === 'bundle.export') {
      const input = bundleExportInputSchema.parse(params);
      if (options.authority.jobIds && !options.authority.jobIds.includes(input.jobId))
        throw new ActionFailure('POLICY_DENIED', 'This transport is not authorized for that job.');
      if (!(await persistence.repository.read(input.jobId)))
        throw new ActionFailure('NOT_FOUND', 'Job not found.');
      try {
        const result = await exportJobBundle({
          repository: persistence.repository,
          research: persistence.research,
          revisions: persistence.revisions,
          workflow: persistence.workflow,
          jobId: input.jobId,
          jobDirectory: await jobDirectory(project, workspace, input.jobId),
          destination: resolve(project, input.destination),
          sourceRoots,
          engineVersion: ENGINE_VERSION,
          now: context.now,
          newId,
          knownSecrets: options.knownSecrets ?? [],
        });
        return json({
          path: result.path,
          bundleId: result.manifest.id,
          checksum: result.manifest.checksum,
          payloads: result.manifest.payloads.length,
          skippedPayloads: result.manifest.skippedPayloads,
          approvalOrigins: result.manifest.approvalOrigins,
        });
      } catch (error) {
        if (error instanceof BundlePolicyError)
          throw new ActionFailure('POLICY_DENIED', error.message);
        throw error;
      }
    }
    if (action === 'bundle.import') {
      const input = bundleImportInputSchema.parse(params);
      if (options.authority.jobIds)
        throw new ActionFailure('POLICY_DENIED', 'Job-scoped transports cannot import jobs.');
      const roots: Record<string, string> = {};
      for (const [index, root] of sourceRoots.entries()) roots[String(index)] = root;
      for (const [index, root] of Object.entries(input.sourceRootMap))
        roots[index] = resolve(project, root);
      try {
        const content = await realpath(resolve(project, workspace.contentRoot));
        const report = await importJobBundle({
          bundlePath: resolve(project, input.bundlePath),
          repository: persistence.repository,
          research: persistence.research,
          workflow: persistence.workflow,
          layout: createLocalWorkspaceLayout(project),
          jobsRoot: resolve(content, 'jobs'),
          sourceRootMap: roots,
          trustedApprovalOrigins: input.trustedApprovalOrigins,
          // The operator invoking this action vouches for the origins they listed.
          attestation: input.trustedApprovalOrigins.length
            ? { actorId: options.authority.actorId, requestId: newId('request') }
            : null,
          dryRun: input.dryRun,
          now: context.now,
          newId,
        });
        return json(report);
      } catch (error) {
        if (error instanceof BundleError || error instanceof BundlePolicyError)
          throw new ActionFailure(
            error instanceof BundleError && error.code === 'BUNDLE_JOB_EXISTS'
              ? 'REVISION_CONFLICT'
              : 'INVALID_INPUT',
            error.message,
            { code: error.code },
            [next('job.list', 'Inspect existing jobs.')],
          );
        throw error;
      }
    }
    const content = await realpath(resolve(project, workspace.contentRoot));
    if (action === 'workspace.clean') {
      const input = cleanupInputSchema.parse(params);
      const cleanup = {
        project,
        contentRoot: content,
        repository: persistence.repository,
        maxAgeDays: input.maxAgeDays,
        categories: input.categories,
        now: context.now,
      };
      if (input.confirmPlanDigest === null)
        return json({
          applied: false,
          plan: await previewCleanup(cleanup),
          confirm:
            'Repeat with confirmPlanDigest set to plan.planDigest to delete exactly these entries.',
        });
      try {
        return json({ applied: true, ...(await applyCleanup(cleanup, input.confirmPlanDigest)) });
      } catch (error) {
        throw new ActionFailure(
          'REVISION_CONFLICT',
          error instanceof Error ? error.message : 'Cleanup failed.',
        );
      }
    }
    if (action === 'workspace.backup') {
      const input = backupInputSchema.parse(params);
      const backup = await createWorkspaceBackup({
        project,
        destination: resolve(project, input.destination),
        workspaceId: workspace.id,
        now: context.now,
        newId,
      });
      return json({ directory: backup.directory, manifest: backup.manifest });
    }
    const input = migrateInputSchema.parse(params);
    const plan = await planWorkspaceMigration({
      project,
      workspace,
      relocateContentRoot: input.relocateContentRoot,
    });
    if (input.backupDestination === null || plan.refusal || !plan.steps.length)
      return json({ applied: false, plan });
    await persistence.repository.close();
    const backup = await createWorkspaceBackup({
      project,
      destination: resolve(project, input.backupDestination),
      workspaceId: workspace.id,
      now: context.now,
      newId,
    });
    const result = await applyWorkspaceMigration({
      project,
      workspace,
      relocateContentRoot: input.relocateContentRoot,
      backup,
      now: context.now,
    });
    return json({
      applied: true,
      backup: backup.directory,
      steps: result.applied,
      retained: result.retained,
    });
  } finally {
    await persistence.repository.close();
  }
}
