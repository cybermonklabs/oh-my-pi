# manifest-next12.tsv: negative-control rows at 0ce248e8 (release head)

> **Superseded by manifest-next13 (r52, 23fefb73), and not checked to the end at 0ce248e8.** While the check at 0ce248e8 ran, the r49 to r51 patches and logs in `r28-tests/controls/` were regenerated in place against r52 (00:55:49 to 00:56:03 UTC), before the check reached those rows at the end of the manifest. The r51 versions no longer exist, so the check was stopped and no result is given for this manifest. manifest-next13 and its report replace it.

`/legion/scratch/tmp/controls/manifest-next12.tsv` has 582 rows: manifest-next11's 580, with the three r49/r50 work-copy rows regenerated, and two r51 controls. No test ran: only `git apply` and the symbol check.

- **Head:** fix2 at **0ce248e89cab280ded4d95d65cb4adc95429b447** (r51, the release head; one commit on dcc2cc4cd1 that squashes r28 to r51). Over d0e84770e8 it changes three replay-harness test files only: `test/session/resume-replay/control-evidence.ts`, `control-evidence.test.ts` and `build.test.ts`.
- **Where:** one detached worktree made from fix2 at 0ce248e8, removed at the end. fix2's working tree was not touched.
- **Checker:** `check-manifest.py` as manifest-next9 to -next11 used it.
- manifest-next6 to -next11 and their reports describe every earlier row; manifest-next9's report lists the Legion-tree controls of r47 and r48, which stay out of the fork manifest.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next11 (580 rows) | 577 |
| Regenerated | 3: r49-work-copy-split-lines, r50-work-copy-lines-unchecked, r50-work-copy-last-line-unchecked. Main regenerated their patches and logs against 0ce248e8 in place (`r28-tests/controls/`), so their paths and patterns stay. No `patches-next12/` directory. |
| New (r51) | 2 |
| Dropped | 0 |
| Total | 582 |

**Test-side rows:** the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait, r30-40-cold-record-same-inputs-plugins, the three r47-host-imports rows, r49-work-copy-split-lines, the two r50 rows and the two r51 rows (`r51-receipt-.*`): every r49 to r51 patch changes only the harness `test/session/resume-replay/control-evidence.ts`.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next12.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*'`

Result at 0ce248e89c: CHECK_LINE

**Test-name patterns:** each part of each row's pattern was searched for in its test file at 0ce248e8. No new miss: the misses are the templated names manifest-next6 lists, and CATCHC11's test is outside `packages/coding-agent`. The r49 to r51 patterns match their tests.

## Regenerated rows (in place, by Main)

| Row | Pattern (unchanged) | Fails (regenerated log) |
|---|---|---|
| r49-work-copy-split-lines | `gives the same size, hash and compactions wherever its reads split its lines` | `control-evidence.test.ts:42` (0 pass, 1 fail) |
| r50-work-copy-lines-unchecked | `refuses a line that is not a whole record` | "refuses a line that is not a whole record with an identity, and a last line with no newline", `:68` |
| r50-work-copy-last-line-unchecked | same | same, `:68` |

## New rows: r51 (`/legion/scratch/tmp/r28-tests/controls/`)

Each patch changes one line of the harness `control-evidence.ts` and applies as saved.

| Row | Test | Pattern (Main) | Fails (log) |
|---|---|---|---|
| r51-receipt-reads-checked | `test/session/resume-replay/build.test.ts` | `record left out for its size` | "stops the build at a record left out for its size and names its cause in the build's receipt, also on a cut copy", at `build.test.ts:1020` (0 pass, 1 fail). Hunk in `writeReplayBuildReceipt` (`:168`). |
| r51-receipt-read-refuses-cut-tail | `test/session/resume-replay/control-evidence.test.ts` | `reads for a receipt` | "a working copy read in fixed-size reads > reads for a receipt a copy that a failed write left cut, decoding only its compactions", at `:78` (0 pass, 1 fail). Hunk in `readWorkCopy` (`:94`). |

## Caveats

- No row has run at 0ce248e8. The rows regenerated in earlier manifests rest on reading the code and the tests.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next12.tsv`
- Patches: none new here; rows keep their manifest-next11 paths (`patches-next7/`, `patches-next6/`, older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 0ce248e8> /legion/scratch/tmp/controls/manifest-next12.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
