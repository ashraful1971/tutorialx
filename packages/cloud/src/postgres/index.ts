import type {
  JobRepository,
  JobRevisionRepository,
  OperationRepository,
  ResearchRepository,
  ResourceCoordinator,
  WorkflowRepository,
} from '@tutorialx/contracts';
import { idSchema } from '@tutorialx/contracts';
import { postgresCoordination } from './coordination.js';
import { type PgPoolLike, postgresDatabase, SCHEMA_PATTERN } from './database.js';
import { postgresOperations } from './operations.js';
import { postgresRepository } from './repository.js';

export interface PostgresPersistence {
  repository: JobRepository;
  research: ResearchRepository;
  revisions: JobRevisionRepository;
  coordinator: ResourceCoordinator;
  workflow: WorkflowRepository;
  operations: OperationRepository;
}

export interface PostgresPersistenceOptions {
  /** Use a connection URL (TLS via `sslmode`/`ssl` options in the URL) or inject a pool. */
  connectionString?: string;
  pool?: PgPoolLike;
  /** Namespace for this workspace's tables. One schema holds exactly one workspace. */
  schema?: string;
  workspaceId: string;
  now(): string;
  maxConnections?: number;
}

/** `pg` is loaded dynamically, only when PostgreSQL is selected. */
export async function createPostgresPersistence(
  options: PostgresPersistenceOptions,
): Promise<PostgresPersistence> {
  idSchema.parse(options.workspaceId);
  const schema = options.schema ?? 'tutorialx';
  if (!SCHEMA_PATTERN.test(schema)) throw new Error('Invalid PostgreSQL schema name.');
  let pool = options.pool;
  if (!pool) {
    if (!options.connectionString) throw new Error('Supply a PostgreSQL connection string.');
    let pg: typeof import('pg');
    try {
      pg = (await import('pg')).default as unknown as typeof import('pg');
    } catch {
      throw new Error('Install the optional "pg" package to use PostgreSQL persistence.');
    }
    pool = new pg.Pool({
      connectionString: options.connectionString,
      max: options.maxConnections ?? 8,
      options: `-c search_path=${schema}`,
      application_name: 'tutorialx',
      // BIGINT identifiers/counters stay within the safe-integer range enforced by the contracts.
      types: {
        getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
          oid === 20
            ? (value: string) => Number(value)
            : pg.types.getTypeParser(oid, format as 'text')) as never,
      },
    }) as unknown as PgPoolLike;
  }
  const db = postgresDatabase(pool, options.workspaceId, schema, options.now);
  const base: Pick<
    JobRepository,
    'descriptor' | 'validateConfiguration' | 'readiness' | 'estimate'
  > = {
    descriptor: {
      id: 'postgres',
      kind: 'persistence',
      version: '1.0.0',
      contractVersion: 1,
      configurationSchema: {
        type: 'object',
        properties: {
          connectionString: { type: 'string', minLength: 1 },
          schema: { type: 'string', pattern: '^[a-z_][a-z0-9_]{0,62}$' },
        },
        required: ['connectionString'],
        additionalProperties: false,
      },
      capabilities: {
        features: [
          'metadata:transactions',
          'metadata:revisions',
          'metadata:workflow-inputs',
          'attempt:fencing',
          'dispatch:outbox',
          'records:research',
          'usage:reservations',
          'resource:leases',
        ],
        languages: [],
        formats: ['postgresql'],
        modalities: [],
      },
      runtime: {
        platforms: ['linux', 'darwin', 'win32'],
        dependencies: [{ id: 'pg', versionRange: '^8', optional: false }],
        memoryMiB: 64,
        gpu: false,
      },
      execution: {
        location: 'remote',
        maxDurationMs: 30_000,
        cancellation: 'unsupported',
        sideEffect: 'idempotent',
        idempotency: 'supported',
        permissions: ['network'],
      },
      pricing: 'free',
    },
    validateConfiguration: (config) => ({
      ready:
        typeof config.connectionString === 'string' &&
        config.connectionString.length > 0 &&
        Object.keys(config).every((key) => key === 'connectionString' || key === 'schema'),
      diagnostics: [],
    }),
    readiness: async () => {
      let ready = false;
      if (db.ready())
        try {
          await db.get('SELECT 1 AS ok');
          ready = true;
        } catch {
          ready = false;
        }
      return {
        ready,
        diagnostics: ready
          ? []
          : [
              {
                code: 'POSTGRES_NOT_READY',
                classification: 'transient',
                retryable: true,
                message:
                  'Initialize the PostgreSQL repository and verify the database is reachable.',
              },
            ],
      };
    },
    estimate: async (_operation, _input, context) => {
      context.signal.throwIfAborted();
      return { expectedUsdMicros: 0, upperBoundUsdMicros: 0, validUntil: null, uncertainty: [] };
    },
  };
  const ports = postgresRepository(db, base);
  return {
    ...ports,
    coordinator: postgresCoordination(db, base),
    operations: postgresOperations(db),
  };
}
export type { PgClientLike, PgPoolLike } from './database.js';
export { MetadataConflict, MetadataPolicyError } from './database.js';
