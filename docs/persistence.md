# Local SQLite metadata

See [local inspection and recovery](local-recovery.md) for state ownership,
bounded public inspection, receipt reconciliation, and expired-attempt release.

`createSqlitePersistence({ filename, workspaceId, now })` from `@tutorialx/adapters` supplies the public job repository, research repository, workflow repository, operation repository, revision-history reader, and resource coordinator. All six ports share one connection/transaction authority. Closing `repository` closes the entire store. Use a private workspace path such as `.tutorialx/state.sqlite`; initialize the parent workspace first.

```ts
import { createSqlitePersistence } from '@tutorialx/adapters';

const store = await createSqlitePersistence({
  filename: privateDatabasePath,
  workspaceId,
  now: () => new Date().toISOString(),
});
await store.repository.initialize();
try {
  // Application services receive store.repository / research / workflow / coordinator explicitly.
} finally {
  await store.repository.close();
}
```

SQLite is loaded dynamically only when this adapter is selected. It uses the built-in Node client, with no native package compilation or database-service login. Node 22.13+ in the supported 22 line, Node 24, and Node 26 provide it without the flag; Node 22.12 requires starting the entrypoint with `node --experimental-sqlite`. See the [official Node SQLite documentation](https://nodejs.org/api/sqlite.html). Other workspace/provider APIs can load without selecting SQLite. Tests in this implementation were run on Linux with Node 24; the repository CI matrix checks the supported platforms/LTS lines separately.

## Transactions and revisions

Initialization applies transactional migrations and retains a workspace ownership marker. Version one establishes the metadata tables; version two adds immutable workflow input snapshots; version three adds independently versioned operation receipts. Neither migration rewrites existing portable records. Repeated/concurrent initialization is safe. A future schema or another workspace identity refuses mutation. WAL, foreign keys, a five-second busy timeout, full synchronous durability, and short `BEGIN IMMEDIATE` write transactions are enabled for supported databases.

The schema owns jobs, immutable job revisions, stage/attempt records, immutable artifact/plan/approval/source/evidence records, operation receipts, monotonic event cursors, the dispatch outbox, usage reservations, and resource leases. Runtime records are validated on write and load. Database migrations and portable record schema versions are independent.

`JobRepository.commit` atomically compares the expected revision, advances the job by one revision, and writes associated records/outbox entries. A changed brief must receive the new revision. Plan and evidence history cannot be silently rewritten. `ResearchRepository.commitResearch` joins source/evidence changes to that same job transaction; evidence must match the registered source fingerprint. `JobRevisionRepository.revisions` reads retained job history. `WorkflowRepository.commitWorkflow` saves bound graph/input lineage and optional source/evidence updates in the owning job transaction; `readWorkflow` supports current-compatible and explicit historical reads. See [selective invalidation](lineage.md). These are additive public ports, leaving the existing `JobRepository` method contract intact.

Running attempts commit success only with their current unexpired fencing token and ownership of the latest stage attempt. Lease tokens cannot move backward, and ownership changes require a newer token. A succeeded attempt cannot silently change its outputs, and output artifact IDs must exist in the same job. Metadata persistence does not probe media bytes: the [artifact acceptance service](artifacts.md) verifies and publishes bytes before committing successful metadata. Approval records are historical data here; application authorization and stage eligibility remain separate gates.

Job/artifact lists use bounded ID-order cursor pages. Event cursors are assigned monotonically by the repository, replacing the submitted placeholder cursor. Reconnection queries return only later matching job events. Outbox payloads accept only dispatch references/capabilities/revision/time fields; unknown fields are rejected. The outbox remains pending until dispatch acknowledgement, so metadata does not depend on a live queue connection.

## Shared usage and resource ownership

Budget reservations cover one or more job/batch scopes in one transaction. Concurrent connections cannot reserve more than the configured limit. Scope kind/limit changes are rejected rather than implicitly increasing authorization. Replaying the same reservation after settlement does not allocate it again. Uncertain reservations retain their budget and cannot be released as unused. Actual usage is recorded even when it exceeds the reserved amount; subsequent work is blocked by the observed total. Settlement cannot be silently changed later.

Resource leases are durable across connections and restarts. Renew/release require the current owner, token, and lease identity. Expired/released leases receive a strictly newer token on reacquisition. Repeating an identical live acquisition or release is safe; an older renewal/release cannot disturb a newer owner. The [operation service](operations.md) composes usage primitives with fenced dispatch, receipts, cancellation, and bounded retry policy; stage scheduling and persistent worker recovery remain separate.

Keep SQLite and its WAL files on local storage with private directory permissions. Do not synchronize an active database through a file-sync service or object store. Portable bundles, cleanup, backups, and migrations are described in [bundles](bundles.md); persistent workers and PostgreSQL are later tasks. Logs/public events must be redacted by their application boundary; the repository stores accepted records and does not infer which arbitrary strings are secrets.
Keep SQLite and its WAL files on local storage with private directory permissions. Do not synchronize an active database through a file-sync service or object store. Portable bundles, backup/recovery commands, and persistent workers are later tasks. The optional PostgreSQL adapter is described in [cloud deployment](cloud-deployment.md). Logs/public events must be redacted by their application boundary; the repository stores accepted records and does not infer which arbitrary strings are secrets.

`tests/conformance/repository-suite.ts` is the reusable semantic suite for future backends. The SQLite fixture uses real disk databases and independent connections. It checks revisions, transaction rollback, all associated records, event/outbox behavior, fencing, budgets, uncertain usage, and resource ownership. Additional tests verify migrations, close/reopen, future-version/foreign-workspace refusal, common provider conformance, and a real SQLite-backed edited-brief import. No queue service, cloud backend, or media production is claimed by these tests.
