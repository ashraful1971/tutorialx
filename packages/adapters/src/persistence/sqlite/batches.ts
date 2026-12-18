import {
  type BatchRepository,
  batchRecordSchema,
  idSchema,
  type WorkerCapability,
  workerCapabilitySchema,
} from '@tutorialx/contracts';
import { MetadataConflict, type SqliteDatabase } from './database.js';

/**
 * Additive batch registry. Tables are created idempotently on first use rather than through a numbered
 * migration, so the shared schema version and concurrent persistence work are untouched.
 */
export function sqliteBatches(db: SqliteDatabase): BatchRepository {
  let prepared = false;
  function prepare() {
    db.requireReady();
    if (prepared) return;
    db.transaction(() => {
      db.run(
        'CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, version INTEGER NOT NULL, json TEXT NOT NULL) STRICT',
      );
      db.run(
        'CREATE TABLE IF NOT EXISTS batch_items (job_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id), item_id TEXT NOT NULL, UNIQUE(batch_id,item_id)) STRICT',
      );
      db.run(
        'CREATE TABLE IF NOT EXISTS batch_workers (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL, json TEXT NOT NULL) STRICT',
      );
    });
    prepared = true;
  }
  return {
    async read(batchId) {
      prepare();
      const row = db.get('SELECT json FROM batches WHERE id=?', idSchema.parse(batchId));
      return row ? batchRecordSchema.parse(JSON.parse(String(row.json))) : null;
    },
    async list(cursor, limit) {
      prepare();
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new Error('Batch page limit must be 1 to 100.');
      const rows = db.all(
        'SELECT json FROM batches WHERE id > ? ORDER BY id LIMIT ?',
        cursor ?? '',
        limit + 1,
      );
      const page = rows
        .slice(0, limit)
        .map((row) => batchRecordSchema.parse(JSON.parse(String(row.json))));
      return { batches: page, nextCursor: rows.length > limit ? page.at(-1)!.id : null };
    },
    async commit(record, expectedVersion) {
      prepare();
      const value = batchRecordSchema.parse(record);
      db.transaction(() => {
        const row = db.get('SELECT version FROM batches WHERE id=?', value.id);
        if (expectedVersion === null) {
          if (row) throw new MetadataConflict('Batch already exists.');
          if (value.version !== 1) throw new MetadataConflict('A new batch starts at version one.');
        } else {
          if (!row || Number(row.version) !== expectedVersion)
            throw new MetadataConflict('Batch version changed or is missing.');
          if (value.version < expectedVersion || value.version > expectedVersion + 1)
            throw new MetadataConflict('Batch version may only advance by one.');
        }
        if (row)
          db.run(
            'UPDATE batches SET version=?, json=? WHERE id=?',
            value.version,
            JSON.stringify(value),
            value.id,
          );
        else
          db.run(
            'INSERT INTO batches(id,version,json) VALUES (?,?,?)',
            value.id,
            value.version,
            JSON.stringify(value),
          );
        for (const item of value.items) {
          const owner = db.get(
            'SELECT batch_id, item_id FROM batch_items WHERE job_id=?',
            item.jobId,
          );
          if (owner && (owner.batch_id !== value.id || owner.item_id !== item.itemId))
            throw new MetadataConflict('Job belongs to another batch item.');
          if (!owner)
            db.run(
              'INSERT INTO batch_items(job_id,batch_id,item_id) VALUES (?,?,?)',
              item.jobId,
              value.id,
              item.itemId,
            );
        }
      });
    },
    async membership(jobId) {
      prepare();
      const row = db.get(
        'SELECT batch_id, item_id FROM batch_items WHERE job_id=?',
        idSchema.parse(jobId),
      );
      return row ? { batchId: String(row.batch_id), itemId: String(row.item_id) } : null;
    },
    async advertise(worker: WorkerCapability) {
      prepare();
      const value = workerCapabilitySchema.parse(worker);
      db.run(
        'INSERT INTO batch_workers(id,expires_at,json) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET expires_at=excluded.expires_at, json=excluded.json',
        value.workerId,
        value.expiresAt,
        JSON.stringify(value),
      );
    },
    async workers(now) {
      prepare();
      return db
        .all('SELECT json FROM batch_workers ORDER BY id')
        .map((row) => workerCapabilitySchema.parse(JSON.parse(String(row.json))))
        .filter((worker) => Date.parse(worker.expiresAt) > Date.parse(now));
    },
  };
}
