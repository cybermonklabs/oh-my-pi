# r60 reach: manifest-next19 rows that r60's changes reach (read at r59)

Read at **190151626f0cfd3760bf5d7982716429cd44d200** (r59), for the r60 change the architect's condition 4 names (`dispatch://INFRA-7923/comment/50d52056-ba06-4dc4-9dc1-e28c78a70320`): `src/session/session-manager.ts`, `src/session/resume-record.ts`, and the harness files `test/session/resume-replay/controls.ts`, `control-evidence.ts`, `control-evidence.test.ts`, `build.test.ts` and `run.sh`. Manifest: `/legion/scratch/tmp/controls/manifest-next19.tsv` (589 rows). No test ran.

- **Where:** one detached worktree at 19015162 made from the r54 worktree's repository (`git -C /legion/scratch/tmp/fork/oh-my-pi-r54 worktree add --detach`), read from disk and removed at the end. Not fix2, not the jobs tree, not oh-my-pi-r54's working tree.
- **The import rule** (`/legion/scratch/tmp/mn6-scratch.z66o5h/reach60.py`), as for r57 to r59, now also resolving package specifiers: from each row's test file, every runtime import, through any number of files: static `import` and `export … from` that are not type-only (`import type`, or braces holding only `type` names), side-effect imports, and `import("…")` / `require("…")` with a literal specifier, relative or `@oh-my-pi/<package>[/sub]` (resolved to that package's `src`, as its `exports` map does). The bun test preload (`scripts/test-preload.ts`) imports neither file. Every one of the import-reaching test files reaches both files through static imports alone, so the whole file loads them whatever test its pattern selects.
- **Children:** each test file of a row the imports do not reach was searched for the processes it starts (`Bun.spawn`, `runProbe`, a script it writes and runs), and each such script's imports were followed the same way.
- **Data reads:** each test file was searched for the five harness files as path strings; none reads one as data, and no test runs `run.sh`.

## (a) Rows whose selected test loads session-manager.ts or resume-record.ts: 583 of 589

| | Rows | Test files |
|---|---|---|
| Through the test file's static imports | 578 | 129 |
| Through a child process the selected test starts | 5 | 3 |
| **Total (a)** | **583** | 132 |
| Not reached | 6 | 5 |

The two files are reached together in every row: `session-manager.ts` imports `resume-record.ts`, and no reaching row reaches one without the other.

**Every (a) row with its import chain:** `/legion/scratch/tmp/controls/r60-reach-a.tsv` (row, test file, how, chain to each file). The chains through imports are, for example, `test/session/resume-replay/control-evidence.test.ts -> test/session/resume-replay/control-evidence.ts -> src/session/session-manager.ts`.

**The 5 rows reached through a child process:**

| Row | Child the selected test starts |
|---|---|
| r30-31-U28-signal-teardown-no-drain | `test/modes/rpc-signal-drain.test.ts:21` (its only test) writes `runtime.ts` importing `src/sdk.ts` and `src/modes/rpc/rpc-mode.ts` (`:23-31`) and runs it (`:60`): `src/sdk.ts -> src/session/session-manager.ts -> src/session/resume-record.ts` |
| r45-spawn-run-taken | `test/task/spawn-run.test.ts:56`, `:57` `runProbe("task-taken-chain-probe.ts", "run-ends-early")`: `test/fixtures/task-taken-chain-probe.ts -> src/task/executor.ts -> src/session/session-manager.ts -> src/session/resume-record.ts` |
| r47-host-imports-dropped, r47-host-imports-prefix-regex, r47-host-imports-listed-regex | `test/session/resume-replay/build-preload.test.ts:17` (its only test) writes `driver.ts` importing `src/session/session-manager.ts` and `src/extensibility/extensions/loader.ts` (`:49-54`) and runs it with `--preload build-preload.ts` (`:66-72`) |

**The 6 rows not reached** (they carry past r60 by this read, unless their own patch stops applying; none is in (c)):

| Row | Test file | Why |
|---|---|---|
| P01.2, P02.2 | `test/session-storage.test.ts` | imports neither file and starts no process |
| CATCHC11 | `packages/agent/test/agent.test.ts` | in `packages/agent`; imports neither file, starts no process |
| UI-omfg-controller | `test/modes/controllers/omfg-controller.test.ts` | imports neither; names `src/example.ts` only as tool-call data (`:91`) |
| LDR27-rpc-enqueue | `test/rpc-output.test.ts` | imports neither. The file starts `src/cli.ts` (which loads `session-manager.ts` through `src/commands/complete.ts`) only in the tests at `:13` and `:223` (spawns at `:15`, `:267`); the row's pattern selects `:179` and `:203`, which start nothing |
| r53-observer-maintenance-reader-untagged | `test/session/resume-replay/process-observer.test.ts` | imports neither; names `session/session-manager.ts` only as caller strings in its events (`:408`, `:420`, `:431`, `:447`, `:455`, `:585`) |

## (b) Rows whose test file reads one of the five harness files: 6

All six are also in (a). No row's test runs or reads `run.sh`; no test file reads any of the five as data.

| Row | Test file | Harness files it loads |
|---|---|---|
| r49-work-copy-split-lines | `test/session/resume-replay/control-evidence.test.ts` (is one) | `control-evidence.ts` (`control-evidence.test.ts:7`) and `controls.ts` (`:8`) |
| r50-work-copy-lines-unchecked | same | same |
| r50-work-copy-last-line-unchecked | same | same |
| r51-receipt-read-refuses-cut-tail | same | same |
| r52-receipt-read-parses-cut-tail | same | same |
| r51-receipt-reads-checked | `test/session/resume-replay/build.test.ts` (is one) | `control-evidence.ts` (`build.test.ts:37`), and through it `controls.ts` (`control-evidence.ts:13`) |

## (c) Rows whose patch touches session-manager.ts or resume-record.ts: 93

All 93 patch `src/session/session-manager.ts`; **no row patches `src/session/resume-record.ts`**. All 93 are in (a). These may stop applying at r60 and then need regenerating in place.

P11a, P11b, P15, P20a, P20b, P20d, P21a, P21b, P22, P22d, P09g, P22e, RESTORE1, RESTORE1pg, P23, P24a, P25a, P25b, P25c, P27, P28a, P32, P37, P43, P29d, P24b, P28b, P29a, P39, P44, P49, P51b, P52, P54, P55, P61, P61b, P61c, P63a, P63b, P65, P67, P68a, P68b, P74a, P75a, P75b, P38a, P38b, P40, P42, P66, P69a, P69b, P69c, P69d, P16, P63d, P63e, P63f, P63g, WORD3, WORD5, WORD6, PROV3, PROV4, CAPTURE1, LOOP1, SAMI675a, LLEDGER-ledger-flush-removed, LLEDGER-ledger-withhistory-unmarked, LLEDGER-manager-reads-unrecorded, LDELIV-extview-async-release, LDELIV-extview-constructor, LDELIV-extview-core-read-recorded, LDELIV-extview-every-member, LDELIV-extview-load-stays-recorded, LDELIV-extview-one-per-manager, LDELIV-held-fence-recorded, R25-readreducer-fullprefix, LDR26-fence-answers-switch, LDR26-routes-clone-view, LDR26-routes-core-only, LDR26-routes-set-trap, LDELIV-view-receiver, LDR27-view-inherited-target, LDR27-assigned-callback-unbound, LDR27-guard-raw, LDR27-maintenance-history-caller, r28-c05-guard-members-on-raw-guard, r28-c11-wrapper-per-call, r28-c12-refuse-every-delete, r29-c1-view-copies-reducer.

## For r60

- **Rerun list = (a) ∪ (b) = 583 rows** (all of (b) is in (a)): every row but P01.2, P02.2, CATCHC11, UI-omfg-controller, LDR27-rpc-enqueue and r53-observer-maintenance-reader-untagged.
- **May need regenerating:** the 93 (c) rows, plus any row whose patch touches a harness file r60 changes once its diff is known; today the six (b) rows' patches (r49 to r52) change `control-evidence.ts`, which r60 also changes, so those six may stop applying too.

## Limits

- [INFERENCE] The read follows module imports and the processes a test starts through a literal script or a script it writes; a test that starts a script by a path computed some other way would not show. The searches found no other spawned script in the six unreached rows' test files.
- Read at r59. r60's own diff can add imports; the list is to be checked again at the r60 commit.
