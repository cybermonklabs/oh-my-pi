# manifest-next20.tsv and manifest-budget.tsv at ce81f7a6 (r61)

`/legion/scratch/tmp/controls/manifest-next20.tsv` holds the 587 product rows: manifest-next19's 589, without the 12 WSTART rows, with 10 worker-placement rows added. `/legion/scratch/tmp/controls/manifest-budget.tsv` holds the 12 WSTART rows as test-budget rows. No test ran: only `git apply`, the symbol check and reads of the tests.

- **Head:** **ce81f7a6b84a8ee4ff82b1f737a60e217eb147d8** (r61, one commit on dcc2cc4cd1). Over 190151626f (r59) it changes `src/session/resume-record.ts`, `src/session/session-manager.ts`, the replay harness (`controls.ts`, `control-evidence.ts`, `control-evidence.test.ts`, `build.test.ts`, `run.sh`), the tests of `print-json-history-failure`, `agent-lifecycle`, `extension-view`, `history-failure-routes`, `resume-prompt-cold-record`, `resume-tail-store-mask`, `executor-late-guard-failure`, and adds the probes `test/fixtures/print-json-notice-write-probe.ts` and `late-disposal-error-probe.ts`.
- **Where:** one detached worktree at ce81f7a6 made from the r54 worktree's repository (`git -C /legion/scratch/tmp/fork/oh-my-pi-r54 worktree add --detach`), removed at the end. Not fix2, ctlrun, ctl3 to ctl6, nor the r54 working tree.
- **Runner:** column 5 is now comma-separated flags, `pg` and/or `plugins` (`run-controls.sh:11-12`, `:39`, `:56-57`). Rows with an empty column 5 are unchanged; RESTORE1pg and FLAKE-mirror-settle keep `pg`.
- **Decisions:** the architect's (07:14Z to 07:45Z), recorded in `census-owner-190151626f.md` sections 27 to 31, as Main relayed them.

## Counts

| | Rows |
|---|---|
| manifest-next19 | 589 |
| Moved to manifest-budget.tsv (WSTART-*, census section 31) | −12 |
| Added (worker placement: `patches-r60/wstart/subagent.tsv` 7, `services.tsv` 3; `mirrors.tsv` is empty by design) | +10 |
| **manifest-next20** | **587** |
| Of these: patch replaced by Main's `patches-r60/` | 7 |
| Of these: patch regenerated here at r61 (`patches-next20/`) | 1 (r50-work-copy-lines-unchecked) |
| Of these: flag `plugins` added | 3 |
| Carried as-is | 576 |

## The changes, step by step

1. **New patches** (`patches-r60/<row>.patch`; same row id, test file and pattern): LDELIV-view-receiver, r28-c04a-component-getter-unobserved, r30-40-cold-record-same-inputs-plugins, CAPTURE1, P74a, LDR26-routes-rpc-write-fails, LEXEC-01. Each pattern still selects its case at r61:

   | Row | Patch changes | Case at r61 |
   |---|---|---|
   | LDELIV-view-receiver | `src/session/session-manager.ts` | `extension-view.test.ts:326` |
   | r28-c04a-component-getter-unobserved | `src/extensibility/extensions/boundary.ts` | `history-failure-routes.test.ts:777` (`it.each` over the kinds) |
   | r30-40-cold-record-same-inputs-plugins | `src/session/session-tools.ts` (now product-side, so it left the test-side regex) | `resume-prompt-cold-record.test.ts:2307` (the scenario's name, run per store) |
   | CAPTURE1 | `src/session/session-manager.ts` | `request-capture-header-write.test.ts:76` and `:94` (both titles hold the pattern, as before) |
   | P74a | `src/session/session-manager.ts` | `expected-file-injection.test.ts:551`, the template `reads nothing back after ${name}, …` with `name` "an atomic rewrite" (`:307`) |
   | LDR26-routes-rpc-write-fails | `src/modes/rpc/rpc-output.ts` | `history-failure-routes.test.ts:481` |
   | LEXEC-01 | `src/task/executor.ts` | `executor-late-guard-failure.test.ts:148` and `:260` |

2. **Flag `plugins`** on r30-40-store-mask-escaped-literal-dropped, r30-40-store-mask-raw-literal-dropped and r30-40-cold-record-same-inputs-plugins (their column 5 was empty).

3. **Patches kept, tests changed at r61:**
   - **PARK16u** (`patches-next6/PARK16.patch`, `src/registry/agent-lifecycle.ts`): the pattern `on another transcript without waiting` selects `agent-lifecycle.test.ts:1564`, "parks and revives a later agent of an id on another transcript without waiting for the earlier one's stopped thread", which now waits through `parkSoon` (`:1557`, called at `:1575`).
   - **LDR26-print-json-chain-rejects** (`patches-next5/…`, `src/modes/print-mode.ts`): the pattern `whose line failed to write to the sink` selects `print-json-history-failure.test.ts:40`, `it.each(HISTORY_FAILURE_KINDS)("leaves a %s whose line failed to write to the sink")`, which runs `runProbe("print-json-notice-write-probe.ts", kind)` (`:41`). The probe imports `@oh-my-pi/pi-coding-agent/modes/print-mode` (`test/fixtures/print-json-notice-write-probe.ts:10`), the file the patch changes, and records unhandled rejections (`:27-29`), so the case now reads the chain's rejection instead of Bun failing the case on it.
   - **LEXEC-10** (`patches-next2/…`, `src/task/executor.ts`): the pattern `keeps an ordinary late disposal error quiet` selects `executor-late-guard-failure.test.ts:733`, which runs `runProbe("late-disposal-error-probe.ts")` (`:734`, `toEqual({ exitCode: 0, unhandled: [] })`). The probe imports `runSubprocess` from `@oh-my-pi/pi-coding-agent/task/executor` (`late-disposal-error-probe.ts:13`), the file the patch changes.

   A probe runs as a child process in the same checkout, so a patch applied to the checkout reaches it.

4. **Added as they are** (group AJ): WP-subagent-worker-162, -205, -222, -235, -253, -279, -294 (`test/thread/subagent-worker.test.ts`; patches `subagent-worker-release-agentless-uncounted.patch` and `subagent-worker-place-agentless-on-main.patch`, both `src/thread/subagent-worker.ts`), and WP-integrations-236, -248, -277 (`test/thread/integrations.test.ts`; patches `integrations-extension-factory-api.patch`, `src/extensibility/extensions/loader.ts`, and `integrations-record-id-set.patch`, `src/session/resume-record-validation.ts`). Each pattern matches its test's title at r61 (for example `subagent-worker.test.ts:162`, `integrations.test.ts:236`).

5. **Moved to manifest-budget.tsv:** the 12 WSTART rows with their group V comment, unchanged.

## Checks

The test-side regex drops the WSTART rows (now in manifest-budget.tsv) and r30-40-cold-record-same-inputs-plugins (its new patch is product-side):

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next20.tsv 'FLAKE-mirror-settle|r30-40-isolation-wait|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*'`

**First pass at ce81f7a6:** `rows=587 dups=[] ok=586 bad=1`. The one row that no longer applied:
- **r50-work-copy-lines-unchecked** (`checkfail`): mechanical. r61 added two fields to `readWorkCopy`'s `records` initializer, so the context above the changed line moved; the line itself, `if (!checkLines && !line.includes(COMPACTION)) return;`, is unchanged (`control-evidence.ts:62` at r61). Regenerated by applying the saved patch with two lines of context and saving the diff: `patches-next20/r50-work-copy-lines-unchecked.patch`, the same removed and added lines (hunk at `:59`). Its test and pattern stay: `control-evidence.test.ts:73`, "refuses a line that is not a whole record with an identity, and a last line with no newline". Main's file in `r28-tests/controls/` is left as it was.

**Result at ce81f7a6, after the regeneration:** `rows=587 dups=[] ok=587 bad=0`.

The SHA-256 sums of all 565 distinct patch files manifest-next20 names were taken before that run and matched after it (`sha256sum -c`).

**Test-name patterns:** each part of each row's pattern was searched for in its test file at ce81f7a6. No new miss: the misses are the templated names manifest-next6 lists (P74a's among them), and CATCHC11's test is outside `packages/coding-agent`.

**manifest-budget.tsv at ce81f7a6:** `python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-budget.tsv 'WSTART-.*'` gives `rows=12 dups=[] ok=12 bad=0`.

## Recheck at r62

**Head:** **87777de227bc7ddeca11b05dc3fda052663c10d8** (r62, one commit on dcc2cc4cd1). Over r61 it changes `src/session/session-entry-mask.ts`, `CHANGELOG.md`, `test/session/resume-tail-store-mask.test.ts` and the harness files `resume-replay/controls.ts`, `control-evidence.ts`, `control-evidence.test.ts` and `build.test.ts`. No row patches `session-entry-mask.ts`. The six r49 to r52 rows patch `control-evidence.ts`.

Both manifests are unchanged. I checked them with the same commands, in a fresh detached worktree at 87777de2 made from the r54 repository and removed after:

- manifest-next20.tsv: `rows=587 dups=[] ok=587 bad=0`
- manifest-budget.tsv: `rows=12 dups=[] ok=12 bad=0`

Every row passed on the first run, so nothing was regenerated. The r49 to r52 patches still apply: r62's edits to `control-evidence.ts` fall outside their hunks and context. The SHA-256 sums of all 577 distinct patch files the two manifests name were taken before the run and matched after it. The worktree was clean at the end.

**Test-name patterns at r62:** the same 41 misses as at r61, all of them the templated names listed above. Every pattern on a changed test file still finds its test:
- `control-evidence.test.ts:65`, `:77` and `:99`
- `build.test.ts:1033`
- `resume-tail-store-mask.test.ts:1175`, the template with `${nested ? "JSON text" : "plain text"}`

**Rerun set at r62:** see `/legion/scratch/tmp/controls/r62-reach.md`. It holds 593 of the 599 rows: 581 product and 12 budget.

## Caveats

- No row has run at ce81f7a6.
- r60-reach.md was read at r59; r61 changed `session-manager.ts`, `resume-record.ts` and the harness, as it said r60 would.
- CATCHC11's test is outside `packages/coding-agent`.

## Files

- `/legion/scratch/tmp/controls/manifest-next20.tsv` (587 product rows)
- `/legion/scratch/tmp/controls/manifest-budget.tsv` (12 WSTART test-budget rows)
- `/legion/scratch/tmp/controls/patches-next20/r50-work-copy-lines-unchecked.patch`
- Builder: `/legion/scratch/tmp/mn6-scratch.z66o5h/build20.py`
- r62 reach: `/legion/scratch/tmp/controls/r62-reach.md`, `r62-reach-a.tsv`; scripts `/legion/scratch/tmp/mn6-scratch.z66o5h/reach62.py`, `reach62-sum.py`
