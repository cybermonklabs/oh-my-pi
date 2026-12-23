# manifest-next15.tsv: negative-control rows at 3abe5b54 (release head)

> **Superseded by manifest-next16 (r55, 78cd3929).** The check at 3abe5b54 printed `rows=587 dups=[] ok=587 bad=0`, but the harness patches in `r28-tests/controls/` were regenerated in place against r55 during that run (01:56:12 to 01:56:33 UTC): the SHA-256 of `r54-ledger-hand-list.patch` taken before the run did not match after it. So that line does not certify the r54 patches as they were, and the r54 versions no longer exist. manifest-next16 and its report replace this manifest.

`/legion/scratch/tmp/controls/manifest-next15.tsv` has 587 rows: manifest-next14's 585, with the two r53 rows regenerated, and two r54 controls. No test ran: only `git apply` and the symbol check.

- **Head:** fix2 at **3abe5b5411dd91cdc9a2b061f551935f16fa8010** (r54, the release head; one commit on dcc2cc4cd1 that squashes r28 to r54; brief `/legion/scratch/tmp/member-review-r54.md`). Over c1a6c16f29 it changes seven harness test files only: `test/session/resume-replay/accounting.ts`, `accounting.test.ts`, `process-observer.ts`, `process-observer.test.ts`, `test/session/resume-same-harness.ts`, and the new `test/session/session-read-methods.ts` and `session-read-methods.test.ts`.
- **Where:** one detached worktree made from fix2 at 3abe5b54, removed at the end. fix2's working tree was not touched. The r53 and r54 patches and logs were made by Main in `/legion/scratch/tmp/fork/oh-my-pi-r54`.
- **Checker:** `check-manifest.py` as manifest-next9 to -next14 used it.
- manifest-next6 to -next14 and their reports describe every earlier row; manifest-next9's report lists the Legion-tree controls of r47 and r48, which stay out of the fork manifest.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next14 (585 rows) | 583 |
| Regenerated | 2: r53-observer-maintenance-reader-untagged and r53-accounting-maintenance-query-unchecked. Main regenerated their patches and logs against 3abe5b54 in place (`r28-tests/controls/`), so their paths stay; their patterns changed (below). No `patches-next15/` directory. |
| New (r54) | 2 |
| Dropped | 0 |
| Total | 587 |

**Rows on the files r54 changes:** of manifest-next14's rows, only the two r53 rows patch any of the seven files (`process-observer.ts`, `accounting.ts`); no row patched `resume-same-harness.ts` or the new `session-read-methods.ts`.

**Test-side rows:** the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait, r30-40-cold-record-same-inputs-plugins, the three r47-host-imports rows, the six r49 to r52 harness rows, the two r53 rows and the two r54 rows (`r54-.*`): each r54 patch changes only a harness file (`session-read-methods.ts` or `resume-same-harness.ts`).

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next15.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*'`

Result at 3abe5b5411: `rows=587 dups=[] ok=587 bad=0`, not valid for the r54 harness patches (see the note at the top).

The harness patches' SHA-256 sums were taken before the run; after it, `r54-ledger-hand-list.patch` no longer matched (rewritten at 01:56:21 UTC for r55).

**Test-name patterns:** each part of each row's pattern was searched for in its test file at 3abe5b54. No new miss: the misses are the templated names manifest-next6 lists, and CATCHC11's test is outside `packages/coding-agent`. The r53 and r54 patterns match their tests.

| Row | Old pattern | New pattern (Main) | Fails (regenerated log) |
|---|---|---|---|
| r53-observer-maintenance-reader-untagged | `maintenance window read alike` | `every SessionManager reducer read` | "names the reducer and keeps the query of every SessionManager reducer read", `process-observer.test.ts:476`; hunk in `ReplayObserver` (`:469`) |
| r53-accounting-maintenance-query-unchecked | `only the session.s maintenance awaits` | `requires the query of every SessionManager reducer read` | "requires the query of every SessionManager reducer read of the memory transcript", `accounting.test.ts:2172`; hunk in `accountReplay` (`:1258`) |

r54 renamed both tests; each log is 0 pass, 1 fail.

## New rows: r54 (`/legion/scratch/tmp/r28-tests/controls/`)

Both use `test/session/session-read-methods.test.ts`. Each patch applies as saved.

| Row | Patch | Pattern (Main) | Fails (log) |
|---|---|---|---|
| r54-read-table-unclassified | `test/session/session-read-methods.ts`: removes one entry of `SESSION_READ_METHODS` (hunk at `:21`) | `classifies every SessionManager method` | "classifies every SessionManager method its name marks as a possible history read", at `:28` (0 pass, 1 fail) |
| r54-ledger-hand-list | `test/session/resume-same-harness.ts`: changes one line of `ReadLedger` (hunk at `:288`) | `names in the resume-same ledger` | "names in the resume-same ledger the reducer of every reducer read", at `:38` (0 pass, 1 fail) |

## Caveats

- No row has run at 3abe5b54. The rows regenerated in earlier manifests rest on reading the code and the tests.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next15.tsv`
- Patches: none new here; rows keep their manifest-next14 paths (`patches-next7/`, `patches-next6/`, older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 3abe5b54> /legion/scratch/tmp/controls/manifest-next15.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
