import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { AtbError } from './errors.mjs';
import { sha256Text } from './hash.mjs';
import { loadLifecycle, loadTaskHistory } from './lifecycle.mjs';
import { runProcess } from './process.mjs';
import { assertOwnedStaging, cleanupIsolatedStaging, stagingChanges } from './staging.mjs';
import { atbRoot, findImportArtifacts, listStoredTasks, readOptionalJson, withImportLock } from './storage.mjs';

async function ineligibleReason(repoRoot, artifacts, lifecycle) {
  const { taskId, importId, report } = artifacts;
  if (lifecycle?.state !== 'integrated') return 'unfinished';
  if (!report.stagingRetained || !report.stagingRoot || !report.stagingDigest) return 'no-snapshot';
  const directory = path.join(atbRoot(repoRoot), 'tasks', taskId, 'imports', importId);
  if (await readOptionalJson(path.join(directory, 'integration-pending.json'))) return 'pending-recovery';
  const root = report.stagingRoot;
  try {
    await lstat(root);
    await assertOwnedStaging(repoRoot, root);
  } catch (error) {
    if (error.code === 'ENOENT') return 'already-absent';
    if (error.code === 'UNSAFE_STAGING_LOCATION') return 'unregistered';
    throw error;
  }
  const head = await runProcess('git', ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'], { cwd: root });
  if (head.stdout.trim().replaceAll('\r\n', '\n') !== `${report.currentHead}\nHEAD`) return 'checkout-changed';
  const changes = await stagingChanges(root);
  if (changes.some((file) => file.status === '!!' || !['file', 'missing'].includes(file.type))) return 'unmanaged-content';
  if (sha256Text(JSON.stringify(changes)) !== report.stagingDigest) return 'modified';
  return null;
}

async function inspect(repoRoot, artifacts, confirmed) {
  const { taskId, importId, report } = artifacts;
  const lifecycle = await loadLifecycle(repoRoot, taskId, importId);
  const createdAt = lifecycle?.events?.[0]?.at ?? null;
  const ageDays = createdAt ? Math.floor((Date.now() - Date.parse(createdAt)) / 86400000) : null;
  const reason = await ineligibleReason(repoRoot, artifacts, lifecycle);
  const item = { taskId, importId, createdAt, ageDays, stagingRoot: report.stagingRoot, eligible: !reason, reason, removed: false };
  if (confirmed && !reason) {
    const cleanup = await cleanupIsolatedStaging({ repoRoot, stagingRoot: report.stagingRoot });
    if (!cleanup.removed) throw new AtbError('STAGING_CLEANUP_FAILED', 'Could not remove staging worktree', cleanup.errors);
    item.removed = true;
  }
  return item;
}

export async function cleanupImports({ repoRoot, importId, confirmed = false }) {
  if (confirmed) {
    if (!importId) throw new AtbError('MISSING_ARGUMENT', 'Cleanup requires an explicit import ID with --confirm');
    return withImportLock(repoRoot, importId, async (artifacts) => [await inspect(repoRoot, artifacts, true)]);
  }
  if (importId) {
    const artifacts = await findImportArtifacts(repoRoot, importId);
    if (!artifacts) throw new AtbError('IMPORT_NOT_FOUND', `Import not found: ${importId}`);
    return [await inspect(repoRoot, artifacts, false)];
  }
  const inventory = [];
  for (const { taskId } of await listStoredTasks(repoRoot)) {
    const { imports } = await loadTaskHistory(repoRoot, taskId);
    for (const record of imports) {
      const artifacts = await findImportArtifacts(repoRoot, record.importId);
      if (artifacts?.report.stagingRetained) inventory.push(await inspect(repoRoot, artifacts, false));
    }
  }
  return inventory;
}
