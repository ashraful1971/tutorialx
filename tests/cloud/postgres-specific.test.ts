import { createPostgresPersistence } from '@tutorialx/cloud';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { fixtureJob, fixtureMutation } from '../conformance/repository-suite.js';
import { timestamp } from '../fixtures/contracts.js';
import { dropSchema, postgresFixture, postgresSchema, postgresUrl } from './postgres-fixture.js';

describe.skipIf(!postgresUrl)('PostgreSQL migrations, ownership, and outbox', () => {
  it('migrates safely under concurrent initialization and persists across reconnects', async () => {
    const schema = postgresSchema();
    const open = () =>
      createPostgresPersistence({
        connectionString: postgresUrl!,
        schema,
        workspaceId: 'workspace_example',
        now: () => timestamp,
        maxConnections: 2,
      });
    const stores = await Promise.all([open(), open(), open()]);
    try {
      await Promise.all(stores.map((store) => store.repository.initialize()));
      await stores[0]!.repository.create(fixtureJob());
      await stores[1]!.repository.commit(fixtureMutation(fixtureJob()));
      const reopened = await open();
      await reopened.repository.initialize();
      expect((await reopened.repository.read('job_example'))?.status.revision).toBe(2);
      expect(await reopened.revisions.revisions('job_example')).toHaveLength(2);
      expect(await reopened.workflow.readWorkflow('job_example')).toBeNull();
      expect((await reopened.repository.readiness()).ready).toBe(true);
      await reopened.repository.close();
    } finally {
      for (const store of stores) await store.repository.close();
      await dropSchema(schema);
    }
  });

  it('refuses a future schema version and another workspace without mutating data', async () => {
    const value = await postgresFixture();
    try {
      await value.primary.repository.create(fixtureJob());
      const admin = new pg.Client({ connectionString: postgresUrl });
      await admin.connect();
      await admin.query(`UPDATE "${value.schema}".schema_meta SET version=9`);
      const future = await value.connect().then(
        () => 'accepted',
        (error: Error) => error.message,
      );
      expect(future).toContain('Unsupported');
      await admin.query(`UPDATE "${value.schema}".schema_meta SET version=3`);
      const foreign = await createPostgresPersistence({
        connectionString: postgresUrl!,
        schema: value.schema,
        workspaceId: 'other_workspace',
        now: () => timestamp,
      });
      await expect(foreign.repository.initialize()).rejects.toMatchObject({
        code: 'POLICY_DENIED',
      });
      await foreign.repository.close();
      const count = await admin.query(`SELECT COUNT(*)::int AS n FROM "${value.schema}".jobs`);
      expect(count.rows[0].n).toBe(1);
      await admin.end();
    } finally {
      await value.close();
    }
  });

  it('keeps the dispatch outbox pending across connections until acknowledged, references only', async () => {
    const value = await postgresFixture();
    try {
      const job = fixtureJob();
      await value.primary.repository.create(job);
      const mutation = fixtureMutation(job);
      mutation.dispatch = [
        {
          id: 'dispatch_one',
          jobId: 'job_example',
          stageId: 'voice',
          expectedRevision: 2,
          capabilityRequirements: ['render'],
          availableAt: timestamp,
        },
      ];
      await value.primary.repository.commit(mutation);
      const other = await value.connect();
      expect((await other.repository.pendingDispatch(10)).map((entry) => entry.id)).toEqual([
        'dispatch_one',
      ]);
      await other.repository.markDispatched('dispatch_one');
      expect(await value.primary.repository.pendingDispatch(10)).toEqual([]);
      await expect(
        value.primary.repository.commit({
          ...fixtureMutation({ ...job, status: { ...job.status, revision: 2 } }),
          dispatch: [{ ...mutation.dispatch[0]!, id: 'dispatch_bad', payload: 'media' } as never],
        }),
      ).rejects.toThrow();
    } finally {
      await value.close();
    }
  });
});
