# Inspecting and recovering local state

SQLite metadata is authoritative. `job.json`, `brief.md`, and storyboard files are
readable projections, not execution locks or approval credentials. Use deliberate
projection import to create revisions; never edit SQLite tables to make a job
appear successful. See [projections and workspace layout](workspaces.md),
[workflow ownership](workflow.md), and [artifact acceptance](artifacts.md).

The installed engine and creative agent have separate responsibilities. The engine
owns revisions, attempts, leases, usage, and accepted output metadata. Providers
own external requests; their request receipts support outcome reconciliation. An
operator owns permission to spend, approve production, resume, and retry. A
reviewer's or producer's prose does not grant those permissions.

## Read an interrupted job

Stop the affected worker before maintenance. Keep the database, WAL, retained
objects, and sessions private. Open the existing workspace with its recorded
identity; do not initialize another identity against its database. The public
adapter and application APIs expose everything needed for inspection:

```ts
import { createSqlitePersistence } from '@tutorialx/adapters';
import { inspectJobRecovery, releaseInterruptedAttempt } from '@tutorialx/core';

const store = await createSqlitePersistence({
  filename: privateDatabasePath,
  workspaceId,
  now: () => new Date().toISOString(),
});
await store.repository.initialize();
try {
  const report = await inspectJobRecovery({
    repository: store.repository,
    operations: store.operations,
    jobId,
    attempts: { cursor: null, limit: 20 },
    receipts: { cursor: null, limit: 20 },
    now: () => new Date().toISOString(),
  });
  // Display the report and paginate each collection with its returned cursor.
  // A live lease belongs to its worker. Never steal or overwrite it.
  // An interrupted attempt has expired ownership, not permission to replay.
} finally {
  await store.repository.close();
}
```

The report contains lifecycle, revision, wait/delivery state, attempt ownership,
diagnostic codes, operation charge reservations, and suggested recovery steps. It
omits provider payloads, credentials, source text, and unrestricted diagnostics.
Each collection is bounded independently. Read revision history through
`store.revisions.revisions(jobId)` and accepted artifacts through paginated
`store.repository.artifacts`. Inspect retained files through
`inspectRetainedArtifacts`; published bytes without accepted metadata remain
orphans. Verify metadata-referenced bytes through `verifyAcceptedArtifacts`.

## Establish the external outcome before retry

For every reserved, in-flight, or uncertain receipt belonging to an interrupted
attempt, query the provider's recorded request or reconcile the actual app state.
Use `store.operations.reconcile(id, expectedVersion, observedOutcome)` to record
the established outcome and actual charge. The returned receipt version protects
against a concurrent update. If access is unavailable or the outcome cannot be
established, keep it uncertain and retain its reservation. A timeout does not
mean an operation was free or that an app mutation failed.

Never invent an observed zero charge to free a budget. An explicit risk-authorized
repeat keeps the old unknown charge reserved and reserves a separate upper bound
for its new receipt. Legacy version-one operation records also block attempt
release until their owning integration records an established outcome.

Once all outcomes are established, release the expired execution ownership:

```ts
const current = await store.repository.read(jobId);
const recovered = await releaseInterruptedAttempt({
  repository: store.repository,
  operations: store.operations,
  jobId,
  attemptId,
  expectedRevision: current!.status.revision,
  now: () => new Date().toISOString(),
});
```

The service records the expired attempt as a retryable interrupted failure and
advances the job revision. It preserves a paused job, does not resume cancelled
work, accepts no new artifact, and emits no production dispatch. Retained
successful attempts and artifacts remain available for normal lineage and byte
verification. Request a new attempt through authorized scheduling only after
checking current plan approval, prerequisites, budget, attempt limits, and
deadlines. Reuse established operation outcomes by their operation key; a failed
stage does not imply every operation within it should be repeated.

## Worker reconciliation and paid-operation policy

`reconcileInterruptedJob` (core) is the worker's restart step. For each expired
running attempt it cancels never-submitted reservations with zero usage, reports
in-flight or uncertain receipts as blockers with their explicit actions, releases the
attempt only when nothing is unresolved, and lists orphan staged/published bytes
(`orphans`) that have no accepted metadata. Orphans are retained and never accepted;
an expired worker's `acceptStageArtifacts` is refused by the lease fence. Run it with
`apply: false` first for a dry report.

Uncertain outcomes use explicit actions only: `record-observed-success`,
`record-observed-failure` (both via `resolveUncertainOutcome`, which requires an
observed charge and who established it), `keep-uncertain`, or
`authorize-risked-repeat`, which names the exact uncertain receipt through
`repeatAuthorization` on `runProviderOperation`. The old unknown charge stays reserved
and the repeat reserves a separate amount; the recorded backoff is still honored.

`runProviderOperation` is the single worker path for any external or paid call. It
fences on the live attempt lease and a `running` job, resolves job and batch budget
scopes through the `resolveScopes` hook (wire the batch `resolveJobUsageScopes` here),
derives receipt identity from the operation key and sequence so replays after a crash
never resubmit, retries only explicit transient failures within the receipt policy, and
returns `needs-reconciliation` instead of repeating unresolved paid work.

Dispatch and resume: `filterDispatchable` drops (and consumes) outbox requests of
cancelled, paused, finished or failed jobs and requests bound to a superseded revision.
`reuseRetainedArtifacts` verifies retained bytes only after the job left
cancelled/paused through an explicit resume at the authorized revision.
Fixtures: `tests/core/reconcile.test.ts` (real SQLite, local staging, fake paid provider).
Capture, synthesis and render stage wiring calls these hooks; this repository slice does
not claim an end-to-end interrupted render yet (task 12.5).

## Conservative local rules

- Pause blocks new dispatch while owned work may finish. Cancellation blocks
  accepting late completion; receipts retain in-flight or uncertain outcomes for
  accounting. Resume always rechecks authorization and prerequisites.
- An expired worker cannot accept output. Never increase its token merely to
  commit old work. Re-verify retained bytes and current inputs under new ownership.
- After an ambiguous commit response, reread authoritative job/artifact metadata
  before any repeat. Keep orphan objects until their ownership is reconciled.
- Delivery pointer locks are separate from stage leases. Inspect an abandoned
  `output/.current-delivery.lock` and authoritative revision/readiness; do not
  automatically steal the lock or restore a stale `current.json`.
- Do not synchronize a live SQLite/WAL through file sync. Stop workers and close
  all connections before a maintenance copy. Automated backup, portable bundles,
  cleanup, and worker reconciliation are tracked separately in the change.

`tests/core/recovery.test.ts` closes and reopens a real SQLite fixture, identifies
expired ownership, retains uncertain paid work, reconciles observed usage, and
recovers through public APIs. It also rejects live/stale recovery and preserves
paused state. These are metadata recovery fixtures, not a claim that interrupted
video production or external providers have been exercised.

## Worker recovery

`tutorialx worker run --once|--watch` is the local dispatcher and persistent worker. It polls the durable
outbox (`job.run/resume/retry/check/export` requests), takes an exclusive, renewable `drive_<jobId>`
coordinator lease (default 15 s, heartbeat every third), and runs each stage as a fenced attempt: the
attempt carries the lease's fencing token, and acceptance commits the attempt, artifacts, and job revision
atomically only while that attempt is still the latest running attempt for its stage with an unexpired
lease. Media work runs in child processes in their own process group, so heartbeats continue during
rendering and cancellation reaches the whole tree.

- **Worker killed or machine restarted.** The request stays in the outbox. On the next `worker run`
  the reconciler finds `running` attempts whose job lease is free, records them as failed
  `WORKER_INTERRUPTED` (transient, retryable), discards their partial output (a late process can no
  longer accept: its attempt is no longer running), and the drive resumes. Completed stages whose
  input digests are unchanged are **reused**, so a render that finished is not repeated. `--once`
  waits up to two lease periods for a dead owner's lease to expire.
- **Attempt budget.** A stage may fail `policy.maxAttempts` times per request (interruptions count);
  then the job fails with `ATTEMPTS_EXHAUSTED`. Fix the cause and send `job.retry`.
- **Permanent failures** (`QUALITY_GATE_FAILED`, `HYPERFRAMES_CHECK_FAILED`, missing assets, invalid
  narration) fail the job immediately with the diagnostic on the attempt and in `events`; nothing is
  delivered. Transient failures (renderer crash) retry within the same drive.
- **Cancel/pause.** The heartbeat watches the job; `job.cancel` or `job.pause` aborts the running child
  process group within seconds and records the attempt `cancelled`. Nothing downstream is dispatched.
  Resume goes through `job.resume`, which rechecks approval; retained accepted stages are then reused.
- **Uncertain outcomes.** A job with an `uncertain` operation receipt is not driven: the worker sets
  `waiting/uncertain-outcome` and does nothing until the receipt is reconciled as described above. The
  local media stages are deterministic and spend nothing, so they never create such receipts.
- **Drills.** `TUTORIALX_WORKER_FAULT=render:running tutorialx worker run --once` kills the worker with
  SIGKILL at that point (`<stage>:running|before-accept|after-accept`). `tests/worker/worker.test.ts`
  automates this hermetically with a stand-in renderer; `node examples/full-video/drills.mjs recover`
  and `cancel` run the same drills with real HyperFrames, and report the accepted attempt lineage
  (for example `render` once, `finalize` as `WORKER_INTERRUPTED` then `succeeded`).
- HyperFrames starts a detached browser warm-up process (about five minutes) that outlives a cancelled
  render; it is harmless and exits on its own.
