const BRIEF_OUTPUT_LINES = 30;

function tail(text, lines = BRIEF_OUTPUT_LINES) {
  const all = String(text ?? '').trimEnd().split(/\r?\n/);
  return all.slice(-lines).join('\n');
}

// Compact review for the host agent: decisions and failures only, not full validation logs.
export function briefReview(review, importReport = null) {
  const files = importReport?.files ?? [];
  const validation = review?.validation ?? null;
  const criteria = review?.acceptance?.criteria ?? [];
  const withheld = files.filter((file) => !file.appliedToStaging).map((file) => ({
    path: file.path,
    status: file.status,
    ...(file.elision ? { elision: file.elision } : {}),
    ...(file.merge ? { merge: file.merge } : {}),
    ...(file.candidatePath ? { candidatePath: file.candidatePath } : {}),
  }));
  let next = 'Inspect the staged diff, then integrate with explicit confirmation.';
  if (review?.lifecycle === 'integrated') next = 'This import was already integrated. Review the saved integration record.';
  else if (validation?.passed === false) next = 'Validation failed: inspect the failing command output before integrating.';
  else if (validation?.reason === 'VALIDATION_MODIFIED_PROPOSAL') next = 'Validation rewrote proposed files. Inspect the changes and re-import with read-only checks.';
  else if (validation?.workspaceLinks?.length) next = 'Workspace links resolve to the active checkout. Run checks against the staged packages directly.';
  else if (withheld.length) next = 'Resolve withheld files (merge conflicts, suspected elision, scope) before integrating, or use follow-up.';
  else if (review?.result?.status === 'research-only') next = 'Review the research report and its references.';
  else if (validation?.passed !== true) next = 'Local validation is incomplete. Check the validation policy and run the required checks before integrating.';
  else if (review?.partial) next = 'Result is partial: run deferred host steps and consider follow-up for unresolved criteria.';
  return {
    importId: importReport?.importId ?? review?.receipt?.importId ?? null,
    taskId: review?.task?.taskId ?? null,
    resultStatus: review?.result?.status ?? null,
    legacy_integrity: Boolean(review?.legacy_integrity),
    summary: review?.result?.summary ?? '',
    lifecycle: review?.lifecycle ?? null,
    partial: Boolean(review?.partial),
    transport: importReport?.transport ?? null,
    drift: review?.drift ?? null,
    activeWorktreeModified: review?.activeTree?.modified ?? importReport?.activeWorktreeModifiedByImport ?? null,
    stagingRoot: importReport?.stagingRoot ?? null,
    diffStat: review?.diffStat ?? null,
    localChanges: (review?.localChanges ?? []).map(({ path }) => path),
    validationChanges: (review?.validationChanges ?? []).map(({ path }) => path),
    staged: files.filter((file) => file.appliedToStaging).map((file) => ({ path: file.path, status: file.status, ...(file.eolNormalized ? { eolNormalized: true } : {}), ...(file.elision ? { elision: file.elision } : {}) })),
    withheld,
    validation: validation && {
      passed: validation.passed ?? null,
      blocked: Boolean(validation.blocked),
      skipped: Boolean(validation.skipped),
      ...(validation.reason ? { reason: validation.reason } : {}),
      partial: Boolean(validation.partial),
      dependencyLinks: validation.dependencyLinks ?? [],
      workspaceLinks: validation.workspaceLinks ?? [],
      results: (validation.results ?? []).map((result) => ({
        name: result.name,
        status: result.status,
        exitCode: result.exitCode ?? null,
        ...(result.status === 'PASS' ? {} : { outputTail: tail(`${result.stdout ?? ''}\n${result.stderr ?? ''}`) }),
      })),
    },
    acceptance: { overallStatus: review?.acceptance?.overallStatus ?? null, criteria: criteria.map(({ workerClaim, localEvidence, ...criterion }) => criterion) },
    worker: review?.workerReport?.present ? { summary: review.workerReport.summary ?? '', unresolved: review.workerReport.unresolved ?? [], assumptions: review.workerReport.assumptions ?? [] } : null,
    deferredHostSteps: review?.deferredHostSteps ?? [],
    next,
  };
}

export async function buildReviewData({ repoRoot, importReport, lifecycle, receipt, workerReport = null }) {
  const proposed = (importReport?.files ?? []).filter((file) => file.appliedToStaging);
  const changedFiles = proposed.map((file) => ({
    path: file.path, status: file.operation === 'create' ? 'A' : file.operation === 'delete' ? 'D' : 'M',
  }));
  const stats = changedFiles.map((file) => `${file.status}  ${file.path}`);
  if (stats.length) stats.push(`${stats.length} file${stats.length === 1 ? '' : 's'} changed`);
  const withheldFiles = (importReport?.conflicts ?? []).map((file) => file.path);
  const validation = importReport?.validation ?? null;
  const criteria = importReport?.acceptance?.criteria ?? [];
  const hasUnresolvedWorkerCriteria = criteria.some((criterion) => (
    criterion.status === 'unverified' || criterion.status === 'unmet' || criterion.status === 'blocked'
  ));
  const hasDeferredHostCriteria = criteria.some((criterion) => criterion.status === 'deferred_to_host');
  const partial = Boolean(
    importReport?.resultStatus === 'partial' || importReport?.resultStatus === 'blocked' || importReport?.resultStatus === 'research-only'
    || withheldFiles.length > 0 || validation?.blocked || validation?.skipped || validation?.partial || validation?.passed === false
    || !validation?.results?.length || importReport?.legacy_integrity
    || hasUnresolvedWorkerCriteria || importReport?.acceptance?.overallStatus === 'unverified'
  );
  return {
    task: { taskId: importReport?.taskId ?? receipt?.taskId, sourceBaseCommit: importReport?.sourceBaseCommit },
    result: { status: importReport?.resultStatus ?? 'legacy', summary: importReport?.resultSummary ?? '' },
    lifecycle: lifecycle?.state ?? importReport?.lifecycle ?? null,
    diffStat: stats.join('\n') || 'No staging diff available.',
    legacy_integrity: Boolean(importReport?.legacy_integrity),
    changedFiles,
    proposedFiles: proposed.map(({ path, operation, stagedSha256 }) => ({ path, operation, sha256: stagedSha256 ?? null })),
    localChanges: importReport?.localChanges ?? [],
    validationChanges: importReport?.validationChanges ?? [],
    withheldFiles,
    drift: { repositoryBaseChanged: Boolean(importReport?.repositoryBaseChanged), sourceBaseCommit: importReport?.sourceBaseCommit, currentHead: importReport?.currentHead },
    privacy: importReport?.privacy ?? receipt?.privacy ?? null,
    validation,
    acceptance: importReport?.acceptance ?? null,
    activeTree: { before: importReport?.activeTreeBefore ?? null, after: importReport?.activeTreeAfter ?? null, modified: importReport?.activeWorktreeModifiedByImport ?? null },
    workerReport: workerReport ?? { present: false },
    deferredToHost: hasDeferredHostCriteria,
    hasDeferredSteps: hasDeferredHostCriteria,
    deferredHostSteps: criteria.filter((criterion) => criterion.status === 'deferred_to_host').map((criterion) => criterion.text),
    receipt,
    partial,
  };
}
