# Batches, workers, and spending

A batch turns a list of topics into independent jobs. Every job keeps its own plan, approval, budget, revision, and failure state; the batch only decides **when to ask** a job to run. It never bypasses a job gate.

## Create and import

`batch.create` (CLI: `tutorialx batch create --input batch.json --idempotency-key <sha256>`) accepts one of three sources and normalizes them to the same records:

- `{"format":"csv","csv":"..."}`: header row required with `title,topic`; optional `key,audience,instructions,overrides,cpu_cores,memory_mib,gpu_count,disk_mib,browser_fixture,providers,estimated_usd_micros`. Quoted fields, embedded commas, and newlines are supported. Unknown columns are rejected. `providers` is `;`-separated and `overrides` is a JSON object.
- `{"format":"json","json":"[...]"}`: a JSON array, or an object with `items`.
- `{"format":"agent","items":[...]}`: the same topic objects submitted directly by a planning agent.

Shared settings apply to every topic: `audience`, `defaults` (settings overrides merged beneath each topic's own `overrides`), `defaultRequirements`, `budgetUsdMicros`, `deadlineAt`, `concurrency`, `failurePolicy` (`continue` or `stop`), `duplicates` (`reject` or `skip-existing`), and `policy` (`review` or `autonomous`). Profile snapshots require a profile loader and are currently rejected like `job.create`.

### Identity and reruns

A topic's identity is its `key`, or its normalized title. The item id is a hash of the batch id and key; the job id is a hash of the workspace, batch, and item. Rerunning an import therefore cannot create a second job:

- An exact rerun returns `replayed: true` and creates nothing, even after a crash part-way through the first import (missing jobs are created, existing ones are untouched).
- A submission mixing new and existing topics fails under `reject` and adds only the new topics under `skip-existing`.
- A repeated topic inside one submission fails under `reject` and is collapsed under `skip-existing`.
- Reusing a key with different content, or changing shared settings of an existing batch, is a conflict. Use a new key for a new topic. Existing jobs are never silently edited.

## Review and autonomous policies

Under `review`, the batch waits (`awaiting-approval`) until an operator runs `plan.approve` for the exact current plan of each job. Under `autonomous` (operator-only to choose), `batch.run` approves the exact current plan at admission time and then requests `job.run`, using the same approval and run code as the public actions. A topic with no validated plan waits as `awaiting-plan` under both policies.

## Scheduling

`worker.advertise` publishes a worker's CPU cores, RAM, GPUs, disk, maximum concurrent jobs, browser fixtures, and per-provider concurrency limits, with a time to live (default 60 seconds; expired advertisements are ignored). Topic requirements default to one core, 1024 MiB RAM, 1024 MiB disk, no GPU, fixture, or provider.

`batch.run` (`dryRun: true` previews) walks topics in order and admits those that fit. A topic that cannot start is queued with a reason and a next step, and never blocks a later independent topic:

| Reason | Meaning |
| --- | --- |
| `awaiting-plan`, `awaiting-approval`, `job-waiting` | The job's own gate; inspect the job. |
| `batch-concurrency` | The batch already has its configured number of active jobs. |
| `budget` | The topic's estimate exceeds what remains of the shared budget. |
| `deadline` | The batch deadline elapsed. |
| `no-workers`, `capability-unavailable` | No unexpired worker advertises the required GPU, fixture, provider, or size; the message names the shortfall. |
| `resources-busy`, `provider-rate` | A compatible worker is full or at a provider limit; admitted when running jobs finish. |
| `fixture-busy` | Another job holds the same browser fixture. Fixture jobs serialize across all workers. |
| `stopped-by-policy`, `batch-cancelled` | Policy halted new work. |

Dispatch uses the existing `job.run` request path, which writes the job's durable outbox request. `assignedWorkerId` and `dispatchedAt` are recorded on the batch item, so a worker can read `BatchRepository.membership(jobId)` and the batch record. Workers should call `resolveJobUsageScopes(batches, ...)` when beginning provider operations.

## Status

`batch.show` returns the batch state (`waiting`, `running`, `completed`, `completed-with-failures`, `stopped`, `cancelled`), counts per item state, total stage progress, the shared budget, and per-item queued reasons. State is derived from authoritative job records; no field is copied from one job to another. Pages are bounded by `offset`/`limit`.

## Failure modes

- **continue** (default): a failed or waiting topic changes only its own status; others run.
- **stop**: after a failure, topics that have not been dispatched are marked `skipped`; already running jobs finish or are cancelled explicitly. The batch reports `stopped`.
- A refusal by one job during `batch.run` (revision conflict, authorization, deadline) is reported as that item's queued reason and the remaining items still run.
- Uncertain provider outcomes block more work for that job (see [operations](operations.md)); they do not stop siblings.

## Cancellation

`batch.cancel` marks the batch cancelled and requests `job.cancel` for each unfinished job. Finished jobs and their deliveries are untouched. A cancelled batch dispatches nothing and accepts no new topics.

## Spending and deadline

The batch budget is a durable `batch` usage scope. Every provider operation must pass scopes from `resolveJobUsageScopes` to `OperationRepository.begin`, so a reservation is checked atomically against both the job limit and the remaining shared batch limit. Upper-bound reservations for unknown charges stay allocated, actual spend settles even if it exceeds the bound, and cancelling a batch never releases a charge already incurred or uncertain. `estimatedUsdMicros` is only an admission hint; the runtime reservation is the authority, so an under-estimating topic that exhausts the budget is refused at its next reservation while cheaper unrelated topics continue. The batch deadline stops admission; per-operation deadlines remain job policy.

## Limits

Batches hold up to 1000 topics per submission. Dispatch assignments are advisory until a persistent worker consumes them; this change does not implement the worker itself. Fixture and provider locks are evaluated per `batch.run` call from batch records, not a cross-batch lock.
