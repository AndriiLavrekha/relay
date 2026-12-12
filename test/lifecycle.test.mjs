import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LIFECYCLE_STATES, loadLifecycle, loadTaskHistory, transitionLifecycle, writeLifecycle } from '../src/lifecycle.mjs';

test('task history orders attempts by start time and ignores unrelated directories', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'relay-history-'));
  const taskId = 'atb_task';
  const write = (importId, at) => writeLifecycle(root, { taskId, importId, state: 'reviewed', events: [{ at }] });
  await write('import_z', '2026-01-01');
  await write('import_a', '2026-02-01');
  await mkdir(path.join(root, '.relay', 'tasks', taskId, 'imports', '.notes'));
  const history = await loadTaskHistory(root, taskId);
  assert.equal(history.latest.importId, 'import_a');
  assert.equal(history.imports.length, 2);
});

test('transitionLifecycle allows a partial result to become staged', () => {
  const record = { taskId: 'atb_test', importId: 'import_test', state: 'inspected', events: [] };
  const next = transitionLifecycle(record, 'staged', { resultStatus: 'partial' });
  assert.equal(next.state, 'staged');
  assert.equal(next.events.at(-1).resultStatus, 'partial');
  assert.deepEqual(LIFECYCLE_STATES.includes(next.state), true);
});

test('transitionLifecycle rejects integrated before reviewed and permits recoverable failure', () => {
  assert.throws(() => transitionLifecycle({ state: 'inspected', events: [] }, 'integrated'), /transition/i);
  const failed = transitionLifecycle({ state: 'staged', events: [] }, 'failed', { error: { code: 'TEST_FAILURE' } });
  assert.equal(failed.state, 'failed');
});

test('lifecycle records persist under task import storage and load again', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'atb-lifecycle-'));
  const record = { taskId: 'atb_test', importId: 'import_test', state: 'exported', events: [] };
  const lifecyclePath = await writeLifecycle(root, record);
  assert.match(lifecyclePath, /tasks[\\/]atb_test[\\/]imports[\\/]import_test[\\/]lifecycle\.json$/);
  const loaded = await loadLifecycle(root, 'atb_test', 'import_test');
  assert.equal(loaded.state, 'exported');
  assert.equal(loaded.taskId, 'atb_test');
});

test('loadLifecycle refuses a symlinked .relay storage root', { skip: process.platform === 'win32' }, async () => {
  const { symlink } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(tmpdir(), 'atb-lifecycle-symlink-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'atb-lifecycle-outside-'));
  await symlink(outside, path.join(root, '.relay'));
  await assert.rejects(
    () => loadLifecycle(root, 'atb_test', 'import_test'),
    (error) => error?.code === 'UNSAFE_STORAGE_ROOT',
  );
});
