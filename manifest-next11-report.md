# manifest-next11.tsv: negative-control rows at d0e84770 (release head)

`/legion/scratch/tmp/controls/manifest-next11.tsv` has 580 rows: manifest-next10's 578, with r49-work-copy-split-lines regenerated, and two r50 controls. No test ran: only `git apply` and the symbol check.

- **Head:** fix2 at **d0e84770e84465e03ae5c1ffecb90ef9c1d3f5d3** (r50, the release head; one commit on dcc2cc4cd1 that squashes r28 to r50). Over 7efec32e63 it changes two replay-harness test files only: `test/session/resume-replay/control-evidence.ts` and `control-evidence.test.ts`.
- **Where:** one detached worktree made from fix2 at d0e84770, removed at the end. fix2's working tree was not touched.
- **Checker:** `check-manifest.py` as manifest-next9 and -next10 used it.
- manifest-next6 to -next10 and their reports describe every earlier row; manifest-next9's report lists the Legion-tree controls of r47 and r48, which stay out of the fork manifest.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next10 (578 rows) | 577 |
| Regenerated | 1: r49-work-copy-split-lines. Main regenerated its patch and log against d0e84770 in place (`r28-tests/controls/r49-work-copy-split-lines.{patch,log}`), so its path stays; its pattern changed (below). No `patches-next11/` directory. |
| New (r50) | 2 |
| Dropped | 0 |
| Total | 580 |

**Test-side rows:** the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait, r30-40-cold-record-same-inputs-plugins, the three r47-host-imports rows, r49-work-copy-split-lines, and the two r50 rows (`r50-work-copy-.*`): each r49/r50 patch changes only the harness `test/session/resume-replay/control-evidence.ts`.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next11.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*'`

Result at d0e84770e8: `rows=580 dups=[] ok=580 bad=0`. Every row passed on the first run.

**Test-name patterns:** each part of each row's pattern was searched for in its test file at d0e84770. No new miss: the misses are the templated names manifest-next6 lists, and CATCHC11's test is outside `packages/coding-agent`. The r49 and r50 patterns match their tests.

| Row | Old pattern | New pattern | Why |
|---|---|---|---|
| r49-work-copy-split-lines | `reads a working copy's size, hash and compactions` | `gives the same size, hash and compactions wherever its reads split its lines` | r50 renamed the test, now in the describe "a working copy read in fixed-size reads" (Main). The regenerated log fails it at `control-evidence.test.ts:41` (0 pass, 1 fail); the patch changes one line of `readWorkCopy` (hunk at `:71`). |

## New rows: r50 (`/legion/scratch/tmp/r28-tests/controls/`)

Both use `test/session/resume-replay/control-evidence.test.ts` and the pattern `refuses a line that is not a whole record` (Main). Each log fails the same case, "a working copy read in fixed-size reads > refuses a line that is not a whole record with an identity, and a last line with no newline", at `:67` (0 pass, 1 fail). Each patch applies as saved.

| Row | Patch (harness `control-evidence.ts`, `readWorkCopy`) |
|---|---|
| r50-work-copy-lines-unchecked | adds one line in the line check (hunk at `:37`): lines are not checked as whole records |
| r50-work-copy-last-line-unchecked | changes one line (hunk at `:79`): the last line is not checked |

## Caveats

- No row has run at d0e84770. The rows regenerated in earlier manifests rest on reading the code and the tests.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next11.tsv`
- Patches: none new here; rows keep their manifest-next10 paths (`patches-next7/`, `patches-next6/`, older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at d0e84770> /legion/scratch/tmp/controls/manifest-next11.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
