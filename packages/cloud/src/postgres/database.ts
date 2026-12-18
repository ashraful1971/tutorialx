import { timestampSchema } from '@tutorialx/contracts';

export class MetadataConflict extends Error {
  readonly code = 'REVISION_CONFLICT';
}
export class MetadataPolicyError extends Error {
  readonly code = 'POLICY_DENIED';
}

type Param = string | number | boolean | null;
export interface Row {
  [column: string]: unknown;
}
/** The subset of node-postgres used here. Injected so the package loads without `pg` installed. */
export interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}
export interface PgPoolLike extends PgClientLike {
  connect(): Promise<PgClientLike & { release(error?: boolean | Error): void }>;
  end(): Promise<void>;
}

/** Statement runner usable on the pool or inside one transaction. */
export interface Statements {
  get(sql: string, ...parameters: Param[]): Promise<Row | undefined>;
  all(sql: string, ...parameters: Param[]): Promise<Row[]>;
  run(sql: string, ...parameters: Param[]): Promise<{ rows: Row[]; count: number }>;
}

/** Convert `?` placeholders (shared with the SQLite adapter's SQL style) to `$n`. */
export function numbered(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function statements(client: PgClientLike): Statements {
  const exec = async (sql: string, parameters: Param[]) => {
    const result = await client.query(numbered(sql), parameters);
    return { rows: result.rows, count: result.rowCount ?? 0 };
  };
  return {
    get: async (sql, ...parameters) => (await exec(sql, parameters)).rows[0],
    all: async (sql, ...parameters) => (await exec(sql, parameters)).rows,
    run: (sql, ...parameters) => exec(sql, parameters),
  };
}

export const SCHEMA_VERSION = 3;

const migrations: Record<number, string> = {
  1: `
CREATE TABLE workspace (id TEXT PRIMARY KEY);
CREATE TABLE jobs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, json TEXT NOT NULL);
CREATE TABLE revisions (seq BIGSERIAL, job_id TEXT NOT NULL REFERENCES jobs(id), revision INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY(job_id,revision));
CREATE TABLE attempts (seq BIGSERIAL, id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), stage_id TEXT NOT NULL, ordinal INTEGER NOT NULL, json TEXT NOT NULL, UNIQUE(job_id,stage_id,ordinal));
CREATE TABLE stages (job_id TEXT NOT NULL REFERENCES jobs(id), id TEXT NOT NULL, attempt_id TEXT NOT NULL REFERENCES attempts(id), ordinal INTEGER NOT NULL, PRIMARY KEY(job_id,id));
CREATE TABLE artifacts (seq BIGSERIAL, id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), json TEXT NOT NULL);
CREATE TABLE plans (seq BIGSERIAL, job_id TEXT NOT NULL REFERENCES jobs(id), revision INTEGER NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(job_id,revision));
CREATE TABLE approvals (seq BIGSERIAL, id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), json TEXT NOT NULL);
CREATE TABLE operations (seq BIGSERIAL, id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), operation_key TEXT NOT NULL, json TEXT NOT NULL, UNIQUE(job_id,operation_key));
CREATE TABLE sources (seq BIGSERIAL, id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), json TEXT NOT NULL);
CREATE TABLE evidence (seq BIGSERIAL, id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), source_id TEXT NOT NULL REFERENCES sources(id), json TEXT NOT NULL);
CREATE TABLE events (cursor BIGSERIAL PRIMARY KEY, id TEXT NOT NULL UNIQUE, job_id TEXT REFERENCES jobs(id), json TEXT NOT NULL);
CREATE TABLE outbox (seq BIGSERIAL, id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), available_at TEXT NOT NULL, dispatched INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
CREATE TABLE usage_scopes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, ceiling BIGINT NOT NULL);
CREATE TABLE usage (id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, reserved BIGINT NOT NULL, actual BIGINT, state TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE usage_members (reservation_id TEXT NOT NULL REFERENCES usage(id), scope_id TEXT NOT NULL REFERENCES usage_scopes(id), PRIMARY KEY(reservation_id,scope_id));
CREATE TABLE locks (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, token BIGINT NOT NULL, expires_at TEXT NOT NULL, released INTEGER NOT NULL DEFAULT 0);
CREATE INDEX events_job_cursor ON events(job_id,cursor);
CREATE INDEX outbox_pending ON outbox(dispatched,available_at);`,
  2: `CREATE TABLE workflow_revisions (job_id TEXT NOT NULL, revision INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY(job_id,revision), FOREIGN KEY(job_id,revision) REFERENCES revisions(job_id,revision));`,
  3: `CREATE TABLE operation_receipts (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), operation_key TEXT NOT NULL, sequence INTEGER NOT NULL, json TEXT NOT NULL, UNIQUE(job_id,operation_key,sequence));`,
};

export const SCHEMA_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

/** Pool-level statements pin the schema search path, so injected pools need no configuration. */
function pinned(pool: PgPoolLike, schema: string): Statements {
  const exec = async (sql: string, parameters: Param[]) => {
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO "${schema}"`);
      const result = await client.query(numbered(sql), parameters);
      return { rows: result.rows, count: result.rowCount ?? 0 };
    } finally {
      client.release();
    }
  };
  return {
    get: async (sql, ...parameters) => (await exec(sql, parameters)).rows[0],
    all: async (sql, ...parameters) => (await exec(sql, parameters)).rows,
    run: (sql, ...parameters) => exec(sql, parameters),
  };
}

export function postgresDatabase(
  pool: PgPoolLike,
  workspaceId: string,
  schema: string,
  now: () => string,
) {
  if (!SCHEMA_PATTERN.test(schema)) throw new Error('Invalid PostgreSQL schema name.');
  const direct = pinned(pool, schema);
  let initialized = false;
  let closed = false;
  async function transaction<T>(operation: (tx: Statements) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      // One writer per workspace schema, like SQLite's BEGIN IMMEDIATE. Later statements in this
      // READ COMMITTED transaction observe everything the previous writer committed.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `tutorialx:${schema}:write`,
      ]);
      const result = await operation(statements(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // The connection is discarded below.
      }
      throw error;
    } finally {
      client.release();
    }
  }
  async function initialize() {
    if (closed) throw new Error('PostgreSQL persistence is closed.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `tutorialx:${schema}:migrate`,
      ]);
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      const q = statements(client);
      await q.run(
        'CREATE TABLE IF NOT EXISTS schema_meta (id INTEGER PRIMARY KEY CHECK (id=1), version INTEGER NOT NULL)',
      );
      const current = Number(
        (await q.get('SELECT version FROM schema_meta WHERE id=1'))?.version ?? 0,
      );
      if (current > SCHEMA_VERSION || current < 0)
        throw new Error(
          `Unsupported PostgreSQL schema version ${current}; use a compatible engine.`,
        );
      for (let version = current + 1; version <= SCHEMA_VERSION; version++) {
        await q.run(migrations[version]!);
        if (version === 1) await q.run('INSERT INTO workspace(id) VALUES (?)', workspaceId);
        await q.run(
          'INSERT INTO schema_meta(id,version) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version',
          version,
        );
      }
      if ((await q.get('SELECT id FROM workspace'))?.id !== workspaceId)
        throw new MetadataPolicyError('Database belongs to another workspace.');
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // discarded below
      }
      throw error;
    } finally {
      client.release();
    }
    initialized = true;
  }
  function requireReady() {
    if (!initialized || closed)
      throw new Error('Initialize PostgreSQL persistence before accessing metadata.');
  }
  function clock() {
    requireReady();
    return new Date(timestampSchema.parse(now())).toISOString();
  }
  function decode<T>(row: Row | undefined): T | null {
    return row ? (JSON.parse(String(row.json)) as T) : null;
  }
  async function immutable(
    q: Statements,
    table: 'artifacts' | 'approvals' | 'sources',
    id: string,
    jobId: string,
    record: unknown,
  ) {
    const text = JSON.stringify(record);
    const existing = await q.get(`SELECT json FROM ${table} WHERE id=?`, id);
    if (existing) {
      if (existing.json !== text)
        throw new MetadataConflict(`Immutable ${table} record already exists.`);
      return;
    }
    await q.run(`INSERT INTO ${table}(id,job_id,json) VALUES (?,?,?)`, id, jobId, text);
  }
  return {
    ...direct,
    transaction,
    initialize,
    requireReady,
    clock,
    decode,
    immutable,
    workspaceId,
    schema,
    async close() {
      if (!closed) {
        closed = true;
        await pool.end();
      }
    },
    ready() {
      return initialized && !closed;
    },
  };
}
export type PostgresDatabase = ReturnType<typeof postgresDatabase>;
