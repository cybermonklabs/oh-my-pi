# manifest-next.tsv: negative-control rows at 93a2e00639

All 264 rows of `/legion/scratch/tmp/controls/manifest-next.tsv` apply at fix2's HEAD **93a2e006395d5c2b26ba9f862f4947f276c2ddc8** (branch `legion/INFRA-7923-witness`), and each one comes back off cleanly. No test ran: this assignment allowed only `git apply`.

- Checked in a detached worktree, `/legion/scratch/tmp/fork/oh-my-pi-manifest`. The check started at dc5506b2fa. After Main's message about 93a2e00639 the worktree moved to that commit, and every check below ran there again.
- This work changed nothing in fix2. All edits and every `git apply` ran in the worktree above, which has since been removed. `git -C /legion/scratch/tmp/fork/oh-my-pi-fix2 status --porcelain` printed nothing during the check. At the end it printed ` M packages/coding-agent/src/session/session-history-error.ts`, a file this work never touched. `[INFERENCE]` Another agent working in fix2 changed it.

## Counts

| | Rows |
|---|---|
| Kept from `manifest-final.tsv`, same patch path | 200 |
| Regenerated | 1 (GUARD1) |
| Added | 63: CATCHC01-CATCHC23 (23), TRANS (12), UI (13), TASK (14), ABORT1 (1) |
| Total | 264 (201 old + 63 new) |

The old comment lines and group order are kept. The new rows follow as groups I to M.

## How every row was checked

For each row, in this order: `git apply --check`, `git apply`, `git apply -R --check`, `git apply -R`. After each row, `git status --porcelain` was empty. The check also confirmed three more things for each row:

- its test file exists under `packages/coding-agent`;
- every file its patch changes is under a `src/` directory, so no control patch changes a test (no old row changed a test either);
- no row name appears twice.

Result: `ok=264 bad=0`. The rows have 4 fields (79 rows) or 5 fields with an empty `pg` field (185 rows).

Row names: when one patch has rows for more than one test file, the second and later rows get `.2`, `.3`, …, as `P01.2` does in the old manifest.

## Regenerated row

| Row | Old patch | New patch | What moved |
|---|---|---|---|
| GUARD1 | `/legion/scratch/tmp/controls/patches/GUARD1.patch` | `/legion/scratch/tmp/controls/patches-next/GUARD1.patch` | ef1a9ad306 gave the prewalk withdrawal's history read a third argument. The line is now `guard => this.#prepareModelSelection(guard, previousModel, { level })` at `agent-session.ts:14116`; it was at 14010. The control still replaces that read with `() => undefined`. |

Every other old row applied unchanged at both dc5506b2fa and 93a2e00639.

## New rows

Test paths are relative to `packages/coding-agent`. `P` stands for `/legion/scratch/tmp/controls/patches-next`.

### Group I: core catches

Sources: `/legion/scratch/tmp/catches.zFoG/run-controls.sh` and `controls-final.log` (c01-c11); `/legion/scratch/tmp/catches-core.UoRs/run-controls.sh` and `controls.log` (c12-c19); `run-controls-2.sh` and `controls-2.log` (c20-c23). Each patch is used as it is; all of them apply at HEAD.

| Row | Patch | Test | Pattern |
|---|---|---|---|
| CATCHC01 | `/legion/scratch/tmp/catches.zFoG/c01-manual-compaction.patch` | `test/compaction-speculation.test.ts` | `fails a manual compaction with it` |
| CATCHC02 | `…/catches.zFoG/c02-automatic-compaction.patch` | `test/compaction-speculation.test.ts` | `fails an automatic compaction with it, trying no other method` |
| CATCHC03 | `…/catches.zFoG/c03-aborted-automatic-compaction.patch` | `test/compaction-speculation.test.ts` | `aborted at that failure` |
| CATCHC04 | `…/catches.zFoG/c04-per-route-summary.patch` | `test/compaction-speculation.test.ts` | `summary request meets it` |
| CATCHC05 | `…/catches.zFoG/c05-context-promotion.patch` | `test/compaction-speculation.test.ts` | `fails a context promotion` |
| CATCHC06 | `…/catches.zFoG/c06-speculation.patch` | `test/compaction-speculation.test.ts` | `speculative compaction's failure` |
| CATCHC07 | `…/catches.zFoG/c07-withdrawal-effort.patch` | `test/session/resume-record-compaction-reads.test.ts` | `restored effort` |
| CATCHC08 | `…/catches.zFoG/c08-streaming-edit-guard.patch` | `test/streaming-edit-recovery.test.ts` | `post-prompt boundary` |
| CATCHC09 | `…/catches.zFoG/c09-gemini-reminder-guard.patch` | `test/session/turn-recovery-writes.test.ts` | `post-prompt boundary` |
| CATCHC10 | `…/catches.zFoG/c10-post-prompt-boundary.patch` | `test/agent-session-streaming-edit-recovery.test.ts` | `as an error notice` |
| CATCHC11 | `…/catches.zFoG/c11-before-run-gate.patch` | `./../agent/test/agent.test.ts` (see the caveat below) | `a prompt and a continue waited` |
| CATCHC12 | `/legion/scratch/tmp/catches-core.UoRs/c12-transition-reconcile.patch` | `test/agent-session-new-session-boundary.test.ts` | `reports a new session mode reconciler` |
| CATCHC13 | `…/catches-core.UoRs/c13-switch-reconcile.patch` | `test/agent-session-new-session-boundary.test.ts` | `reports a switch mode reconciler` |
| CATCHC14 | `…/catches-core.UoRs/c14-rollback-reconcile.patch` | `test/agent-session-new-session-boundary.test.ts` | `reports a switch rollback mode reconciler` |
| CATCHC15 | `…/catches-core.UoRs/c15-queued-capture.patch` | `test/session/request-capture-abort.test.ts` | `queued capture` |
| CATCHC16 | `…/catches-core.UoRs/c16-appended-message.patch` | `test/ttsr-bridged-passive-context.test.ts` | `appended-message persistence` |
| CATCHC17 | `…/catches-core.UoRs/c17-archive-sidecar.patch` | `test/session/dump-all-archive.test.ts` | `while converting the request` |
| CATCHC18 | `…/catches-core.UoRs/c18-idle-compaction.patch` | `test/agent-session-idle-compaction-async-wake.test.ts` | `from idle compaction while` |
| CATCHC19 | `…/catches-core.UoRs/c19-idle-recap.patch` | `test/agent-session-idle-compaction-async-wake.test.ts` | `from the idle recap while` |
| CATCHC20 | `…/catches-core.UoRs/c20-event-boundary.patch` | `test/agent-session-persistence-error.test.ts` | `at the event boundary` |
| CATCHC21 | `…/catches-core.UoRs/c21-message-end-double-fault.patch` | `test/agent-session-persistence-error.test.ts` | `beside a failed emission` |
| CATCHC22 | `…/catches-core.UoRs/c22-ttsr-dropped-turn.patch` | `test/ttsr-bridged-passive-context.test.ts` | `recording the dropped interrupted turn` |
| CATCHC23 | `…/catches-core.UoRs/c23-retry-drop-record.patch` | `test/agent-session-persistence-error.test.ts` | `recording the turn a retry dropped` |

### Group J: transport

Source: `/legion/scratch/tmp/transport-guard-evidence.60npNV/` (`run-all.sh`, `ctl-*.command`/`.log`, `review-ctl-*.command`/`.log`, and `/legion/scratch/tmp/transport-guard-report.md`). Each row is named `TRANS-` plus the patch file's full stem. All patches apply at HEAD.

| Row | Patch (in the evidence directory) | Test | Pattern | Run it comes from |
|---|---|---|---|---|
| TRANS-control-rpc-goal | `control-rpc-goal.patch` | `test/rpc-goal.test.ts` | `history guard` | ctl-rpc-goal |
| TRANS-control-acp-held | `control-acp-held.patch` | `test/acp-agent.test.ts` | `startup-held sendMessage` | ctl-acp-held |
| TRANS-control-acp-user | `control-acp-user.patch` | `test/acp-agent.test.ts` | `user send` | ctl-acp-user |
| TRANS-control-acp-user.2 | `control-acp-user.patch` | `test/acp-agent.test.ts` | `local command\|unrelated\|autonomous unawaited` | review-ctl-acp-user (report line 91) |
| TRANS-control-acp-cleanup | `control-acp-cleanup.patch` | `test/acp-agent.test.ts` | `cancellation reports` | ctl-acp-cleanup |
| TRANS-control-acp-dispose | `control-acp-dispose.patch` | `test/acp-agent.test.ts` | `disposal` | ctl-acp-dispose |
| TRANS-control-acp-prompt-owner | `control-acp-prompt-owner.patch` | `test/acp-agent.test.ts` | `local command\|unrelated` | review-ctl-acp-owner (report line 91) |
| TRANS-control-guest-resync | `control-guest-resync.patch` | `test/collab/guest-lifecycle-mirror.test.ts` | `during resync` | ctl-guest-resync |
| TRANS-control-guest-entry | `control-guest-entry.patch` | `test/collab/guest-lifecycle-mirror.test.ts` | `incremental entry` | ctl-guest-entry |
| TRANS-control-host-abort | `control-host-abort.patch` | `test/collab/host-no-peer-gate.test.ts` | `history guard` | ctl-host-abort |
| TRANS-control-rpc-btw | `control-rpc-btw.patch` | `test/rpc-btw.test.ts` | `history guard` | ctl-rpc-btw |
| TRANS-control-dump | `control-dump.patch` | `test/acp-builtins.test.ts` | `history guard` | ctl-dump |

### Group K: UI, one patch per source file of afe02751db

Source: `/legion/scratch/tmp/ui-guard-report.md` and `/legion/scratch/tmp/ui-guard-evidence-lOTHSu/` (`control-preload.ts`, `control.stderr.log`). Each patch is `git diff afe02751db afe02751db~1 -- <file>`: that one file's change from afe02751db, reversed. All 12 apply at HEAD. After each patch is applied, its file has no call to `isHistoryGuardFailure` left without the import, and afe02751db adds no export that another file uses. Each pattern selects the new tests in that file that fail when this one change is removed, judged by reading the test and the reverted code. Most names come from the `(fail)` lines of `control.stderr.log`.

| Row | Patch | Source file (under `packages/coding-agent/src/`) | Test | Pattern |
|---|---|---|---|---|
| UI-agent | `P/UI-agent.patch` | `cleanse/agent.ts` | `test/cleanse.test.ts` | `from a failed local receipt` |
| UI-index | `P/UI-index.patch` | `cleanse/index.ts` | `test/cleanse.test.ts` | `from a late diagnostic send\|and a cloned receipt after abort` |
| UI-loop | `P/UI-loop.patch` | `cleanse/loop.ts` | `test/cleanse.test.ts` | `from the loop follow-up seam` |
| UI-bus | `P/UI-bus.patch` | `irc/bus.ts` | `test/irc-bus-parked-state.test.ts` | `locally on a failed delivery` |
| UI-btw-controller | `P/UI-btw-controller.patch` | `modes/controllers/btw-controller.ts` | `test/modes/controllers/btw-controller.test.ts` | `from a side turn after cancellation and dismissal\|after its prompt was reclaimed` |
| UI-cleanse-command-controller | `P/UI-cleanse-command-controller.patch` | `modes/controllers/cleanse-command-controller.ts` | `test/cleanse.test.ts` | `after the cleanse panel is disposed\|instead of a disposed cleanse panel` |
| UI-composer-prediction-controller | `P/UI-composer-prediction-controller.patch` | `modes/controllers/composer-prediction-controller.ts` | `test/composer-prediction-controller.test.ts` | `from a prediction even after cancellation` |
| UI-event-controller | `P/UI-event-controller.patch` | `modes/controllers/event-controller.ts` | `test/modes/controllers/event-controller-async-wait.test.ts` | `when aborting a background wait fails` |
| UI-input-controller | `P/UI-input-controller.patch` | `modes/controllers/input-controller.ts` | `test/input-controller-keybindings.test.ts` | `when the fire-and-forget retry action fails` |
| UI-input-controller.2 | `P/UI-input-controller.patch` | same | `test/input-controller-slash-history.test.ts` | `from an Enter-submitted retry without rejecting the editor callback` |
| UI-omfg-controller | `P/UI-omfg-controller.patch` | `modes/controllers/omfg-controller.ts` | `test/modes/controllers/omfg-controller.test.ts` | `after its panel is dismissed\|without changing a newer rule panel\|when the active rule request is aborted` |
| UI-interactive-mode | `P/UI-interactive-mode.patch` | `modes/interactive-mode.ts` | `test/interactive-mode-default-plan-mode.test.ts` | `from a failed plan-exit model rollback` |
| UI-setup | `P/UI-setup.patch` | `modes/setup.ts` | `test/setup-wizard.test.ts` | `when model setup is disposed during a save` |

How the cleanse tests split across the cleanse files. `test/cleanse.test.ts` covers four of the changed files, and each new test in it reaches only one of them:

- "from a failed local receipt" drives the real `createCleanseAgentRuntime` with `IrcBus.send` mocked, so it covers `agent.ts` and not `bus.ts`.
- "from a late diagnostic send" and "a cloned receipt after abort" mock the runtime and drive `runCleanse`, so they cover `index.ts`.
- "from the loop follow-up seam" calls `runCleanseLoop` directly, so it covers `loop.ts`.
- The two disposed-panel tests mock `runCleanse` and drive `CleanseCommandController`, so they cover `cleanse-command-controller.ts`.

### Group L: task

Sources: `/legion/scratch/tmp/task-guard-report.md` and `/legion/scratch/tmp/task-guard-controls.Ngzi8u/`. The evidence directory has logs but no control patch files. The patches below were written from the report's descriptions.

The report's three "Base" runs loaded unfixed code for every changed source file. Each is split into one patch per source file of 1ab3b0bcba, reversed (`git diff 1ab3b0bcba 1ab3b0bcba~1 -- <file>`). The exception is `executor.ts`; see the first note below the table.

| Row | Patch | What it removes | Test | Pattern | Report row |
|---|---|---|---|---|---|
| TASK-executor | `P/TASK-executor.patch` | every guard fix in `src/task/executor.ts` | `test/task/executor-yield-loop.test.ts` | `fence met outside its counted guard\|ended history guard` | Base: executor tests |
| TASK-executor.2 | same | same | `test/task/executor-deferred-cleanup.test.ts` | `fence met outside its counted guard\|ended history guard` | Base: executor tests |
| TASK-executor.3 | same | same | `test/task/executor-subagent-reminders.test.ts` | `from an extension's` | Base: extension, probe and security tests |
| TASK-executor.4 | same | same | `test/task/executor-soft-budget.test.ts` | `yielded wake turn that ended on` | Base: wake turn |
| TASK-subagent-session-options | `P/TASK-subagent-session-options.patch` | the task host's `reportSendError` notice | `test/task/executor-subagent-reminders.test.ts` | `from an extension's` | Base: extension, probe and security tests |
| TASK-completion-probe | `P/TASK-completion-probe.patch` | the probe catch's error notice | `test/task/completion-probe-cache-life.test.ts` | `from the probe's side request as an error notice` | Base: extension, probe and security tests |
| TASK-send-user-input-handler | `P/TASK-send-user-input-handler.patch` | the rethrow after a withdrawn admission | `test/extension-send-user-input.test.ts` | `answers a withdrawn input that met` | Base: extension, probe and security tests |
| TASK-coordinator | `P/TASK-coordinator.patch` | both security fixes | `test/security/coordinator.test.ts` | `after publication and keeps the published bundle\|from the scan session's disposal after the scan's own failure` | Base: extension, probe and security tests |
| TASK-T1-security-dispose | `P/TASK-T1-security-dispose.patch` | only the disposal fix: the dispose rejection maps back to `undefined` | `test/security/coordinator.test.ts` | `from the scan session's disposal after the scan's own failure` | T1 |
| TASK-T2-result-fold | `P/TASK-T2-result-fold.patch` | only the terminal-error fold in `finalizeRunResult` and the `terminalError === undefined &&` term of `wasAborted` | `test/task/executor-subagent-reminders.test.ts` | `from an extension's held startup sendMessage` | T2 |
| TASK-T2-result-fold.2 | same | same | `test/task/executor-deferred-cleanup.test.ts` | `from disposal inside the cleanup deadline` | T2 |
| TASK-T2-result-fold.3 | same | same | `test/task/executor-yield-loop.test.ts` | `after an aborting yield` | T2 |
| TASK-T3-race-observer | `P/TASK-T3-race-observer.patch` | only the `void promise.catch(…)` observer in `awaitAbortable` | `test/task/executor-yield-loop.test.ts` | `after a terminal yield has already aborted the turn\|after an aborting yield` | T3 |
| TASK-T5-release | `P/TASK-T5-release.patch` | only the two release catches, which go back to log-only warnings (shutdown and kill) | `test/task/executor-lifecycle-release.test.ts` | `when the lifecycle release fails` (the describe name, so it matches all 4 rows) | T5, from Main's message |

Notes:

- **TASK-executor is not a plain reverse of 1ab3b0bcba.** That reverse does not apply at 93a2e00639. 93a2e00639 rewrote the `finalizeSubagentLifecycle` doc line, changed `disposalGuardFailure = error` to `disposalGuardFailure ??= error`, and added release catches that use `disposalGuardFailure` and `isHistoryGuardFailure`. The reverse removes both of those names. So the patch is `git diff HEAD 1ab3b0bcba~1 -- packages/coding-agent/src/task/executor.ts`: `executor.ts` as it was before 1ab3b0bcba. The original base control loaded the same code (the control tree's `src` at afdeea0490; no commit changed `executor.ts` between afdeea0490 and 1ab3b0bcba). The patch therefore also puts 93a2e00639's release catches back to log-only. Without that, those catches would name a variable and an import the patch removes.
- **TASK-T5-release** reverses only the two release-catch hunks of 93a2e00639. The doc line and the `??=` in the fallback disposal stay. The result matches 1ab3b0bcba's code at those two catches line for line.
- **TASK-T2-result-fold**: the report lists 6 failures in 3 test files: held startup send, in-deadline disposal and aborting yield. That gives one row per file.
- **TASK-subagent-session-options**: the reminder tests check for an error notice. In these tests only the task host's `reportSendError` makes that notice (`runSubprocess` → `buildSubagentSession` → `initializeExtensions`), so removing that change alone fails them.

### Group M: abort

| Row | Patch | Test | Pattern | Source |
|---|---|---|---|---|
| ABORT1 | `/legion/scratch/tmp/control-esc-abort-detached.patch` | `test/input-controller-escape.test.ts` | `from the Esc abort` | assignment; the patch changes only `src/modes/controllers/input-controller.ts` |

## Controls not written as rows

- **Task T4** (only the guard term in `endsRun`). Its run in the report passed: `20 pass, exit=0`. The report says "No test proves it alone." A row needs a test that the patch makes fail, so T4 has no row.
- **The UI control as one run** (all 12 base files loaded through `control-preload.ts`) and **the task "Base" runs as one run.** The per-file rows above replace them, as the assignment asked.
- **`packages/tui/src/tools/irc.ts`**, the 13th source file of afe02751db. Its only change is the type field `readonly cause?: unknown`, which changes nothing at run time, so no test can fail on its reverse. It has no row.

## Caveats

- **CATCHC11** is the only row whose test is outside `packages/coding-agent` (c11 patches `packages/agent/src/agent.ts`, and its test is `packages/agent/test/agent.test.ts`). The row names the test as `./../agent/test/agent.test.ts`, which is relative to `packages/coding-agent` as the runner requires. The leading `./` is there so that bun reads it as a path rather than a name filter. `[INFERENCE]` bun runs a test file given by an explicit path outside the directory it starts in; no run here confirmed that. The two packages' `bunfig.toml` files have the same `preload`. If the runner reports `no-test` or `error` for CATCHC11, run the control by hand from `packages/agent`: `bun test test/agent.test.ts -t "a prompt and a continue waited"`.
- None of the new rows has run at 93a2e00639. The original controls ran on afdeea0490 with uncommitted changes (UI, transport, task) or on `oh-my-pi-catches` (CATCHC rows). The split UI and TASK rows, and T1, T2, T3 and T5, never ran in this form; their patterns rest on reading the code as described above. The runner's results decide.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next.tsv`
- New patches: `/legion/scratch/tmp/controls/patches-next/` (GUARD1, 12 `UI-*`, 5 split `TASK-*`, and `TASK-T1`, `T2`, `T3`, `T5`)
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 93a2e00639> /legion/scratch/tmp/controls/manifest-next.tsv <out dir> [row ...]`
