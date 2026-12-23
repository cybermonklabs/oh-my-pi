# manifest-next19.tsv: negative-control rows at 19015162 (release head)

`/legion/scratch/tmp/controls/manifest-next19.tsv` is manifest-next18 unchanged: the same 589 rows, byte for byte (a copy). No test ran: only `git apply`, the symbol check, and a read of the code each row's test runs.

- **Head:** **190151626f0cfd3760bf5d7982716429cd44d200** (r59, the release head; one commit on dcc2cc4cd1 that squashes r28 to r59; brief `/legion/scratch/tmp/member-review-r59.md`). Over da552a4bcb (r58) it changes three harness files: `test/session/resume-replay/process-observer.ts` (`ReplayObserver` keeps each typed error's reducer from its first sighting in `#errors`, every throw event of that error carries it, and `cause()` returns `.id`), `contracts.ts` (a doc comment on `ThrowEvent.reducer`) and `process-observer.test.ts` (one new test, `:436`).
- **Where:** one detached worktree made from the r54 worktree's repository (`git -C /legion/scratch/tmp/fork/oh-my-pi-r54 worktree add --detach … 19015162`), removed at the end. fix2 and the jobs tree were not used. The other reads ran on the commit through the same repository (`git show`, `git grep`).
- **Checker:** `check-manifest.py` as manifest-next9 to -next18 used it.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next18 (589 rows) | 589 |
| Regenerated | 0 |
| New | 0 |
| Dropped | 0 |
| Total | 589 |

One row patches a file r59 changes: r53-observer-maintenance-reader-untagged (`process-observer.ts`, its hunk at `:469`, the head of `call()`, below the changed lines). It still applies as saved.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next19.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*'`

Result at 190151626f: `rows=589 dups=[] ok=589 bad=0`. Every row passed on the first run.

The SHA-256 sums of all 573 distinct patch files the manifest names were taken before the run and matched after it (`sha256sum -c`).

## Rows to rerun at r59

**One row loads `process-observer.ts` at runtime: r53-observer-maintenance-reader-untagged.** Its selected test cannot observe a throw event's reducer.

**How the rows were found** (`reach.py` at 19015162, from each row's test file): static imports that are not type-only, side-effect imports, `import("…")` and `require("…")`, through any number of harness files, to `process-observer.ts` and to the two files that load it for a replay child, `process-preload.ts` (imports it, `:13`) and `process-runner.ts` (imports it, `:42`, and starts children with `--preload process-preload.ts`, `:824`, `:849-850`). Then each row's test file was searched for scripts it starts by path:
- The files that load `process-observer.ts` at runtime are `process-observer.test.ts` (`:22`), `process-preload.test.ts` (`:7`, and its child's `--preload process-preload.ts`, `:166-167`), `process-preload.ts` and `process-runner.ts`; `process-runner.ts` is loaded by `process-runner.test.ts`, `resume.test.ts` and `rpc-smoke.test.ts`. Of all these test files, only `process-observer.test.ts` is a row's test.
- The manifest's other replay tests (`accounting.test.ts`, `build.test.ts`, `control-evidence.test.ts`, `build-preload.test.ts`) load none of them. The only child any of them starts is `build-preload.test.ts:66-72`'s, with `--preload build-preload.ts`, which imports only `node:path` and, dynamically, `src/extensibility/plugins/legacy-pi-compat.ts` (`build-preload.ts:1`, `:61`).

| Row | Path to `process-observer.ts` | Selected test (pattern `every SessionManager reducer read`) | Can it observe a throw event's reducer? |
|---|---|---|---|
| r53-observer-maintenance-reader-untagged | `process-observer.test.ts:22` `import { digest, ReplayObserver, serviceAnswer, wireField } from "./process-observer"` | `:493` only, "names the reducer and keeps the query of every SessionManager reducer read" (the pattern matches no other title in the file, the new `:436` test included) | **No.** The test calls `observer.call(manager, …, () => undefined)` for each reducer read (`:497-498`): nothing throws and it never calls `observer.thrown`. It keeps only `operation` begin events (`:499-502`) and asserts their `reducer` and `queryFile` (`:503-505`). The r59 change is to `#errors` (`process-observer.ts:236`), `thrown` (`process-observer.ts:375-400`) and `cause()` (`process-observer.ts:402-404`). `call()` reaches only `cause()` (`process-observer.ts:499`), which answers the same id as before (`#errors.get(error)?.id` where it was `#errors.get(error)`), or `undefined` for a value that is not a typed error, as here. |

[INFERENCE] By this read, a run of manifest-next18 at da552a4b carries to 19015162 for every row: the one row that loads the changed module runs a test whose events the change does not alter.

## Caveats

- No row has run at 19015162.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next19.tsv` (identical to manifest-next16 to -next18)
- Patches: none new; rows keep their manifest-next16 paths
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 19015162> /legion/scratch/tmp/controls/manifest-next19.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
