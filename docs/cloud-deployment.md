# Self-hosted cloud execution (optional)

`@tutorialx/cloud` supplies the M4 adapters behind the same ports the local install uses. The
core install never loads it. SQLite, local files, and the database-backed dispatcher stay the
default; select these adapters only for an operator-managed remote deployment (not a public SaaS).

| Capability | Export | Authority / role |
| --- | --- | --- |
| PostgreSQL metadata | `createPostgresPersistence` | Same six ports as SQLite; the shared `repositoryConformance` suite runs against it |
| Object storage | `createS3ArtifactStaging`, `createAwsObjectStore` | Immutable, checksummed, scoped objects; `ArtifactStaging` port |
| Dispatch | `createBullmqDispatchQueue`, `relayOutbox`, `processNextDelivery`, `reconcileDispatch` | Reference-only at-least-once hint; metadata decides |
| Isolation | `createContainerIsolation` | Generated/custom compositions, network disabled |
| Service | `createCloudService`, `createWorkerRuntime`, `createOriginPolicy` | Scoped HTTP control, health/readiness/progress, worker loops |

## PostgreSQL

```ts
const store = await createPostgresPersistence({
  connectionString, // use sslmode=verify-full for remote servers
  schema: 'tutorialx_workspace_main', // one schema holds exactly one workspace
  workspaceId, now: () => new Date().toISOString(),
});
await store.repository.initialize(); // transactional, concurrency-safe migrations
```

Writes take a per-schema advisory lock, the equivalent of SQLite's `BEGIN IMMEDIATE`: one writer
at a time per workspace, with the same revision/fence/lease/budget semantics. Records are stored as
exact JSON text, so immutability comparisons match SQLite. A newer schema version or another
workspace identity refuses mutation. Migrations are additive and recorded in `schema_meta`.

## Object storage

Objects live at `<prefix>/<workspaceId>/<jobId>/{staging,objects}/...`. A scoped store refuses
keys outside that prefix before any request is made. Staging verifies size and SHA-256 locally,
then uploads with a server-verified `x-amz-checksum-sha256`; an interrupted upload leaves no object
(`ready.json` is written last), so it is retained as `partial` and cannot be published. Publication
re-hashes the staged object, runs structured/media checks on a materialized private copy, then
performs a create-only copy to the content-addressed key and re-verifies it. Acceptance is still
the fenced metadata commit (`acceptStageArtifacts`). `materialize` downloads a verified object to a
read-only local file for a worker; `assertRemoteReadable` rejects `local` (laptop) references.
`sweepRetention` previews by default and never deletes accepted objects. Enable bucket versioning
or Object Lock for defense in depth; single-object uploads are limited to 5 GiB.

## Queue

Messages hold only `{id, jobId, stageId, expectedRevision, capabilityRequirements, availableAt}`
(enforced on enqueue and delivery). `relayOutbox` marks an entry dispatched only after the queue
accepts it, so an outage leaves work pending in PostgreSQL. Queue ids are de-duplicated; every
delivery is re-checked by `decideDelivery` against metadata: accepted stage, stale revision,
terminal/paused job, live lease (deferred), expired lease (reported, never replayed). Interrupted
attempts are recovered through the explicit `releaseInterruptedAttempt` workflow and a new
dispatch. Run Redis with append-only persistence; a Redis that loses data after an outbox entry
was marked dispatched loses that message, and an operator must re-dispatch from metadata.

## Container isolation

`createContainerIsolation` stages inputs into a fresh read-only tree (symlinks, hard links, and
special files are refused), mounts one writable output tree, passes no environment, runs with
`--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, non-root user, CPU/memory/pid
and wall-clock limits, `--pull=never`, and an exact image allowlist. Outputs are validated after the
run (regular files only). **Limits:** there is no allowlisted-egress mode; a request with
`allowedOrigins` is refused. Fetch network assets on the host and stage them. The runtime is
injectable; Docker CLI is the bundled implementation. Isolation is a Docker-class boundary, not a
VM boundary.

## Service

Bearer tokens are stored as SHA-256 hashes (`tutorialx-cloud generate-token`) with a workspace and
scopes (`read`, `cancel`, `admin`). A principal reaches only its workspace; foreign workspaces
return 403. Endpoints: `GET /healthz` (liveness), `GET /readyz` (metadata, queue, storage, worker;
503 when any fails), `GET /v1/workspaces/{ws}/jobs`, `.../jobs/{id}/progress`,
`.../jobs/{id}/artifacts/{artifactId}` (only accepted metadata authorizes a read),
`POST .../jobs/{id}/cancel {"expectedRevision":n}`, `GET .../diagnostics` (admin). Responses and
logs pass through redaction; internal errors return a code only. `createOriginPolicy` lets
configured private demo/model origins resolve to internal addresses while every other internal,
link-local, or metadata address stays denied (DNS result pinned, redirects not followed).
Terminate TLS at the ingress (Compose uses Caddy); the service speaks plain HTTP behind it.

## Deploy with Compose

`deploy/Dockerfile` builds `tutorialx-cloud:<version>` (non-root, read-only-friendly, healthcheck;
pin `NODE_IMAGE` by digest for releases). `deploy/compose.yaml` runs PostgreSQL, Redis (AOF),
MinIO, the service/worker, a Caddy TLS proxy, and an optional `runner` profile for an image you
build with render tools (this repository does not ship a render image).

```sh
cd deploy && mkdir secrets            # create each file referenced in compose.yaml; mode 0600
docker build -f Dockerfile -t tutorialx-cloud:0.1.0 ..
docker run --rm tutorialx-cloud:0.1.0 generate-token   # keep "token"; put the hash in secrets/grants.json
# grants.json: [{"tokenSha256":"<hash>","workspaceId":"workspace_main","scopes":["read","cancel"]}]
sed -i 's/tutorialx.example.com/your.host/' Caddyfile
docker compose up -d
```

Credentials are mounted files (`*_FILE`); the process never receives them as arguments, and
diagnostics redact them. Rotate by replacing the secret file and restarting; revoke an operator by
removing the grant. Stage execution is injected with `TUTORIALX_STAGE_EXECUTOR` (a module exporting
`execute`); without it the service reports health but runs no stages.

**Backup:** stop or quiesce workers, then `pg_dump -Fc` the database and snapshot the object
bucket (or enable versioning plus replication) at the same moment. Records reference immutable
content-addressed objects, so a bucket snapshot taken at or after the database dump is consistent.
**Restore:** `createdb`, `pg_restore`, restore the bucket, start the service, then verify accepted
artifacts (`verifyAcceptedArtifacts` re-hashes them) before resuming workers; re-run the relay to
re-dispatch pending outbox rows. **Rollback:** deploy the previous image tag. Migrations are
additive and the previous image refuses a *newer* schema it does not understand, so after a
migration roll back by restoring the pre-upgrade `pg_dump`; take one before every upgrade.

## What was verified, and how

Run `pnpm cloud:gate` (needs `TUTORIALX_TEST_POSTGRES_URL` and `redis-server`). Tests in
`tests/cloud` and `tests/conformance/postgres.test.ts` skip without those services.

| Check | Executed against |
| --- | --- |
| Shared repository suite + operation-receipt scenarios | Real PostgreSQL 16, independent connections |
| Duplicate delivery, crash-after-commit-before-ack, outage (Redis killed and restarted), live/stale lease | Real `redis-server` and BullMQ, real PostgreSQL |
| S3 staging, interrupted uploads, tampering, scope, retention | Real AWS SDK v3 against an **in-process S3 fake** (not MinIO/S3; MinIO could not be downloaded here) |
| Container isolation (no network, no host paths/secrets, limits, link outputs) | Real Docker daemon, BusyBox image; the "template render" is a file copy, not HyperFrames |
| Service authorization, redaction, origin policy | Real HTTP and PostgreSQL |
| M4 gate | Real worker OS processes (one SIGKILLed), PostgreSQL, Redis, S3 fake; packages are checksummed JSON fixtures, no video is rendered |
| Dockerfile and Compose | Image built and Compose stack (PostgreSQL, Redis, service) started and queried, `pg_dump`/`pg_restore` round trip; MinIO and Caddy were not run (not pullable), so storage readiness reported `false` as designed |

Not verified: a real S3/MinIO endpoint, allowlisted container egress (unsupported), a real
render/capture pipeline in remote mode (the stage executor is injected; the CLI worker is
developed separately), TLS termination, multi-host deployments, and a clean third-party Linux host.
