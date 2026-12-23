# manifest-next2.tsv: negative-control rows at fd45375037

All 314 rows of `/legion/scratch/tmp/controls/manifest-next2.tsv` apply at fix2's HEAD **fd45375037ff2403f0b8e9adf4e7ea9fcd836709** (the ledger commit), and each one comes back off cleanly. No test ran: this round allowed only `git apply`.

- Checked in a detached worktree, `/legion/scratch/tmp/fork/oh-my-pi-manifest`, made from fix2 and removed at the end. The work began at 3cc0474676. After Main's message about fd45375037 the worktree moved to that commit, and every check below ran there.
- This work changed nothing in fix2.

## Counts

| | Rows |
|---|---|
| Kept from `manifest-next.tsv`, same patch path and pattern | 228 |
| Regenerated (new patch under `patches-next2/`) | 36 rows, from 30 patches. Two of them, TASK-coordinator and TASK-T5-release, also have a new pattern. |
| Added | 50: LACP 12, LEXEC 17, LSEC 6 (from 5 controls), LLEDGER 15 |
| Total | 314 (264 + 50) |

CATCHC16's pattern is `appended injection's failure`, as Main set it in `manifest-next.tsv`.

## How every row was checked

For each row, in order: `git apply --check`, `git apply`, `git apply -R --check`, `git apply -R`, and then an empty `git status --porcelain`. The same pass checked that the row's test file exists under `packages/coding-agent`, that every file its patch changes is under a `src/` directory, and that no row name appears twice. Result at fd45375037: `ok=314 bad=0`, no duplicate names. After that pass, LEXEC-07's pattern was widened to the 8 cases its log shows failing; only its pattern changed.

**No control in this manifest changes a test.** Every patch, the four late slices' included, changes only files under `src/`, so no row is test-side by design.

### Test-name patterns

The rows whose test files changed between 93a2e00639 and fd45375037 (`git diff --name-only 93a2e00639 fd45375037 -- packages/coding-agent/test`) were checked by searching each test file for each part of the row's pattern:

- `compaction-speculation.test.ts`: VIS1a, VIS1b, CATCHC01-06
- `agent-session-idle-compaction-async-wake.test.ts`: CATCHC18, CATCHC19
- `acp-agent.test.ts`: the six TRANS-control-acp rows
- `input-controller-keybindings.test.ts`: UI-input-controller
- `executor-deferred-cleanup.test.ts`, `executor-soft-budget.test.ts`, `security/coordinator.test.ts` and `executor-lifecycle-release.test.ts`: the TASK rows on them
- `input-controller-escape.test.ts`: ABORT1

Two patterns no longer matched any case, and were changed:

| Row | Old pattern | New pattern | Why |
|---|---|---|---|
| TASK-coordinator | `after publication and keeps the published bundle\|…` | `after publication, also after a restart\|from the scan session's disposal after the scan's own failure` | 3cc0474676 renamed the test to "fails the operation on %s after publication, also after a restart, and keeps the published findings". |
| TASK-T5-release | `when the lifecycle release fails` | `finishes the teardown and rejects` | bb658e463a renamed the describe to "finalizeSubagentLifecycle when the session's dispose fails in the lifecycle release". The new pattern matches the 4 cases that replace the old 4 ("a $end whose dispose meets $name finishes the teardown and rejects"). |

Every other pattern still names at least one case. CATCHC02's case now ends "…, and ends the pass without showing it", and its pattern is still a substring of that name. ABORT1's pattern is unchanged, as Main said.

## Regenerated rows

Each new patch is at `/legion/scratch/tmp/controls/patches-next2/<ROW>.patch`. Each one was made by making the old patch's change in the worktree, writing it with `git diff`, and putting the file back. The rule for the per-commit reverts (UI and TASK) is this: where a later commit rewrote a line inside the code that the original fix added, the control still removes that code. Additions a later commit made outside it stay.

| Row(s) | Old patch | What moved, and what the new patch does |
|---|---|---|
| LOOP1 | `controls/patches/LOOP1.patch` | The ledger gave `withHistoryAsync`'s guard an argument (`new HistoryGuard(this.#recordRevokedGuard)`) and added `markHistoryFailureReported(failure)` after the throw (`session-manager.ts:8038-8051`). The control still limits the reload loop to one attempt (`attempt > 0 \|\|`). |
| CATCHC02 | `catches.zFoG/c02-automatic-compaction.patch` | The ledger dropped `errorMessage` from the guard branch's `auto_compaction_end` event and added a comment (`session-maintenance.ts:7195-7210`). The control still removes the whole guard branch. |
| CATCHC03 | `catches.zFoG/c03-aborted-automatic-compaction.patch` | Same lines. The control still adds `&& !autoCompactionSignal.aborted` to the guard branch's condition. |
| CATCHC06 | `catches.zFoG/c06-speculation.patch` | The ledger passes `error` as `emitNotice`'s 4th argument (`:2917`). The control still removes the comment and the guard branch. |
| TRANS-control-rpc-goal | `transport-guard-evidence.60npNV/control-rpc-goal.patch` | `emitNotice` gained the 4th `error` argument (`rpc-goal.ts:486`). The control still removes the `if` block. |
| TRANS-control-acp-cleanup | `…/control-acp-cleanup.patch` | da417e87ff moved the cancel abort's report out of the two cancel catches into one `observeHistoryFailure` observer in `#abortForCancel` (`acp-agent.ts:1756-1758`), which both cancel paths use. The control removes that observer, so neither cancel path reports. |
| TRANS-control-acp-dispose | `…/control-acp-dispose.patch` | da417e87ff changed the first call's record argument to `record` (`:3769`, `:3778`). The control still removes both `#reportGuardFailure(…, "ACP session disposal", …)` calls. |
| TRANS-control-acp-prompt-owner | `…/control-acp-prompt-owner.patch` | The context changed (`#deliverGuardFailure` became `#deliverErrorReport`). The control still replaces `promptTurn.guardFailures.push({ work, error })` with `if (record) this.#finishPrompt(record, undefined, error);` (`:1476`). |
| TRANS-control-guest-resync, TRANS-control-guest-entry | `…/control-guest-resync.patch`, `…/control-guest-entry.patch` | The ledger changed `isHistoryGuardFailure(…)` to `markHistoryFailureReported(…)` in both conditions (`guest.ts:429`, `:1010`). The controls still remove the same branches. |
| TRANS-control-host-abort | `…/control-host-abort.patch` | fixup 5033045228 split the line in two; the ledger changed its condition to `markHistoryFailureReported(err)` (`host.ts:1238-1239`). The control removes both lines. |
| TRANS-control-rpc-btw | `…/control-rpc-btw.patch` | The ledger changed the condition and added a comment above it (`rpc-btw.ts:241-249`). The control removes the comment and the notice block. |
| TRANS-control-dump | `…/control-dump.patch` | The condition changed to `markHistoryFailureReported(error)` (`builtin-collaboration.ts:284`). The control still removes the line. |
| UI-index | `controls/patches-next/UI-index.patch` | The ledger added `markHistoryFailureReported` to the import line, which the old patch also changed. The new patch drops only that import hunk (`git apply --reject`); its four code hunks are as before. |
| UI-btw-controller, UI-cleanse-command-controller, UI-composer-prediction-controller, UI-event-controller, UI-input-controller (+ .2), UI-omfg-controller, UI-interactive-mode, UI-setup | `controls/patches-next/UI-<file>.patch` | Inside afe02751db's code the ledger changed `isHistoryGuardFailure(…)` to `markHistoryFailureReported(…)`, and added marks. In `input-controller.ts` it changed the two catches to call `this.#showHistoryFailure(error)`. Each patch still removes afe02751db's code in its file; imports stay, since the ledger uses them elsewhere. One case needed a choice. In `cleanse-command-controller.ts`, `printError` becomes `(text, cause) => { run.panel.logError(text); markHistoryFailureReported(cause); }`. That is the code from before afe02751db (always log to the panel), with the ledger's mark of a logged failure kept. |
| TASK-executor (.2 .3 .4) | `controls/patches-next/TASK-executor.patch` | bb658e463a rebuilt the same catches around `failWithGuardFailure`, `publishGuardFailure` and `abandon()`. The patch is still `executor.ts` as it was before 1ab3b0bcba (`git diff HEAD 1ab3b0bcba~1 -- …/executor.ts`), so it now also takes out bb658e463a's `executor.ts` changes. Base `executor.ts` imports nothing from `session-history-error.ts`, and `release`'s new `onDisposeGuardFailure` option is optional, so the file still loads against HEAD's other files. |
| TASK-subagent-session-options | `controls/patches-next/…` | The ledger passes `err` as `emitNotice`'s 4th argument. The control still puts back the log-only `reportSendError` line from before 1ab3b0bcba and drops the import. |
| TASK-completion-probe | `controls/patches-next/…` | The ledger split the `emitNotice` call over several lines and added `error` as the cause. The control still removes the guard branch and the import. |
| TASK-coordinator | `controls/patches-next/…` | 3cc0474676 added the abort observer, the stored failure and the marks. The patch is still `coordinator.ts` as before 1ab3b0bcba, so it also takes out 3cc0474676's changes. Its pattern changed; see above. |
| TASK-T1-security-dispose | `controls/patches-next/…` | The dispose rejection's mapping now reads `markHistoryFailureReported(error) ? error : undefined` (`coordinator.ts:758`). The control still maps it to `undefined`. |
| TASK-T2-result-fold (.2 .3) | `controls/patches-next/…` | bb658e463a renamed the fold to `const guardFailure = monitor.publishGuardFailure()`. The control removes the fold and the `guardFailure === undefined &&` term of `wasAborted`. It keeps the call itself, as `monitor.publishGuardFailure();`, because that call also marks the result published (a side effect bb658e463a added, which routes later failures to the sink). |
| TASK-T3-race-observer | `controls/patches-next/…` | bb658e463a replaced the always-on observer with `abandon()`, which observes the promise once the abort wins. The control makes `abandon` a no-op. These are the same lines as LEXEC-01's patch. |
| TASK-T5-release | `controls/patches-next/…` | bb658e463a moved the release's guard-failure handover out of the release catches, which are log-only again, into the `onDisposeGuardFailure` callback. The control stops passing that callback in both the shutdown and the kill release. These are the same lines as LEXEC-14's patch. Its pattern changed; see above. |

## New rows

### LACP: `/legion/scratch/tmp/late-acp/`

The 12 patches were plain `diff -u` files, cut from `acp-agent.green.ts` with the path `src/modes/acp/acp-agent.ts`. That green file is byte-identical to `acp-agent.ts` at 3cc0474676, and the ledger commit does not change that file. Each was applied with `-p0 --directory=packages/coding-agent` and written again with `git diff`; the content did not change.

Every log ran `test/acp-agent.test.ts` with 56 cases run and 117 filtered out, the same selection as `green-guard.log` (56 pass). The logs do not record the pattern. `history guard` is the pattern that gives that selection, since every case in the history-guard block and the ordinary-notice case contain it, so every LACP row uses it. `[INFERENCE]` The count of 56 was not confirmed by a run.

| Row | Source patch | Test | Pattern | Cases the log shows failing |
|---|---|---|---|---|
| LACP-1 | `control-1-race-observer.patch` | `test/acp-agent.test.ts` | `history guard` | cancel abort settling after the cleanup timeout (6) |
| LACP-1b | `control-1b-single-owner.patch` | same | same | the cancellation cases and the queued-prompt case (14) |
| LACP-2 | `control-2-queued-prompt.patch` | same | same | "from a cancel abort reaches the client once when a prompt waits behind the cancel" (2) |
| LACP-3 | `control-3-disposal-drain.patch` | same | same | startup send before a failed registration, held for the bootstrap (4) |
| LACP-4 | `control-4-disposed-routing.patch` | same | same | startup send before/after a failed registration (4) |
| LACP-5 | `control-5-process-sink.patch` | same | same | the process-sink cases (8) |
| LACP-6 | `control-6-prompt-after-cancel.patch` | same | same | "from a prompt run that fails after a cancel …" (4) |
| LACP-7 | `control-7-notice-route.patch` | same | same | "in a session error notice emitted before/after the bootstrap" (4) |
| LACP-7b | `control-7b-ordinary-notices.patch` | same | same | "sends no session error notice whose cause is not a history guard failure" (1) |
| LACP-8 | `control-8-rejection-mark.patch` | same | same | "that fails a client prompt is marked reported by the prompt's rejection" (2) |
| LACP-9 | `control-9-delivery-mark.patch` | same | same | startup-held sendMessage and the session-notice cases (6) |
| LACP-10 | `control-10-mark-at-enqueue.patch` | same | same | "in a session error notice emitted before the bootstrap" (2) |

### LEXEC: `/legion/scratch/tmp/late-exec/`

The patches had repo paths, but 16 of the 17 applied only with a 1-line offset. All 17 were applied and written again with `git diff` at fd45375037, so their line numbers are exact; the content did not change. The logs name the test file but not the pattern. Each pattern selects the cases the log shows failing.

| Row | Source patch | Test | Pattern |
|---|---|---|---|
| LEXEC-01 | `ctl-01-drive-observer.patch` | `test/task/executor-late-guard-failure.test.ts` | `a prompt the cancellation abandoned` |
| LEXEC-02 | `ctl-02-startup-observer.patch` | same | `from a startup step the cancellation abandoned\|from an abandoned session creation` |
| LEXEC-03 | `ctl-03-defer-observer.patch` | `test/task/executor-deferred-cleanup.test.ts` | `from disposal that finishes after the cleanup deadline` |
| LEXEC-04 | `ctl-04-extension-send.patch` | `test/task/executor-late-guard-failure.test.ts` | `from an extension's send that fails after the result` |
| LEXEC-04b | `ctl-04b-extension-send-startup.patch` | `test/task/executor-subagent-reminders.test.ts` | `from an extension's held startup sendMessage` |
| LEXEC-05 | `ctl-05-report-sink.patch` | `test/task/executor-late-guard-failure.test.ts` | `from disposing a session created after the abandon\|from a failed fork's deferred shutdown once` |
| LEXEC-06 | `ctl-06-dedupe.patch` | same | `from a failed fork's deferred shutdown once` |
| LEXEC-07 | `ctl-07-fold-mark.patch` | same | `from the session's disposal as reported\|from the run's setup as reported\|from the drive's wait for idle as reported\|from disposing an incomplete fork's session once` |
| LEXEC-08 | `ctl-08-setup-catch.patch` | same | `from the run's setup as reported` |
| LEXEC-09 | `ctl-09-drive-catch.patch` | same | `from the drive's wait for idle as reported` |
| LEXEC-10 | `ctl-10-defer-rethrow.patch` | same | `keeps an ordinary late disposal error quiet` |
| LEXEC-11 | `ctl-11-wake-accept.patch` | `test/task/executor-soft-budget.test.ts` | `fails a yielded wake turn that ended on` |
| LEXEC-12 | `ctl-12-terminal-error-keying.patch` | `test/task/executor-late-guard-failure.test.ts` | `keeps a recorded yield's result when invalid yields stop the turn` |
| LEXEC-13 | `ctl-13-incomplete-fork-disposal.patch` | same | `from disposing an incomplete fork's session once` |
| LEXEC-14 | `ctl-14-release-callback.patch` | `test/task/executor-lifecycle-release.test.ts` | `whose dispose meets` |
| LEXEC-15 | `ctl-15-handover-after-marker.patch` (changes `src/registry/agent-lifecycle.ts`) | same | `and whose marker cannot be written rejects` |
| LEXEC-16 | `ctl-16-ordinary-dispose.patch` | same | `keeps an ordinary dispose failure of a` |

### LSEC: `/legion/scratch/tmp/late-sec-idle/`

These patches were plain `diff -u` files with the path `packages/coding-agent/src/…`. Four applied with `-p0` and were written again with `git diff`, unchanged. `control-abort-observer.patch` did not apply: 3cc0474676 gave `observeHistoryFailure` a label argument (`"Aborting the security scan"`), so the call now spans 8 lines. Its rebased patch replaces that call with the same `void scanSession.abort({ reason: "Security scan cancelled" }).catch(() => undefined);` as the original control. `control-marks.patch` changes two files, and its log ran two test files, so it has two rows.

| Row | Source patch | Test | Pattern |
|---|---|---|---|
| LSEC-abort-observer | `control-abort-observer.patch` (rebased) | `test/security/coordinator.test.ts` | `whose abort meets\|from an abort that settles after its scan ended` |
| LSEC-classification | `control-classification.patch` | same | `fails an unpublished scan whose turn meets` |
| LSEC-idle-sink | `control-idle-sink.patch` | `test/agent-session-idle-compaction-async-wake.test.ts` | `from the idle recap to the process sink only` |
| LSEC-stored-failure | `control-stored-failure.patch` | `test/security/coordinator.test.ts` | `after publication, also after a restart\|from the scan session's disposal after the scan's own failure\|whose abort meets` |
| LSEC-marks | `control-marks.patch` | same | `after publication, also after a restart\|from the scan session's disposal after the scan's own failure\|fails an unpublished scan whose turn meets` |
| LSEC-marks.2 | `control-marks.patch` | `test/agent-session-idle-compaction-async-wake.test.ts` | `while the session lives` |

### LLEDGER: `/legion/scratch/tmp/late-ledger/controls/`

Test files and failing cases come from `/legion/scratch/tmp/late-ledger/CONTROLS.md` and each control's log. The ledger runs used whole test files, so each pattern selects the cases CONTROLS.md lists as failing. 14 patches apply exactly at fd45375037 and are used where they are. `ledger-flush-removed.patch` had the paths `a/src/…`; it was applied with `--directory=packages/coding-agent` and written again under `patches-next2/`, unchanged.

| Row | Patch | Test | Pattern |
|---|---|---|---|
| LLEDGER-ledger-flush-removed | `patches-next2/LLEDGER-ledger-flush-removed.patch` | `test/session/history-failure-ledger.test.ts` | `to the sink at the turn's end\|to the sink when the session is disposed\|whose notice no host delivered to stderr at the turn's end` |
| LLEDGER-ledger-withhistory-unmarked | `late-ledger/controls/ledger-withhistory-unmarked.patch` | same | `whose withHistory read meets the fence` |
| LLEDGER-ledger-rpc-forwarder-unmarked | `…/ledger-rpc-forwarder-unmarked.patch` | same | `once an RPC notice frame delivered it` |
| LLEDGER-ledger-mark-on-emit | `…/ledger-mark-on-emit.patch` | same | `whose notice no host delivered to stderr at the turn's end` |
| LLEDGER-rpc-sink-absent | `…/rpc-sink-absent.patch` | same | `RPC mode's history-failure sink` |
| LLEDGER-tui-sink-absent | `…/tui-sink-absent.patch` | `test/interactive-mode-history-failure-sink.test.ts` | `the TUI's history-failure sink` |
| LLEDGER-thread-errors-unregistered | `…/thread-errors-unregistered.patch` | `test/thread/history-guard-errors.test.ts` | `across the worker thread link` |
| LLEDGER-extension-command-swallows | `…/extension-command-swallows.patch` | `test/agent-session-extension-command-admission.test.ts` | `the command's handler meets` |
| LLEDGER-drain-onerror-swallows | `…/drain-onerror-swallows.patch` | `test/agent-session-continuation-history-failure.test.ts` | `the queued-message drain's continuation met` |
| LLEDGER-compaction-end-shows-error | `…/compaction-end-shows-error.patch` | `test/compaction-speculation.test.ts` | `and ends the pass without showing it` |
| LLEDGER-retry-shows-every-error | `…/retry-shows-every-error.patch` | `test/input-controller-keybindings.test.ts` | `rethrows an ordinary retry failure instead of showing it` |
| LLEDGER-plan-key-unobserved | `…/plan-key-unobserved.patch` | same | `when the plan-mode key's toggle fails` |
| LLEDGER-print-text-no-error-notice | `…/print-text-no-error-notice.patch` | `test/modes/print-history-failure.test.ts` | `error notice to stderr and counts it delivered` |
| LLEDGER-compress-no-notice-subscriber | `…/compress-no-notice-subscriber.patch` | `test/compress-history-failure.test.ts` | `writes the error notice of a` |
| LLEDGER-compress-guard-cancelled | `…/compress-guard-cancelled.patch` | same | `whose run met a` |

## Controls not written as rows

- **late-sec-idle `control-abort-observer-literal`**: skipped as Main asked. It fails on an unhandled rejection, not on an assertion.
- **late-ledger `worker-keeps-stderr`**: a 16th control that appeared in `late-ledger/controls/` at 23:52, while this work ran. CONTROLS.md does not list it, its patch does not apply at fd45375037 (`thread/services/agents.ts:676`), and its test file `test/thread/worker-history-failure-sink.test.ts` does not exist at fd45375037. It belongs to a change after fd45375037.
- **Unchanged from the last round**: task T4 (its run passed, so no test fails under it). The UI and task "base" runs as single runs are replaced by the per-file rows. `packages/tui/src/tools/irc.ts` is type-only.

## Caveats

- The late-acp, late-exec and late-sec-idle logs record the test file and the failing cases, but not the `-t` pattern used. The patterns above are rebuilt from those cases, and for LACP from the 56-case selection.
- No row in this manifest has run at fd45375037. The UI, TRANS and TASK rows regenerated in this round, and the late controls, rest on reading the code as described above. The runner's results decide.
- CATCHC11's test is still `./../agent/test/agent.test.ts`, outside `packages/coding-agent`; see the last report.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next2.tsv`
- New and regenerated patches: `/legion/scratch/tmp/controls/patches-next2/`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at fd45375037> /legion/scratch/tmp/controls/manifest-next2.tsv <out dir> [row ...]`
