# Local performance and reference evaluation

Measured on 2026-12-12 with Windows and Node 24.20.0. These measurements cover the Relay 1.0.0 working tree based on `38e814f`. They compare the same local fixtures before and after the performance changes. No provider, external agent or paid run was involved.

## Repository operations

Run `node bench/performance.mjs` from the checkout. The fixture grows one Git repository from 1,000 to 50,000 tracked JavaScript files, 100 per directory. Each file exports one integer. Export embeds one file. Validation captures the command and config snapshot without running checks. History lookup reads ten persisted attempts. Each stage runs five times per size. Each cell gives the median and nearest-rank p95 in milliseconds. At five samples p95 is the slowest run.

| Paths | Operation | Before median / p95 | After median / p95 |
| ---: | --- | ---: | ---: |
| 1,000 | Export | 335.3 / 467.4 | 298.4 / 403.9 |
| 1,000 | Validation discovery | 74.3 / 120.6 | 62.3 / 83.2 |
| 1,000 | History | 14.1 / 14.4 | 16.2 / 18.5 |
| 1,000 | Active tree | 1,192.4 / 1,254.9 | 349.1 / 453.9 |
| 10,000 | Export | 275.2 / 313.2 | 321.3 / 348.2 |
| 10,000 | Validation discovery | 67.4 / 71.1 | 93.5 / 111.7 |
| 10,000 | History | 8.2 / 8.7 | 15.0 / 17.1 |
| 10,000 | Active tree | 12,507.8 / 15,410.1 | 2,466.5 / 3,249.7 |
| 50,000 | Export | 436.9 / 596.5 | 1,438.4 / 1,789.1 |
| 50,000 | Validation discovery | 171.5 / 233.5 | 455.9 / 530.8 |
| 50,000 | History | 13.4 / 14.4 | 34.9 / 54.8 |
| 50,000 | Active tree | 82,461.0 / 169,300.7 | 24,954.9 / 46,437.5 |

The slowest stage was reading and hashing the active worktree. Relay now reads 16 paths at a time, preserves deterministic path order and streams files above 1 MiB. The measured p95 fell by 64%, 79% and 73% across the three sizes, exceeding the provisional 25% target in this sample. The benchmark independently constructs the expected digest from fixture bytes and fails on any mismatch. The ordinary staging tests also cover tracked and untracked edits, ignored paths and link handling.

These are exploratory samples on one shared host. The larger runs overlapped with other tests and each other. Export, validation and history timings varied substantially under load. Run the scripts separately on an idle host before setting a performance gate or generalizing to other filesystems and file sizes.

## Transcript collection

Run `node bench/metrics.mjs`. Sixteen synthetic sessions contain 500 human turns apiece. Each session has ten Relay invocations. The two measured iterations use identical generated inputs and one initial scan followed by five unchanged scans and five appends to one session.

| Scan | Before median / p95 in ms | After median / p95 in ms | Ledger size after stage |
| --- | ---: | ---: | ---: |
| Initial, one observation | 136.9 | 281.2 | 44,872 bytes |
| Unchanged | 108.8 / 148.7 | 5.7 / 6.6 | 44,872 bytes |
| One new invocation | 145.3 / 174.6 | 115.7 / 124.2 | 46,272 bytes |

Collection now skips unchanged transcript files. A disposable `.relay/metrics-scan.json` holds digests of paths and rates plus file identity, size and timestamps. It contains no prompts, paths or source contents. A changed rate table, replaced ledger or missing cache triggers a rescan. Deleting the scan cache forces a fresh pass without deleting recorded usage.

A changed session is read in full because a later tool result can assign a task ID to earlier messages. This makes appending to a single very long session proportionally more expensive than skipping many unchanged sessions. The ledger continues to retain historical usage after transcript pruning. The tests compare the collected rows with full parsing after append, rotation, truncation, timestamp changes and repricing. Unchanged scans appended zero rows. The cold scan gained overhead, so the intended benefit is repeated collection.

## Offline quality check

Run `node bench/run.mjs selftest` then `node bench/chatgpt.mjs reference` in a full Git checkout. Self-test confirmed that all three unsolved fixtures fail hidden checks and their reference solutions pass them. The second command exports each fixture, converts the known solution into a framed text reply, imports it and commits on a temporary branch. It runs the hidden checks and the fixture regression suite against a clean clone. The historical projects also rebuild their plugin runtimes before regression testing.

| Scenario | Hidden passed | Regression passed / skipped | Estimated tokens in / out | Host CLI seconds | End-to-end seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Duration parser, bundled fixture | 11/11 | 14 / 0 | 5,542 / 271 | 6.20 | 8.54 |
| Escaped replies, `cb36fe9~1` to `cb36fe9` | 14/14 | 167 / 7 | 12,028 / 6,276 | 4.89 | 58.89 |
| TypeScript options, `1121c59~1` to `1121c59` | 11/11 | 166 / 7 | 12,654 / 7,656 | 3.91 | 37.67 |

Three of three reference runs passed, with no excluded scenarios, retries, conflicts or out-of-scope changes. Host CLI time sums export, import and integration. End-to-end time also includes local reference generation and grading. Setup of baseline repositories is excluded. Historical suite skips remain visible. Token estimates use bytes divided by four and rounded. Dollar spend on model calls was zero.

This exercises transport, host integration and the grading pipeline. The solution was provided, so it cannot estimate external worker quality or human review time. An actual comparison needs a separately approved budget, pinned provider versions, recorded wait and review times, retries, and independent repeated runs.
