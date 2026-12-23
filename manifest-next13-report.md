# manifest-next13.tsv: negative-control rows at 23fefb73 (release head)

`/legion/scratch/tmp/controls/manifest-next13.tsv` has 583 rows: manifest-next12's 582, with the five r49 to r51 harness rows regenerated, and one r52 control. No test ran: only `git apply` and the symbol check.

- **Head:** fix2 at **23fefb7307d6e741b409bc8d493497feaa6fd175** (r52, the release head; one commit on dcc2cc4cd1 that squashes r28 to r52). Over 0ce248e89c it changes two replay-harness test files only: `test/session/resume-replay/control-evidence.ts` and `control-evidence.test.ts`.
- **Where:** one detached worktree made from fix2 (at 0ce248e8, then checked out at 23fefb73), removed at the end. fix2's working tree was not touched.
- **Checker:** `check-manifest.py` as manifest-next9 to -next11 used it.
- **manifest-next12 was not checked to the end** at 0ce248e8: its r49 to r51 patches were regenerated in place against r52 while that check ran (see its report). Its 577 rows from manifest-next11 are carried here unchanged.
- manifest-next6 to -next11 and their reports describe every earlier row; manifest-next9's report lists the Legion-tree controls of r47 and r48, which stay out of the fork manifest.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next12 (582 rows) | 577 |
| Regenerated | 5: r49-work-copy-split-lines, r50-work-copy-lines-unchecked, r50-work-copy-last-line-unchecked, r51-receipt-reads-checked, r51-receipt-read-refuses-cut-tail. Main regenerated their patches and logs against 23fefb73 in place (`r28-tests/controls/`, 00:55:49 to 00:56:03 UTC), so their paths and patterns stay. Main's message named six such rows; the manifest has five r49 to r51 rows, and the sixth harness row is the new r52 one. No `patches-next13/` directory. |
| New (r52) | 1 |
| Dropped | 0 |
| Total | 583 |

**Test-side rows:** the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait, r30-40-cold-record-same-inputs-plugins, the three r47-host-imports rows, and the six r49 to r52 harness rows (`r49-work-copy-split-lines`, `r50-work-copy-.*`, `r51-receipt-.*`, `r52-receipt-.*`): each patch changes only `test/session/resume-replay/control-evidence.ts`.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next13.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*'`

Result at 23fefb7307: `rows=583 dups=[] ok=583 bad=0`. Every row passed on the first run.

The six harness patches' SHA-256 sums were taken before the run and matched after it (`sha256sum -c`), so the check read the files as they are now.

**Test-name patterns:** each part of each row's pattern was searched for in its test file at 23fefb73. No new miss: the misses are the templated names manifest-next6 lists, and CATCHC11's test is outside `packages/coding-agent`. The r49 to r52 patterns match their tests.

## The six harness rows (logs in `r28-tests/controls/`)

| Row | Test | Pattern | Fails (log) |
|---|---|---|---|
| r49-work-copy-split-lines | `control-evidence.test.ts` | `gives the same size, hash and compactions wherever its reads split its lines` | `:42` |
| r50-work-copy-lines-unchecked | same | `refuses a line that is not a whole record` | "refuses a line that is not a whole record with an identity, and a last line with no newline", `:68` |
| r50-work-copy-last-line-unchecked | same | same | same, `:68` |
| r51-receipt-reads-checked | `build.test.ts` | `record left out for its size` | "stops the build at a record left out for its size and names its cause in the build's receipt, also on a cut copy", `build.test.ts:1020` |
| r51-receipt-read-refuses-cut-tail | `control-evidence.test.ts` | `reads for a receipt` | "reads for a receipt a copy that a failed write left cut, decoding only its compactions", `:83` |
| **r52-receipt-read-parses-cut-tail** (new) | same | `reads for a receipt` (Main) | the same case, `:83` (0 pass, 1 fail); the patch removes one line of `readWorkCopy` (hunk at `:48`) |

Each patch applies as saved.

## Caveats

- No row has run at 23fefb73. The rows regenerated in earlier manifests rest on reading the code and the tests.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next13.tsv`
- Patches: none new here; rows keep their manifest-next12 paths (`patches-next7/`, `patches-next6/`, older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 23fefb73> /legion/scratch/tmp/controls/manifest-next13.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
