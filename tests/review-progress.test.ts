import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { registerReviewProgressContractTests } from '../src/testing/review-progress-contracts.js';

registerReviewProgressContractTests('SQLite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-progress-'));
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
