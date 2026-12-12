import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, access, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess } from '../src/process.mjs';
import { exportTask } from '../src/exporter.mjs';
import { createZip } from '../src/zip.mjs';
import { importResult } from '../src/importer.mjs';
import { integrateImport } from '../src/integration.mjs';
import { formatImportReport } from '../src/reporting.mjs';
import { AtbError } from '../src/errors.mjs';

async function exists(file) { try { await access(file); return true; } catch { return false; } }

async function worktreePaths(root) {
  const { stdout } = await runProcess('git', ['worktree', 'list', '--porcelain'], { cwd: root });
  return stdout.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
}

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function makeRepo() {
  const root = await mkdtemp(path.join(tmpdir(), 'atb-import-'));
  await runProcess('git', ['init', '-b', 'main'], { cwd: root });
  await runProcess('git', ['config', 'user.email', 'test@example.invalid'], { cwd: root });
  await runProcess('git', ['config', 'user.name', 'ATB Test'], { cwd: root });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'import-fixture' }));
  await writeFile(path.join(root, 'src', 'a.js'), 'export const a = 1;\n');
  await runProcess('git', ['add', '.'], { cwd: root });
  await runProcess('git', ['commit', '-m', 'initial'], { cwd: root });
  const delegationPath = path.join(root, 'delegation.json');
  await writeFile(delegationPath, JSON.stringify({
    objective: 'Change module a', work_unit: 'Modify a and optionally add modules', work_type: 'code', editable_scope: ['src/**'],
    acceptance_criteria: ['src/a.js is staged'],
    files: { editable: ['src/a.js'], reference: [], contract: [], validation: [], configuration: ['package.json'] }
  }));
  const task = await exportTask({ repoRoot: root, delegationPath, sourceAgent: 'claude-code' });
  return { root, task };
}

async function resultZip(root, task, files, baseCommit = task.manifest.project.base_commit) {
  const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify({
    atb_protocol: '1.0', capsule_type: 'result', task_id: task.taskId, source_base_commit: baseCommit,
    result_type: 'code', summary: 'candidate', files: files.map(({ path, operation }) => ({ path, operation })),
    validation: { executed: [], not_executed: [] }, assumptions: [], unresolved: []
  })) }];
  for (const file of files) if (file.operation !== 'delete') entries.push({ name: `files/${file.path}`, data: Buffer.from(file.content) });
  const zipPath = path.join(root, `result-${Math.random().toString(16).slice(2)}.zip`);
  await writeFile(zipPath, createZip(entries));
  return zipPath;
}

test('importResult stages clean and expected-new files without mutating the active worktree', async () => {
  const { root, task } = await makeRepo();
  const zip = await resultZip(root, task, [
    { path: 'src/a.js', operation: 'modify', content: 'export const a = 2;\n' },
    { path: 'src/new.js', operation: 'create', content: 'export const n = 1;\n' },
  ]);
  const before = await readFile(path.join(root, 'src', 'a.js'), 'utf8');
  const report = await importResult({ repoRoot: root, resultPath: zip });
  assert.equal(report.taskId, task.taskId);
  assert.equal(report.repositoryBaseChanged, false);
  assert.deepEqual(report.files.map((f) => [f.path, f.status]), [
    ['src/a.js', 'CLEAN_UNCHANGED'],
    ['src/new.js', 'NEW_EXPECTED'],
  ]);
  assert.equal(await readFile(path.join(root, 'src', 'a.js'), 'utf8'), before);
  assert.equal(await readFile(path.join(report.stagingRoot, 'src', 'a.js'), 'utf8'), 'export const a = 2;\n');
  assert.equal(await readFile(path.join(report.stagingRoot, 'src', 'new.js'), 'utf8'), 'export const n = 1;\n');
  assert.equal(report.stagedFiles.length, 2);
  const review = JSON.parse(await readFile(report.reviewPath, 'utf8'));
  assert.deepEqual(review.changedFiles, [{ status: 'M', path: 'src/a.js' }, { status: 'A', path: 'src/new.js' }]);
  assert.match(review.diffStat, /src\/new.js/);
  assert.equal(review.legacy_integrity, true);
  assert.equal(review.partial, true);
  assert.match(formatImportReport(report), /legacy_integrity/);
  assert.equal(report.acceptance.criteria[0].status, 'verified');
  assert.deepEqual(report.lifecycleHistory, ['inspected', 'staged', 'reviewed']);
});

test('integration checks every staged file before it writes to the active tree', async () => {
  const { root, task } = await makeRepo();
  const zip = await resultZip(root, task, [
    { path: 'src/a.js', operation: 'modify', content: 'export const a = 2;\n' },
    { path: 'src/new.js', operation: 'create', content: 'export const n = 1;\n' },
  ]);
  const report = await importResult({ repoRoot: root, resultPath: zip });
  const staged = path.join(report.stagingRoot, 'src/new.js');
  await writeFile(staged, 'edited later');
  const integrate = () => integrateImport({ repoRoot: root, importId: report.importId, confirmed: true, mode: 'in-place' });
  await assert.rejects(integrate(), { code: 'INTEGRATION_STAGING_CHANGED' });
  assert.equal(await readFile(path.join(root, 'src/a.js'), 'utf8'), 'export const a = 1;\n');
  assert.equal(await exists(path.join(root, 'src/new.js')), false);
  await writeFile(staged, 'export const n = 1;\n');
  assert.equal((await integrate()).lifecycle.state, 'integrated');
  assert.equal(await readFile(path.join(root, 'src/new.js'), 'utf8'), 'export const n = 1;\n');
  const show = await runProcess(process.execPath, ['bin/relay.mjs', 'task', 'show', task.taskId, '--repo', root]);
  assert.equal(JSON.parse(show.stdout).lifecycle, 'integrated');
});

test('review separates local edits, proposed files and validation output', async () => {
  const { root } = await makeRepo();
  await writeFile(path.join(root, 'src/local.js'), 'local only\n');
  await writeFile(path.join(root, 'package.json'), '{"name":"changed"}');
  await writeFile(path.join(root, '.relay', 'config.json'), JSON.stringify({
    validationCommands: [{ name: 'generate', command: 'node', args: ['-e', "require('fs').writeFileSync('generated.txt', 'report')"] }],
  }));
  const task = await exportTask({ repoRoot: root, delegationRequest: {
    objective: 'Adjust files', work_unit: 'Update local', editable_scope: ['src/**'],
    files: { editable: ['src/a.js', 'src/local.js'], configuration: ['package.json'] },
  } });
  const resultPath = await resultZip(root, task, [
    { path: 'src/a.js', operation: 'delete' },
    { path: 'src/local.js', operation: 'modify', content: 'updated\n' },
  ]);
  const report = await importResult({ repoRoot: root, resultPath });
  const review = JSON.parse(await readFile(report.reviewPath, 'utf8'));
  assert.deepEqual(review.changedFiles, [{ path: 'src/a.js', status: 'D' }, { path: 'src/local.js', status: 'M' }]);
  assert.deepEqual(review.localChanges.map((f) => f.path), ['package.json', 'src/local.js']);
  assert.deepEqual(review.validationChanges.map((f) => f.path), ['generated.txt']);
  assert.doesNotMatch(review.diffStat, /generated.txt|package.json/);
  assert.equal(report.validation.passed, true);
});

test('cleanup previews and removes only owned, unchanged and completed staging trees', async () => {
  const { root, task } = await makeRepo();
  const resultPath = await resultZip(root, task, [{ path: 'src/a.js', operation: 'modify', content: 'updated\n' }]);
  const report = await importResult({ repoRoot: root, resultPath });
  const { cleanupImports } = await import('../src/cleanup.mjs');
  const cleanup = (confirmed = false) => cleanupImports({ repoRoot: root, importId: report.importId, confirmed });
  assert.equal((await cleanup(true))[0].eligible, false);
  assert.ok(await exists(report.stagingRoot));
  await integrateImport({ repoRoot: root, importId: report.importId, confirmed: true, mode: 'in-place' });
  await assert.rejects(cleanupImports({ repoRoot: root, confirmed: true }), { code: 'MISSING_ARGUMENT' });
  const [preview] = await cleanupImports({ repoRoot: root });
  assert.equal(preview.taskId, task.taskId);
  assert.equal(preview.ageDays, 0);
  assert.equal(preview.eligible, true);
  assert.equal(preview.removed, false);
  const edit = path.join(report.stagingRoot, 'src/a.js');
  await writeFile(edit, 'manual\n');
  assert.equal((await cleanup(true))[0].eligible, false);
  assert.equal(await readFile(edit, 'utf8'), 'manual\n');
  await writeFile(edit, 'updated\n');
  const extra = path.join(report.stagingRoot, 'private.txt');
  await writeFile(extra, 'manual\n');
  assert.equal((await cleanup(true))[0].eligible, false);
  await rm(extra);
  const journal = path.join(path.dirname(report.reportPath), 'integration-pending.json');
  await writeFile(journal, '{}');
  assert.equal((await cleanup(true))[0].eligible, false);
  await rm(journal);
  assert.equal((await cleanup(true))[0].removed, true);
  assert.equal(await exists(report.stagingRoot), false);
  assert.equal((await cleanup(true))[0].removed, false);
  assert.equal(await exists(report.receiptPath), true);
  assert.equal(await readFile(path.join(root, 'src/a.js'), 'utf8'), 'updated\n');
});

test('importResult records observed active-tree invariance before and after staging', async () => {
  const { root, task } = await makeRepo();
  const zip = await resultZip(root, task, [
    { path: 'src/a.js', operation: 'modify', content: 'export const a = 2;\n' },
  ]);

  const report = await importResult({ repoRoot: root, resultPath: zip });
  const savedReport = JSON.parse(await readFile(report.reportPath, 'utf8'));

  assert.equal(report.activeWorktreeModifiedByImport, false);
  assert.deepEqual(
    { pathSetHash: report.activeTreeAfter.pathSetHash, files: report.activeTreeAfter.files },
    { pathSetHash: report.activeTreeBefore.pathSetHash, files: report.activeTreeBefore.files }
  );
  assert.equal(typeof report.activeTreeBefore.durationMs, 'number');
  assert.deepEqual(savedReport.activeTreeBefore, report.activeTreeBefore);
  assert.deepEqual(savedReport.activeTreeAfter, report.activeTreeAfter);
  assert.equal(savedReport.activeWorktreeModifiedByImport, false);
});

test('importResult persists observed active-tree invariance when reconstruction fails', async (t) => {
  const { root, task } = await makeRepo();
  const external = await mkdtemp(path.join(tmpdir(), 'atb-import-reconstruction-target-'));
  t.after(() => rm(external, { force: true, recursive: true }));
  await writeFile(path.join(external, 'a.js'), 'export const a = 1;\n');
  await rm(path.join(root, 'src'), { force: true, recursive: true });
  try {
    await symlink(external, path.join(root, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`Platform cannot create a reconstruction reparse-point fixture: ${error.message}`);
    return;
  }
  const zip = await resultZip(root, task, [
    { path: 'src/a.js', operation: 'modify', content: 'export const a = 2;\n' },
  ]);
  const importsRoot = path.join(root, '.relay', 'tasks', task.taskId, 'imports');

  await assert.rejects(
    () => importResult({ repoRoot: root, resultPath: zip }),
    (error) => error.code === 'UNSAFE_WORKING_TREE_PATH'
  );

  assert.equal(await exists(importsRoot), true);
  const [importId] = await readdir(importsRoot);
  const savedReport = JSON.parse(await readFile(path.join(importsRoot, importId, 'report.json'), 'utf8'));
  assert.equal(savedReport.error.code, 'UNSAFE_WORKING_TREE_PATH');
  assert.equal(savedReport.activeWorktreeModifiedByImport, false);
  assert.equal(savedReport.activeTreeBefore.pathSetHash, savedReport.activeTreeAfter.pathSetHash);
});

test('importResult reconstructs selected local drift and excludes unrelated out-of-scope files', async () => {
  const { root, task } = await makeRepo();
  await writeFile(path.join(root, 'src', 'a.js'), 'export const a = 99; // local\n');
  await writeFile(path.join(root, 'README.md'), 'local readme\n');
  const zip = await resultZip(root, task, [
    { path: 'src/a.js', operation: 'modify', content: 'export const a = 2;\n' },
    { path: 'README.md', operation: 'modify', content: 'model readme\n' },
  ]);
  const report = await importResult({ repoRoot: root, resultPath: zip });
  assert.deepEqual(report.files.map((f) => [f.path, f.status]), [
    ['src/a.js', 'LOCAL_CHANGED'],
    ['README.md', 'OUT_OF_SCOPE'],
  ]);
  assert.equal(await readFile(path.join(report.stagingRoot, 'src', 'a.js'), 'utf8'), 'export const a = 99; // local\n');
  assert.equal(await exists(path.join(report.stagingRoot, 'README.md')), false);
  assert.equal(report.stagedFiles.length, 0);
  assert.equal(await exists(report.candidateRoot), true);
  assert.equal(await readFile(path.join(report.candidateRoot, 'src', 'a.js'), 'utf8'), 'export const a = 2;\n');
});

test('importResult rejects a result whose source baseline does not match the stored task', async () => {
  const { root, task } = await makeRepo();
  const zip = await resultZip(root, task, [{ path: 'src/a.js', operation: 'modify', content: 'x\n' }], 'b'.repeat(40));
  await assert.rejects(() => importResult({ repoRoot: root, resultPath: zip }), /base|baseline|commit|task/i);
});

test('importResult records a rejected lifecycle for an invalid result without copying result payload metadata', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'relay-first-import-'));
  await runProcess('git', ['init', '-b', 'main'], { cwd: root });
  const resultPath = path.join(root, 'invalid-result.zip');
  await writeFile(resultPath, createZip([{ name: 'manifest.json', data: Buffer.from('{ not json') }]));

  await assert.rejects(
    () => importResult({ repoRoot: root, resultPath }),
    (error) => error.code === 'INVALID_RESULT_MANIFEST'
  );

  const rejectedRoot = path.join(root, '.relay', 'imports');
  const [importId] = await readdir(rejectedRoot);
  const report = JSON.parse(await readFile(path.join(rejectedRoot, importId, 'report.json'), 'utf8'));
  assert.equal(report.lifecycle, 'rejected');
  assert.equal(report.error.code, 'INVALID_RESULT_MANIFEST');
  assert.equal('resultSummary' in report, false);
  assert.equal('files' in report, false);
  const ignored = await runProcess('git', ['check-ignore', '.relay/imports'], { cwd: root, allowFailure: true });
  assert.equal(ignored.code, 0);
});

test('importResult records a failed staging-location lifecycle without creating a repository worktree', async () => {
  const { root, task } = await makeRepo();
  const zip = await resultZip(root, task, [{ path: 'src/a.js', operation: 'modify', content: 'export const a = 2;\n' }]);
  const stagingDir = path.join(root, 'unsafe-staging');

  await assert.rejects(
    () => importResult({ repoRoot: root, resultPath: zip, stagingDir }),
    (error) => error.code === 'UNSAFE_STAGING_LOCATION'
  );

  const importsRoot = path.join(root, '.relay', 'tasks', task.taskId, 'imports');
  const [importId] = await readdir(importsRoot);
  const report = JSON.parse(await readFile(path.join(importsRoot, importId, 'report.json'), 'utf8'));
  assert.equal(report.lifecycle, 'failed');
  assert.equal(report.error.code, 'UNSAFE_STAGING_LOCATION');
  assert.equal(report.stagingRoot, null);
  assert.equal((await worktreePaths(root)).filter((worktree) => path.resolve(worktree) !== path.resolve(root) && isInside(root, worktree)).length, 0);
});

test('formatImportReport describes lifecycle, staging, exclusions, and observed active-tree outcome', () => {
  const text = formatImportReport({
    taskId: 'atb_x',
    lifecycle: 'reviewed',
    resultStatus: 'legacy',
    sourceBaseCommit: 'a'.repeat(40),
    currentHead: 'a'.repeat(40),
    repositoryBaseChanged: false,
    stagingRoot: '/tmp/stage',
    stagingRetained: true,
    excludedPaths: ['src/missing.js'],
    files: [],
    conflicts: [],
    validation: { passed: true, partial: false, blocked: false, results: [] },
    acceptance: {
      criteria: [{ id: 'criterion-1', text: 'src/a.js is staged', workerClaim: 'worker claim', localEvidence: ['Bridge staged returned file src/a.js.'], status: 'verified' }],
      overallStatus: 'verified',
    },
    activeWorktreeModifiedByImport: false,
  });

  assert.match(text, /Lifecycle: reviewed/);
  assert.match(text, /Result status: legacy/);
  assert.match(text, /Staging outcome: retained/);
  assert.match(text, /Excluded working-tree paths: 1/);
  assert.match(text, /Active-tree comparison: unchanged/);
  assert.match(text, /Worker claims:/);
  assert.match(text, /Acceptance criteria:/);
  assert.match(text, /criterion-1: VERIFIED/);
});

test('formatImportReport does not claim an unobserved active worktree is clean', () => {
  const text = formatImportReport({
    taskId: 'atb_x', lifecycle: 'rejected', resultStatus: null,
    stagingRoot: null, stagingRetained: false, files: [], conflicts: [], validation: null,
    activeWorktreeModifiedByImport: null,
  });

  assert.match(text, /Active-tree comparison: not observed/);
  assert.doesNotMatch(text, /No changes have been applied to the active worktree/);
  assert.doesNotMatch(text, /WARNING: active worktree was modified/);
});

test('importResult persists an interrupted lifecycle for a pre-aborted signal', async () => {
  const { root, task } = await makeRepo();
  const zip = await resultZip(root, task, [{ path: 'src/a.js', operation: 'modify', content: 'export const a = 2;\n' }]);
  const controller = new AbortController();
  const abortError = new AtbError('ABORT_ERR', 'Test import cancellation');
  controller.abort(abortError);

  await assert.rejects(
    () => importResult({ repoRoot: root, resultPath: zip, signal: controller.signal }),
    (error) => error === abortError
  );

  const importsRoot = path.join(root, '.relay', 'imports');
  const [importId] = await readdir(importsRoot);
  const report = JSON.parse(await readFile(path.join(importsRoot, importId, 'report.json'), 'utf8'));
  assert.equal(report.lifecycle, 'interrupted');
  assert.equal(report.error.code, 'ABORT_ERR');
  assert.equal(report.stagingRoot, null);
  assert.equal(report.cleanup, null);
});

test('importResult normalizes a reasonless pre-abort to ABORT_ERR', async () => {
  const { root, task } = await makeRepo();
  const zip = await resultZip(root, task, [{ path: 'src/a.js', operation: 'modify', content: 'export const a = 2;\n' }]);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => importResult({ repoRoot: root, resultPath: zip, signal: controller.signal }),
    (error) => error.code === 'ABORT_ERR'
  );
});


test('importResult falls back to legacy .agent-task-bridge tasks exported on v0.3.x', async () => {
  const { root, task } = await makeRepo();
  const { rename } = await import('node:fs/promises');
  await rename(path.join(root, '.relay'), path.join(root, '.agent-task-bridge'));
  const { listStoredTasks, loadStoredTask } = await import('../src/storage.mjs');
  assert.deepEqual((await listStoredTasks(root)).map((t) => t.taskId), [task.taskId]);
  assert.equal((await loadStoredTask(root, task.taskId)).manifest.task_id, task.taskId);

  const zip = await resultZip(root, task, [{ path: 'src/a.js', operation: 'modify', content: 'export const a = 42;\n' }]);
  const report = await importResult({ repoRoot: root, resultPath: zip, validationPolicy: 'skip' });
  assert.equal(report.taskId, task.taskId);
  assert.deepEqual(report.stagedFiles, ['src/a.js']);
});
