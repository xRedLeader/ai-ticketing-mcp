import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { registerReviewReadinessContractTests } from '../src/testing/review-readiness-contracts.js';

registerReviewReadinessContractTests('SQLite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-readiness-'));
  const adapters = createSqliteAdapters(join(directory, 'tickets.sqlite'));
  return {
    ...adapters,
    async dispose() {
      await adapters.search.close();
      await adapters.storage.close();
      await rm(directory, { recursive: true });
    },
  };
});
