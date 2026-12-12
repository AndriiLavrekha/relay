# Relay CLI reference

Call `relay` after installation or `node bin/relay.mjs` from a checkout. Run `relay help` for the supported flags and operands. An option can precede or follow its operand or subcommand after the initial command name. For example, `relay review --brief import_abc` and `relay review import_abc --brief` are equivalent.

## Command matrix

Unless stated otherwise, successful commands exit with code 0 and print JSON. `--json` is optional for JSON-only commands. Commands that list `--repo` use the Git repository containing that directory or the working directory if omitted. The `import` and `review` commands accept either `--brief` or `--json` for machine-readable output.

| Command | Operands and options | Output and exceptions |
| --- | --- | --- |
| `relay help` | Also `-h`, `--help` or no command | Usage text |
| `relay version` | Also `-v` or `--version` | Version text |
| `relay export` | Required `--delegation <file>`. Optional `--repo`, `--out`, `--source-agent`, `--max-tokens`, `--privacy`, `--confirm-privacy` | `taskId`, `outputPath`, `manifest`, `handoff`, `coverage`, `warnings` |
| `relay inspect-task` | `<task.md>` | `manifest`, `delegation`, file metadata |
| `relay inspect-result` | `<result.zip>` | `manifest`, worker `report`, file metadata |
| `relay import` | `<result.zip>` or `<reply.md>`. Optional `--repo`, `--brief`, `--json`, `--validation-policy`, `--confirm-validation`, `--allow-elision` | Text by default. JSON includes `importId`, `taskId`, `lifecycle`, `validation`, `acceptance`, `stagingRoot`. Partial reviews still return 0. |
| `relay review` | `<import-id>`. Optional `--repo`, `--brief`, `--json` | Text by default. JSON includes `lifecycle`, `partial`, `validation`, `acceptance` and `diffStat`. |
| `relay task show` | `<task-id>`. Optional `--repo` | `taskId`, `lifecycle`, `context`, `nextAction` |
| `relay status` | Optional `--repo` | Stored tasks with IDs, titles and creation times |
| `relay validate` | Optional `--dir`, `--validation-policy`, `--confirm-validation` | `passed`, `skipped`, `results`. A failed run exits with code 1 and prints the report on standard output. |
| `relay follow-up` | `<import-id>`, optional `--repo`, `--confirm-privacy` | New `taskId`, `capsulePath`, `handoff`, `manifest.continuation_of` |
| `relay integrate` | `<import-id> --confirm` and either `--branch <name>` or `--mode in-place`. Optional `--repo`. Default mode is `branch`. | `mode`, `files`, `integrationRoot`, `branchName`, `commit`, `commitError`, `lifecycle`. A failed branch commit exits with code 1 and prints the retained worktree and error on standard output. |
| `relay recover` | `<import-id> --confirm`, optional `--repo` | A completed integration record or a `recovered` disposition |
| `relay cleanup` | Optional `<import-id>`, `--repo`. Removal requires a single import ID and `--confirm`. | Array of `taskId`, `importId`, `createdAt`, `ageDays`, `stagingRoot`, `eligible`, `reason`, `removed`. Check `removed` for each requested action. |
| `relay metrics` | Optional `--repo`, `--json`, `--no-scan` | Text by default. JSON includes `tasks` and `totals`. The plugin-only `--from-hook` runs alone, accepts JSON on standard input and exits silently on malformed input. |
| `relay metrics note` | `<task-id> --claude-estimate <usd>`, optional `--repo` | `taskId` and `claudeEstimateUsd` |
| `relay metrics collect` | Optional `--repo`, `--transcript` | `collected` and `scanned` counts |

## Automation

- Invalid commands, unsupported options, repeated options, extra operands and missing values exit with code 1. Errors are JSON on standard error with `error`, `message` and optional `details`. Match the error code. Message wording may vary between Node versions.
- A successful import means Relay produced a review. Check `partial`, `withheld`, `acceptance` and `validation` in the brief output before taking action. Validation policies are `safe`, `prompt` and `skip`. Under `prompt`, review the commands before adding `--confirm-validation`. An inconclusive run has `passed: null`.
- `--confirm` is a standalone flag. An import can have one writer at a time. If Relay reports `IMPORT_BUSY`, wait for the other command to finish, then inspect the latest review.

## Recover interrupted work

Run `relay recover <import-id> --repo . --confirm` after an interrupted integration or a `RECOVERY_REQUIRED` error. For an unfinished in-place application, Relay checks the saved originals and proposed bytes, then restores the originals when safe. The result is `recovered: "rolled-back"`. A conflict requires manual inspection to preserve subsequent edits.

For a branch integration, Relay checks the recorded Git tree and original parent. If a commit failed, inspect the retained worktree and finish the exact reviewed commit manually before recovery. A matching commit returns the integration record without a second commit. An attempt interrupted before a commit may return `recovered: "uncommitted"` with the branch and worktree path. Inspect them before retrying. A different tree or parent requires manual review.

## Preview and remove retained staging worktrees

Run `relay cleanup` to inventory retained staging worktrees. Run `relay cleanup <import-id>` to preview a specific result. Review eligibility, then run `relay cleanup <import-id> --confirm` to remove that one eligible worktree. Relay keeps import receipts, unfinished attempts, modified worktrees and worktrees without a verifiable ownership record. Repeating a completed cleanup reports `already-absent`.
