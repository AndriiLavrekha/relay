#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/process.mjs';
import { createZip } from '../src/zip.mjs';
import { sha256Text } from '../src/hash.mjs';
import { cleanupIsolatedStaging } from '../src/staging.mjs';
import { checkCommands, installPackage } from './check-package.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const providers = ['claude-code', 'codex', 'gemini'];
const workspace = await mkdtemp(path.join(tmpdir(), 'relay smoke '));
const fixture = path.join(workspace, 'fixture');
const delegation = path.join(workspace, 'delegation.json');
const git = async (...args) => (await runProcess('git', args, { cwd: fixture })).stdout;
const cli = async (entry, ...args) => (await runProcess(process.execPath, [entry, ...args], { cwd: fixture })).stdout;
const providerCli = (installed, provider) => path.join(installed, 'plugins', provider, 'runtime', 'bin', 'relay.mjs');

function payloads(value) {
  return [
    { path: 'src/value.js', data: `export function value() { return ${value}; }\n` },
    { path: 'test/value.test.js', data: `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../src/value.js';\ntest('value is ${value}', () => assert.equal(value(), ${value}));\n` },
  ];
}

async function makeFixture() {
  await mkdir(fixture);
  await git('init', '-b', 'main');
  await git('config', 'user.email', 'smoke@example.invalid');
  await git('config', 'user.name', 'Relay Smoke');
  await git('config', 'core.autocrlf', 'false');
  await writeFile(path.join(fixture, 'package.json'), JSON.stringify({
    name: 'relay-smoke-fixture',
    type: 'module',
    scripts: { lint: 'node --check src/value.js', test: 'node --test', build: 'node -e "process.exit(0)"' },
  }));
  for (const file of payloads(1)) {
    await mkdir(path.join(fixture, path.dirname(file.path)));
    await writeFile(path.join(fixture, file.path), file.data);
  }
  await git('add', '.');
  await git('commit', '-m', 'initial');
}

function workerResult(task, files, transport) {
  const summary = 'Updated the implementation and test.';
  const report = `# Summary\n${summary}\n`;
  if (transport === 'text-reply') {
    const marker = (name) => `<<<ATB_${name}:${task.file_boundary}>>>`;
    return [
      marker('RESULT'), 'status: complete', `summary: ${summary}`,
      ...files.flatMap((file) => [`${marker('FILE')} ${file.path}`, file.data.trimEnd(), marker('END')]),
      marker('REPORT'), report, marker('END'),
    ].join('\n');
  }
  const legacy = transport === 'legacy';
  const manifest = {
    atb_protocol: '1.0', capsule_type: 'result', task_id: task.task_id,
    source_base_commit: task.project.base_commit, result_type: 'code', summary,
    ...(!legacy && { schema_version: '1.1', hash_algorithm: 'sha256', status: 'complete' }),
    files: files.map((file) => ({
      path: file.path, operation: 'modify',
      ...(!legacy && { sha256: sha256Text(file.data), size_bytes: Buffer.byteLength(file.data) }),
    })),
  };
  return createZip([
    { name: 'manifest.json', data: JSON.stringify(manifest) },
    { name: 'REPORT.md', data: report },
    ...files.map(({ path, data }) => ({ name: `files/${path}`, data })),
  ]);
}

async function runCrossProviderFlow(installed, from, to, transport, value) {
  const canonical = path.join(installed, 'bin', 'relay.mjs');
  const importer = providerCli(installed, to);
  const files = payloads(value);
  await writeFile(delegation, JSON.stringify({
    objective: `Change the fixture value from one to ${value}.`,
    work_unit: `Update the value implementation and unit test to ${value}.`,
    work_type: 'code', editable_scope: ['src/**', 'test/**'],
    acceptance_criteria: ['src/value.js is staged', 'Tests pass'],
    files: { editable: files.map((file) => file.path), validation: ['package.json'] },
  }));
  const exported = JSON.parse(await cli(providerCli(installed, from), 'export', '--delegation', delegation, '--source-agent', from));
  const task = JSON.parse(await cli(canonical, 'inspect-task', exported.outputPath)).manifest;
  assert.equal(task.task_id, exported.taskId);
  assert.equal(task.source_agent, from);
  const result = path.join(workspace, transport === 'text-reply' ? 'reply.md' : 'result.zip');
  await writeFile(result, workerResult(task, files, transport));
  const report = JSON.parse(await cli(importer, 'import', result, '--json'));
  try {
    const inspected = JSON.parse(await cli(canonical, 'inspect-result', report.replyCapsulePath ?? result));
    assert.equal(inspected.manifest.task_id, task.task_id);
    assert.equal(inspected.manifest.schema_version, transport === 'legacy' ? '1.0' : '1.1');
    assert.equal(inspected.files.length, files.length);
    assert.equal(report.transport, transport === 'legacy' ? 'zip' : transport);
    assert.equal(report.activeWorktreeModifiedByImport, false);
    assert.deepEqual(report.files.map((file) => file.status), ['CLEAN_UNCHANGED', 'CLEAN_UNCHANGED']);
    assert.equal(report.conflicts.length, 0);
    assert.equal(report.validation.partial, false);
    assert.deepEqual(report.validation.results.map((item) => [item.name, item.status]), [['lint', 'PASS'], ['test', 'PASS'], ['build', 'PASS']]);
    const review = JSON.parse(await cli(importer, 'review', report.importId, '--json'));
    assert.equal(review.lifecycle, 'reviewed');
    assert.equal(review.legacy_integrity, transport === 'legacy');
    assert.equal(review.validation.passed, true);
    const branch = `smoke-${value}`;
    const integration = JSON.parse(await cli(importer, 'integrate', report.importId, '--mode', 'branch', '--branch', branch, '--confirm'));
    assert.equal(integration.lifecycle.state, 'integrated');
    assert.equal(integration.commit, (await git('rev-parse', branch)).trim());
    assert.equal(integration.integrationRoot, null);
    for (const file of files) assert.equal(await git('show', `${branch}:${file.path}`), file.data);
    assert.equal((await git('rev-parse', 'HEAD')).trim(), task.project.base_commit);
    assert.equal((await git('branch', '--show-current')).trim(), 'main');
    assert.equal(await git('status', '--porcelain'), '');
    return { from, to, transport, commit: integration.commit };
  } finally {
    const cleanup = await cleanupIsolatedStaging({ repoRoot: fixture, stagingRoot: report.stagingRoot });
    assert.ok(cleanup.removed, JSON.stringify(cleanup.errors));
  }
}

try {
  const installed = await installPackage(projectRoot, workspace);
  await makeFixture();
  checkCommands(await cli(path.join(installed, 'bin', 'relay.mjs'), 'help'));
  const version = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')).version;
  const flows = [];
  for (const from of providers) {
    const entry = providerCli(installed, from);
    assert.equal((await cli(entry, 'version')).trim(), version);
    for (const to of providers) {
      if (from === to) continue;
      for (const transport of ['zip', 'text-reply']) {
        flows.push(await runCrossProviderFlow(installed, from, to, transport, flows.length + 2));
      }
    }
  }
  flows.push(await runCrossProviderFlow(installed, 'claude-code', 'codex', 'legacy', flows.length + 2));
  assert.equal(flows.length, 13);
  console.log(JSON.stringify({ smoke: 'PASS', version, flows }, null, 2));
} finally {
  await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
}
