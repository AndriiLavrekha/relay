import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AtbError } from './errors.mjs';
import { readOptionalJson, withImportLock, writeAtomicJson } from './storage.mjs';
import { applyStagedFile, fingerprintActiveTree } from './staging.mjs';
import { sha256Buffer } from './hash.mjs';
import { normalizeRepoPath } from './path-safety.mjs';
import { getGitState } from './repository.mjs';
import { runProcess } from './process.mjs';
import { loadLifecycle, transitionLifecycle, writeLifecycle } from './lifecycle.mjs';

function comparableFingerprint(value) {
  return { pathSetHash: value?.pathSetHash ?? null, files: value?.files ?? [] };
}

function validateBranchName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) || value.includes('..') || value.endsWith('/') || value.endsWith('.')) {
    throw new AtbError('INVALID_BRANCH_NAME', `Invalid integration branch name: ${value}`);
  }
  return value;
}

async function assertSafeTarget(root, repoPath) {
  let current = root;
  for (const segment of repoPath.split('/')) {
    current = path.join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new AtbError('UNSAFE_INTEGRATION_PATH', `Integration path crosses a symlink: ${repoPath}`);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
  }
}

async function readReviewedFiles(report) {
  const root = await lstat(report.stagingRoot).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!root?.isDirectory() || root.isSymbolicLink()) {
    throw new AtbError('INTEGRATION_STAGING_CHANGED', 'The reviewed staging directory is no longer available');
  }
  const staged = new Set(report.stagedFiles ?? []);
  const files = [];
  for (const file of report.files ?? []) {
    if (!staged.has(file.path)) continue;
    const repoPath = normalizeRepoPath(file.path);
    await assertSafeTarget(report.stagingRoot, repoPath);
    let content = null;
    try { content = await readFile(path.join(report.stagingRoot, repoPath)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const changed = file.operation === 'delete'
      ? content !== null
      : content === null || (file.stagedSha256 && sha256Buffer(content) !== file.stagedSha256);
    if (changed) {
      throw new AtbError('INTEGRATION_STAGING_CHANGED', `Staged file changed since import: ${repoPath}`);
    }
    files.push({ path: repoPath, operation: file.operation, content });
  }
  if (!files.length) throw new AtbError('INTEGRATION_NO_FILES', 'There are no staged files to integrate');
  return files;
}

async function snapshot(root, file) {
  const relative = normalizeRepoPath(file.path);
  await assertSafeTarget(root, relative);
  const target = path.join(root, relative);
  let info;
  try { info = await lstat(target); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { content: null, mode: null, hash: null };
  }
  if (!info.isFile()) throw new AtbError('UNSAFE_INTEGRATION_PATH', `Expected a regular file: ${relative}`);
  const content = await readFile(target);
  return { content, mode: info.mode & 0o777, hash: sha256Buffer(content) };
}

async function replaceFile(root, directory, file, content) {
  const target = path.join(root, normalizeRepoPath(file.path));
  await assertSafeTarget(root, file.path);
  if (content === null) return rm(target, { force: true });
  await mkdir(path.dirname(target), { recursive: true });
  const temp = path.join(directory, 'replacement.tmp');
  try {
    await writeFile(temp, content, { flag: 'wx', flush: true });
    if (file.mode !== null) await chmod(temp, file.mode);
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

async function rollback(repoRoot, context, pending) {
  if ((await getGitState(repoRoot)).head !== pending.head) throw new AtbError('RECOVERY_CONFLICT', 'HEAD changed during integration');
  const restore = [];
  for (const file of pending.originals) {
    const current = await snapshot(repoRoot, file);
    const original = file.bytes === null ? null : Buffer.from(file.bytes, 'base64');
    if (current.hash === (original === null ? null : sha256Buffer(original))) continue;
    if (current.hash !== file.after) throw new AtbError('RECOVERY_CONFLICT', `Later edits preserved in ${file.path}`);
    restore.push({ file, original });
  }
  await rm(path.join(context.directory, 'replacement.tmp'), { force: true });
  for (const { file, original } of restore.reverse()) {
    await replaceFile(repoRoot, context.directory, file, original);
  }
  await rm(context.pendingPath);
  return { recovered: 'rolled-back', files: restore.map(({ file }) => file.path) };
}

async function finish(repoRoot, context, pending, commit = null, commitError = null) {
  const { taskId, importId, report, directory, pendingPath } = context;
  const { mode, integrationRoot, branchName } = pending;
  let lifecycle = await loadLifecycle(repoRoot, taskId, importId);
  if (!commitError && lifecycle?.state === 'reviewed') {
    lifecycle = transitionLifecycle(lifecycle, 'integrated', { mode, branchName, integrationRoot, commit });
  }
  const integration = { mode, integrationRoot, branchName, commit, commitError, files: report.stagedFiles, lifecycle };
  await writeAtomicJson(path.join(directory, 'integration.json'), integration);
  if (!commitError) {
    await writeLifecycle(repoRoot, lifecycle);
    await rm(pendingPath, { force: true });
  }
  return integration;
}

export async function recoverImport({ repoRoot, importId, confirmed = false }) {
  if (!confirmed) throw new AtbError('INTEGRATION_CONFIRMATION_REQUIRED', 'Recovery requires explicit confirmation');
  return withImportLock(repoRoot, importId, async (context) => {
    const pending = await readOptionalJson(context.pendingPath);
    if (!pending) throw new AtbError('NO_PENDING_INTEGRATION', 'No interrupted integration to recover');
    const lifecycle = await loadLifecycle(repoRoot, context.taskId, importId);
    if (lifecycle?.state === 'integrated') {
      const completed = await readOptionalJson(path.join(context.directory, 'integration.json'));
      if (!completed) throw new AtbError('RECOVERY_CONFLICT', 'Missing completed integration record');
      await rm(context.pendingPath);
      return completed;
    }
    if (lifecycle?.state !== 'reviewed' || pending.head !== context.report.currentHead) {
      throw new AtbError('RECOVERY_CONFLICT', 'Import no longer matches the saved integration');
    }
    if (pending.mode === 'in-place') {
      const result = await rollback(repoRoot, context, pending);
      await rm(path.join(context.directory, 'integration.json'), { force: true });
      return result;
    }
    const ref = `refs/heads/${validateBranchName(pending.branchName)}`;
    const tip = await runProcess('git', ['show', '-s', '--format=%H%n%P%n%T', ref, '--'], { cwd: repoRoot, allowFailure: true });
    const [sha, parent, tree] = tip.stdout.trim().split(/\r?\n/);
    if (tip.code === 0 && parent === pending.head && tree === pending.tree) {
      try { await lstat(pending.integrationRoot); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        pending.integrationRoot = null;
      }
      return finish(repoRoot, context, pending, sha);
    }
    if (tip.code !== 0 || (!pending.tree && sha === pending.head)) {
      const exists = await runProcess('git', ['show-ref', '--verify', '--quiet', ref], { cwd: repoRoot, allowFailure: true });
      if (exists.code === 1 || (!pending.tree && sha === pending.head)) {
        await rm(context.pendingPath);
        return { recovered: 'uncommitted', branchName: pending.branchName, integrationRoot: pending.integrationRoot };
      }
    }
    throw new AtbError('RECOVERY_CONFLICT', 'Expected one commit with the reviewed tree and original parent. Inspect the retained branch.', { branchName: pending.branchName, integrationRoot: pending.integrationRoot });
  });
}

export async function integrateImport({ repoRoot, importId, mode = 'branch', branchName, confirmed = false }) {
  if (!confirmed) throw new AtbError('INTEGRATION_CONFIRMATION_REQUIRED', 'Integration requires explicit confirmation');
  if (!['branch', 'in-place'].includes(mode)) throw new AtbError('INVALID_INTEGRATION_MODE', `Unsupported integration mode: ${mode}`);
  return withImportLock(repoRoot, importId, async (context) => {
    const { taskId, report, pendingPath } = context;
    if (await readOptionalJson(pendingPath)) throw new AtbError('RECOVERY_REQUIRED', `Run relay recover ${importId} --confirm before retrying`);
    const lifecycle = await loadLifecycle(repoRoot, taskId, importId);
    if (report.lifecycle !== 'reviewed' || lifecycle?.state !== 'reviewed' || !report.stagingRoot) {
      throw new AtbError('INTEGRATION_NOT_REVIEWED', 'Import must have a retained reviewed staging worktree');
    }
    if (report.currentHead !== (await getGitState(repoRoot)).head) throw new AtbError('INTEGRATION_HEAD_CHANGED', 'Target HEAD changed since import review');
    const currentFingerprint = await fingerprintActiveTree(repoRoot);
    if (report.activeWorktreeModifiedByImport || !isDeepStrictEqual(comparableFingerprint(currentFingerprint), comparableFingerprint(report.activeTreeAfter ?? report.activeTreeBefore))) {
      throw new AtbError('INTEGRATION_ACTIVE_TREE_CHANGED', 'Active worktree changed during or after import review');
    }

    const files = await readReviewedFiles(report);
    const pending = { mode, head: report.currentHead, branchName: null, integrationRoot: repoRoot };
    if (mode === 'in-place') {
      pending.originals = [];
      const activeHashes = new Map(currentFingerprint.files.map((file) => [file.path, file.sha256]));
      for (const file of files) {
        const original = await snapshot(repoRoot, file);
        if (original.hash !== (activeHashes.get(file.path) ?? null)) throw new AtbError('INTEGRATION_ACTIVE_TREE_CHANGED', `Unexpected target contents: ${file.path}`);
        pending.originals.push({ path: file.path, mode: original.mode, bytes: original.content?.toString('base64') ?? null,
          after: file.content === null ? null : sha256Buffer(file.content) });
      }
      await writeAtomicJson(pendingPath, pending);
      try {
        for (const [index, original] of pending.originals.entries()) {
          await replaceFile(repoRoot, context.directory, original, files[index].content);
        }
      } catch (error) {
        await rollback(repoRoot, context, pending);
        throw error;
      }
      return finish(repoRoot, context, pending);
    }

    pending.branchName = validateBranchName(branchName);
    const existing = await runProcess('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], { cwd: repoRoot, allowFailure: true });
    if (existing.code === 0) throw new AtbError('INTEGRATION_BRANCH_EXISTS', `Integration branch already exists: ${branchName}`);
    const root = await mkdtemp(path.join(path.dirname(report.stagingRoot), 'relay-integration-'));
    pending.integrationRoot = root;
    await writeAtomicJson(pendingPath, pending);
    await runProcess('git', ['worktree', 'add', '-b', branchName, root, report.currentHead], { cwd: repoRoot });
    for (const file of files) {
      await assertSafeTarget(root, file.path);
      await applyStagedFile(root, file);
    }
    await runProcess('git', ['--literal-pathspecs', 'add', '-A', '--', ...report.stagedFiles], { cwd: root });
    pending.tree = (await runProcess('git', ['write-tree'], { cwd: root })).stdout.trim();
    await writeAtomicJson(pendingPath, pending);
    const message = `relay: integrate ${taskId} (${importId})`;
    const committed = await runProcess('git', ['commit', '-m', message], { cwd: root, allowFailure: true });
    if (committed.code !== 0) {
      return finish(repoRoot, context, pending, null, (committed.stderr || committed.stdout).trim().slice(-2000) || 'Git commit failed');
    }
    const sha = (await runProcess('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
    const removed = await runProcess('git', ['worktree', 'remove', root], { cwd: repoRoot, allowFailure: true });
    if (removed.code === 0) pending.integrationRoot = null;
    return finish(repoRoot, context, pending, sha);
  });
}
