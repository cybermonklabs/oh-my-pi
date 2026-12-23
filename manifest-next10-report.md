# manifest-next10.tsv: negative-control rows at 7efec32e (release head)

`/legion/scratch/tmp/controls/manifest-next10.tsv` has 578 rows: manifest-next9's 577 and one r49 control. No test ran: only `git apply` and the symbol check.

- **Head:** fix2 at **7efec32e63d72f452bc1aee8262ad3daeab03336** (r49, the release head; one commit on dcc2cc4cd1 that squashes r28 to r49). Over 8edd838cd1 it changes three replay-harness test files only: `test/session/resume-replay/control-evidence.ts`, `control-evidence.test.ts` and `build.test.ts`. No earlier row patches them.
- **Where:** one detached worktree made from fix2 at 7efec32e, removed at the end. fix2's working tree was not touched.
- **Checker:** `check-manifest.py` as manifest-next9 used it (its exports cache cleared for each row; its call rule does not start a name at an escape's letter).
- manifest-next6 to -next9 and their reports describe every earlier row; manifest-next9's report lists the Legion-tree controls of r47 and r48, which stay out of the fork manifest.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next9 (577 rows) | 577 |
| Regenerated | 0 (no `patches-next10/` directory) |
| New (r49) | 1 |
| Dropped | 0 |
| Total | 578 |

**Test-side rows:** the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait, r30-40-cold-record-same-inputs-plugins, the three r47-host-imports rows, and now r49-work-copy-split-lines: its patch changes only the harness `test/session/resume-replay/control-evidence.ts`, so the regex names it.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next10.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines'`

Result at 7efec32e63: `rows=578 dups=[] ok=578 bad=0`.

Every row passed on the first run, so nothing was regenerated.

**Test-name patterns:** each part of each row's pattern was searched for in its test file at 7efec32e. No new miss: the misses are the templated names manifest-next6 lists, and CATCHC11's test is outside `packages/coding-agent`. The new row's pattern matches its test.

## New row: r49 (`/legion/scratch/tmp/r28-tests/controls/`)

| Row | Test | Pattern | Fails (log) |
|---|---|---|---|
| r49-work-copy-split-lines | `test/session/resume-replay/control-evidence.test.ts` | `reads a working copy's size, hash and compactions` (Main) | "reads a working copy's size, hash and compactions alike wherever its reads split its lines", at `:36` (0 pass, 1 fail). The patch changes one line of `readWorkCopy` in the harness `control-evidence.ts` (hunk at `:62`). |

The patch applies as saved.

## Caveats

- No row has run at 7efec32e. The rows regenerated in earlier manifests rest on reading the code and the tests.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next10.tsv`
- Patches: none new; rows keep their manifest-next9 paths (`patches-next7/`, `patches-next6/`, older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 7efec32e> /legion/scratch/tmp/controls/manifest-next10.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
