#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { OperationContext } from '@tutorialx/contracts';
import { createPostgresPersistence } from './postgres/index.js';
import { createBullmqDispatchQueue } from './queue/bullmq.js';
import { hashToken, type TokenGrant } from './service/auth.js';
import { createCloudService } from './service/server.js';
import { createWorkerRuntime } from './service/worker.js';
import { createAwsObjectStore } from './storage/aws.js';

const VERSION = '0.1.0';

/** `NAME_FILE` (a mounted secret) wins over `NAME`. Values never reach logs or argv. */
function setting(name: string, required = true): string {
  const file = process.env[`${name}_FILE`];
  const value = file ? readFileSync(file, 'utf8').trim() : process.env[name];
  if (!value && required) throw new Error(`Missing required setting ${name} (or ${name}_FILE).`);
  return value ?? '';
}

async function main() {
  const command = process.argv[2] ?? 'serve';
  if (command === 'version') return void console.log(VERSION);
  if (command === 'generate-token') {
    const token = randomBytes(32).toString('base64url');
    // The token is shown once; only its hash belongs in the grants file.
    console.log(JSON.stringify({ token, tokenSha256: hashToken(token) }));
    return;
  }
  if (command !== 'serve')
    throw new Error('Usage: tutorialx-cloud serve | generate-token | version');
  const workspaceId = setting('TUTORIALX_WORKSPACE_ID');
  const secrets = [setting('TUTORIALX_POSTGRES_URL'), setting('TUTORIALX_REDIS_URL')];
  const now = () => new Date().toISOString();
  const store = await createPostgresPersistence({
    connectionString: secrets[0]!,
    workspaceId,
    now,
  });
  await store.repository.initialize();
  const queue = await createBullmqDispatchQueue({ redisUrl: secrets[1]!, workspaceId, now });
  const s3Secret = setting('TUTORIALX_S3_SECRET_ACCESS_KEY', false);
  const objects = await createAwsObjectStore({
    bucket: setting('TUTORIALX_S3_BUCKET'),
    ...(process.env.TUTORIALX_S3_ENDPOINT ? { endpoint: process.env.TUTORIALX_S3_ENDPOINT } : {}),
    ...(s3Secret
      ? {
          credentials: {
            accessKeyId: setting('TUTORIALX_S3_ACCESS_KEY_ID'),
            secretAccessKey: s3Secret,
          },
        }
      : {}),
  });
  const grants = JSON.parse(setting('TUTORIALX_GRANTS')) as TokenGrant[];
  const context = (): OperationContext => ({
    operationId: 'worker',
    jobId: 'worker',
    attemptId: 'worker',
    outputDirectory: process.env.TUTORIALX_WORK_DIR ?? '/var/lib/tutorialx/work',
    deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
    reservationId: null,
    signal: new AbortController().signal,
  });
  const executorPath = process.env.TUTORIALX_STAGE_EXECUTOR;
  if (!executorPath)
    console.error('No TUTORIALX_STAGE_EXECUTOR configured: the service will not execute stages.');
  const worker = executorPath
    ? createWorkerRuntime({
        repository: store.repository,
        queue,
        execute: ((await import(pathToFileURL(executorPath).href)) as { execute: never }).execute,
        context,
        now,
      })
    : undefined;
  worker?.start();
  const service = createCloudService({
    version: VERSION,
    grants,
    workspaces: new Map([
      [
        workspaceId,
        {
          repository: store.repository,
          operations: store.operations,
          openArtifact: (manifest) => {
            if (manifest.storage.kind !== 'object')
              throw new Error('Only object references are served.');
            return objects.get(manifest.storage.key);
          },
        },
      ],
    ]),
    queue,
    worker,
    now,
    probes: {
      storage: async () =>
        await objects.head('tutorialx-readiness-probe').then(
          () => true,
          () => false,
        ),
    },
    knownSecrets: secrets,
    diagnosticConfig: { workspaceId, bucket: process.env.TUTORIALX_S3_BUCKET ?? null },
    log: (entry) => console.log(JSON.stringify(entry)),
  });
  const port = await service.listen(
    Number(process.env.PORT ?? 8080),
    process.env.HOST ?? '0.0.0.0',
  );
  console.log(JSON.stringify({ event: 'listening', port, version: VERSION }));
  const shutdown = async () => {
    await worker?.stop();
    await service.close();
    await queue.close();
    await store.repository.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Startup failed.');
  process.exit(1);
});
