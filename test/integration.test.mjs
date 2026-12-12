import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess } from '../src/process.mjs';
import { fingerprintActiveTree } from '../src/staging.mjs';
import { persistImportReport } from '../src/storage.mjs';
import { loadLifecycle, writeLifecycle } from '../src/lifecycle.mjs';
import { integrateImport } from '../src/integration.mjs';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'atb-integration-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src', 'a.js'), 'export const a = 1;\n');
  await runProcess('git', ['init', '-b', 'main'], { cwd: root });
  await runProcess('git', ['config', 'user.email', 'test@example.invalid'], { cwd: root });
  await runProcess('git', ['config', 'user.name', 'ATB Test'], { cwd: root });
  await runProcess('git', ['add', '.'], { cwd: root });
  await runProcess('git', ['commit', '-m', 'initial'], { cwd: root });
  const head = (await runProcess('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  await writeFile(path.join(root, 'src', 'a.js'), 'export const a = 2;\n');
  const activeTree = await fingerprintActiveTree(root);
  const taskId = 'atb_integration';
  const importId = 'import_integration';
  const report = {
    taskId, importId, lifecycle: 'reviewed', stagingRoot: root, currentHead: head,
    sourceBaseCommit: head, resultStatus: 'complete', repositoryBaseChanged: false,
    files: [{ path: 'src/a.js', operation: 'modify', status: 'CLEAN_UNCHANGED', appliedToStaging: true }],
    stagedFiles: ['src/a.js'], conflicts: [], validation: { passed: true, blocked: false, results: [] },
    acceptance: { criteria: [], overallStatus: 'verified' }, activeTreeAfter: activeTree,
  };
  await persistImportReport(root, { taskId, importId, report });
  await writeLifecycle(root, { taskId, importId, state: 'reviewed', events: [{ state: 'reviewed', at: new Date().toISOString() }] });
  await writeFile(path.join(root, '.relay', 'tasks', taskId, 'imports', importId, 'review.json'), JSON.stringify({ partial: false }));
  return { root, taskId, importId, head };
}

test('one writer wins when two integrations race for the same import', async () => {
  const { root, importId } = await fixture();
  const attempts = await Promise.allSettled(['first', 'second'].map((branchName) =>
    integrateImport({ repoRoot: root, importId, branchName, confirmed: true })));
  assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
  assert.match(attempts.find((a) => a.status === 'rejected').reason.code, /IMPORT_BUSY|INTEGRATION_NOT_REVIEWED/);
  const branches = await runProcess('git', ['branch', '--list', 'first', 'second'], { cwd: root });
  assert.equal(branches.stdout.trim().split('\n').length, 1);
});

test('integrateImport requires confirmation and preserves active tree for branch mode', async () => {
  const value = await fixture();
  const branchName = `atb-integration-${Date.now().toString(36)}`;
  await assert.rejects(() => integrateImport({ repoRoot: value.root, importId: value.importId, mode: 'branch', branchName, confirmed: false }), (error) => error?.code === 'INTEGRATION_CONFIRMATION_REQUIRED');
  const result = await integrateImport({ repoRoot: value.root, importId: value.importId, mode: 'branch', branchName, confirmed: true });
  assert.equal(result.branchName, branchName);
  assert.match(result.commit, /^[0-9a-f]{40}$/);
  assert.equal(result.integrationRoot, null, 'temporary worktree is removed after the branch commit');
  assert.equal((await runProcess('git', ['show', `${branchName}:src/a.js`], { cwd: value.root })).stdout, 'export const a = 2;\n');
  assert.equal((await runProcess('git', ['branch', '--show-current'], { cwd: value.root })).stdout.trim(), 'main');
  await assert.rejects(integrateImport({ repoRoot: value.root, importId: value.importId, branchName: 'retry', confirmed: true }), { code: 'INTEGRATION_NOT_REVIEWED' });
  const review = await runProcess(process.execPath, ['bin/relay.mjs', 'review', '--brief', value.importId, '--repo', value.root]);
  assert.equal(JSON.parse(review.stdout).lifecycle, 'integrated');
  assert.match(JSON.parse(review.stdout).next, /already integrated/i);
});

test('a failed branch commit retains the worktree and leaves the import reviewed', async () => {
  const { root, taskId, importId } = await fixture();
  await runProcess('git', ['config', 'user.name', '   '], { cwd: root });
  const attempt = await runProcess(process.execPath, ['bin/relay.mjs', 'integrate', importId, '--repo', root, '--branch', 'unfinished', '--confirm'], { allowFailure: true });
  const result = JSON.parse(attempt.stdout);
  assert.ok(result.commitError);
  assert.equal(result.commit, null);
  assert.equal(await readFile(path.join(result.integrationRoot, 'src/a.js'), 'utf8'), 'export const a = 2;\n');
  assert.equal((await loadLifecycle(root, taskId, importId)).state, 'reviewed');
  assert.equal(attempt.code, 1);
  await runProcess('git', ['config', 'user.name', 'Local Reviewer'], { cwd: root });
  await runProcess('git', ['commit', '-m', 'manual integration'], { cwd: result.integrationRoot });
  const recovery = await runProcess(process.execPath, ['bin/relay.mjs', 'recover', importId, '--repo', root, '--confirm'], { allowFailure: true });
  assert.equal(recovery.code, 0, recovery.stderr);
  assert.equal(JSON.parse(recovery.stdout).commit, (await runProcess('git', ['rev-parse', 'unfinished'], { cwd: root })).stdout.trim());
  assert.equal((await loadLifecycle(root, taskId, importId)).state, 'integrated');
  await runProcess('git', ['worktree', 'remove', result.integrationRoot], { cwd: root });
});

test('integration refuses a report without staged files before creating a branch', async () => {
  const { root, taskId, importId, head } = await fixture();
  const report = { taskId, importId, stagingRoot: root, stagedFiles: [], lifecycle: 'reviewed', currentHead: head, activeTreeAfter: await fingerprintActiveTree(root) };
  await persistImportReport(root, { taskId, importId, report });
  await assert.rejects(integrateImport({ repoRoot: root, importId, branchName: 'empty', confirmed: true }), { code: 'INTEGRATION_NO_FILES' });
  assert.equal((await runProcess('git', ['branch', '--list', 'empty'], { cwd: root })).stdout, '');
});

test('integrateImport branch mode works when the process cwd is outside the repository', async () => {
  const value = await fixture();
  const branchName = `atb-cwd-${Date.now().toString(36)}`;
  const previous = process.cwd();
  process.chdir(tmpdir());
  try {
    const result = await integrateImport({ repoRoot: value.root, importId: value.importId, mode: 'branch', branchName, confirmed: true });
    assert.match(result.commit, /^[0-9a-f]{40}$/);
  } finally {
    process.chdir(previous);
  }
});

test('integration refuses a missing staging tree even for a deletion-only import', async () => {
  const { root, taskId, importId, head } = await fixture();
  const report = {
    taskId, importId, stagingRoot: path.join(root, 'missing'), lifecycle: 'reviewed', currentHead: head,
    stagedFiles: ['src/a.js'], files: [{ path: 'src/a.js', operation: 'delete' }], activeTreeAfter: await fingerprintActiveTree(root),
  };
  await persistImportReport(root, { taskId, importId, report });
  await assert.rejects(integrateImport({ repoRoot: root, importId, mode: 'in-place', confirmed: true }), { code: 'INTEGRATION_STAGING_CHANGED' });
  assert.equal(await readFile(path.join(root, 'src/a.js'), 'utf8'), 'export const a = 2;\n');
});

test('integration rejects edits observed during the import, even if the tree has not changed since', async () => {
  const { root, taskId, importId } = await fixture();
  const report = JSON.parse(await readFile(path.join(root, '.relay', 'tasks', taskId, 'imports', importId, 'report.json')));
  report.activeWorktreeModifiedByImport = true;
  await persistImportReport(root, { taskId, importId, report });
  await assert.rejects(integrateImport({ repoRoot: root, importId, mode: 'in-place', confirmed: true }), { code: 'INTEGRATION_ACTIVE_TREE_CHANGED' });
});

test('integrateImport refuses active-tree drift before in-place mutation', async () => {
  const value = await fixture();
  await writeFile(path.join(value.root, 'src', 'a.js'), 'changed after review\n');
  await assert.rejects(() => integrateImport({ repoRoot: value.root, importId: value.importId, mode: 'in-place', confirmed: true }), (error) => error?.code === 'INTEGRATION_ACTIVE_TREE_CHANGED');
});

test('integrateImport on legacy .agent-task-bridge import writes updated lifecycle and integration.json to .relay', async () => {
  const { rename, access } = await import('node:fs/promises');
  const { findImportArtifacts } = await import('../src/storage.mjs');
  const value = await fixture();
  await rename(path.join(value.root, '.relay'), path.join(value.root, '.agent-task-bridge'));
  const branchName = `atb-legacy-int-${Date.now().toString(36)}`;

  const result = await integrateImport({ repoRoot: value.root, importId: value.importId, mode: 'branch', branchName, confirmed: true });
  assert.equal(result.lifecycle.state, 'integrated');

  const artifacts = await findImportArtifacts(value.root, value.importId);
  assert.equal(artifacts.lifecycle.state, 'integrated');

  const relayIntegration = JSON.parse(await readFile(path.join(value.root, '.relay', 'tasks', value.taskId, 'imports', value.importId, 'integration.json'), 'utf8'));
  assert.equal(relayIntegration.branchName, branchName);
  await assert.rejects(access(path.join(value.root, '.agent-task-bridge', 'tasks', value.taskId, 'imports', value.importId, 'integration.json')));
});
