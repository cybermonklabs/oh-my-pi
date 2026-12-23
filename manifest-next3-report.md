# manifest-next3.tsv: negative-control rows at ccc2bbd1

`/legion/scratch/tmp/controls/manifest-next3.tsv` has 346 rows. Every row applies at ccc2bbd1 and comes back off cleanly. No test ran: this round allowed only `git apply`.

- **Head:** fix2 at **ccc2bbd1b68e6ffe324a300aeec60a700188f24d**. History was rewritten: fd45375037 is no longer an ancestor, but c8b7232bd2 has the same tree. So the new work is c97af2d829, 7ea16a30e7, 479f35ba4d (tests), 6f92733c55 and the sami merge.
- **Where:** each check ran in a detached worktree made from fix2 and removed at the end. Three helpers each regenerated part of the old rows in a worktree of their own, also removed.
- **fix2** is unchanged and clean.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next2 (316 rows) | 269 |
| Regenerated, new patch in `patches-next3/` | 45 rows, from 42 patches. This includes LACP-10 and LLEDGER-ledger-mark-on-emit, rebuilt after Main's review (see below). |
| New | 32: LDELIV 28, R25 4 |
| Dropped: cannot be expressed at ccc2bbd1 | 2: LACP-8, LSEC-marks |
| Total | 346 |

One regenerated row also has a new pattern: LLEDGER-compress-no-notice-subscriber. 479f35ba4d renamed its test, so `writes the error notice of a` became `writes only the error notice of a`.

**No control in this manifest changes a test.** Every patch changes only files under `src/`, so no row is test-side by design.

## Checks

For every row: `git apply --check`, `git apply`, `git apply -R --check`, `git apply -R`, and then an empty `git status`. The same pass checked that the test file exists, that every changed file is under `src/`, and that no row name repeats.

**Symbol check**, added after Main's review. With each patch applied, a script reads every file the patch changes and checks three things:
- **import:** each value name the file imports from a relative module only after the patch is exported by that module (`export function/const/let/var/class/enum`, `export { … }`, `export * from`);
- **removed import:** each value name the patch drops from the file's imports is no longer used there;
- **call:** each name an added line calls (`name(`, not a member call) is imported, declared on an added line, defined elsewhere in the file, or a global.

The script is `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest>`. It flags both old patches that used the removed `markHistoryFailureReported`. Its first full pass also flagged LEXEC-15's `takeGuardFailure`, a false positive: the patch declares that const on another added line, so the rule now accepts names declared on added lines. Result at ccc2bbd1b68e: `rows=346 dups=[] ok=346 bad=0`. The same script, run on the two old patches, still reports both as bad.

**Test-name patterns.** 27 test files changed between fd45375037 and ccc2bbd1. For each row on one of them, each part of the pattern was searched for in the test file at ccc2bbd1. Every part matched except LLEDGER-compress-no-notice-subscriber's, which is fixed above. VIS1b's regex still matches 2 cases (the pass's check and the dispatch check). The new LDELIV and R25 patterns were checked the same way, and each matches at least one case.

**CATCHSTYLE.** No row named CATCHSTYLE exists in manifest-next2.tsv or in any manifest under `/legion/scratch/tmp`. I took the word to mean the core-catch rows, CATCHC01-23. Of these, CATCHC01-06, CATCHC18 and CATCHC19 sit on changed test files, and all their patterns still match. No CATCHC row needed a fix.

**Empty patterns.** LLEDGER-worker-keeps-stderr and LLEDGER-manager-reads-unrecorded, the two rows added to manifest-next2 after the last round, have empty patterns. They are carried as given; `-t ""` selects every case in the file.

## Regenerated rows

What 6f92733c55 changed: `markHistoryFailureReported` is gone. A route now marks a guard failure only through `deliverHistoryFailure(failure, write)`, and only when `write` answers true. A reader that answers a fence through a counted load uses `answerHistoryFenceAsync`. Where the old control removed a mark, the new control removes the delivery wrapper and keeps the output. Where it removed a catch-time mark, it now removes the answer. The table notes each case where the protected behaviour took a new form.

| Row(s) | Old patch | At ccc2bbd1 |
|---|---|---|
| VIS1b | `patches/VIS1b.patch` | `#visibleCompactionRequiredNow` now returns the fence, not `undefined`. The control makes `#requiresVisibleCompaction` answer `false` for a fence, so nothing reads the history. |
| LOOP1 | `patches-next2/LOOP1.patch` | **New form.** The reload loop is now a recursive call inside `answerHistoryFenceAsync`. The control adds an attempt counter and throws the fence on the second attempt without another load. |
| TRANS-control-guest-resync, -guest-entry | `patches-next2/…` | **New form.** The mark plus `showError` became a guard check plus a delivery wrapper. The controls remove the same branches, delivery included. |
| TRANS-control-host-abort | `patches-next2/…` | **New form.** The report is now a guard check, a delivery through `#send` (which now answers whether a socket took the frame), and a sink fallback. The control removes all of it, so the catch only logs. |
| TRANS-control-rpc-btw | `patches-next2/…` | **New form.** The mark and the stale-run notice became two deliveries. The control removes both wrappers and the notice, and keeps the record frame. |
| TRANS-control-dump | `patches-next2/…` | **New form.** The mark became a delivery around the output. The control removes the catch body, the `dumpFailure` variable and the wrapper. |
| UI-btw-controller, -cleanse-command-controller, -composer-prediction-controller, -event-controller, -omfg-controller, -interactive-mode, -setup | `patches-next2/UI-*.patch` | Each still removes afe02751db's code in its file, the delivery wrappers that replaced its marks included. Later deliveries outside that code stay (`markError`, `#handleNotice`). In cleanse-command-controller, `printError` always logs to the panel again, inside the later delivery; last round kept the later mark there, which is now that delivery. Imports that nothing uses any more were dropped. |
| TASK-executor (.2 .3 .4), TASK-coordinator | `patches-next2/…` | Still the file as it was before the fix commit: `git diff HEAD 136fa8e5e5~1 -- <file>`. 136fa8e5e5 is 1ab3b0bcba rebased, and its parent has the same two files. So the patches now also remove the later guard work in those files (`settleResultGuardFailures`, `#storeFailure(…, outputRoot)`). The base files import nothing the tree no longer exports. |
| TASK-T1-security-dispose | `patches-next2/…` | The dispose handler now reads `isHistoryGuardFailure(error) ? error : undefined`. The control maps the rejection to `undefined` again. |
| LACP-4, LACP-5 | `patches-next2/…` | Only the lines moved (`#deliverErrorReport` also checks `closedByClient` now). The changes are the same. |
| LACP-6 | `patches-next2/…` | The guard became `promptTurn.settled && isHistoryGuardFailure(error)`. The control removes the block. |
| LACP-9 | `patches-next2/…` | **New form.** `.then(mark)` became `deliverHistoryFailureAsync`. The control removes the wrapper; the frame is still sent. |
| LEXEC-05, LEXEC-06, LEXEC-11, LEXEC-12 | `patches-next2/…` | Same changes on moved lines. `failResultWith` gained a `work` argument, and the wake-turn condition sits after a new block. |
| LEXEC-07 | `patches-next2/…` | **New form.** The mark in `failResultWith` became the delivery in `settleResultGuardFailures`. The control removes that delivery wrapper. |
| LSEC-abort-observer, -classification, -stored-failure, -idle-sink | `patches-next2/…` | The same protections, removed in their new form. `classification` has no mark left to keep, since 7ea16a30e7 removed it. `stored-failure` removes both `#storeFailure` calls, which now take `outputRoot`. |
| LSEC-marks.2 | `patches-next2/LSEC-marks.patch` | **New form.** The idle mark became the notice's `cause`, which the host that shows the notice delivers. The control drops the cause. The shared patch file now holds only this idle half; see LSEC-marks below. |
| LLEDGER-rpc-sink-absent | `late-ledger/controls/rpc-sink-absent.patch` | Only the trailing context moved. The change is the same. |
| LLEDGER-ledger-rpc-forwarder-unmarked | `late-ledger/controls/…` | **New form.** The mark became a delivery wrapper. The control removes it; the frame is still written. |
| LLEDGER-print-text-no-error-notice | `late-ledger/controls/…` | **New form.** The write and the mark are now one delivery. The control empties the branch body as before. |
| LLEDGER-compress-no-notice-subscriber | `late-ledger/controls/…` | Removes the whole subscriber, as before. Its pattern changed; see above. |
| LLEDGER-compress-guard-cancelled | `late-ledger/controls/…` | The catch body is replaced with `throw error;`, so the file reads as cancelled. |
| LLEDGER-retry-shows-every-error | `late-ledger/controls/…` | `#showHistoryFailure` shows every error and rethrows nothing, as before; the delivery wrapper goes with it. |
| LLEDGER-worker-keeps-stderr | `late-ledger/controls/…` | The sink moved into the exported `workerHistoryFailureSink`. The control removes its install in `installWorker`; the factory stays exported because the test imports it. |
| LLEDGER-ledger-withhistory-unmarked | `late-ledger/controls/…` | **New form.** The catch-time mark became an answer. The control drops `answerHistoryFenceAsync`; the reload and the rerun stay. |
| LLEDGER-manager-reads-unrecorded | `patches-next2/…` | The same removals as before, plus the one new record site, the cached full-prefix read that 7ea16a30e7 added. It leaves `heldHistoryNotLoaded` alone: that records fences readers outside the manager meet, not the manager's own reads. |

### Rebuilt after Main's review: LACP-10 and LLEDGER-ledger-mark-on-emit

Both old patches applied at ccc2bbd1 but used `markHistoryFailureReported`, which 6f92733c55 removed. LACP-10 called it without an import, and ledger-mark-on-emit imported and called it. So both would fail on a missing export or a ReferenceError, not on an assertion. Each guards "marked without delivery", so each now marks through `deliverHistoryFailure` with a writer that answers true without delivering anything. Both tests below were read; neither was run.

| Row | Old patch | New patch | Change at ccc2bbd1 | Assertion it breaks |
|---|---|---|---|---|
| LACP-10 | `patches-next2/LACP-10.patch` | `patches-next3/LACP-10.patch` | In `#deliverErrorReport` (`acp-agent.ts:1507`), the branch that queues a report until the client knows the session id calls `deliverHistoryFailure(failure, () => true)` before `record.pendingErrorReports.push(report)`, so the failure counts as delivered while it is only queued. `deliverHistoryFailure` is already imported there. | `test/acp-agent.test.ts:3610`, "history guard … in a session error notice emitted before the bootstrap reaches the client once" (pattern `history guard`). Before the bootstrap it expects `isHistoryFailureReported(failure)` to be `false` (`:3632`); the control makes it `true`. |
| LLEDGER-ledger-mark-on-emit | `late-ledger/controls/ledger-mark-on-emit.patch` | `patches-next3/LLEDGER-ledger-mark-on-emit.patch` | `AgentSession.emitNotice` (`agent-session.ts:6292`) calls `deliverHistoryFailure(cause, () => true)` after `#emit(event)`, whether or not a host delivers the notice. The patch adds `deliverHistoryFailure` to the import from `./session-history-error`, which exports it (`:71`). | `test/session/history-failure-ledger.test.ts:142`, "writes a %s whose notice no host delivered to stderr at the turn's end". The failed assistant write is reported through `emitNotice("error", …, "session", error)` (`agent-session.ts:8192`), and no host is subscribed. The test expects the turn-end flush to write `Session <id>: <label> failed: …` to stderr. Under the control the cause already counts as delivered, the flush skips it, and `lines` stays `[]`. |

## Controls that cannot be expressed at ccc2bbd1

- **LACP-8** (old `patches-next2/LACP-8.patch`). The old control removed the mark at a client prompt's rejection. 6f92733c55 removed that mark on purpose, with no delivery in its place. The renamed test now expects the failure to stay unmarked: "…rejects the prompt and stays for the ledger". There is nothing left to remove, and LDELIV-acp-finish-prompt now covers the opposite defect.
- **LSEC-marks**, the coordinator half (old `patches-next2/LSEC-marks.patch`). 7ea16a30e7 made the old control's exact change at all three coordinator sites. Its message says "A security operation's failed state is no delivery to a person, so the scan session's ledger keeps those failures". The tests now assert that `isHistoryFailureReported` is false. No mark and no delivery remain, so this row is dropped; its idle half lives on as LSEC-marks.2.
- **late-deliv `view-receiver`**, a 29th control file next to the 28. It is not in late-deliv's REPORT.md, its patch was written at 02:25, after the 6f92733c55 commit (02:17), and it does not apply at ccc2bbd1. Its test, "answers the view, never the manager itself, from a member that returns its receiver", is not in `test/session/extension-view.test.ts` at ccc2bbd1, and the view code there has no receiver mapping to remove. It belongs to a change after ccc2bbd1.

## New rows

### LDELIV: `/legion/scratch/tmp/late-deliv/controls/`

These controls were cut against the late-deliv worktree's final code. That code is the same as ccc2bbd1 in every file but `session-manager.ts`, whose extension view differs: `change.patch` reverse-applies at ccc2bbd1 everywhere except that file. 23 patches apply exactly and are used where they are. Five were written again at ccc2bbd1 with the same change:
- `compress-dispose-replaces` and `coordinator-skip-reported`: their context moved.
- `extview-every-member` and `extview-one-per-manager`: the view's lines differ.
- `extview-constructor`: it applied only at a 1-line offset.

The test file and failing cases come from REPORT.md and each control's log. Each pattern is a substring of the failing case names, checked in the test file at ccc2bbd1.

| Row | Patch | Test | Pattern |
|---|---|---|---|
| LDELIV-acp-closed-session | `late-deliv/controls/acp-closed-session.patch` | `test/acp-agent.test.ts` | `during managed disposal after close goes to the process sink` |
| LDELIV-acp-finish-prompt | `…/acp-finish-prompt.patch` | `test/acp-agent.test.ts` | `that fails a client prompt rejects the prompt and stays for the ledger` |
| LDELIV-auto-handoff-not-completed | `…/auto-handoff-not-completed.patch` | `test/modes/controllers/event-controller-compaction-scrollback.test.ts` | `warns that the handoff failed instead of saying it completed` |
| LDELIV-btw-hidden-panel | `…/btw-hidden-panel.patch` | `test/modes/controllers/btw-controller.test.ts` | `of a side turn whose sheet is put away to the process sink` |
| LDELIV-collab-host-closed-socket | `…/collab-host-closed-socket.patch` | `test/collab/host-guest-abort-delivery.test.ts` | `whose error frame the socket did not take to the process sink` |
| LDELIV-compress-dispose-replaces | `patches-next3/LDELIV-compress-dispose-replaces.patch` | `test/compress-dispose-failure.test.ts` | `whose result the dispose replaced to the process sink` |
| LDELIV-coordinator-output-dir | `…/coordinator-output-dir.patch` | `test/security/coordinator.test.ts` | `after publication, also after a restart, and keeps the published findings` |
| LDELIV-coordinator-skip-reported | `patches-next3/LDELIV-coordinator-skip-reported.patch` | `test/security/coordinator.test.ts` | `from an abort that settles after its scan ended again once a route delivered it` |
| LDELIV-dump-marks-after-output | `…/dump-marks-after-output.patch` | `test/acp-builtins.test.ts` | `counts as reported only once the output is written` |
| LDELIV-extview-async-release | `…/extview-async-release.patch` | `test/session/extension-view.test.ts` | `an async member rejects with` |
| LDELIV-extview-builtins-get-manager | `…/extview-builtins-get-manager.patch` | same | `hands omp's built-in extensions the manager itself` |
| LDELIV-extview-constructor | `patches-next3/LDELIV-extview-constructor.patch` | same | `answers the manager's class as its constructor` |
| LDELIV-extview-core-read-recorded | `…/extview-core-read-recorded.patch` | same | `keeps a refused core read of a plugin's reducer recorded` |
| LDELIV-extview-every-member | `patches-next3/LDELIV-extview-every-member.patch` | same | `releases a guard failure from every function and getter member` |
| LDELIV-extview-load-stays-recorded | `…/extview-load-stays-recorded.patch` | same | `sends the failure of the load a plugin's read asked for to the sink\|releases a guard failure from every function and getter member` |
| LDELIV-extview-one-per-manager | `patches-next3/LDELIV-extview-one-per-manager.patch` | same | `is one object per manager` |
| LDELIV-extview-plugins-get-view | `…/extview-plugins-get-view.patch` | same | `lets an extension answer a fence with its own load and read\|hands omp's built-in extensions the manager itself` |
| LDELIV-held-fence-recorded | `…/held-fence-recorded.patch` | `test/session/history-fence-answers.test.ts` | `is recorded in the manager's ledger, which sends it to the sink when nothing answers it` |
| LDELIV-idle-skip-reported | `…/idle-skip-reported.patch` | `test/agent-session-idle-compaction-async-wake.test.ts` | `from the idle recap again once a route delivered it` |
| LDELIV-ledger-close-drops-held | `…/ledger-close-drops-held.patch` | `test/compaction-speculation.test.ts` | `unreported where the session closes before the threshold pass` |
| LDELIV-ledger-close-reports-in-flight | `…/ledger-close-reports-in-flight.patch` | `test/session/history-fence-answers.test.ts` | `whose load is still running when the manager closes to the sink` |
| LDELIV-ledger-failed-answer | `…/ledger-failed-answer.patch` | same | `sends a fence whose load fails to the sink` |
| LDELIV-ledger-pending-answer | `…/ledger-pending-answer.patch` | same | `keeps a fence whose load is still running from a turn end's flush` |
| LDELIV-maintenance-deferral-held | `…/maintenance-deferral-held.patch` | `test/compaction-speculation.test.ts` | `leaves the speculation start's and the deferral's fence to the threshold pass\|holds the grace-ready check's fence for the threshold pass's claim` |
| LDELIV-rpc-closed-writer | `…/rpc-closed-writer.patch` | `test/session/history-fence-answers.test.ts` | `flushed after the writer closed to the earlier sink` |
| LDELIV-tan-abort-delivered | `…/tan-abort-delivered.patch` | `test/modes/controllers/tan-command-controller.test.ts` | `the clone's abort meets when the background job signal aborts` |
| LDELIV-wake-turn-no-route | `…/wake-turn-no-route.patch` | `test/task/executor-soft-budget.test.ts` | `of a wake turn with nothing to deliver to the process sink` |
| LDELIV-worker-sink-stderr | `…/worker-sink-stderr.patch` | `test/thread/worker-history-failure-sink.test.ts` | `to the worker's stderr` |

### R25: `/legion/scratch/tmp/r25-tests/`

The four controls were cut at 00:26 against 479f35ba4d's code, before 6f92733c55. One applied at an offset of 69 lines and was written again unchanged. The other three were rebuilt:
- **R25-compress-notice** and **R25-print-notice:** the subscriber again writes every error notice, not only a guard failure's. The `deliverHistoryFailure` wrapper that replaced the mark stays, as the old control kept the mark.
- **R25-host-abort:** the old control marked the failure and sent the frame without the room check, and never fell back to the sink. In the new form the failure is delivered with a `write` that always answers true, and the sink fallback is gone. So after the room stops, the failure counts as reported though `#send` took no frame.

| Row | Patch | Test | Pattern |
|---|---|---|---|
| R25-compress-notice | `patches-next3/R25-compress-notice.patch` | `test/compress-history-failure.test.ts` | `writes only the error notice of a` |
| R25-host-abort | `patches-next3/R25-host-abort.patch` | `test/collab/host-no-peer-gate.test.ts` | `to the process sink once, in no frame` |
| R25-print-notice | `patches-next3/R25-print-notice.patch` | `test/modes/print-history-failure.test.ts` | `error notice to stderr and counts it delivered` |
| R25-readreducer-fullprefix | `patches-next3/R25-readreducer-fullprefix.patch` | `test/session/history-failure-recording.test.ts` | `a reducer read over the older entries a window's whole read cached` |

## Caveats

- No row has run at ccc2bbd1. The regenerated rows, and the R25 and LDELIV rows written again, rest on reading the code as described above.
- The LDELIV and R25 logs do not record the `-t` pattern used. The patterns above are rebuilt from the failing case names.
- CATCHC11's test is still `./../agent/test/agent.test.ts`, outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next3.tsv`
- Patches: `/legion/scratch/tmp/controls/patches-next3/`: 51 files, 42 for regenerated rows and 9 for new rows.
- Check script: `/legion/scratch/tmp/controls/check-manifest.py`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at ccc2bbd1> /legion/scratch/tmp/controls/manifest-next3.tsv <out dir> [row ...]`
