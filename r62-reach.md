# r62 reach: manifest-next20 and manifest-budget rows that r62's changes reach (read at r62)

Read at **87777de227bc7ddeca11b05dc3fda052663c10d8** (r62, one commit on dcc2cc4cd1). Over r61 (ce81f7a6) r62 changes one source file, `src/session/session-entry-mask.ts`, plus `CHANGELOG.md`, the test file `test/session/resume-tail-store-mask.test.ts` and the harness files `test/session/resume-replay/controls.ts`, `control-evidence.ts`, `control-evidence.test.ts` and `build.test.ts`. Rows: `manifest-next20.tsv` (587 product rows) and `manifest-budget.tsv` (12 WSTART rows), 599 in all. No test ran.

- **Where:** one detached worktree at 87777de2, made from the r54 worktree's repository (`git -C /legion/scratch/tmp/fork/oh-my-pi-r54 worktree add --detach`). I read it from disk and removed it at the end. I did not touch fix2, the jobs tree or oh-my-pi-r54's working tree.
- **The import rule** (`/legion/scratch/tmp/mn6-scratch.z66o5h/reach62.py`, the same as r60's `reach60.py` with r62's targets): from each row's test file, follow every runtime import, through any number of files. That covers static `import` and `export … from` that are not type-only, side-effect imports, and `import("…")` / `require("…")` with a literal specifier, whether relative or `@oh-my-pi/<package>[/sub]` (resolved to that package's `src`). The bun test preload (`scripts/test-preload.ts`) reaches none of the targets.
- **Children:** the rows the imports do not reach are the same ten as at r60. Their test files and the scripts those files start are unchanged since r59 (`git diff --quiet 190151626f0c 87777de227bc` on each). I followed each child script's imports again at r62.

## (a) Rows whose selected test loads session-entry-mask.ts: 593 of 599

| | Product rows | Budget rows | Test files |
|---|---|---|---|
| Through the test file's static imports | 576 | 12 | 129 |
| Through a child process the selected test starts | 5 | 0 | 3 |
| **Total (a)** | **581** | **12** | 132 |
| Not reached | 6 | 0 | 5 |

- `session-manager.ts` imports `session-entry-mask.ts` (`src/session/session-manager.ts:253`, a value import). So every row that loads `session-manager.ts` also loads the mask: the check found no row that reaches the manager without the mask.
- Other paths to the mask, for files that skip the manager: `entry-patches.ts:107`, `task/executor.ts:127`, `task/subagent-revive.ts:26`, `session/btw-history.ts:10` and `collab/guest.ts:34`.
- In every import-reaching test file the mask is reached through static imports alone. So the whole file loads it, whatever test the row's pattern selects.

**Every (a) row reached through imports, with its chain:** `/legion/scratch/tmp/controls/r62-reach-a.tsv`, giving row, test file and chain. Example chains:
- `test/session/resume-tail-store-mask.test.ts -> src/session/session-manager.ts -> src/session/session-entry-mask.ts`
- `test/session/resume-replay/build.test.ts -> src/session/entry-patches.ts -> src/session/session-entry-mask.ts`

**The 5 rows reached through a child process:** the same five as at r60, followed again at r62.

| Row | Child the selected test starts, and its chain at r62 |
|---|---|
| r30-31-U28-signal-teardown-no-drain | `test/modes/rpc-signal-drain.test.ts` writes `runtime.ts` that imports `src/sdk.ts` and `src/modes/rpc/rpc-mode.ts` (`:29-30`), then runs it (`:60`). Chain: `src/sdk.ts -> src/session/session-manager.ts -> src/session/session-entry-mask.ts` (also through `rpc-mode.ts`). |
| r45-spawn-run-taken | `test/task/spawn-run.test.ts:56-57`: `runProbe("task-taken-chain-probe.ts", "run-ends-early")`. Chain: `test/fixtures/task-taken-chain-probe.ts -> src/task/executor.ts -> src/session/session-entry-mask.ts`. |
| r47-host-imports-dropped, r47-host-imports-prefix-regex, r47-host-imports-listed-regex | `test/session/resume-replay/build-preload.test.ts` writes `driver.ts` that imports `src/extensibility/extensions/loader.ts` and `src/session/session-manager.ts` (`:52-53`), then runs it with `--preload build-preload.ts` (`:66-72`). The preload itself does not reach the mask: it imports `node:path` and, dynamically, `legacy-pi-compat.ts`. |

**The 6 rows not reached:** the same six as at r60. By this read they carry past r62 unchanged. None of their patches touches a file r62 changes.

| Row | Test file | Why |
|---|---|---|
| P01.2, P02.2 | `test/session-storage.test.ts` | Imports none of the targets and starts no process. |
| CATCHC11 | `packages/agent/test/agent.test.ts` | In `packages/agent`. |
| UI-omfg-controller | `test/modes/controllers/omfg-controller.test.ts` | Imports none of the targets. It names `src/example.ts` only as tool-call data. |
| LDR27-rpc-enqueue | `test/rpc-output.test.ts` | Reaches the mask only through `src/cli.ts`, which it starts only in the tests at `:13` and `:223`. Chain: `src/cli.ts -> src/cli-commands.ts -> src/commands/complete.ts -> src/session/session-manager.ts -> src/session/session-entry-mask.ts`. The row's pattern selects `:179` and `:203`, which start nothing. |
| r53-observer-maintenance-reader-untagged | `test/session/resume-replay/process-observer.test.ts` | Imports none of the targets. It names `session/session-manager.ts` only as caller strings in its events. |

## (b) Rows whose test file is, or loads, one of r62's changed test and harness files: 9

All nine are also in (a).

| Row | Test file | r62 files it loads or is |
|---|---|---|
| r49-work-copy-split-lines, r50-work-copy-lines-unchecked, r50-work-copy-last-line-unchecked, r51-receipt-read-refuses-cut-tail, r52-receipt-read-parses-cut-tail | `test/session/resume-replay/control-evidence.test.ts` (is one) | `control-evidence.ts` and `controls.ts` |
| r51-receipt-reads-checked | `test/session/resume-replay/build.test.ts` (is one) | `control-evidence.ts`, and through it `controls.ts` |
| r30-40-store-mask-escaped-literal-dropped, r30-40-store-mask-raw-literal-dropped, r30-40-store-mask-regex-scans-state | `test/session/resume-tail-store-mask.test.ts` (is one) | none of the harness files |

No test file names one of these files only as a path string without importing it.

## (c) Rows whose patch touches a file r62 changes: 6

- **`src/session/session-entry-mask.ts`: no row patches it.**
- Harness files: the six r49 to r52 rows patch `control-evidence.ts`. All six still apply at r62 (see `manifest-next20-report.md`, section "Recheck at r62").

## For r62

- **Rerun list = (a) ∪ (b) = 593 rows:** 581 product rows and all 12 budget rows. That is every row except P01.2, P02.2, CATCHC11, UI-omfg-controller, LDR27-rpc-enqueue and r53-observer-maintenance-reader-untagged.
- **Regenerated:** none. Every row of both manifests applies at r62.

## Limits

- [INFERENCE] The read follows module imports, and the processes a test starts through a literal script or a script the test writes. A test that starts a script by a path built some other way would not show up. The searches found no other started script in the six unreached rows' test files, and those files are unchanged since r59.
