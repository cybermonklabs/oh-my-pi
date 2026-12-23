# manifest-next9.tsv: negative-control rows at 04592ad7

`/legion/scratch/tmp/controls/manifest-next9.tsv` has 577 rows: manifest-next8's 575 without the r46 row, and three r47 controls. No test ran: only `git apply` and the symbol check.

- **Head:** fix2 at **04592ad719d7245161143b52aa2857b15dfdfdbc** (r47; one commit on dcc2cc4cd1 that squashes r28 to r47). Over 9690b846b3 it changes one source file, `src/extensibility/plugins/legacy-pi-compat.ts` (+16), and four test files: the resume-replay harness `test/session/resume-replay/build-preload.ts`, `build-preload.test.ts`, `test/session/composition-bounds.ts` and `test/session/resume-record-composition.test.ts`.
- **Where:** one detached worktree made from fix2 at 04592ad7, removed at the end. fix2's working tree was not touched.
- **Checker:** `check-manifest.py` with both fixes the earlier reports give: its exports cache is cleared for each row (manifest-next6), and its call rule does not start a name at an escape's letter (`(?<![\w$.#\\])`, manifest-next8). The second fix was made before this run; this is the first full run with it.
- manifest-next6, -next7 and -next8 and their reports describe every earlier row.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next8 (575 rows) | 574 |
| Regenerated | 0 (no `patches-next9/` directory) |
| New (r47) | 3 |
| Dropped | 1: r46-build-preload-host-imports, which r47's three controls replace (Main) |
| Total | 577 |

**Test-side rows:** the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait, r30-40-cold-record-same-inputs-plugins, and the three r47 rows: each patch changes only the harness `test/session/resume-replay/build-preload.ts`, so the regex names them (`r47-host-imports-.*`). The r46 row left the regex with its row.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next9.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*'`

Result at 04592ad719: `rows=577 dups=[] ok=577 bad=0`.

Every row passed on the first run, so nothing was regenerated.

**Test-name patterns:** each part of each row's pattern was searched for in its test file at 04592ad7. No new miss: the misses are the templated names manifest-next6 lists, and CATCHC11's test is outside `packages/coding-agent`. The r47 rows' pattern matches their test.

**Recheck at r48, the release head:** fix2 at **8edd838cd1ac5df2c7ea2050a2dfd5dc2b9ac47c** (one commit on dcc2cc4cd1). Over 04592ad7 it changes four test files only: `test/session/resume-record-composition.test.ts`, `test/session/resume-replay/plugin-size-fixture.ts`, `test/session/resume-tail-same.test.ts` and `test/session/session-reducers-base.test.ts`; no row patches them. The same manifest, unchanged, with the same command in a fresh detached worktree at 8edd838c (removed after): `rows=577 dups=[] ok=577 bad=0`. The patterns were searched again at 8edd838c, with no new miss.

## New rows: r47 (`/legion/scratch/tmp/r28-tests/controls/`)

All three use `test/session/resume-replay/build-preload.test.ts` and the pattern `hands the Legion plugin the host's own module` (Main). Each log fails the same case, "hands the Legion plugin the host's own module for each host import, and leaves every other byte to the plugin", at `:88` (0 pass, 1 fail). Each patch applies as saved.

| Row | Patch (harness `build-preload.ts`) |
|---|---|
| r47-host-imports-dropped | drops the host-import rewrite of the Legion plugin's source (hunk at `:79`) |
| r47-host-imports-prefix-regex | rewrites host imports by a prefix regex (hunk at `:58`, the `transforms` map) |
| r47-host-imports-listed-regex | rewrites only listed host imports by regex (hunk at `:58`) |

## Controls left out

**Legion-tree controls (not fork rows):** `r47-composition-trial-journal-read`, `r47-composition-trial-journal-fence-answers-absent` (r47), `r48-resume-tail-same-trial-journal` and `r48-session-reducers-base-trial-journal` (r48). All four patch `packages/pi-legion/src/session-reducers.ts`, in the Legion tree, not the fork. Their logs are beside them in `r28-tests/controls/`.

The controls manifest-next6 left out stay out (see its report).

## Caveats

- No row has run at 04592ad7. The regenerated rows of the earlier manifests rest on reading the code and the tests.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next9.tsv`
- Patches: none new; rows keep their manifest-next8 paths (`patches-next7/`, `patches-next6/`, older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 04592ad7> /legion/scratch/tmp/controls/manifest-next9.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
