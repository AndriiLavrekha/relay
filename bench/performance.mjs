#!/usr/bin/env node
// Offline fixture with one editable file, 100 files per directory and ten import attempts.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { git } from './lib.mjs';
import { exportTask } from '../src/exporter.mjs';
import { sha256Text } from '../src/hash.mjs';
import { loadTaskHistory, writeLifecycle } from '../src/lifecycle.mjs';
import { fingerprintActiveTree } from '../src/staging.mjs';
import { captureValidationSnapshot } from '../src/validation.mjs';

const reps = 5;
const root = await mkdtemp(path.join(tmpdir(), 'relay-performance-'));
const delegation = { objective: 'Benchmark export', work_unit: 'Update one file', editable_scope: ['src/0/0.mjs'], files: { editable: ['src/0/0.mjs'] } };

async function measure(name, operation) {
  const values = [];
  let value;
  for (let i = 0; i < reps; i++) {
    const start = performance.now();
    value = await operation();
    values.push(Math.round((performance.now() - start) * 10) / 10);
  }
  const sorted = [...values].sort((a, b) => a - b);
  console.log(JSON.stringify({ name, ms: values, median: sorted[Math.floor(reps / 2)], p95: sorted[Math.ceil(reps * 0.95) - 1] }));
  return value;
}

try {
  git(['init', '-q'], root);
  git(['config', 'core.autocrlf', 'false'], root);
  const expected = [];
  for (const count of [1000, 10000, 50000]) {
    console.log(JSON.stringify({ count, node: process.version, os: process.platform }));
    for (let i = expected.length; i < count; i += 100) {
      const dir = 'src/' + i / 100;
      await mkdir(path.join(root, dir), { recursive: true });
      await Promise.all(Array.from({ length: 100 }, (_, j) => {
        const file = dir + '/' + j + '.mjs';
        const content = 'export default ' + (i + j) + ';\n';
        expected.push({ path: file, type: 'file', sizeBytes: Buffer.byteLength(content), sha256: sha256Text(content) });
        return writeFile(path.join(root, file), content);
      }));
    }
    git(['add', 'src'], root);
    git(['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', 'commit', '-qm', 'fixture'], root);
    const task = await measure('export', () => exportTask({ repoRoot: root, delegationRequest: delegation }));
    assert.equal(task.manifest.context.file_count, 1);
    const snapshot = await measure('validation', () => captureValidationSnapshot(root));
    assert.deepEqual(snapshot.config.files, {});
    for (let i = 0; i < 10; i++) await writeLifecycle(root, { taskId: task.taskId, importId: 'import_' + i, state: 'reviewed', events: [] });
    const history = await measure('history', () => loadTaskHistory(root, task.taskId));
    assert.equal(history.imports.length, 10);
    const digest = sha256Text(JSON.stringify(expected.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
    await measure('fingerprint', async () => {
      const result = await fingerprintActiveTree(root);
      assert.equal(result.pathSetHash, digest);
    });
    if (count === 1000) {
      const large = 'A'.repeat(2 * 1024 * 1024);
      const file = path.join(root, 'large.txt');
      await writeFile(file, large);
      const snapshot = await fingerprintActiveTree(root);
      assert.equal(snapshot.files.find((entry) => entry.path === 'large.txt').sha256, sha256Text(large));
      await rm(file);
    }
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
