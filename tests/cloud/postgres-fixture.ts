import { randomBytes } from 'node:crypto';
import { createPostgresPersistence, type PostgresPersistence } from '@tutorialx/cloud';
import pg from 'pg';

/** Set to a PostgreSQL URL (a role that may create schemas) to run the PostgreSQL suites. */
export const postgresUrl = process.env.TUTORIALX_TEST_POSTGRES_URL;

/** Each fixture owns a unique schema, dropped on close. */
export function postgresSchema(): string {
  return `tx_test_${randomBytes(6).toString('hex')}`;
}

export async function dropSchema(schema: string): Promise<void> {
  const admin = new pg.Client({ connectionString: postgresUrl });
  await admin.connect();
  try {
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await admin.end();
  }
}

export async function postgresFixture(workspaceId = 'workspace_example') {
  let now = '2026-11-11T10:00:00Z';
  const schema = postgresSchema();
  const connections: PostgresPersistence[] = [];
  const connect = async () => {
    const store = await createPostgresPersistence({
      connectionString: postgresUrl!,
      schema,
      workspaceId,
      now: () => now,
      maxConnections: 4,
    });
    connections.push(store);
    await store.repository.initialize();
    return store;
  };
  const primary = await connect();
  return {
    schema,
    primary,
    connect,
    setNow: (value: string) => {
      now = value;
    },
    close: async () => {
      for (const store of connections) await store.repository.close();
      await dropSchema(schema);
    },
  };
}
