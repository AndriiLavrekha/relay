# Relay v1 review and improvement plan

Reviewed on 2026-12-12 from commit `38e814f`. The starting tree was clean. The existing suite passed on Windows. The defects below surfaced when comparing the CLI, persisted files, Git state and protocol with one another.

**Implementation update** — Relay now serializes writers per import and supports [explicit recovery](cli.md#recover-interrupted-work). Branch integration remains the default. Inspect the branch before merging.

## Roadmap results

| Area | Delivered | Boundary |
| --- | --- | --- |
| Recovery | Per-import lock, persisted intent, original bytes for in-place recovery and parent plus tree checks for manual commits | Recovery requires confirmation. Later user edits stop rollback. Files are replaced individually, so other processes can see an intermediate state. |
| Validation and criteria | [Linked-workspace fixture, explicit ownership and named checks](workspace-and-criteria.md) | Node package links are detectable. Other runtime resolvers and isolated dependency installations need project-specific checks. |
| Review and storage | Selected local changes, proposed hashes, validation changes and preview-first cleanup | Only integrated, registered worktrees with a matching snapshot qualify for removal. Legacy receipts remain readable. |
| CLI | [Command matrix](cli.md) and executable argument, JSON and workflow checks | Automation using extra arguments, duplicate flags or unsupported options must remove them. |
| Release and providers | Node 22 and 24 CI on Windows, macOS and Linux, explicit skip checks, offline npm installation, Markdown links, six directed provider pairs with two transports and a legacy case | The Windows checks ran locally. Other hosted operating systems and live marketplace sessions remain outside local verification. |
| Performance and evaluation | [Measured hashing and metrics changes, plus offline reference runs](performance-results.md) | Shared-host timings are exploratory. Reference solutions test the pipeline. Paid model comparisons require a separate budget. |

### Roadmap verification

The final Windows suites on Node 22.24.0 and 24.20.0 each passed 217 of 225 tests with eight skips and zero failures. Both distinct-drive cases passed separately on both versions. Six platform-specific symbolic-link checks remain for Unix runners. One earlier Node 24 run returned a nonzero recovery exit during the interruption loop. The isolated retry, full rerun and separate 13-test recovery and integration suite passed. The cause remains unconfirmed.

The offline installed-package smoke run passed all 13 handoffs. The package dry run listed 224 files, and relative-link checks covered 48 Markdown files. The offline reference evaluation passed 36 hidden checks across three known solutions. No model calls, marketplace publication or remote deployments were part of verification.

## Changes and evidence

| Area | Observed behavior and correction | Regression coverage in `test/` |
| --- | --- | --- |
| Delegation and coverage | Omitting scope bypassed the check for code tasks. A capped scan could imply complete coverage. Code requires a nonempty scope, research can omit it, and incomplete scans warn. | `task-capsule`, `context-coverage` |
| Export | The fixture declared 16,365 bytes but wrote 16,397. Each rendering also generated another boundary. One boundary and a final size calculation now keep the saved capsule, CLI and handoff summary aligned. | `exporter` |
| Text fidelity | Export could silently replace invalid UTF-8. Import dropped leading byte order marks from verified files. Relay now rejects invalid context and preserves file marks. Inspection hashes the same archive buffer it parsed. | `context`, `result-capsule` |
| Worker replies | A missing end marker could combine two files, and a header alone could count as complete. The parser rejects both. Report-only research cannot request file operations through the Python packer or importer. | `round-trip`, `result-capsule` |
| Validation | Standalone checks ignored config and returned success for failed commands. The CLI honors policy, commands and timeout, rejects invalid policies early and returns 1 for failed checks. Temporary validation homes are removed after the run. | `project-config`, `validation` |
| Tooling | A Bun lockfile could produce npm instructions while validation chose Bun. Both paths use the same package manager selection. | `context` |
| Acceptance | Staging a named file could certify its behavior. Passing lint could certify tests. Empty criteria could count as verified. Relay now looks for explicit staging or matching check evidence and leaves other claims unverified. | `evidence`, `host-boundaries` |
| Review | Git omitted untracked additions from the diff. New files now appear in both the file list and summary. Failed, skipped, absent and legacy checks no longer imply a complete review. Skips are labeled. | `importer`, `review` |
| Local state | A rejected first import could leave visible Relay metadata. Import ensures the Git exclusion before persistence. Existing exclusion rules are preserved. A file replaced by a directory no longer enters a text merge. | `importer`, `exporter`, `drift` |
| Integration | A later edit to staging could be applied without review. Relay preloads the reviewed bytes, checks new imports' digests, verifies deletes and rejects missing staging directories, empty imports and active changes during or after review. File operations no longer recursively remove directories. | `importer`, `integration`, `staging` |
| Git outcome | A failed commit could mark the import integrated. Failed commits now leave the worktree available, return 1, and retain reviewed state. A completed import cannot be integrated again through a subsequent invocation. | `integration` |
| Reporting and continuity | Review, task details and metrics could disagree about completed work. Review uses the selected import's lifecycle. Task details and metrics show the latest attempt by start time across both storage locations. Metrics also record if any earlier attempt integrated. | `lifecycle`, `integration`, `metrics` |
| Handoff | The upload instructions disagreed, and an empty retry list restored completed and host-only criteria. The summary now says to upload the task and paste the prompt. A retry retains just the remaining worker criteria. | `handoff` |
| Metrics | Skipping validation looked like failure. Rescans ignored rate changes. Metrics now aggregate observed boolean outcomes and refresh changed costs once per transcript. | `metrics` |

## Initial review verification

- Windows, Node 22.24.0 and 24.20.0. Each run discovered 208 tests, with 200 passing, eight skipped and zero failures. Six skips concern symbolic links. Two Windows cases need distinct drives.
- Rebuilt the Claude Code, Codex and Gemini runtimes. The smoke suite passed three simulated handoffs with local lint, test and build steps. It uses fixture ZIPs and local plugin entry points.
- The npm dry run listed 212 files. The canonical CLI, three plugin CLIs, guide and protocol were present. Local tracking, task storage and benchmark results were absent.
- Scope limits include macOS and Linux execution, live provider sessions, marketplace installation, paid benchmark runs and deployment. This is a functional review. It does not certify every possible input or operating environment.

## Original priorities and success criteria

The order reflects the cost of a wrong outcome. The suggested owners are responsibilities, not assignments. Each row is independently releasable unless a dependency is specified.

| Priority and area | Goal | Proposed work | Exit criterion |
| --- | --- | --- | --- |
| P0 · Core integration | Recover after interruption or two concurrent attempts | Serialize integration per import. Persist intent before writes, retain original in-place contents until success and reconcile the Git outcome on restart. Define recovery for manual commits. | Interrupt before and after each write and commit. Recovery restores original bytes or identifies exactly one successful result. Concurrent attempts create at most one commit. |
| P0 · Validation | Show precisely which checkout was tested | Add a two-package fixture with workspace links. Report when dependencies resolve to the active tree, document per-package checks, then evaluate isolated dependency installation with opt-in costs. | A change that breaks only the staged package cannot receive a full pass from a test of the active copy. |
| P0 · Release engineering | Close platform gaps | Extend the existing three-OS CI jobs to Node 24 alongside 22. Track skip reasons. Add a Windows run with two writable volumes and a supported link fixture. | Each platform-specific case executes on at least one suitable runner. Unexpected skips fail CI. |
| P1 · Review | Make the diff match the proposed change | Show local baseline edits, worker edits and validation-generated changes separately. Include untracked modifications and deletions. Compare against the exact normalized content the user will integrate. | On a dirty fixture, every integrated path appears once in the proposed change list and unrelated edits stay separate. |
| P1 · Protocol | Reduce guesswork in acceptance decisions | Design optional criterion IDs with explicit local check names and owners. Keep free text readable for existing capsules. Compare old and new decisions on a fixed corpus before enabling new fields. | All legacy fixtures still load. No unrelated passing command verifies a named criterion in the corpus. |
| P1 · CLI | Give automation reliable outcomes | Inventory flags, output fields and exit codes for all commands. Test unsupported options, missing values, ordering and JSON failures before tightening compatibility rules. | A published command matrix and executable fixtures cover each documented success, partial outcome and failure. |
| P1 · Storage | Bound the lifetime of retained worktrees | Inventory storage by task and age. Design a preview-first cleanup flow limited to owned, unmodified worktrees. Keep receipts and unfinished integrations. | Cleanup fixtures preserve active work, manual edits and unrelated worktrees. A second run finds nothing else eligible. |
| P1 · Provider support | Test real installation surfaces | Install a packed artifact in a clean fixture, exercise all six directed provider pairs with current-schema results and text replies, and retain one legacy ZIP case. | Every pair completes export, inspection, review and branch integration with the original checkout unchanged. |
| P2 · Performance | Reduce waits on large projects | Measure export, active-tree hashing, validation discovery and history lookup on 1,000, 10,000 and 50,000 paths. Optimize the dominant phase first. | Compare median and p95 on the same host. Target 25% lower p95 for the slowest phase with identical file and drift decisions. |
| P2 · Metrics | Keep collection fast as transcripts grow | Measure repeated scans and ledger growth. Evaluate incremental reads with file replacement detection and a full rescan when rates change. | Incremental and full results agree on appended, rotated, truncated and repriced fixtures. An unchanged scan adds zero rows. |
| P2 · Maintainability | Keep canonical code and shipped artifacts aligned | Test packaged files against the public command list. Check relative guide links and new untracked bundle files in CI. Keep provider-specific instructions separate from shared protocol contracts. | A missing command, stale generated file or broken shipped guide link fails the release check. |
| P2 · Product evaluation | Measure whether delegation helps | Run versioned benchmark fixtures locally first. Budget and approve any paid runs separately. Track quality, host effort, retries and end-to-end wait time alongside token estimates. | A reproducible report states sample sizes, versions, excluded runs, cost assumptions and task success rates. |

### Follow-up work

1. Check the hosted CI results on all three operating systems before release.
2. Repeat the performance series on an idle host. Investigate export and validation discovery separately if the observed slowdowns persist.
3. Before any paid comparison, set a cost ceiling, pin worker versions and define how to measure reviewer time, retries and task quality.
