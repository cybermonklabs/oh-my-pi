# manifest-next22.tsv and manifest-budget.tsv at 8113c0b6 (r64)

`/legion/scratch/tmp/controls/manifest-next22.tsv` holds 590 product rows: manifest-next21's 588, without r63-command-written-in-place, with three r64 rows added. `manifest-budget.tsv` (12 WSTART rows) is unchanged. No test ran: only `git apply`, the checker's symbol check, and reads of git objects.

- **Head:** **8113c0b6dc1ad574b93d0e9f629cfa4fb69e62da** (r64, one commit on dcc2cc4cd1). Over r63 (e9c76eae) it changes seven replay-harness files under `packages/coding-agent/test/session/resume-replay/` and nothing else:
  - `publish.ts` (new): `publishReplayFile` writes a temporary file and renames it over the target; `endedReplayLines` keeps a text only through its last newline.
  - `publish.test.ts` (new): "gives a reader in another process each published text whole, the first one into a missing file too" (`:14`).
  - `process-runner.ts`: `writeReplayCommand` now calls `publishReplayFile`; `readReplayEvents` takes `{ writerRunning }` and then parses only `endedReplayLines(text)`; `runReplayProcess` passes `writerRunning: true` on its two reads while the child runs.
  - `process-runner.test.ts`: r63's test "gives a reader in another process each command whole while it writes them" is gone; it adds "reads only the lines the child ended while it appends, and refuses a cut line after it exited" (`:160`).
  - `process-preload.ts`: the transform cache is written through `publishReplayFile`.
  - `services.ts`: `readReplayServiceEvidence` parses only `endedReplayLines(…)`; the services host script publishes `addresses.json` through `publishReplayFile`.
  - `services.test.ts`: adds "reads the evidence the host ended while it still appends, and holds a receipt only once its line ends" (`:101`).
- **Where:** a fresh detached worktree at 8113c0b6 made from the r54 repository (`git -C /legion/scratch/tmp/fork/oh-my-pi-r54 worktree add --detach /legion/scratch/tmp/mn22-scratch.qWifmS/wt 8113c0b6…`). I removed it at the end. I did not use fix2, ctlrun, pathspec, the ctl worktrees or the r54 working tree.

## The manifest change

Removed: **r63-command-written-in-place**. Its test is gone from `process-runner.test.ts`; `publish.test.ts` covers the function its patch broke. Its patch would no longer apply anyway: r64 rewrote the body of `writeReplayCommand` it changes.

Added, under group AK (its comment now names r64 and the three files), each with an empty column 5 as on every other resume-replay row:

| Row | Patch (`/legion/scratch/tmp/r28-tests/controls/`) | Changes | Test file | Pattern | Title it selects |
|---|---|---|---|---|---|
| r64-publish-in-place | `r64-publish-in-place.patch` | `publish.ts`: `publishReplayFile` writes the target in place | `test/session/resume-replay/publish.test.ts` | `each published text whole` | `:14` |
| r64-events-live-untrimmed | `r64-events-live-untrimmed.patch` | `process-runner.ts`: `readReplayEvents` parses the whole text even with `writerRunning` | `test/session/resume-replay/process-runner.test.ts` | `reads only the lines the child ended` | `:160` |
| r64-service-evidence-untrimmed | `r64-service-evidence-untrimmed.patch` | `services.ts`: `readReplayServiceEvidence` parses the whole text | `test/session/resume-replay/services.test.ts` | `reads the evidence the host ended` | `:101` |

- Each pattern matches one test title in its file.
- Each patch's index line names its file's blob at 8113c0b6: `process-runner.ts` `032e0246b9`, `publish.ts` `107e5dd11d`, `services.ts` `86d6f561b0`.
- The patches change files outside `src/`, so the rows are test-side. `r64-.*` in the regex covers them.
- `r28-tests/controls/` also holds `r64-command-in-place.patch` (puts back an in-place `Bun.write` in `writeReplayCommand`). It is not in the manifest: Main did not list it, and no test at r64 selects `writeReplayCommand`.

## Checks

The regex is the r63 one with `|r64-.*` added:

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next22.tsv 'FLAKE-mirror-settle|r30-40-isolation-wait|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*|r63-.*|r64-.*'`

| Manifest | Regex | Result at 8113c0b6 |
|---|---|---|
| manifest-next22.tsv | the one above | `rows=590 dups=[] ok=590 bad=0` |
| manifest-budget.tsv | `'WSTART-.*'` | `rows=12 dups=[] ok=12 bad=0` |

Every row passed on the first run, so I regenerated no patch and did not create `patches-next22/`. No row other than the three r64 rows patches one of the seven files r64 changes.

The checker cleans up after each row and flags a dirty tree as `DIRTY`; none did. `git status --porcelain --untracked-files=all` printed nothing after each of the two runs.

**Patch sums.** The two manifests name 580 distinct patch files: the 577 of manifest-next20 and manifest-budget, plus the three r64 patches. I took their SHA-256 sums before the first run and checked them after the last one: `sha256sum -c` passed for all 580, so every sum matched. The r64 sums:
- `r64-publish-in-place.patch` `3165f6ddd752afaf3d6be91707dec103cd722958938c264b012de09b8be4aacc`
- `r64-events-live-untrimmed.patch` `e141cb18b608f4a7c468473750c03c38db6680fcb070f284c4081ff98787ffbe`
- `r64-service-evidence-untrimmed.patch` `122cec3d590ffaffeaf8a2282a2ff85c9dcd02650e96caf676be8d5947b3ebfe`

Lists: `/legion/scratch/tmp/mn22-scratch.qWifmS/patches-all.list` and `sums-before.txt`.

**Test-name patterns.** The row test files r64 changes are `process-runner.test.ts`, `services.test.ts` and the new `publish.test.ts`, and only the three r64 rows use them. Every other row's test file is the same as at r62 (`git diff --name-only 87777de227bc 8113c0b6` lists only harness files under `resume-replay/` that no other row names as its test), so r62's pattern results carry over: the same 41 misses, all of them the templated names listed before.

## Rows whose test files load the seven changed files

The same import read as at r63, with r64's seven files as targets, from git objects at 8113c0b6: `/legion/scratch/tmp/mn22-scratch.qWifmS/reach64.py`, output `reach64.json`. It follows runtime imports (static `import` and `export … from` that are not type-only, side-effect imports, and `import()` or `require()` with a literal specifier) through any number of files, and separately path strings that name a `.ts` or `.sh` file. I checked each link below with `git grep`.

**10 rows load changed files at runtime.** Every link is a static value import, so each test file loads them whole, whatever test the pattern selects.

| Rows | Test file | Changed files it loads | Chain (line of each import) |
|---|---|---|---|
| r64-publish-in-place | `publish.test.ts` (is one) | `publish.ts` | `publish.test.ts:5 -> publish.ts` |
| r64-events-live-untrimmed | `process-runner.test.ts` (is one) | `process-runner.ts`, `publish.ts`, `services.ts` | `process-runner.test.ts:14-24 -> process-runner.ts`; `process-runner.ts:44 -> publish.ts`; `process-runner.ts:45-52 -> services.ts` |
| r64-service-evidence-untrimmed | `services.test.ts` (is one) | `services.ts`, `publish.ts` | `services.test.ts:5-14 -> services.ts:8 -> publish.ts` |
| r51-receipt-reads-checked | `build.test.ts` | `services.ts`, `publish.ts` | `build.test.ts:37 -> services.ts:8 -> publish.ts` (also `build.test.ts:47 -> controls.ts:7 -> services.ts`) |
| r49-work-copy-split-lines, r50-work-copy-lines-unchecked, r50-work-copy-last-line-unchecked, r51-receipt-read-refuses-cut-tail, r52-receipt-read-parses-cut-tail | `control-evidence.test.ts` | `services.ts`, `publish.ts` | `control-evidence.test.ts:17-25 -> controls.ts:7 -> services.ts:8 -> publish.ts` |
| r53-observer-maintenance-reader-untagged | `process-observer.test.ts` | `services.ts`, `publish.ts` | `process-observer.test.ts:22 -> process-observer.ts:30 -> services.ts:8 -> publish.ts` |

- `services.ts` was already loaded by the seven older rows at r63; r64 adds `publish.ts` behind it. The patches of the r49 to r53 rows change `control-evidence.ts`, `process-observer.ts` and `accounting.ts`, none of the seven files.
- **`process-preload.ts`:** no row's test loads it. `process-runner.ts` names it only as the child's `--preload` path inside `runReplayProcess` (`:836`, `:862`; the function starts at `:603`). Only `resume.test.ts:298` and `rpc-smoke.test.ts:455` call `runReplayProcess`, and neither is a row test.
- **The services host script:** `services.ts` writes a script that imports `publish.ts` by path (`:428`, `:459`) and starts it inside `startReplayServices` (`:411`). Only `resume.test.ts:261` and `rpc-smoke.test.ts:418` call it. No row's test starts it.
- **`process-runner.ts`:** besides `process-runner.test.ts`, only `resume.test.ts` and `rpc-smoke.test.ts` import it. Neither is a row test.
- The bun test preload (`scripts/test-preload.ts`) reaches none of the seven files. No budget row reaches any of them. The four r54/r55 rows (`session-read-methods.test.ts`) and r53-accounting-maintenance-query-unchecked (`accounting.test.ts`) do not reach them.

**Rerun set for r64:** the 10 rows above. r64 changes no `src/` file.

## Caveats

- No row has run at 8113c0b6, the three new rows included. The failure logs in `r28-tests/controls/r64-*-head.log` are Main's, not this check's.
- [INFERENCE] The import read follows module imports and literal script paths. A test that starts a script by a path built some other way would not show up. The `git grep` above found every caller of `runReplayProcess` and `startReplayServices`, the two places that start a child loading the changed files.

## Files

- `/legion/scratch/tmp/controls/manifest-next22.tsv` (590 product rows)
- `/legion/scratch/tmp/controls/manifest-budget.tsv` (12 WSTART rows, unchanged)
- Reach: `/legion/scratch/tmp/mn22-scratch.qWifmS/reach64.py`, `reach64.json`
