# Workspace validation and acceptance criteria

## Check which files a test exercised

During import Relay can temporarily link ignored dependency directories into the staging worktree. A workspace package in a linked `node_modules` may point back to source in the active checkout. A consumer's tests could therefore pass against the old implementation while its staged replacement is broken.

Inspect `validation.workspaceLinks` in the import report. For example, this package resolves to the active checkout's `src/lib` directory.

```json
{
  "passed": null,
  "partial": true,
  "reason": "WORKSPACE_LINKS_ACTIVE",
  "workspaceLinks": [
    { "path": "node_modules/@fixture/lib", "resolvesTo": "src/lib" }
  ]
}
```

Relay reports each command's actual status and keeps failures visible. When all commands pass but these links are present, Relay records an inconclusive overall result. It cannot determine whether each test loaded the linked package. A named criterion cannot be verified by a partial run.

Detection covers direct and scoped package links in each `node_modules` directory that Relay links. Package-manager store links that remain under `node_modules` do not count as active source links. Detection does not cover every form of runtime resolution, such as Python editable installs, nested dependencies or custom module loaders.

### Check the staged source directly

Use a package-local test that imports the changed files by relative path. For example, add this setting in the active repository's `.relay/config.json` before importing.

```json
{
  "validationCommands": [
    {
      "name": "library-contract",
      "command": "node",
      "args": ["--test", "src/lib/contract.test.cjs"]
    }
  ]
}
```

This list replaces discovery. Include any other required checks. A direct test can reveal a failure even when a consumer passed. The import remains partial if workspace links exist. Inspect and run the cross-package checks in an independent checkout before integration.

### When isolated installation is worth the cost

An independent installation inside an isolated copy of the proposed tree can resolve workspace packages locally. This costs installation time, disk space and possibly network access. Installation can execute package scripts. Review dependency and lockfile changes first, and follow your project's trusted installation procedure. Relay never installs dependencies automatically here.

## Give criteria stable IDs and exact check names

Mix plain strings and structured criteria in a delegation file. This excerpt uses the configured command above.

```json
{
  "acceptance_criteria": [
    "src/lib/index.cjs is staged",
    {
      "id": "lib-contract",
      "text": "The library keeps its return contract",
      "owner": "worker",
      "checks": ["library-contract"]
    },
    { "id": "rollout", "text": "Approve deployment", "owner": "host" }
  ]
}
```

- Existing strings keep the text-based checks and host ownership rules.
- Each object requires nonempty `text`. Its `id` defaults to `criterion-N` using the one-based list position. IDs must be unique across both forms. Assign explicit IDs for stable references across edits.
- Object ownership defaults to `worker`. An explicit `host` marks the criterion `deferred_to_host`. Neither keywords nor worker claims change a structured criterion's owner.
- Optional `checks` is a nonempty array of exact, case-sensitive validation **names**. A name refers to an existing local command and cannot register a new command. Every named command must run and pass, and the full local validation must be successful and complete. A named failure or timeout yields `unmet`. Missing checks cannot verify a criterion. Without `checks`, Relay uses its existing rules for simple staging and pass statements.
- Optional result claims such as `{"id":"lib-contract","claim":"Passed locally"}` in the result manifest's `acceptance_criteria` match by ID. Unlabeled claims retain positional matching. Claims are displayed separately from local evidence.
- Follow-up capsules keep unresolved structured criteria with their IDs, ownership and check names.

For an executable comparison, see `test/evidence.test.mjs` and the linked two-package fixture in `test/round-trip.test.mjs` in the source checkout.
