# manifest-next23.tsv and manifest-budget.tsv at 6fdf79e4 (r65)

`/legion/scratch/tmp/controls/manifest-next23.tsv` holds 592 product rows: manifest-next22's 590, without r64-events-live-untrimmed and r64-service-evidence-untrimmed, with four r65 rows added. `manifest-budget.tsv` (12 WSTART rows) is unchanged. No test ran: only `git apply`, the checker's symbol check, and reads of git objects.

- **Head:** **6fdf79e40db02a26090913ad302a13af63a20fd7** (r65, one commit on dcc2cc4cd1). Over r64 (8113c0b6) it changes seven replay-harness files under `packages/coding-agent/test/session/resume-replay/` and nothing else:
  - `process-runner.ts`: `readReplayEvents(file)` is strict again (a last line with no newline throws `replay-events-line-cut`). New `readEndedReplayEvents(file)` returns the ended lines' events and whether the file ends inside a line. New `readWayEvents(file, completed)` reads strictly after a complete way and with `readEndedReplayEvents` after a failed one. `runReplayProcess` reads the way's events once through `readWayEvents`, sets `eventsLineCut`, and no longer reads the service evidence. The import of `readReplayServiceEvidence` is gone.
  - `services.ts`: `readReplayServiceEvidence` gives null when the last line has no newline (it no longer trims to the ended lines). `startReplayServices`' `stop()` returns the evidence, read after the host exited. The import of `endedReplayLines` from `publish.ts` is gone.
  - `contracts.ts`: adds `eventsLineCut?` to `ReplayProcessResult` (types only).
  - `resume.test.ts`, `rpc-smoke.test.ts`: take the evidence from `services.stop()` and write `result.json` again.
  - `process-runner.test.ts`: changes the ended-read test (`:176`) and adds the failed-way test (`:195`).
  - `services.test.ts`: changes the strict evidence test (`:103`) and adds the `stop()` test (`:123`), which starts a services host with stand-in Legion modules.
- **Where:** a fresh detached worktree at 6fdf79e4 made from the r54 repository (`git -C /legion/scratch/tmp/fork/oh-my-pi-r54 worktree add --detach /legion/scratch/tmp/mn23-scratch.lqi6gc/wt 6fdf79e4…`). I removed it at the end. I did not use fix2, ctlrun, pathspec, the ctl worktrees or the r54 working tree.

## The manifest change

**Removed: r64-events-live-untrimmed and r64-service-evidence-untrimmed.** I checked both first, with `git apply --check` in the worktree at 6fdf79e4. Neither applies:
- `r64-events-live-untrimmed.patch`: `patch failed: …/process-runner.ts:107`. Its context is r64's `readReplayEvents(file, options: { writerRunning?: boolean })`, which r65 rewrote into `readReplayEvents`, `readEndedReplayEvents` and `readWayEvents`. Its pattern, `reads only the lines the child ended`, still matches one title (`process-runner.test.ts:176`).
- `r64-service-evidence-untrimmed.patch`: `patch failed: …/services.ts:229`. Its context is r64's `endedReplayLines(…)` loop in `readReplayServiceEvidence`, which r65 replaced. Its pattern, `reads the evidence the host ended`, now matches no title.

**Kept: r64-publish-in-place.** `publish.ts` and `publish.test.ts` are unchanged at r65; the patch applies and the pattern still selects `publish.test.ts:14`.

**Added**, under group AK (its comment now names r64 and r65 and the rows that left), each with an empty column 5 as on every other resume-replay row. Each pattern is a substring of its title and matches exactly one title in its file (checked as a regex against every `it(` title of the file at 6fdf79e4):

| Row | Patch (`/legion/scratch/tmp/r28-tests/controls/`) | Changes | Test file | Pattern | Title |
|---|---|---|---|---|---|
| r65-service-evidence-cut-line | `r65-service-evidence-cut-line.patch` | `services.ts`: `readReplayServiceEvidence` drops the no-newline check and parses the ended lines | `services.test.ts` | `gives no evidence where the host's last line has no end` | `:103` "gives no evidence where the host's last line has no end, and the evidence of whole lines" |
| r65-services-stop-reads-before-exit | `r65-services-stop-reads-before-exit.patch` | `services.ts`: `stop()` reads the evidence before `await child.exited` | `services.test.ts` | `reads the way's service evidence once the host exited` | `:123` "reads the way's service evidence once the host exited, with each receipt the host wrote until then" |
| r65-events-ended-untrimmed | `r65-events-ended-untrimmed.patch` | `process-runner.ts`: `readEndedReplayEvents` parses the whole text | `process-runner.test.ts` | `reads only the lines the child ended while it appends` | `:176` "reads only the lines the child ended while it appends, and refuses a cut line after it exited" |
| r65-way-events-strict-after-kill | `r65-way-events-strict-after-kill.patch` | `process-runner.ts`: `readWayEvents` reads strictly after a failed way too | `process-runner.test.ts` | `reads a failed way's ended events` | `:195` "reads a failed way's ended events and records the cut, and keeps a complete way's read strict" |

- Each r65 patch's index line names its file's blob at 6fdf79e4: `process-runner.ts` `8c3b25c206`, `services.ts` `7e6d2d53cc`.
- Patterns with an apostrophe are as safe as the 149 other rows that have one: `run-controls.sh:61` passes the pattern to `bun test -t` as a single argument.
- Main's log `r65-events-ended-untrimmed-r65head.log` (not this check) shows that patch failing both `:176` and `:195`; the row's pattern selects only `:176`, as asked.

## Checks

The regex is the r64 one with `|r65-.*` added:

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next23.tsv 'FLAKE-mirror-settle|r30-40-isolation-wait|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*|r63-.*|r64-.*|r65-.*'`

| Manifest | Regex | Result at 6fdf79e4 |
|---|---|---|
| manifest-next23.tsv | the one above | `rows=592 dups=[] ok=592 bad=0` |
| manifest-budget.tsv | `'WSTART-.*'` | `rows=12 dups=[] ok=12 bad=0` |

Every row passed on the first run, so I regenerated no patch and did not create `patches-next23/`. No row other than the four r65 rows patches one of the seven files r65 changes.

The checker cleans up after each row and flags a dirty tree as `DIRTY`; none did. `git status --porcelain --untracked-files=all` printed nothing after each of the two runs.

**Patch sums.** The two manifests name 582 distinct patch files: the 577 of manifest-next20 and manifest-budget, `r64-publish-in-place.patch`, and the four r65 patches. I took their SHA-256 sums before the first run and checked them after the last one: `sha256sum -c` passed for all 582, so every sum matched. The r65 sums:
- `r65-service-evidence-cut-line.patch` `4c7f00d493118124ef9d46220bcdc7ab9028b10c1193522c05066e3c8a01c7de`
- `r65-services-stop-reads-before-exit.patch` `3d6365be70696722d420fd642586f56afbe23a2fc0a63b8af001893a735ac34b`
- `r65-events-ended-untrimmed.patch` `c0a6dfc00f08aa2d8476abeb1aa91103a0bbf10a365294c14700b7a1627b1833`
- `r65-way-events-strict-after-kill.patch` `286a45b8046188b0e72ad7460e0ab55f5662f8a940099293604ba327835961af`

Lists: `/legion/scratch/tmp/mn23-scratch.lqi6gc/patches-all.list` and `sums-before.txt`.

**Test-name patterns.** The row test files r65 changes are `process-runner.test.ts` and `services.test.ts`, and only the four r65 rows use them. `resume.test.ts` and `rpc-smoke.test.ts` are no row's test. Every other row's test file is the same as at r62 (`git diff --name-only 87777de227bc 6fdf79e4` lists only harness files under `resume-replay/` that no other row names as its test), so r62's pattern results carry over: the same 41 misses, all of them the templated names listed before.

## Rows whose test files load the changed files

The same import read as at r63 and r64, with r65's seven files as targets (and `publish.ts`, unchanged, to see how r65 moved its chains), from git objects at 6fdf79e4: `/legion/scratch/tmp/mn23-scratch.lqi6gc/reach65.py`, output `reach65.json`. It follows runtime imports (static `import` and `export … from` that are not type-only, side-effect imports, and `import()` or `require()` with a literal specifier) through any number of files, and separately path strings that name a `.ts` or `.sh` file. I checked each link below with `git grep`.

**11 rows load changed files at runtime.** Every link is a static value import, so each test file loads them whole, whatever test the pattern selects.

| Rows | Test file | Changed files it loads | Chain (line of each import) |
|---|---|---|---|
| r65-events-ended-untrimmed, r65-way-events-strict-after-kill | `process-runner.test.ts` (is one) | `process-runner.ts`, `services.ts` | `process-runner.test.ts:14-26 -> process-runner.ts:45 -> services.ts` |
| r65-service-evidence-cut-line, r65-services-stop-reads-before-exit | `services.test.ts` (is one) | `services.ts` | `services.test.ts:6-16 -> services.ts` |
| r51-receipt-reads-checked | `build.test.ts` | `services.ts` | `build.test.ts:37 -> services.ts` (also `build.test.ts:47 -> controls.ts:7 -> services.ts`) |
| r49-work-copy-split-lines, r50-work-copy-lines-unchecked, r50-work-copy-last-line-unchecked, r51-receipt-read-refuses-cut-tail, r52-receipt-read-parses-cut-tail | `control-evidence.test.ts` | `services.ts` | `control-evidence.test.ts:17-25 -> controls.ts:7 -> services.ts` |
| r53-observer-maintenance-reader-untagged | `process-observer.test.ts` | `services.ts` | `process-observer.test.ts:22 -> process-observer.ts:30 -> services.ts` |

- **A child that loads `services.ts`:** the test r65-services-stop-reads-before-exit selects (`services.test.ts:123`) calls `startReplayServices` (`:191`), which writes and starts the services host script. That script imports `services.ts` by `import.meta.path` and `publish.ts` by path (`services.ts:459-460`). The other callers of `startReplayServices` are `resume.test.ts:263` and `rpc-smoke.test.ts:420`, neither a row test.
- **`publish.ts` moved behind `process-runner.ts`:** r65 dropped `services.ts`' import of it, so the seven older rows above (`build.test.ts`, `control-evidence.test.ts`, `process-observer.test.ts`) no longer load it; they did at r64. Only `process-runner.test.ts` (through `process-runner.ts:44`) and `publish.test.ts` load it now. `publish.ts` is unchanged at r65, so **r64-publish-in-place loads no changed file**.
- **`resume.test.ts`, `rpc-smoke.test.ts`:** no row's test is or imports either. They are the only callers of `runReplayProcess` (`resume.test.ts:301`, `rpc-smoke.test.ts:458`), so no row's test starts the `process-preload.ts` child.
- **`contracts.ts`:** no row's test loads it at runtime. It declares no `const`, `let`, `var`, `function`, `class` or `enum`, and all 30 test-tree files that import it use `import type`, which `"verbatimModuleSyntax": true` erases. 16 rows reach it only through such imports: the 11 rows above, r53-accounting-maintenance-query-unchecked (`accounting.test.ts`) and the four r54/r55 rows (`session-read-methods.test.ts`). `publish.test.ts` does not reach it.
- The bun test preload (`scripts/test-preload.ts`) reaches none of the files. No budget row reaches any of them.

**Rerun set for r65:** the 11 rows above. r65 changes no `src/` file.

## Caveats

- No row has run at 6fdf79e4, the four new rows included. The `r28-tests/controls/r65-*-r65head.log` failure logs are Main's, not this check's.
- [INFERENCE] The import read follows module imports and literal script paths. A test that starts a script by a path built some other way would not show up. The `git grep` above found every caller of `runReplayProcess` and `startReplayServices`, the two places that start a child loading the harness files.

## Files

- `/legion/scratch/tmp/controls/manifest-next23.tsv` (592 product rows)
- `/legion/scratch/tmp/controls/manifest-budget.tsv` (12 WSTART rows, unchanged)
- Reach: `/legion/scratch/tmp/mn23-scratch.lqi6gc/reach65.py`, `reach65.json`
