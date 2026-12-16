import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { storageReport } from '../src/adapters/storage-health.js';
import { fixture, type ContractAdapters } from '../src/testing/contracts.js';

export function checkStorageMonitor(label: string, setup: () => Promise<ContractAdapters>) {
  test(label + ' detects growth and nested quotes without exposing the contents', async () => {
    const f = await setup();
    try {
      await f.storage.migrate();
      const { project } = await fixture(f);
      const data = {
        project_id: project.id,
        id: randomUUID(),
        name: 'Private milestone',
        outcome: '"literal"',
        revision: 1,
        exit_criteria: ['criterion'],
        created_at: project.created_at,
        updated_at: project.created_at,
        completed_at: null,
        completed_by: null,
      };
      const write = async (outcome: string) =>
        f.storage.transaction(project.id, (tx) => tx.put('milestones', { ...data, outcome }));
      const sample = async () =>
        (await f.storage.fieldSamples!()).filter((s) => s.field === 'milestones.outcome');
      await write(data.outcome);
      const before = await sample();
      const secret = 'sensitive text';
      await write(JSON.stringify(JSON.stringify(secret)));
      const after = await sample();
      assert.equal(after[0]!.suspicious, before[0]!.suspicious + 1);
      assert.doesNotMatch(JSON.stringify(after), /sensitive text|Private milestone/);
      await write('x'.repeat(128 * 1024));
      const report = storageReport(await sample(), before);
      assert.equal(report.warnings[0]?.previous_bytes, before[0]!.max_bytes);
      assert.equal(storageReport([{ field: 'x', max_bytes: 1048576, suspicious: 0 }]).warnings.length, 1);
      await write(data.outcome);
    } finally {
      await f.dispose?.();
    }
  });
}
