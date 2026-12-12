import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess } from '../src/process.mjs';
import { cleanupIsolatedStaging } from '../src/staging.mjs';

const cli = (...args) => runProcess(process.execPath, ['bin/relay.mjs', ...args], { allowFailure: true });
async function json(...args) {
  const result = await cli(...args);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('CLI rejects bad arguments before repository operations with one structured error', async () => {
  for (const [expected, ...args] of [
    ['UNKNOWN_OPTION', 'version', '--typo'],
    ['UNKNOWN_OPTION', 'validate', '--repo', '.'],
    ['MISSING_ARGUMENT', 'export', '--delegation', '--json'],
    ['MISSING_ARGUMENT', 'cleanup', '--confirm'],
    ['MISSING_ARGUMENT', 'task', 'show'],
    ['MISSING_ARGUMENT', 'metrics', 'note', 'demo', '--claude-estimate'],
    ['INVALID_ARGUMENT', 'review', '--brief', 'abc', '--json'],
    ['INVALID_ARGUMENT', 'status', 'extra'],
    ['INVALID_ARGUMENT', 'status', '--json=false'],
    ['INVALID_ARGUMENT', 'status', '--repo', 'a', '--repo', 'b'],
    ['INVALID_ARGUMENT', 'integrate', 'abc', '--mode', 'in-place', '--branch', 'work', '--confirm'],
    ['UNKNOWN_COMMAND', 'metrics', 'missing'],
  ]) {
    const result = await cli(...args);
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr);
    assert.equal(error.error, expected, args.join(' '));
    assert.ok(error.message);
  }
});

test('help covers the published CLI matrix and aliases', async () => {
  const help = (await cli('help')).stdout;
  const guide = await readFile('docs/cli.md', 'utf8');
  for (const line of help.split('\n').filter((s) => s.startsWith('  relay '))) {
    const name = line.match(/^  relay ([a-z-]+(?: (?:show|note|collect))?)/)[1];
    assert.ok(guide.includes('`relay ' + name + '`'), name);
  }
  assert.match(help, /relay recover/);
  assert.match(help, /relay cleanup/);
  assert.equal((await cli('--help')).stdout, help);
  assert.equal((await cli('-v')).stdout, (await cli('version')).stdout);
});

test('JSON CLI round trip handles flags before operands and subcommands and exposes partial review', async () => {
  const repo = await mkdtemp(path.join(tmpdir(), 'relay-cli-'));
  const root = path.join(repo, 'fixture');
  await mkdir(root);
  await runProcess('git', ['init', '-b', 'main'], { cwd: root });
  await writeFile(path.join(root, 'a.js'), 'export const a = 1;\n');
  await runProcess('git', ['add', '.'], { cwd: root });
  await runProcess('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'base'], { cwd: root });
  const delegation = path.join(repo, 'request.json');
  await writeFile(delegation, JSON.stringify({
    objective: 'Change a', work_unit: 'Update a', editable_scope: ['a.js'], files: { editable: ['a.js'] },
    acceptance_criteria: ['Tests pass'],
  }));
  const task = await json('export', '--json', '--repo', root, '--delegation', delegation);
  assert.equal((await json('inspect-task', task.outputPath)).manifest.task_id, task.taskId);
  assert.equal((await json('task', '--repo', root, 'show', '--json', task.taskId)).lifecycle, 'exported');
  assert.equal((await json('status', '--repo', root))[0].taskId, task.taskId);
  const reply = path.join(repo, 'reply.md');
  const b = task.manifest.file_boundary;
  await writeFile(reply, [`<<<ATB_RESULT:${b}>>>`, `<<<ATB_FILE:${b}>>> a.js`, 'export const a = 2;', `<<<ATB_END:${b}>>>`].join('\n'));
  const report = await json('import', '--repo', root, '--json', '--validation-policy', 'skip', '--allow-elision', reply);
  try {
    assert.equal(report.validation.passed, null);
    assert.equal((await json('inspect-result', report.replyCapsulePath)).manifest.task_id, task.taskId);
    const review = await json('review', '--brief', report.importId, '--repo', root);
    assert.equal(review.partial, true);
    assert.equal(review.validation.skipped, true);
    const retry = await json('follow-up', '--repo', root, '--confirm-privacy', report.importId);
    assert.equal(retry.manifest.continuation_of, report.importId);
    const lifecycle = JSON.parse(await readFile(path.join(path.dirname(report.reportPath), 'lifecycle.json'), 'utf8'));
    assert.equal(lifecycle.events.at(-1).continuationOf, retry.taskId);
    assert.equal((await json('metrics', '--repo', root, 'note', '--claude-estimate', '1.50', task.taskId)).claudeEstimateUsd, 1.5);
    const transcript = path.join(repo, 'empty.jsonl');
    await writeFile(transcript, '');
    assert.equal((await json('metrics', 'collect', '--transcript', transcript, '--repo', root)).collected, 0);
    assert.ok(Array.isArray((await json('metrics', '--repo', root, '--no-scan', '--json')).tasks));
    const inventory = await json('cleanup', '--repo', root);
    assert.equal(inventory.length, 1);
    assert.equal(inventory[0].reason, 'unfinished');
    const recovery = await cli('recover', '--confirm', report.importId, '--repo', root);
    assert.equal(recovery.code, 1);
    assert.equal(JSON.parse(recovery.stderr).error, 'NO_PENDING_INTEGRATION');
    const validation = await json('validate', '--dir', report.stagingRoot);
    assert.equal(validation.passed, null);
    const integration = await json('integrate', '--confirm', report.importId, '--repo', root, '--mode', 'in-place');
    assert.equal(integration.lifecycle.state, 'integrated');
    const [preview] = await json('cleanup', report.importId, '--repo', root);
    assert.equal(preview.eligible, true);
    assert.equal(preview.removed, false);
    const [cleanup] = await json('cleanup', '--confirm', report.importId, '--repo', root);
    assert.equal(cleanup.removed, true);
    assert.equal((await json('cleanup', report.importId, '--repo', root))[0].reason, 'already-absent');
  } finally {
    await cleanupIsolatedStaging({ repoRoot: root, stagingRoot: report.stagingRoot });
  }
});
