import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess } from '../src/process.mjs';
import { fingerprintActiveTree } from '../src/staging.mjs';
import { persistImportReport } from '../src/storage.mjs';
import { loadLifecycle, writeLifecycle } from '../src/lifecycle.mjs';

const taskId = 'task_recover';
const importId = 'import_recover';
const cli = path.resolve('bin/relay.mjs');

async function fixture(t) {
  const parent = await mkdtemp(path.join(tmpdir(), 'relay-recovery-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'repo');
  const stagingRoot = path.join(parent, 'stage');
  await mkdir(root);
  await mkdir(stagingRoot);
  const git = async (...args) => (await runProcess('git', args, { cwd: root })).stdout.trim();
  await git('init', '-b', 'main');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Relay Test');
  await writeFile(path.join(root, 'modify'), 'baseline');
  await writeFile(path.join(root, 'remove'), 'keep');
  await git('add', '.');
  await git('commit', '-m', 'baseline');
  await writeFile(path.join(root, 'modify'), 'local edits');
  await writeFile(path.join(stagingRoot, 'modify'), 'updated');
  await writeFile(path.join(stagingRoot, 'create'), 'new');
  const files = [{ path: 'modify', operation: 'modify' }, { path: 'create', operation: 'create' }, { path: 'remove', operation: 'delete' }];
  const report = { taskId, importId, stagingRoot, lifecycle: 'reviewed', files, stagedFiles: files.map((f) => f.path),
    currentHead: await git('rev-parse', 'HEAD'), activeTreeAfter: await fingerprintActiveTree(root) };
  await persistImportReport(root, { taskId, importId, report });
  await writeLifecycle(root, { taskId, importId, state: 'reviewed', events: [] });
  const recover = () => runProcess(process.execPath, [cli, 'recover', importId, '--repo', root, '--confirm'], { allowFailure: true });
  return { root, git, recover };
}

// Stop the child at real filesystem boundaries, without adding fault switches to Relay.
async function interrupt(root, name, when, mode = 'in-place') {
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    const [root, name, when, mode] = process.argv.slice(1);
    for (const method of ['rename', 'rm']) {
      const original = fs[method];
      fs[method] = async (...args) => {
        const target = args[method === 'rename' ? 1 : 0];
        const match = path.basename(target) === name || (name === 'prepared' && method === 'rename'
          && path.basename(target) === 'integration-pending.json' && JSON.parse(await fs.readFile(args[0])).tree);
        if (match && when === 'before') process.exit(77);
        const result = await original(...args);
        if (match && when === 'after') process.exit(77);
        return result;
      };
    }
    syncBuiltinESMExports();
    const { integrateImport } = await import('./src/integration.mjs');
    await integrateImport({ repoRoot: root, importId: 'import_recover', mode, confirmed: true, branchName: 'recovery' });
  `;
  const result = await runProcess(process.execPath, ['--input-type=module', '-e', script, root, name, when, mode], { allowFailure: true });
  assert.equal(result.code, 77, result.stderr);
}

test('recovery restores local edits at every in-place write boundary', async (t) => {
  const { root, recover } = await fixture(t);
  for (const name of ['modify', 'create', 'remove']) {
    for (const when of ['before', 'after']) {
      await interrupt(root, name, when);
      const result = await recover();
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await readFile(path.join(root, 'modify'), 'utf8'), 'local edits');
      assert.equal(await readFile(path.join(root, 'remove'), 'utf8'), 'keep');
      await assert.rejects(readFile(path.join(root, 'create')), { code: 'ENOENT' });
      assert.equal((await loadLifecycle(root, taskId, importId)).state, 'reviewed');
    }
  }
});

test('recovery never rolls back a later user edit', async (t) => {
  const { root, recover } = await fixture(t);
  await interrupt(root, 'modify', 'after');
  await writeFile(path.join(root, 'modify'), 'newer edit');
  const result = await recover();
  assert.equal(JSON.parse(result.stderr).error, 'RECOVERY_CONFLICT');
  assert.equal(await readFile(path.join(root, 'modify'), 'utf8'), 'newer edit');
});

test('recovery recognizes a published branch after a crash before metadata persistence', async (t) => {
  const { root, git, recover } = await fixture(t);
  await interrupt(root, 'integration.json', 'before', 'branch');
  const tip = await git('rev-parse', 'recovery');
  const result = await recover();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).commit, tip);
  assert.equal(await git('rev-list', '--count', 'main..recovery'), '1');
  assert.equal((await loadLifecycle(root, taskId, importId)).state, 'integrated');
  assert.equal(JSON.parse(result.stdout).integrationRoot, null);
});

test('a crash just before commit permits only the original reviewed Git tree', async (t) => {
  const { root, recover } = await fixture(t);
  await interrupt(root, 'prepared', 'after', 'branch');
  const file = path.join(root, '.relay', 'tasks', taskId, 'imports', importId, 'integration-pending.json');
  const pending = JSON.parse(await readFile(file, 'utf8'));
  const git = (...args) => runProcess('git', args, { cwd: pending.integrationRoot });
  await writeFile(path.join(pending.integrationRoot, 'create'), 'manual edits');
  await git('add', 'create');
  await git('commit', '-m', 'different content');
  assert.equal(JSON.parse((await recover()).stderr).error, 'RECOVERY_CONFLICT');
  assert.equal((await loadLifecycle(root, taskId, importId)).state, 'reviewed');
  await writeFile(path.join(pending.integrationRoot, 'create'), 'new');
  await git('add', 'create');
  await git('commit', '--amend', '-m', 'original result');
  assert.equal(JSON.parse((await recover()).stdout).lifecycle.state, 'integrated');
});
