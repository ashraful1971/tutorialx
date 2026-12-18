import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  ArtifactManifest,
  JobRepository,
  OperationRepository,
  QueueProvider,
} from '@tutorialx/contracts';
import { idSchema } from '@tutorialx/contracts';
import { redactPublicValue } from '@tutorialx/core';
import { authenticate, type Principal, type Scope, type TokenGrant } from './auth.js';
import type { WorkerRuntime } from './worker.js';

/** Everything the service needs for one workspace partition. */
export interface WorkspaceBinding {
  repository: JobRepository;
  operations: OperationRepository;
  /** Streams verified bytes of an accepted artifact, or throws. */
  openArtifact(manifest: ArtifactManifest): AsyncIterable<Uint8Array>;
}

export interface CloudServiceOptions {
  version: string;
  grants: readonly TokenGrant[];
  /** One binding per workspace; a principal can only reach its own. */
  workspaces: ReadonlyMap<string, WorkspaceBinding>;
  queue?: QueueProvider | undefined;
  worker?: WorkerRuntime | undefined;
  now(): string;
  /** Extra readiness probes, e.g. object storage. Must not throw secrets. */
  probes?: Record<string, () => Promise<boolean>>;
  /** Configuration echoed (redacted) by the admin diagnostics endpoint. */
  diagnosticConfig?: Record<string, unknown>;
  /** Secret values to scrub from any output, in addition to key-based redaction. */
  knownSecrets?: readonly string[];
  log?(entry: Record<string, unknown>): void;
}

const MAX_BODY = 16 * 1024;

export function createCloudService(options: CloudServiceOptions) {
  const secrets = options.knownSecrets ?? [];
  const log = (entry: Record<string, unknown>) =>
    options.log?.(redactPublicValue(entry, secrets) as Record<string, unknown>);

  function send(res: ServerResponse, status: number, body: unknown, requestId: string) {
    const text = JSON.stringify(redactPublicValue(body, secrets));
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-request-id': requestId,
    });
    res.end(text);
  }
  async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, 'PAYLOAD_TOO_LARGE');
      chunks.push(chunk as Buffer);
    }
    try {
      const value = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'INVALID_JSON');
    }
  }
  function authorize(req: IncomingMessage, workspaceId: string, scope: Scope): Principal {
    const principal = authenticate(req.headers.authorization, options.grants);
    if (!principal) throw new HttpError(401, 'UNAUTHENTICATED');
    // Same answer for a missing workspace and a foreign one: no enumeration.
    if (principal.workspaceId !== workspaceId || !principal.scopes.includes(scope))
      throw new HttpError(403, 'FORBIDDEN');
    return principal;
  }
  function binding(workspaceId: string): WorkspaceBinding {
    const value = options.workspaces.get(workspaceId);
    if (!value) throw new HttpError(403, 'FORBIDDEN');
    return value;
  }
  async function readiness() {
    const checks: Record<string, boolean> = {};
    for (const [id, ws] of options.workspaces)
      checks[`metadata:${id}`] = (
        await ws.repository.readiness().catch(() => ({ ready: false }))
      ).ready;
    if (options.queue)
      checks.queue = (await options.queue.readiness().catch(() => ({ ready: false }))).ready;
    for (const [name, probe] of Object.entries(options.probes ?? {}))
      checks[name] = await probe().catch(() => false);
    if (options.worker) checks.worker = options.worker.healthy();
    return { ready: Object.values(checks).every(Boolean), checks };
  }

  async function route(req: IncomingMessage, res: ServerResponse, requestId: string) {
    const url = new URL(req.url ?? '/', 'http://service');
    const parts = url.pathname.split('/').filter(Boolean);
    const method = req.method ?? 'GET';
    if (method === 'GET' && url.pathname === '/healthz')
      return send(res, 200, { status: 'ok', version: options.version }, requestId);
    if (method === 'GET' && url.pathname === '/readyz') {
      const result = await readiness();
      return send(res, result.ready ? 200 : 503, result, requestId);
    }
    if (parts[0] !== 'v1' || parts[1] !== 'workspaces' || !parts[2])
      throw new HttpError(404, 'NOT_FOUND');
    const workspaceId = idSchema.safeParse(parts[2]).success ? parts[2]! : '';
    if (!workspaceId) throw new HttpError(404, 'NOT_FOUND');
    const rest = parts.slice(3);
    if (method === 'GET' && rest[0] === 'diagnostics' && rest.length === 1) {
      authorize(req, workspaceId, 'admin');
      return send(
        res,
        200,
        {
          version: options.version,
          readiness: await readiness(),
          worker: options.worker?.progress() ?? null,
          queue:
            (await (options.queue as { counts?(): Promise<unknown> } | undefined)
              ?.counts?.()
              .catch(() => null)) ?? null,
          config: options.diagnosticConfig ?? {},
        },
        requestId,
      );
    }
    if (rest[0] !== 'jobs') throw new HttpError(404, 'NOT_FOUND');
    if (method === 'GET' && rest.length === 1) {
      authorize(req, workspaceId, 'read');
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 100);
      const page = await binding(workspaceId).repository.list(
        url.searchParams.get('cursor'),
        limit,
      );
      return send(
        res,
        200,
        {
          jobs: page.jobs.map((job) => ({
            id: job.brief.id,
            lifecycle: job.status.lifecycle,
            revision: job.status.revision,
          })),
          nextCursor: page.nextCursor,
        },
        requestId,
      );
    }
    const jobId = idSchema.safeParse(rest[1]).success ? rest[1]! : '';
    if (!jobId) throw new HttpError(404, 'NOT_FOUND');
    const ws = binding(workspaceId);
    if (method === 'GET' && rest[2] === 'progress') {
      authorize(req, workspaceId, 'read');
      const job = await ws.repository.read(jobId);
      if (!job || job.brief.workspaceId !== workspaceId) throw new HttpError(404, 'NOT_FOUND');
      const attempts = await ws.repository.attempts(jobId);
      return send(
        res,
        200,
        {
          jobId,
          lifecycle: job.status.lifecycle,
          revision: job.status.revision,
          waitReason: job.status.waitReason,
          delivery: job.status.delivery,
          completedStages: job.status.completedStages,
          totalStages: job.status.totalStages,
          attempts: attempts.map((a) => ({
            id: a.id,
            stageId: a.stageId,
            status: a.status,
            ordinal: a.attempt,
            diagnosticCode: a.diagnostic?.code ?? null,
          })),
          asOf: options.now(),
        },
        requestId,
      );
    }
    if (method === 'GET' && rest[2] === 'artifacts' && rest[3]) {
      authorize(req, workspaceId, 'read');
      const artifactId = idSchema.safeParse(rest[3]).success ? rest[3]! : '';
      const job = await ws.repository.read(jobId);
      if (!job || job.brief.workspaceId !== workspaceId || !artifactId)
        throw new HttpError(404, 'NOT_FOUND');
      let manifest: ArtifactManifest | undefined;
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<JobRepository['artifacts']>> = await ws.repository.artifacts(
          jobId,
          cursor,
          100,
        );
        manifest = page.artifacts.find((a) => a.id === artifactId);
        cursor = manifest ? null : page.nextCursor;
      } while (cursor !== null);
      // Only accepted metadata in this workspace authorizes a read; guessed object keys never do.
      if (!manifest || manifest.workspaceId !== workspaceId) throw new HttpError(404, 'NOT_FOUND');
      res.writeHead(200, {
        'content-type': manifest.mimeType,
        'content-length': manifest.sizeBytes,
        'x-content-type-options': 'nosniff',
        'x-request-id': requestId,
      });
      for await (const chunk of ws.openArtifact(manifest)) res.write(chunk);
      return void res.end();
    }
    if (method === 'POST' && rest[2] === 'cancel') {
      authorize(req, workspaceId, 'cancel');
      const body = await readJson(req);
      const expected = body.expectedRevision;
      if (!Number.isSafeInteger(expected) || (expected as number) < 1)
        throw new HttpError(400, 'INVALID_REQUEST');
      const job = await ws.repository.read(jobId);
      if (!job || job.brief.workspaceId !== workspaceId) throw new HttpError(404, 'NOT_FOUND');
      if (job.status.lifecycle !== 'cancelled') {
        if (job.status.lifecycle === 'finished') throw new HttpError(409, 'ALREADY_FINISHED');
        if (job.status.revision !== expected) throw new HttpError(409, 'REVISION_CONFLICT');
        await ws.repository.commit({
          jobId,
          expectedRevision: job.status.revision,
          job: {
            brief: job.brief,
            status: {
              ...job.status,
              revision: job.status.revision + 1,
              lifecycle: 'cancelled',
              delivery: 'cancelled',
              waitReason: null,
            },
          },
          fence: null,
          attempts: [],
          artifacts: [],
          plans: [],
          approvals: [],
          operations: [],
          events: [],
          dispatch: [],
        });
      }
      const receipts = await ws.operations.cancelJob(jobId);
      return send(
        res,
        200,
        { jobId, lifecycle: 'cancelled', operationsCancelled: receipts.length },
        requestId,
      );
    }
    throw new HttpError(404, 'NOT_FOUND');
  }

  const server: Server = createServer((req, res) => {
    const requestId = `req_${randomUUID()}`;
    route(req, res, requestId).then(
      () =>
        log({
          requestId,
          method: req.method,
          path: (req.url ?? '').split('?')[0],
          status: res.statusCode,
        }),
      (error: unknown) => {
        const status = error instanceof HttpError ? error.status : 500;
        // Internal errors expose a code only: no message, stack, SQL, or connection details.
        if (!(error instanceof HttpError))
          log({ requestId, level: 'error', name: error instanceof Error ? error.name : 'Error' });
        if (!res.headersSent)
          send(
            res,
            status,
            { error: error instanceof HttpError ? error.code : 'INTERNAL' },
            requestId,
          );
        else res.end();
      },
    );
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  return {
    server,
    async listen(port: number, host = '127.0.0.1') {
      await new Promise<void>((resolve) => server.listen(port, host, resolve));
      return (server.address() as AddressInfo).port;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
