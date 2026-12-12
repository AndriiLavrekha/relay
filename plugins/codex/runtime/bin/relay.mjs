#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { exportTask } from '../src/exporter.mjs';
import { importResult } from '../src/importer.mjs';
import { parseTaskCapsule } from '../src/task-capsule.mjs';
import { inspectResultCapsule } from '../src/result-capsule.mjs';
import { findGitRoot } from '../src/repository.mjs';
import { findImportArtifacts, listStoredTasks, loadStoredTask, withImportLock } from '../src/storage.mjs';
import { resolveValidationCommands, runValidation } from '../src/validation.mjs';
import { loadProjectConfig, resolveValidationPolicy } from '../src/config.mjs';
import { formatImportReport, formatReviewReport } from '../src/reporting.mjs';
import { AtbError } from '../src/errors.mjs';
import { createFollowUpCapsule, formatTaskSummary } from '../src/handoff.mjs';
import { briefReview } from '../src/review.mjs';
import { loadLifecycle, loadTaskHistory, writeLifecycle } from '../src/lifecycle.mjs';
import { integrateImport, recoverImport } from '../src/integration.mjs';
import { cleanupImports } from '../src/cleanup.mjs';
import { buildReport, collectMetrics, formatMetrics, projectTranscripts, recordNote } from '../src/metrics.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(await readFile(path.join(here, '..', 'package.json'), 'utf8'));

const VALUES = {
  repo: 'dir', delegation: 'file', out: 'file', 'source-agent': 'name', 'max-tokens': 'n', privacy: 'mode',
  'validation-policy': 'safe|prompt|skip', mode: 'branch|in-place', branch: 'name', dir: 'dir',
  'claude-estimate': 'usd', transcript: 'file',
};
const COMMANDS = {
  help: {},
  export: { required: ['delegation'], options: ['repo', 'out', 'source-agent', 'max-tokens', 'privacy', 'confirm-privacy', 'json'] },
  import: { operand: 'result.zip|reply.md', options: ['repo', 'json', 'brief', 'validation-policy', 'confirm-validation', 'allow-elision'] },
  'task show': { operand: 'task-id', options: ['repo', 'json'] },
  review: { operand: 'import-id', options: ['repo', 'json', 'brief'] },
  'follow-up': { operand: 'import-id', options: ['repo', 'json', 'confirm-privacy'] },
  integrate: { operand: 'import-id', required: ['confirm'], options: ['mode', 'branch', 'repo', 'json'] },
  recover: { operand: 'import-id', required: ['confirm'], options: ['repo', 'json'] },
  cleanup: { operand: 'import-id', optional: true, options: ['confirm', 'repo', 'json'] },
  'inspect-task': { operand: 'task.md', options: ['json'] },
  'inspect-result': { operand: 'result.zip', options: ['json'] },
  validate: { options: ['dir', 'validation-policy', 'confirm-validation', 'json'] },
  status: { options: ['repo', 'json'] },
  metrics: { options: ['json', 'no-scan', 'repo', 'from-hook'] },
  'metrics note': { operand: 'task-id', required: ['claude-estimate'], options: ['repo', 'json'] },
  'metrics collect': { options: ['transcript', 'repo', 'json'] },
  version: {},
};

function optionUsage(name) {
  return VALUES[name] ? `--${name} <${VALUES[name]}>` : `--${name}`;
}

function help() {
  const usage = Object.entries(COMMANDS).map(([command, { operand, optional, required = [], options = [] }]) => {
    const parts = [`  relay ${command}`];
    if (operand) parts.push(optional ? `[<${operand}>]` : `<${operand}>`);
    parts.push(...required.map(optionUsage), ...options.map((name) => `[${optionUsage(name)}]`));
    return parts.join(' ');
  });
  console.log(`Relay ${pkg.version}

Usage:
${usage.join('\n')}

Choose either --json or --brief. Branch integration requires --branch <name>. Use --mode in-place to write locally. Preview cleanup before passing an import ID and --confirm.
Metrics report Claude token cost per delegated task. The plugin uses metrics --from-hook alone.

Optional repo-local defaults live in .relay/config.json with read fallback to .agent-task-bridge/config.json. Supported settings include maxTokens, validationPolicy, extraHostOwnedSteps, validationCommands, validationTimeoutMs, and metricsRates. CLI flags override defaults. An explicit host_owned_steps list replaces extraHostOwnedSteps. See docs/cli.md for output fields and exit codes.`);
}

function parseCommand(command, args) {
  const options = {};
  for (const { required = [], options: allowed = [] } of Object.values(COMMANDS)) {
    for (const name of [...required, ...allowed]) options[name] = { type: VALUES[name] ? 'string' : 'boolean' };
  }
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  } catch (error) {
    if (error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') throw new AtbError('UNKNOWN_OPTION', error.message);
    if (error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      const flagValue = args.some((arg) => arg.includes('=') && options[arg.slice(2, arg.indexOf('='))]?.type === 'boolean');
      throw new AtbError(flagValue ? 'INVALID_ARGUMENT' : 'MISSING_ARGUMENT', error.message);
    }
    throw error;
  }
  const { positionals, values, tokens } = parsed;
  if (command === 'task' || (command === 'metrics' && positionals.length)) command += ` ${positionals.shift() ?? ''}`;
  if (!Object.hasOwn(COMMANDS, command)) throw new AtbError('UNKNOWN_COMMAND', `Unknown command: ${command.trim()}`);
  const { operand, optional, required = [], options: allowed = [] } = COMMANDS[command];
  const seen = new Set();
  for (const { kind, name, value } of tokens) {
    if (kind !== 'option') continue;
    if (!allowed.includes(name) && !required.includes(name)) throw new AtbError('UNKNOWN_OPTION', `Unsupported option for ${command}: --${name}`);
    if (seen.has(name)) throw new AtbError('INVALID_ARGUMENT', `Repeated option: --${name}`);
    if (typeof value === 'string' && !value.trim()) throw new AtbError('MISSING_ARGUMENT', `--${name} requires a value`);
    seen.add(name);
  }
  if (positionals.length > (operand ? 1 : 0)) throw new AtbError('INVALID_ARGUMENT', `Too many arguments for ${command}`);
  if (operand && (!optional || values.confirm) && !positionals[0]?.trim()) throw new AtbError('MISSING_ARGUMENT', `${command} requires <${operand}>`);
  for (const key of required) {
    if (values[key] === undefined) throw new AtbError(key === 'confirm' ? 'INTEGRATION_CONFIRMATION_REQUIRED' : 'MISSING_ARGUMENT', `${command} requires ${optionUsage(key)}`);
  }
  if (values.json && values.brief) throw new AtbError('INVALID_ARGUMENT', 'Choose either --json or --brief');
  if (values['from-hook'] && seen.size > 1) throw new AtbError('INVALID_ARGUMENT', 'Use --from-hook alone');
  if (values.mode === 'in-place' && values.branch) throw new AtbError('INVALID_ARGUMENT', 'Use --branch only in branch mode');
  if (command === 'integrate' && (values.mode ?? 'branch') === 'branch' && !values.branch) throw new AtbError('MISSING_ARGUMENT', 'Branch mode requires --branch <name>');
  return { command, args: values, operand: positionals[0] };
}

async function main() {
  const [name, ...rest] = process.argv.slice(2);
  const alias = !name || ['--help', '-h'].includes(name) ? 'help' : ['--version', '-v'].includes(name) ? 'version' : name;
  const { command, args, operand } = parseCommand(alias, rest);
  if (command === 'help') return help();
  if (command === 'version') return console.log(pkg.version);
  if (command === 'export') {
    const result = await exportTask({
      repoRoot: args.repo,
      delegationPath: args.delegation,
      outPath: args.out,
      sourceAgent: args['source-agent'] ?? 'unknown',
      maxTokens: args['max-tokens'],
      privacyPolicy: args.privacy ?? 'default',
      privacyConfirmed: args['confirm-privacy'] === true,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'import') {
    const report = await importResult({
      repoRoot: args.repo,
      resultPath: operand,
      validationPolicy: args['validation-policy'],
      validationConfirmed: args['confirm-validation'] === true,
      allowElision: args['allow-elision'] === true,
    });
    if (args.brief) {
      const review = report.reviewPath ? JSON.parse(await readFile(report.reviewPath, 'utf8')) : null;
      console.log(JSON.stringify(briefReview(review, report), null, 2));
      return;
    }
    console.log(args.json ? JSON.stringify(report, null, 2) : formatImportReport(report));
    return;
  }
  if (command === 'inspect-task') {
    const parsed = parseTaskCapsule(await readFile(path.resolve(operand), 'utf8'));
    console.log(JSON.stringify({ manifest: parsed.manifest, delegation: parsed.delegation, files: parsed.files.map(({ content, ...meta }) => meta) }, null, 2));
    return;
  }
  if (command === 'inspect-result') {
    const parsed = await inspectResultCapsule(path.resolve(operand));
    console.log(JSON.stringify({ manifest: parsed.manifest, report: parsed.report, files: parsed.files.map(({ content, ...meta }) => meta) }, null, 2));
    return;
  }
  if (command === 'validate') {
    const dir = path.resolve(args.dir ?? process.cwd());
    const config = await loadProjectConfig(dir);
    const policy = resolveValidationPolicy(args['validation-policy'], config);
    const commands = await resolveValidationCommands(dir, config);
    const result = await runValidation(dir, commands, {
      policy,
      confirmed: args['confirm-validation'] === true,
      timeoutMs: config.validationTimeoutMs ?? undefined,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.passed === false) process.exitCode = 1;
    return;
  }
  if (command === 'status') {
    const root = await findGitRoot(args.repo ?? process.cwd());
    console.log(JSON.stringify(await listStoredTasks(root), null, 2));
    return;
  }
  if (command === 'task show') {
    const taskId = operand;
    const root = await findGitRoot(args.repo ?? process.cwd());
    const task = await loadStoredTask(root, taskId);
    const { latest: lifecycle } = await loadTaskHistory(root, taskId);
    const summary = formatTaskSummary({ manifest: task.manifest, delegation: task.delegation, lifecycle: lifecycle?.state ?? 'exported', contextSummary: task.manifest.context });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  if (command === 'review') {
    const importId = operand;
    const root = await findGitRoot(args.repo ?? process.cwd());
    const artifacts = await findImportArtifacts(root, importId);
    if (!artifacts?.review) throw new AtbError('IMPORT_NOT_FOUND', `Review not found for import: ${importId}`);
    const review = artifacts.review;
    if (artifacts.lifecycle) review.lifecycle = artifacts.lifecycle.state;
    if (args.brief) console.log(JSON.stringify(briefReview(review, artifacts.report), null, 2));
    else console.log(args.json ? JSON.stringify(review, null, 2) : formatReviewReport(review));
    return;
  }
  if (command === 'follow-up') {
    const root = await findGitRoot(args.repo ?? process.cwd());
    const result = await withImportLock(root, operand, async (artifacts) => {
      if (!artifacts.review) throw new AtbError('IMPORT_NOT_FOUND', `Review not found for import: ${operand}`);
      const lifecycle = await loadLifecycle(root, artifacts.taskId, operand);
      const exported = await createFollowUpCapsule({ repoRoot: root, importId: operand, review: artifacts.review, privacyConfirmed: args['confirm-privacy'] === true });
      if (lifecycle) {
        const event = { state: lifecycle.state, at: new Date().toISOString(), continuationOf: exported.taskId };
        await writeLifecycle(root, { ...lifecycle, events: [...(lifecycle.events ?? []), event] });
      }
      return exported;
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'cleanup') {
    const repoRoot = await findGitRoot(args.repo ?? process.cwd());
    const rows = await cleanupImports({ repoRoot, importId: operand, confirmed: args.confirm === true });
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (command === 'recover') {
    const repoRoot = await findGitRoot(args.repo ?? process.cwd());
    console.log(JSON.stringify(await recoverImport({ repoRoot, importId: operand, confirmed: args.confirm === true }), null, 2));
    return;
  }
  if (command === 'integrate') {
    const root = await findGitRoot(args.repo ?? process.cwd());
    const result = await integrateImport({
      repoRoot: root,
      importId: operand,
      mode: args.mode ?? 'branch',
      branchName: args.branch,
      confirmed: args.confirm === true,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.commitError) process.exitCode = 1;
    return;
  }
  if (command === 'metrics' || command === 'metrics collect' || command === 'metrics note') {
    if (args['from-hook']) { // Claude Code Stop hook: stdin is {transcript_path, cwd}. Must never fail or slow the session.
      try {
        let input = ''; for await (const chunk of process.stdin) input += chunk;
        const { transcript_path: transcript, cwd } = JSON.parse(input);
        if (transcript) await collectMetrics(await findGitRoot(cwd ?? process.cwd()), [transcript]);
      } catch { /* metrics are best-effort */ }
      return;
    }
    const root = await findGitRoot(args.repo ?? process.cwd());
    if (command === 'metrics collect') {
      const transcript = args.transcript;
      const files = transcript ? [transcript] : await projectTranscripts(root);
      console.log(JSON.stringify(await collectMetrics(root, files), null, 2));
      return;
    }
    if (command === 'metrics note') {
      const estimate = args['claude-estimate'];
      await recordNote(root, operand, Number(estimate));
      console.log(JSON.stringify({ taskId: operand, claudeEstimateUsd: Number(estimate) }, null, 2));
      return;
    }
    if (!args['no-scan']) await collectMetrics(root, await projectTranscripts(root));
    const report = await buildReport(root);
    console.log(args.json ? JSON.stringify(report, null, 2) : formatMetrics(report));
    return;
  }
  throw new AtbError('UNKNOWN_COMMAND', `Unknown command: ${command}`);
}

main().catch((error) => {
  const payload = error instanceof AtbError ? { error: error.code, message: error.message, details: error.details } : { error: error?.code ?? 'UNEXPECTED', message: error?.message ?? String(error) };
  console.error(JSON.stringify(payload, null, 2));
  process.exitCode = 1;
});
