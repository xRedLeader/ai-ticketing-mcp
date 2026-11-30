import { join } from 'node:path';
import { it } from 'node:test';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { verifyProjectDispatchHandoff } from './fixtures/project-dispatch-handoff.js';

it('automatically hands an MCP-created SQLite project to its verifier and records one decision across restart', (t) =>
  verifyProjectDispatchHandoff(t, (directory) => {
    const sqlite = join(directory, 'tickets.sqlite');
    return { adapters: createSqliteAdapters(sqlite), hostStorage: { storageAdapter: 'sqlite', sqlite } };
  }));
