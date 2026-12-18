import type {
  DispatchRequest,
  JobRecord,
  JobRepository,
  OperationContext,
  StageAttempt,
} from '@tutorialx/contracts';
import type { BullmqDispatchQueue } from '../queue/bullmq.js';
import {
  type DeliveryOutcome,
  type ReconciliationReport,
  reconcileDispatch,
  runDeliveryLoop,
} from '../queue/dispatch.js';

export interface WorkerRuntime {
  start(): void;
  stop(): Promise<void>;
  healthy(): boolean;
  progress(): {
    startedAt: string;
    lastRelayAt: string | null;
    lastDeliveryAt: string | null;
    delivered: Record<string, number>;
    staleLeases: number;
    errors: number;
  };
}

/**
 * The long-running worker: relays the outbox, consumes deliveries, and reconciles, independent of
 * any interactive client. Stage execution is injected so this module owns no pipeline logic.
 */
export function createWorkerRuntime(options: {
  repository: JobRepository;
  queue: BullmqDispatchQueue;
  execute(
    request: DispatchRequest,
    current: { job: JobRecord; attempts: readonly StageAttempt[] },
    context: OperationContext,
  ): Promise<void>;
  context(): OperationContext;
  now(): string;
  relayIntervalMs?: number;
  /** Called with each reconciliation report, e.g. to run the explicit interrupted-attempt recovery. */
  onReconcile?(report: ReconciliationReport): Promise<void>;
  /** Unhealthy when no relay pass succeeded for this long. */
  staleAfterMs?: number;
}): WorkerRuntime {
  const abort = new AbortController();
  const state = {
    startedAt: options.now(),
    lastRelayAt: null as string | null,
    lastDeliveryAt: null as string | null,
    delivered: {} as Record<string, number>,
    staleLeases: 0,
    errors: 0,
  };
  let loops: Promise<void>[] = [];
  let lastRelayOk = Date.now();
  const interval = options.relayIntervalMs ?? 1000;
  const wait = (ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      abort.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          r();
        },
        { once: true },
      );
    });
  return {
    start() {
      loops = [
        (async () => {
          while (!abort.signal.aborted) {
            try {
              const report = await reconcileDispatch({
                repository: options.repository,
                queue: options.queue,
                context: options.context,
                now: options.now,
                limit: 100,
              });
              state.staleLeases = report.staleLeases.length;
              state.lastRelayAt = options.now();
              await options.onReconcile?.(report);
              if (report.failed.length === 0) lastRelayOk = Date.now();
            } catch {
              state.errors += 1;
            }
            await wait(interval);
          }
        })(),
        runDeliveryLoop({
          repository: options.repository,
          queue: options.queue,
          execute: options.execute,
          now: options.now,
          context: options.context,
          signal: abort.signal,
          idleMs: 250,
          onOutcome: (o: DeliveryOutcome) => {
            state.lastDeliveryAt = options.now();
            state.delivered[o.kind] = (state.delivered[o.kind] ?? 0) + 1;
          },
          onError: () => {
            state.errors += 1;
          },
        }),
      ];
    },
    async stop() {
      abort.abort();
      await Promise.allSettled(loops);
    },
    healthy: () => Date.now() - lastRelayOk < (options.staleAfterMs ?? 30_000),
    progress: () => ({ ...state, delivered: { ...state.delivered } }),
  };
}
