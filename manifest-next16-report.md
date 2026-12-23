# manifest-next16.tsv: negative-control rows at 78cd3929 (release head)

`/legion/scratch/tmp/controls/manifest-next16.tsv` has 589 rows: manifest-next15's 587, with the ten r49 to r54 harness rows regenerated, and two r55 controls. No test ran: only `git apply` and the symbol check.

- **Head:** fix2 at **78cd39299ebc016529477d414ffcae4820eb529c** (r55, the release head; one commit on dcc2cc4cd1 that squashes r28 to r55; brief `/legion/scratch/tmp/member-review-r55.md`). Over 3abe5b5411 it changes two harness test files only: `test/session/resume-same-harness.ts` and `test/session/session-read-methods.test.ts`.
- **Where:** one detached worktree made from fix2 (at 3abe5b54, then checked out at 78cd3929), removed at the end. fix2's working tree was not touched. The harness patches and logs were made by Main in `/legion/scratch/tmp/fork/oh-my-pi-r54` with `/legion/scratch/tmp/r55-controls.py`.
- **Checker:** `check-manifest.py` as manifest-next9 to -next15 used it.
- **manifest-next15 is superseded** without a valid check: its r54 harness patches were rewritten for r55 during its run at 3abe5b54 (see its report).
- manifest-next6 to -next15 and their reports describe every earlier row; manifest-next9's report lists the Legion-tree controls of r47 and r48, which stay out of the fork manifest.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next15 (587 rows) | 577 |
| Regenerated | 10: the r49 to r54 harness rows (r49-work-copy-split-lines; r50-work-copy-lines-unchecked, -last-line-unchecked; r51-receipt-reads-checked, -read-refuses-cut-tail; r52-receipt-read-parses-cut-tail; r53-observer-maintenance-reader-untagged, r53-accounting-maintenance-query-unchecked; r54-read-table-unclassified, r54-ledger-hand-list). Main regenerated their patches and logs against 78cd3929 in place (`r28-tests/controls/`, 01:56:12 to 01:56:33 UTC), so their paths and patterns stay. No `patches-next16/` directory. |
| New (r55) | 2 |
| Dropped | 0 |
| Total | 589 |

**Test-side rows:** the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait, r30-40-cold-record-same-inputs-plugins, the three r47-host-imports rows, the ten r49 to r54 harness rows and the two r55 rows (`r55-.*`): each r55 patch changes only `test/session/resume-same-harness.ts`.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next16.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*'`

Result at 78cd39299e: `rows=589 dups=[] ok=589 bad=0`. Every row passed on the first run.

The twelve r49 to r55 harness patches' SHA-256 sums were taken before the run and matched after it (`sha256sum -c`), so the check read the files as they are now. `/legion/scratch/tmp/fork/oh-my-pi-ctlrun` is at 78cd39299e (checked with `git rev-parse HEAD`).

**Test-name patterns:** each part of each row's pattern was searched for in its test file at 78cd3929. No new miss: the misses are the templated names manifest-next6 lists, and CATCHC11's test is outside `packages/coding-agent`. The r49 to r55 patterns match their tests.

## The r53 to r55 rows on `session-read-methods.test.ts` and the replay tests (logs in `r28-tests/controls/`)

| Row | Test | Pattern | Fails (log) |
|---|---|---|---|
| r53-observer-maintenance-reader-untagged | `resume-replay/process-observer.test.ts` | `every SessionManager reducer read` | `:476` |
| r53-accounting-maintenance-query-unchecked | `resume-replay/accounting.test.ts` | `requires the query of every SessionManager reducer read` | `:2172` |
| r54-read-table-unclassified | `session-read-methods.test.ts` | `classifies every SessionManager method` | `:31` |
| r54-ledger-hand-list | same | `names in the resume-same ledger` | `:48` (the log as regenerated at 01:56:23; Main's message gave `:45`) |
| **r55-ledger-record-throw-holds-depth** (new) | same | `the read after one whose record threw` (Main) | "measures in the resume-same ledger the read after one whose record threw", `:60` (0 pass, 1 fail); hunk in `ReadLedger` (`resume-same-harness.ts:353`) |
| **r55-ledger-release-after-record** (new) | same | `another reaction to a read.s answer starts` (Main) | "measures in the resume-same ledger a read that another reaction to a read's answer starts", `:73` (0 pass, 1 fail); hunk in `ReadLedger` (`:372`) |

The r49 to r52 rows keep the tests and patterns manifest-next13's report gives. Each patch applies as saved.

## Caveats

- No row has run at 78cd3929. The rows regenerated in earlier manifests rest on reading the code and the tests.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next16.tsv`
- Patches: none new here; rows keep their manifest-next15 paths (`patches-next7/`, `patches-next6/`, older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh /legion/scratch/tmp/fork/oh-my-pi-ctlrun /legion/scratch/tmp/controls/manifest-next16.tsv <out dir> [row ...]` (that worktree is at 78cd3929, per Main). FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
