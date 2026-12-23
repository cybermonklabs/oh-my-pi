# manifest-next6.tsv: negative-control rows at 5a6d5a8a

`/legion/scratch/tmp/controls/manifest-next6.tsv` has 569 rows. Every row applies at 5a6d5a8a95, comes back off cleanly and passes the symbol check. No test ran: this round allowed only `git apply` and the symbol check.

- **Head:** fix2 branch `legion/INFRA-7923-r28-wip` at **5a6d5a8a95d367766e05f0745503bf83145e66d3** (r44; one commit on dcc2cc4cd1 that squashes r28 to r44). The work began at ee60427e99 (r43, same parent). 5a6d5a8a changes three source files over ee60427e: `extensibility/extensions/boundary.ts`, `extensibility/extensions/runner.ts` and `task/executor.ts`.
- **Where:** one detached worktree made from fix2 (`git worktree add --detach`), first at ee60427e, then checked out at 5a6d5a8a, and removed at the end. fix2's own working tree was not touched.
- **The checker changed.** `check-manifest.py` kept each module's exports in a cache for the whole run. A row whose patch adds an export and imports it elsewhere (r43-owner-unbind adds `unregisterSessionReducersOwnedBy` to `session-reducers.ts` and imports it in `runner.ts`) was checked against the exports read for an earlier row, before its own patch: a false "not exported". Run alone, the row passed. With Main's approval, the checker now clears that cache for each row before its symbol check (one added line, `_exports_cache.clear()`, before `symbol_problems`).

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next5 (416 rows) | 378 |
| Regenerated, new patch in `patches-next6/` | 38 rows, from 33 patches. LDR27-result-dropped-ignored also has a new pattern. |
| New | 153: 152 fork controls of r28 to r44 (r43-inherit-inline has two rows); 29 of them with a patch regenerated in `patches-next6/`, the rest at their path in `r28-tests/controls/` |
| Dropped | 0 |
| Total | 569 |

**Test-side rows:** the 12 WSTART rows and FLAKE-mirror-settle as before, and two new ones: r30-40-isolation-wait (puts back the test's 150 ms sleep under a 160 ms event-loop block) and r30-40-cold-record-same-inputs-plugins (keeps the env plugins in the test's same-input scenario). Every other patch changes only `src/` files (`packages/coding-agent/src` or `packages/tui/src`).

## Checks

Every row went through `python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next6.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins'`: `git apply --check`, apply, `-R --check`, `-R`, clean status; the test file exists; `src/` only outside the test-side rows; the symbol check.

Result at 5a6d5a8a95: `rows=569 dups=[] ok=569 bad=0`.

**First passes:**
- manifest-next5's 416 rows at ee60427e: 380 passed, 36 no longer applied (`checkfail`). All 36 were regenerated.
- The full manifest at 5a6d5a8a (before the r44 regenerations and the checker fix): 554 passed, 15 failed: 14 no longer applied after r44 (TASK-executor ×4, LDR26-executor-cancelled-detached, LDR27-result-dropped-ignored, LDR27-dialog-snapshot, LDR27-overlay-assign, r28-c02a, r28-c02b, r29-s5, r30-3a, r30-6, r30-7a), and r43-owner-unbind failed on the checker's stale cache (above). All 14 were regenerated at 5a6d5a8a.

**Test-name patterns.** Each part of each row's pattern was searched for, as a regex, in the row's test file at 5a6d5a8a. Parts that match nothing are all on names a `test.each` or template fills in (`%s`, `$check`, `${nested ? …}`), except one: r30-13-stop-without-finally's test was renamed in r31 to "stops the UI and restores the sinks before it throws a %s …", which the row now names. On test files changed since dcc2cc4cd1, every templated part was checked against its template (ROUTE1, ROUTE3, IMG1, IMG2: `($check)`; GUARD4: `%s`; the two store-mask rows: the template literal). CATCHC11's test is still `./../agent/test/agent.test.ts`, outside `packages/coding-agent`.

| Row | Old pattern | New pattern | Why |
|---|---|---|---|
| LDR27-result-dropped-ignored | `discarded speculative run` | `a speculative run's result carries to the sink once its call discards it` | r28 renamed the test (same case) when `resultDropped` gave way to the run's taken answer. |

## Regenerated rows from manifest-next5

Each new patch is at `patches-next6/<ROW>.patch`. Each broken assertion comes from reading the test against the new source; no test ran.

| Row(s) | At the head | Test it breaks |
|---|---|---|
| PARK1, REFUSED1 | Context only: the TTL back-off now follows the owed write. The patch still removes the owed write. | as before |
| PARK15 | **New form.** `#park`'s in-flight branch also makes a joined TTL park explicit; that line stays, and the branch returns the park's promise instead of waiting through `#waitParks`. | as before |
| PARK16, PARK16u | **New form.** `#park` finds the park through `#parkHolding` and waits on its ref; `#parkHolding` matches any park of the id. The explicit-join line stays. | as before |
| ROUTE1 | **New form.** `chooseRoute` takes an owner. The caller branch reads through `withHistoryBeforeWrite(() => undefined, read)`, which answers no fence; the maintenance branch stays. The walk's route choice passes "caller" (`#chooseRoute`). | as before |
| LOOP1, LDELIV-ledger-close-reports-in-flight, LDELIV-ledger-pending-answer, LDR26-fence-answers-caller-close, LDELIV-ledger-failed-answer, LDR26-spec-close-during-read | Context only: the ledger's maintenance branch asks the fence's waiter probes; the fence answer registers them. | as before |
| CATCHC06 | Context only (the comment above the notice is two lines). | as before |
| CATCHC18 | Idle maintenance's timer starts `startIdleCompaction()` (was `runIdleCompaction()`); the same catch loses the same lines. | as before |
| LLEDGER-ledger-mark-on-emit | Context only. The `deliverHistoryFailure` import goes into the `session-history-error` import list (a fuzzy apply had put it in a type import). | as before |
| LLEDGER-manager-reads-unrecorded | One hunk in a **new form**: the window read's record sits in `#readReducerWindowFor` (serving `readReducerWindow` and `readMaintenanceReducerWindow`); its try/catch goes. The other 16 hunks apply as before. | as before |
| LLEDGER-tui-sink-absent, LDELIV-extview-one-per-manager, LDR26-routes-clone-view, LDR27-guard-raw, LDR26-spec-claim-check-throws, LDR27-custom-factory-raw, LDR27-factory-raw-component, LDR27-registered-raw, LDR27-wake-job-enqueue, LDELIV-wake-turn-no-route, LDR27-dialog-snapshot, LDR27-overlay-assign | Context only (nearby lines changed: `customOptions`, the cached argument wrappers, `WRAPPED_ORIGINAL`, the join check, `awaitDelivery(wakeJob.jobId)`, the rejected-receipt settle, `getEditorComponent`). | as before |
| LDR26-routes-hindsight | Context only: the count read also passes `"maintenance"` to `readMemoryTranscript`. | as before |
| LDR26-routes-rpc-earlier-sink | **New form.** The sink chain also sends a rejected promise to the earlier sink; all of it becomes `sink(work, error);`. | as before |
| LDR27-maintenance-history-caller | **New form.** `withMaintenanceHistory(read, owner)` answers `"caller"` whatever the owner. | as before |
| LDR27-armed-base | The r26 form again, the claim's pass read under `owner` (was `"maintenance"`). | as before |
| TASK-executor (.2 .3 .4) | Still `git diff 5a6d5a8a 136fa8e5e5~1 -- …/executor.ts`, so it also takes out the r28-r44 executor work. The base file imports only names the tree exports, and exports every name `src/` and the four tests import from it (checked at 5a6d5a8a; `src/index.ts` re-exports it whole, and the head exports no name the base lacks). | as before |
| LDR26-executor-cancelled-detached | **New form.** The settle drops the cancelled-detached term and keeps the taken answer: `if (options.resultTaken) resultTaken = options.resultTaken; else settle(true)`. | `executor-late-guard-failure.test.ts:470` |
| LDR27-result-dropped-ignored | **New form.** The run settles at its return, `!(options.detached && signal?.aborted)`, ignoring the call's taken answer. At 5a6d5a8a this is exactly r28's c10-speculative-settles-at-return patch. Pattern changed (above). | the discard case's `expect(sunk).toEqual([failure])` |

## New rows: r28 to r44 (`/legion/scratch/tmp/r28-tests/controls/`)

**Sources:** the test file and `-t` pattern each log's first line records, and `/legion/scratch/tmp/r28-tests/REPORT.md` and `/legion/scratch/tmp/census-owner-ee60427e.md` for the failing case. Rows are named after the control file; the c01-c19 controls (the r28 round) are prefixed `r28-`. The r43 join controls use the r30-40 patches, as the census says: r43-identical-join, r43-lookalike-join and r43-ownership-code point at `r30-40-cold-record-{identical-join,lookalike-join,ownership-code}.patch`.

**Patterns set here, not taken from a log header:**

| Row | Test | Pattern | Why |
|---|---|---|---|
| r28-c13-options-plain-copy | `history-failure-routes.test.ts` | `keeps class-instance dialog options' own fields` | test 13 was rewritten under this name |
| r28-c15a, r28-c15b | `resume-tail-hooks.test.ts` | `runs each tool's onSession on its tool` | the logs used `session_shutdown`, the whole describe |
| r29-c4-no-taken-answer | `task/speculative-launch.test.ts` | `answers a background task's run whether its result was taken` | log has no header; its failing cases |
| r30-13-stop-without-finally | `interactive-mode-history-failure-sink.test.ts` | `stops the UI and restores the sinks before it throws` | renamed in r31 |
| r30-31-U28-signal-teardown-no-drain | `modes/rpc-signal-drain.test.ts` | `drains a guard failure's notice queued behind unread output` | the logs ran the whole one-test file |
| r30-40-isolation-wait | `task/isolation-release-order.test.ts` | `removes a failed run's worktree only once the cleanup it deferred is done` | whole-file log; its failing case |
| r30-40-store-mask-regex-scans-state | `session/resume-tail-store-mask.test.ts` | `check 4 keeps a stable hex/base64-regex mask` | from `cold-record-trace/run-three.sh` and the log's failing cases |
| r30-40-store-mask-raw-literal-dropped, -escaped-literal-dropped | same | `check 4 finds a later-joined quote-bearing literal in a real phase-stall message containing plain text` / `… JSON text` | same |
| r30-40-cold-record-same-inputs-plugins | `session/resume-prompt-cold-record.test.ts` | `same-input session_start and resources_discover` | same |
| r43-* | `session/extension-reducer-bindings.test.ts` | the census's case for each control (section 11 table) | logs are whole-file runs |
| r43-inherit-inline.2 | `session/resume-tail-open.test.ts` | `loads before the first undeclared hook` | the control's log fails this file too |

**Regenerated new rows** (the patch was made on an earlier r28-r43 tree; the same rule broken, the same test):

| Row(s) | At 5a6d5a8a |
|---|---|
| r28-c01, r28-c09 (both rows), r28-c11, r28-c17, r30-15, r30-40-park-no-rearm, r30-6 | Context only. r30-40-park-no-rearm now removes the re-arm under `if (park.idleTtl && …)`. |
| r28-c02a | Context only; its import goes into the top import block. |
| r28-c02b | The body moved into `observeExtensionFailures`; same lines. |
| r28-c06 | `#settleSuppressedDelivery` settles without the suppression check; the foreground term stays. |
| r28-c13 | The plain-copy body (own functions bound into `{ ...options }`, no class-instance branch). |
| r28-c13b, r28-c13c | No prototype method bound onto the copy / an own function copied unbound; accessors still observed. |
| r28-c19 | The 07fafb1f25 body of `bindExtensionOptions` again. |
| r29-arch-a | Interface members held at binding become bound values, not slots; no slot for a missing member. |
| r29-arch-b, r29-arch-c | `defineSlot`'s setter: `coreAssigns ? value : bind` / always bind. |
| r29-c3-every-component-a-proxy | `Math.random() > 2` before `bindObjectInPlace`, so no object binds in place. |
| r29-s2-no-requeue-after-race, r29-s2-suppressed-answer-taken | The requeue after the race removed / `delivered = true` in the row's block. |
| r29-s5 | The first run's taken answer is no longer observed at its entries (`runSubprocess`, `runSubagentRunRequest`); r44 moved the observation there. |
| r30-2 | `ownDescription` compares `describe`/`render` directly, past no wrapper. |
| r30-3a | The follow-up turn settles at its return, `!signal?.aborted`, and false in `finally`. |
| r30-7a | `bindObjectInPlace` binds a new wrapper per read (no `bindOncePerFunction`). |
| r30-9b | The completion answer is `{ ...answer, onApplied: bound }` again. |
| r30-11a | `held` is computed for any row, and the requeue drops `row !== undefined`; r30-15's fix had moved the row check into the `held` block. |
| r30-13 | `} finally {` becomes a block that runs only when nothing threw; it now holds the sink restores and `ui.stop()`. |
| r30-40-park-idle-ttl | Removes the back-off (`:794-800` at ee60427e). |

**r44 rows (Main's five):** r44-note1-editor-factory (`answers the editor factory an extension installed as that very factory`), r44-note2-member-getter-wrapper (`one wrapper of a function a tool definition`), r44-note4-watch-wrapper (`once per function an extension hands the bus`), r44-note5-presenter-answer-getters (`getter of a transcript presenter`), all on `history-failure-routes.test.ts`; r44-note7-vibe-early-failure on `vibe/turn-result-taken.test.ts` (`fails early and the worker's link then closes`, both cases). All five apply as saved.

## Controls left out

**Legion-only (not fork rows):** `r30-40-cold-record-pi-shared-{claim-dropped, catch-any, catch-none, text-over-code}`, `r30-41-copies-claim-dropped` (all patch `packages/pi-shared/src/session-reducers.ts`), and the nine `r41-trial-journal-*` (`bound-drops-filter`, `bound-keeps-displaced`, `child-raw-branch`, `filter-hit-answers-present`, `key-order-unsorted`, `ordinary-raw-branch`, `read-ignores-filter`, `records-without-readhistory`, `root-raw-branch`; pi-legion).

**Fork controls with no row:**
- The code they break is gone (the architect dropped the reducer inheritance): `r30-40-cold-record-owner-inheritance`, `r41-reducer-inherit-any-module`, `r41-reducer-inherit-inline`. `r43-inherit-file` and `r43-inherit-inline` put the inheritance back and are rows.
- Replaced: `r30-40-cold-record-owner-unbind`, by `r43-owner-unbind`.
- Same change at the head as another row, on the same test: `c10-speculative-settles-at-return` (= LDR27-result-dropped-ignored; at 5a6d5a8a the c10 patch is that row's patch); `r29-arch-pointer-escape-raw` (= r30-5b-escape-raw; its test was replaced by r30-5b's).
- A no-fail control: `r30-40-isolation-wait-block` passes by design (it shows the fixed test survives the stall).
- Not patches: `r44-note3-receiver-check.ts`, `r44-note6-symbol-check.ts` (as Main said); logs with no patch: `r41-revive-{cold,warm,unpatched}.log`, and `r44-serialstdout-nocatch-head.log`, a run of LDR27-serialstdout-nocatch at the head that now fails on an assertion (`print-json-history-failure.test.ts:133`, "write threw" cases) rather than on Bun's `EBADF`.

## Caveats

- No row has run at 5a6d5a8a. Each regenerated row rests on reading the code and the test; r30-11a, r29-arch-a, r29-s5 and r30-3a are the least certain (their code was restructured most).
- r30-40-cold-record-same-inputs-plugins fails only when the Legion plugin tree is named (`OMP_TEST_RESUME_EXTENSIONS`, as `cold-record-trace/pod-verify.sh` sets it); `run-controls.sh` does not set it, so there it would read PASSED. The store-mask rows' plugin cases need it too; their core cases fail without it.
- Some identical changes serve different tests, as the reports name them: r30-12b and r30-31-S4, r30-31-S8 and S10, r30-38b-1 and r30-39-n2, r28-c09 and its session row.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next6.tsv`
- Patches: `/legion/scratch/tmp/controls/patches-next6/` (62 files: 33 for manifest-next5 rows, 29 for new rows)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 5a6d5a8a> /legion/scratch/tmp/controls/manifest-next6.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
