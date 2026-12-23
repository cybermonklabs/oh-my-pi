# manifest-next17.tsv: negative-control rows at e887c7fe (release head)

`/legion/scratch/tmp/controls/manifest-next17.tsv` is manifest-next16 unchanged: the same 589 rows, byte for byte (a copy). Every row applies at e887c7fe95 and passes the symbol check. No test ran: only `git apply`, the symbol check and an import-graph read.

- **Head:** fix2 at **e887c7fe95c4cc304438e45e5e3c549353f15069** (r57, the release head; one commit on dcc2cc4cd1 that squashes r28 to r57; briefs `/legion/scratch/tmp/member-review-r56.md` and `-r57.md`). Over 78cd39299e (r55) it changes three replay-harness test files only: `test/session/resume-replay/process-runner.ts` (+12 −13), `test/session/resume-replay/contracts.ts` (a doc comment) and `test/session/resume-replay/rpc-smoke.test.ts` (a comment).
- **Where:** one detached worktree made from fix2 at e887c7fe, removed at the end. fix2's working tree was not touched.
- **Checker:** `check-manifest.py` as manifest-next9 to -next16 used it.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next16 (589 rows) | 589 |
| Regenerated | 0 |
| New | 0 |
| Dropped | 0 |
| Total | 589 |

No row's patch touches `process-runner.ts`, `contracts.ts` or `rpc-smoke.test.ts` (each patch's `+++` paths were searched).

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next17.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*'`

Result at e887c7fe95: `rows=589 dups=[] ok=589 bad=0`.

The SHA-256 sums of all 573 distinct patch files the manifest names were taken before the run and matched after it (`sha256sum -c`).

## Rows whose test reaches process-runner.ts or contracts.ts at runtime

**None.** The read (`/legion/scratch/tmp/mn6-scratch.z66o5h/reach.py`, at e887c7fe by `git show`) follows, from each row's test file, every runtime import: static `import` and `export … from` that are not type-only (`import type`, or braces holding only `type` names), side-effect imports, and `import("…")` / `require("…")` with a literal relative specifier, through any number of harness files.

- **process-runner.ts** is reached at runtime by three test files only, none of them a manifest row's test: `test/session/resume-replay/process-runner.test.ts`, `resume.test.ts` and `rpc-smoke.test.ts`. One other file names `process-runner.ts` in a path string: `resume.test.ts`, which already imports it.
- **contracts.ts** exports only types (45 `export type` / `export interface` declarations; no `export const`, `function`, `class`, `enum`, `let` or `var`), and all 28 files under `test/` that import it do so type-only (`import type`, checked at e887c7fe; the nine value imports of a `./contracts` that `git grep` also finds are of `src/security/contracts.ts`, another file). So no file loads it at runtime. Its r57 change is a doc comment.
- The manifest rows on resume-replay tests (`accounting.test.ts`, `build.test.ts`, `control-evidence.test.ts`, `process-observer.test.ts` and their harness files) import `contracts.ts` as types only and do not import `process-runner.ts`.

So a run of manifest-next16 at 78cd3929 (out-78cd) carries to e887c7fe by the one diff for every row, by this read: no row's test loads either changed file. [INFERENCE: the read covers module imports; a test that spawns a script by a computed path would not show here, and the path-string scan found only `resume.test.ts`.]

## Caveats

- No row has run at e887c7fe.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next17.tsv` (identical to manifest-next16.tsv)
- Patches: none new; rows keep their manifest-next16 paths
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at e887c7fe> /legion/scratch/tmp/controls/manifest-next17.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
