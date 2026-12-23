# manifest-next18.tsv: negative-control rows at da552a4b (release head)

`/legion/scratch/tmp/controls/manifest-next18.tsv` is manifest-next17 unchanged: the same 589 rows, byte for byte (a copy). No test ran: only `git apply`, the symbol check, and a read of the code each row's test runs.

- **Head:** **da552a4bcb8189193a2e61fcc8f9dc9bfd21d384** (r58, the release head; one commit on dcc2cc4cd1 that squashes r28 to r58; brief `/legion/scratch/tmp/member-review-r58.md`). Over e887c7fe95 (r57) it changes three harness files: `test/session/resume-replay/controls/legion-phase-stall-removed.patch` and `controls/envoy-answers-removed.patch` (each only its hunk header's line numbers: 225 → 249, 1115 → 1154) and `test/session/resume-replay/prepare-control.sh` (+7: after its commit it runs `replayTreeIdentity` and exits 2 unless the patch verifies).
- **Where:** one detached worktree made from the r54 worktree's repository (`git -C /legion/scratch/tmp/fork/oh-my-pi-r54 worktree add --detach … da552a4b`; common dir `/legion/scratch/tmp/fork/oh-my-pi/.git`), removed at the end. fix2 and the jobs tree were not used. The other reads ran on the commit through the same repository (`git show`, `git grep`).
- **Checker:** `check-manifest.py` as manifest-next9 to -next17 used it.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next17 (589 rows) | 589 |
| Regenerated | 0 |
| New | 0 |
| Dropped | 0 |
| Total | 589 |

No row's patch touches the two control patches or `prepare-control.sh`.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next18.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*'`

Result at da552a4bcb: `rows=589 dups=[] ok=589 bad=0`. Every row passed on the first run.

The SHA-256 sums of all 573 distinct patch files the manifest names were taken before the run and matched after it (`sha256sum -c`).

## Rows to rerun at da552a4b

**None, by this read.** No row's selected test reads a control patch or runs `prepare-control.sh`.

**Who reads the changed files at r58** (`git grep` at da552a4b over `packages/coding-agent`):
- `controls.ts:274` `replayControlPatchFile(name)` gives the path; the bytes are read at `controls.ts:293`, inside `controlPatchCheck`, which only `replayTreeIdentity` calls (`:338`), and only when the checkout's HEAD commit message has a `Replay-Control:` trailer (`:326`, `:333-339`).
- `control-evidence.ts:315` reads the patch in the script's CLI branch (`if (import.meta.main)`, `:289`), when run as a program with `OMP_TEST_REPLAY_CONTROL`.
- `control-evidence.test.ts:108-109`, `:121` (`git apply`) and `:124`, all inside `controlRepository` (`:105`), which only the tests of `describe("a control commit checked against its patch")` (`:93`; tests at `:136` and the `it.each` ending at `:152`) call.
- `rv3-size.test.ts:173`; no row uses `rv3-size.test.ts`.
- `prepare-control.sh`: no test file runs it; `.ts` files only name it in comments (`control-evidence.test.ts:103`, `controls.ts:15`, `:17`), and `run.sh` (a shell script no test runs) calls it.

**The six rows whose test file loads one of these modules** (the runtime-import read of manifest-next17, rerun at da552a4b: `reach.py` from each row's test file to `controls.ts` or `control-evidence.ts`):

| Row | Test file (pattern selects) | Why it does not read a control patch |
|---|---|---|
| r49-work-copy-split-lines | `control-evidence.test.ts` (`:38` only) | its test is in `describe("a working copy read in fixed-size reads")` (`:17-92`), which calls no `controlRepository`, `replayTreeIdentity` or `replayControlPatchFile` |
| r50-work-copy-lines-unchecked | same (`:50` only) | same |
| r50-work-copy-last-line-unchecked | same (`:50` only) | same |
| r51-receipt-read-refuses-cut-tail | same (`:72` only) | same |
| r52-receipt-read-parses-cut-tail | same (`:72` only) | same |
| r51-receipt-reads-checked | `build.test.ts` (`:972` only) | its test calls `writeReplayBuildReceipt` (`:1002`, `:1020`), which calls `replayTreeIdentity` on the fork checkout (`control-evidence.ts:183`, `import.meta.dir`) and on `legionRoot`. The test's `legionRoot` is `fs.mkdtempSync(path.join(os.tmpdir(), "replay-left-out-"))` (`:973`), not a Git checkout (no repository above `/tmp` or `$TMPDIR=/legion/scratch/tmp`), so `replayTreeIdentity` returns before any read (`controls.ts:323`). The fork checkout's HEAD, da552a4b, has no `Replay-Control:` trailer in its message (checked), so `controlPatchCheck` is not called. |

Each pattern was matched against every test title in its file: the three control-evidence patterns select only `:38`, `:50` and `:72`, and the build pattern only `:972`. Loading `control-evidence.test.ts` or `controls.ts` runs no patch read: the reads are inside functions and `it` bodies, and Bun runs only the selected `it` bodies.

[INFERENCE] This holds for a run in a checkout whose HEAD is the release commit, as `/legion/scratch/tmp/fork/oh-my-pi-ctlrun` is. A run from a control commit (a checkout made by `prepare-control.sh`) would read the patch in `r51-receipt-reads-checked`'s `replayTreeIdentity` of the fork. No row runs that way. If you prefer to rerun on any doubt, the six rows above are the only ones whose test loads the modules that read a control patch.

## Caveats

- No row has run at da552a4b.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`, which `run-controls.sh` does not set, so there it would read PASSED; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next18.tsv` (identical to manifest-next17.tsv and manifest-next16.tsv)
- Patches: none new; rows keep their manifest-next16 paths
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at da552a4b> /legion/scratch/tmp/controls/manifest-next18.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
