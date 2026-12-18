import { describe, expect, it } from 'vitest';
import { postgresFixture, postgresUrl } from '../cloud/postgres-fixture.js';
import { repositoryConformance } from './repository-suite.js';

// The shared semantic suite, unchanged, against independent connections to a real PostgreSQL server.
// Without TUTORIALX_TEST_POSTGRES_URL these are skipped and reported as skipped, never as passed.
describe.skipIf(!postgresUrl)('PostgreSQL', () => {
  repositoryConformance('PostgreSQL', postgresFixture);
  it('exposes the SQLite-compatible port set from one adapter', async () => {
    const value = await postgresFixture();
    try {
      expect(Object.keys(value.primary).sort()).toEqual(
        ['coordinator', 'operations', 'repository', 'research', 'revisions', 'workflow'].sort(),
      );
    } finally {
      await value.close();
    }
  });
});
