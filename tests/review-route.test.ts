import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { registerReviewRouteContractTests } from '../src/testing/review-route-contracts.js';

registerReviewRouteContractTests('SQLite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-route-'));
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
