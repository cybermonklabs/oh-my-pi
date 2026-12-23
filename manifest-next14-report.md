# manifest-next14.tsv: negative-control rows at c1a6c16f (release head)

`/legion/scratch/tmp/controls/manifest-next14.tsv` has 585 rows: manifest-next13's 583, with the six r49 to r52 harness rows regenerated, and two r53 controls. No test ran: only `git apply` and the symbol check.

- **Head:** fix2 at **c1a6c16f29e7d7df8389c8dd79ab417e5e2f3969** (r53, the release head; one commit on dcc2cc4cd1 that squashes r28 to r53). Over 23fefb7307 it changes five harness test files only: `test/session/resume-replay/accounting.ts`, `accounting.test.ts`, `process-observer.ts`, `process-observer.test.ts` and `test/session/resume-same-harness.ts`.
- **Where:** one detached worktree made from fix2 at c1a6c16f, removed at the end. fix2's working tree was not touched.
- **Checker:** `check-manifest.py` as manifest-next9 to -next13 used it.
- manifest-next6 to -next13 and their reports describe every earlier row; manifest-next9's report lists the Legion-tree controls of r47 and r48, which stay out of the fork manifest.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next13 (583 rows) | 577 |
| Regenerated | 6: r49-work-copy-split-lines, r50-work-copy-lines-unchecked, r50-work-copy-last-line-unchecked, r51-receipt-reads-checked, r51-receipt-read-refuses-cut-tail, r52-receipt-read-parses-cut-tail. Main regenerated their patches and logs against c1a6c16f in place (`r28-tests/controls/`, 01:30:54 to 01:31:01 UTC), so their paths and patterns stay. No `patches-next14/` directory. |
| New (r53) | 2 |
| Dropped | 0 |
| Total | 585 |

**Rows on the files r53 changes:** no row of manifest-next13 patches `accounting.ts`, `process-observer.ts` or `resume-same-harness.ts` (each row's patch was searched for those paths). Only the two new r53 rows do.

**Test-side rows:** the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait, r30-40-cold-record-same-inputs-plugins, the three r47-host-imports rows, the six r49 to r52 harness rows, and the two r53 rows (`r53-.*`): each r53 patch changes only a harness file (`process-observer.ts` or `accounting.ts`).

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next14.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*'`

Result at c1a6c16f29: `rows=585 dups=[] ok=585 bad=0`. Every row passed on the first run.

The eight r49 to r53 harness patches' SHA-256 sums were taken before the run and matched after it (`sha256sum -c`), so the check read the files as they are now.

**Test-name patterns:** each part of each row's pattern was searched for in its test file at c1a6c16f. No new miss: the misses are the templated names manifest-next6 lists, and CATCHC11's test is outside `packages/coding-agent`. The r49 to r53 patterns match their tests.

## New rows: r53 (`/legion/scratch/tmp/r28-tests/controls/`)

Each patch changes one line and applies as saved.

| Row | Test | Pattern (Main) | Fails (log) |
|---|---|---|---|
| r53-observer-maintenance-reader-untagged | `test/session/resume-replay/process-observer.test.ts` | `maintenance window read alike` | "names the reducer and keeps the query of a caller's and a maintenance window read alike", at `:475` (0 pass, 1 fail). Hunk in `ReplayObserver` (`process-observer.ts:469`). |
| r53-accounting-maintenance-query-unchecked | `test/session/resume-replay/accounting.test.ts` | `only the session.s maintenance awaits` | "requires the query of a memory reader that a caller or only the session's maintenance awaits", at `:2171` (0 pass, 1 fail). Hunk in `accountReplay` (`accounting.ts:1259`). |

## Caveats

- No row has run at c1a6c16f. The rows regenerated in earlier manifests rest on reading the code and the tests.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next14.tsv`
- Patches: none new here; rows keep their manifest-next13 paths (`patches-next7/`, `patches-next6/`, older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at c1a6c16f> /legion/scratch/tmp/controls/manifest-next14.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
