import type { SqlitePersistence } from '@tutorialx/adapters';
import {
  type ActionRequest,
  type ActionResponse,
  type BatchCreateInput,
  type BatchRecord,
  type BatchTopic,
  batchCancelInputSchema,
  batchCreateInputSchema,
  batchListInputSchema,
  batchRunInputSchema,
  batchShowInputSchema,
  type JobRecord,
  type JsonObject,
  type QueuedReason,
  type WorkerCapability,
  type WorkspaceConfig,
  workerAdvertiseInputSchema,
} from '@tutorialx/contracts';
import {
  BatchImportError,
  itemState,
  normalizeBatchItems,
  parseTopicCsv,
  parseTopicJson,
  planBatchCreate,
  type ScheduleCandidate,
  scheduleBatch,
  summarizeBatch,
} from '@tutorialx/core';
import { type ActionDependencies, ActionFailure, digest, json, next } from './action-support.js';

type Control = (
  request: ActionRequest,
  record: JobRecord,
  persistence: SqlitePersistence,
) => Promise<ActionResponse>;

/** Batch and worker-capability actions. Jobs keep every gate; a batch only decides when to ask. */
export function createBatchHandler(
  dependencies: ActionDependencies,
  context: {
    createJob: (
      persistence: SqlitePersistence,
      jobId: string,
      brief: BatchRecord['items'][number]['brief'],
    ) => Promise<JobRecord>;
    control: Control;
  },
) {
  const { options, now, authorization } = dependencies;
  const identity = { fingerprint: (value: JsonObject) => digest(value), now };
  const operator = () => {
    if (options.authority.principalRole !== 'operator')
      throw new ActionFailure('POLICY_DENIED', 'This batch action requires operator authority.');
  };

  async function load(persistence: SqlitePersistence, batchId: string) {
    const batch = await persistence.batches.read(batchId);
    if (!batch) throw new ActionFailure('NOT_FOUND', 'Batch not found.', { batchId });
    return batch;
  }
  async function jobsFor(persistence: SqlitePersistence, batch: BatchRecord) {
    const jobs = new Map<string, JobRecord>();
    for (const item of batch.items) {
      const record = await persistence.repository.read(item.jobId);
      if (record) jobs.set(item.jobId, record);
    }
    return jobs;
  }
  async function commit(persistence: SqlitePersistence, batch: BatchRecord) {
    const next = { ...batch, version: batch.version + 1, updatedAt: now() };
    try {
      await persistence.batches.commit(next, batch.version);
    } catch (error) {
      if ((error as { code?: string }).code === 'REVISION_CONFLICT')
        throw new ActionFailure('REVISION_CONFLICT', 'The batch changed. Retry the action.');
      throw error;
    }
    return next;
  }

  /** Decide for every undispatched item whether it may start, and why not otherwise. */
  async function evaluate(
    persistence: SqlitePersistence,
    batch: BatchRecord,
    jobs: Map<string, JobRecord>,
  ) {
    const usage = await persistence.coordinator.usage(batch.id);
    const workers = await persistence.batches.workers(now());
    const candidates: ScheduleCandidate[] = [];
    const active = [];
    let failed = false;
    for (const item of batch.items) {
      const record = jobs.get(item.jobId);
      const state = itemState(item, record);
      if (state === 'failed') failed = true;
      if (state === 'running' || state === 'queued')
        active.push({
          itemId: item.itemId,
          workerId: item.assignedWorkerId ?? 'unassigned',
          requirements: item.requirements,
        });
      if (!record || item.skippedReason || !['waiting', 'ready'].includes(state)) continue;
      let blocked: QueuedReason | null = null;
      const plan = (await persistence.repository.plans(item.jobId)).at(-1);
      if (!plan)
        blocked = {
          code: 'awaiting-plan',
          message: 'No validated plan has been submitted for this topic.',
          action: `Run job.context for ${item.jobId} and submit research and a plan.`,
        };
      else {
        const approval = await authorization(persistence, record, plan);
        if (!approval.authorized && batch.policy === 'review')
          blocked = {
            code: 'awaiting-approval',
            message: `Review policy: an operator must approve plan revision ${plan.revision}. ${approval.reason}`,
            action: `Run plan.approve for ${item.jobId} revision ${plan.revision}.`,
          };
        else if (approval.authorized && state === 'waiting')
          blocked = {
            code: 'job-waiting',
            message: `The job is waiting for ${record.status.waitReason ?? 'input'}.`,
            action: `Inspect ${item.jobId} with job.inspect.`,
          };
        // Autonomous policy approves the exact current plan only when the item is admitted.
      }
      candidates.push({
        itemId: item.itemId,
        jobId: item.jobId,
        requirements: item.requirements,
        blocked,
      });
    }
    const schedule = scheduleBatch({
      now: now(),
      deadlineAt: batch.deadlineAt,
      concurrency: batch.concurrency,
      stopped: batch.failurePolicy === 'stop' && failed,
      cancelled: batch.cancelledAt !== null,
      budget: {
        limitUsdMicros: batch.budgetUsdMicros,
        usedUsdMicros: usage.reservedUsdMicros + usage.actualUsdMicros,
      },
      workers,
      active,
      candidates,
    });
    return { schedule, usage, failed };
  }

  function view(
    batch: BatchRecord,
    jobs: Map<string, JobRecord>,
    evaluation: Awaited<ReturnType<typeof evaluate>>,
    offset: number,
    limit: number,
  ) {
    const status = summarizeBatch({
      batch,
      jobs,
      usage: evaluation.usage,
      queued: new Map(evaluation.schedule.queued.map((entry) => [entry.itemId, entry.reason])),
    });
    const page = status.items.slice(offset, offset + limit);
    return json({
      ...status,
      version: batch.version,
      items: page,
      nextOffset: offset + limit < status.items.length ? offset + limit : null,
    });
  }

  async function create(
    request: ActionRequest,
    data: unknown,
    workspace: WorkspaceConfig,
    persistence: SqlitePersistence,
  ) {
    const input: BatchCreateInput = batchCreateInputSchema.parse(data);
    if (options.authority.jobIds)
      throw new ActionFailure('POLICY_DENIED', 'Job-scoped transports cannot create batches.');
    if (input.policy === 'autonomous') operator();
    if (input.profiles.length)
      throw new ActionFailure(
        'CAPABILITY_UNAVAILABLE',
        'Profile resolution requires a configured profile loader.',
      );
    let topics: BatchTopic[];
    try {
      topics =
        input.source.format === 'csv'
          ? parseTopicCsv(input.source.csv)
          : input.source.format === 'json'
            ? parseTopicJson(input.source.json)
            : input.source.items;
      const normalized = normalizeBatchItems(input, topics, identity);
      const existing = await persistence.batches.read(input.batchId);
      const plan = planBatchCreate(input, normalized, existing, {
        workspaceId: workspace.id,
        identity,
      });
      // Resolve policy for every new job before any metadata is written.
      for (const item of plan.create)
        dependencies.effective(workspace, {
          brief: { profiles: [], overrides: item.brief.overrides ?? {} },
        });
      if (!existing || plan.create.length) {
        try {
          await persistence.batches.commit(plan.record, existing?.version ?? null);
        } catch (error) {
          if ((error as { code?: string }).code === 'REVISION_CONFLICT')
            throw new ActionFailure('REVISION_CONFLICT', 'The batch changed concurrently. Retry.');
          throw error;
        }
      }
      // Ensure every job exists, including ones a crashed earlier import never created.
      let jobsCreated = 0;
      for (const item of plan.record.items) {
        if (await persistence.repository.read(item.jobId)) continue;
        await context.createJob(persistence, item.jobId, item.brief);
        jobsCreated++;
      }
      return {
        apiVersion: 1 as const,
        requestId: request.requestId,
        status: 'ok' as const,
        data: json({
          batchId: plan.record.id,
          version: plan.record.version,
          created: plan.create.map((item) => ({
            itemId: item.itemId,
            key: item.key,
            jobId: item.jobId,
          })),
          unchanged: plan.unchanged,
          repeatedInSubmission: plan.repeated,
          replayed: plan.replayed,
          jobsCreated,
          totalItems: plan.record.items.length,
        }),
        nextActions: [
          next('batch.show', 'Inspect aggregate status and per-item reasons.', {
            batchId: plan.record.id,
          }),
          next('batch.run', 'Admit eligible topics to workers.', { batchId: plan.record.id }, true),
        ],
      };
    } catch (error) {
      if (error instanceof BatchImportError)
        throw new ActionFailure(
          error.code === 'INVALID_INPUT' ? 'INVALID_INPUT' : 'REVISION_CONFLICT',
          error.message,
          error.details,
        );
      throw error;
    }
  }

  async function run(request: ActionRequest, data: unknown, persistence: SqlitePersistence) {
    operator();
    const input = batchRunInputSchema.parse(data);
    let batch = await load(persistence, input.batchId);
    if (batch.cancelledAt)
      throw new ActionFailure('CANCELLED', 'The batch was cancelled and cannot dispatch work.');
    let jobs = await jobsFor(persistence, batch);
    let evaluation = await evaluate(persistence, batch, jobs);
    if (batch.failurePolicy === 'stop' && evaluation.failed && !input.dryRun) {
      const items = batch.items.map((item) =>
        !item.skippedReason &&
        !item.dispatchedAt &&
        ['waiting', 'ready'].includes(itemState(item, jobs.get(item.jobId)))
          ? { ...item, skippedReason: 'Batch failure policy is stop and another topic failed.' }
          : item,
      );
      batch = await commit(persistence, { ...batch, items });
    }
    const dispatched: JsonObject[] = [];
    const queued = evaluation.schedule.queued.map((entry) => ({ ...entry }));
    if (!input.dryRun) {
      const assigned = new Map<string, { workerId: string; at: string }>();
      for (const assignment of evaluation.schedule.assignments) {
        const item = batch.items.find((entry) => entry.itemId === assignment.itemId)!;
        try {
          let record = (await persistence.repository.read(item.jobId))!;
          const plan = (await persistence.repository.plans(item.jobId)).at(-1)!;
          const approval = await authorization(persistence, record, plan);
          if (!approval.authorized) {
            await context.control(
              {
                apiVersion: 1,
                requestId: request.requestId,
                action: 'plan.approve',
                params: {
                  jobId: item.jobId,
                  planRevision: plan.revision,
                  decision: 'approve',
                  expiresAt: null,
                },
                expectedRevision: record.status.revision,
                idempotencyKey: digest({
                  batchId: batch.id,
                  itemId: item.itemId,
                  approve: plan.revision,
                }),
              },
              record,
              persistence,
            );
            record = (await persistence.repository.read(item.jobId))!;
          }
          const response = await context.control(
            {
              apiVersion: 1,
              requestId: request.requestId,
              action: 'job.run',
              params: { jobId: item.jobId },
              expectedRevision: record.status.revision,
              idempotencyKey: digest({
                batchId: batch.id,
                itemId: item.itemId,
                run: record.status.revision,
              }),
            },
            record,
            persistence,
          );
          if (response.status === 'accepted') {
            assigned.set(item.itemId, { workerId: assignment.workerId, at: now() });
            dispatched.push({
              itemId: item.itemId,
              jobId: item.jobId,
              workerId: assignment.workerId,
              operationId: response.operationId,
            });
          } else
            queued.push({
              itemId: item.itemId,
              jobId: item.jobId,
              reason: {
                code: 'job-waiting',
                message: `The job did not start (${response.status}).`,
                action: `Inspect ${item.jobId} with job.inspect.`,
              },
            });
        } catch (error) {
          // One job's refusal never prevents unrelated authorized jobs from starting.
          if (!(error instanceof ActionFailure)) throw error;
          queued.push({
            itemId: item.itemId,
            jobId: item.jobId,
            reason: {
              code: 'job-waiting',
              message: error.message.slice(0, 500),
              action: `Inspect ${item.jobId} with job.inspect.`,
            },
          });
        }
      }
      if (assigned.size) {
        batch = await commit(persistence, {
          ...batch,
          items: batch.items.map((item) => {
            const hit = assigned.get(item.itemId);
            return hit ? { ...item, assignedWorkerId: hit.workerId, dispatchedAt: hit.at } : item;
          }),
        });
        jobs = await jobsFor(persistence, batch);
        evaluation = await evaluate(persistence, batch, jobs);
      }
    }
    return {
      apiVersion: 1 as const,
      requestId: request.requestId,
      status: 'ok' as const,
      data: json({
        dryRun: input.dryRun,
        dispatched: input.dryRun
          ? evaluation.schedule.assignments.map((entry) => ({ ...entry }))
          : dispatched,
        queued,
        version: batch.version,
      }),
      nextActions: [next('batch.show', 'Inspect aggregate status.', { batchId: batch.id })],
    };
  }

  async function cancel(request: ActionRequest, data: unknown, persistence: SqlitePersistence) {
    operator();
    const input = batchCancelInputSchema.parse(data);
    let batch = await load(persistence, input.batchId);
    if (!batch.cancelledAt) batch = await commit(persistence, { ...batch, cancelledAt: now() });
    const cancelled: string[] = [];
    const untouched: string[] = [];
    for (const item of batch.items) {
      const record = await persistence.repository.read(item.jobId);
      if (!record || ['finished', 'cancelled'].includes(record.status.lifecycle)) {
        untouched.push(item.jobId);
        continue;
      }
      try {
        await context.control(
          {
            apiVersion: 1,
            requestId: request.requestId,
            action: 'job.cancel',
            params: { jobId: item.jobId },
            expectedRevision: record.status.revision,
            idempotencyKey: digest({
              batchId: batch.id,
              itemId: item.itemId,
              cancel: record.status.revision,
            }),
          },
          record,
          persistence,
        );
        cancelled.push(item.jobId);
      } catch (error) {
        if (!(error instanceof ActionFailure)) throw error;
        untouched.push(item.jobId);
      }
    }
    return {
      apiVersion: 1 as const,
      requestId: request.requestId,
      status: 'ok' as const,
      data: json({
        batchId: batch.id,
        cancelledJobs: cancelled,
        untouchedJobs: untouched,
        spendingNote:
          'Charges already reserved or incurred remain accounted against the batch budget.',
      }),
      nextActions: [next('batch.show', 'Inspect final status.', { batchId: batch.id })],
    };
  }

  return async function execute(
    request: ActionRequest,
    data: unknown,
    workspace: WorkspaceConfig,
    persistence: SqlitePersistence,
  ): Promise<ActionResponse> {
    if (options.authority.jobIds)
      throw new ActionFailure(
        'POLICY_DENIED',
        'Job-scoped transports cannot use batch or worker actions.',
      );
    const ok = (payload: unknown, actions = [] as ReturnType<typeof next>[]): ActionResponse => ({
      apiVersion: 1,
      requestId: request.requestId,
      status: 'ok',
      data: json(payload),
      nextActions: actions,
    });
    switch (request.action) {
      case 'batch.create':
        return create(request, data, workspace, persistence);
      case 'batch.run':
        return run(request, data, persistence);
      case 'batch.cancel':
        return cancel(request, data, persistence);
      case 'batch.show': {
        const input = batchShowInputSchema.parse(data);
        const batch = await load(persistence, input.batchId);
        const jobs = await jobsFor(persistence, batch);
        const evaluation = await evaluate(persistence, batch, jobs);
        return ok(view(batch, jobs, evaluation, input.offset, input.limit), [
          next('batch.run', 'Admit eligible topics to workers.', { batchId: batch.id }, true),
        ]);
      }
      case 'batch.list': {
        const input = batchListInputSchema.parse(data);
        const page = await persistence.batches.list(input.cursor, input.limit);
        return ok({
          items: page.batches.map((batch) => ({
            batchId: batch.id,
            version: batch.version,
            policy: batch.policy,
            items: batch.items.length,
            cancelledAt: batch.cancelledAt,
          })),
          nextCursor: page.nextCursor,
        });
      }
      case 'worker.advertise': {
        if (!['operator', 'worker'].includes(options.authority.principalRole ?? ''))
          throw new ActionFailure(
            'POLICY_DENIED',
            'Advertising requires worker or operator authority.',
          );
        const input = workerAdvertiseInputSchema.parse(data);
        const advertisedAt = now();
        const worker: WorkerCapability = {
          ...input.worker,
          advertisedAt,
          expiresAt: new Date(Date.parse(advertisedAt) + input.ttlMs).toISOString(),
        };
        await persistence.batches.advertise(worker);
        return ok({ workerId: worker.workerId, expiresAt: worker.expiresAt });
      }
      case 'worker.list':
        return ok({ workers: await persistence.batches.workers(now()) });
      default:
        throw new ActionFailure('NOT_FOUND', 'Unknown action.');
    }
  };
}
