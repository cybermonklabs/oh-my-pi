# manifest-next4.tsv: negative-control rows at 1046b08acc

`/legion/scratch/tmp/controls/manifest-next4.tsv` has 392 rows. Every row applies at 1046b08acc, comes back off cleanly and passes the symbol check. No test ran: this round allowed only `git apply` and the symbol check.

- **Head:** fix2 at **1046b08accd0295d156f0b56e642478b83195389**: ccc2bbd1, then a9442ee9d1 (the view receiver and collab `sendDelivered`), cd39111ab6 (the r26 delivery pass), fcfca0bca2 (worker-start test budgets), f788d95ce0 (six tests and print mode's write chain) and 1046b08acc (test only: the abandoned-mirror routing test waits for the later agent's close).
- **Two passes.** The rows were built and first checked at f788d95ce0, where all 391 passed. Main then moved the head to 1046b08acc and added FLAKE-mirror-settle, and the whole pass ran again there. 1046b08acc changes only `test/thread/executor-routing.test.ts` and `test/fixtures/subagent-session-fault-hook.ts`, and renames no test. The 31 other rows on `executor-routing.test.ts` keep their patterns.
- **Where:** each check ran in detached worktrees made from fix2 and removed at the end. Five helpers regenerated parts of the old rows, each in its own worktree, also removed.
- **fix2** is unchanged and clean.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next3 (346 rows) | 302 |
| Regenerated, new patch in `patches-next4/` | 44 rows, from 41 patches. One of them, LDELIV-collab-host-closed-socket, also has a new pattern. |
| New | 46: LDR26 32, LDELIV-view-receiver 1, WSTART 12, FLAKE-mirror-settle 1 |
| Dropped | 0 |
| Total | 392 |

**Test-side rows:** the 12 WSTART rows and FLAKE-mirror-settle are test-side by design; each one edits a test file (see their sections). Every other patch changes only `src/` files.

## Checks

Every row went through `python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next4.tsv 'WSTART-.*|FLAKE-mirror-settle'`. That runs, in order:
- `git apply --check`, `git apply`, `git apply -R --check` and `git apply -R`, then checks for a clean status;
- that the test file exists;
- that the patch changes only `src/` files, except for the test-side rows that regex names;
- the symbol check: imports of names the module does not export, removed imports still used, and calls to names defined nowhere.

Result at 1046b08acc: `rows=392 dups=[] ok=392 bad=0`. At f788d95ce0, before FLAKE-mirror-settle: `rows=391 dups=[] ok=391 bad=0`.

This round's check script fixes two flaws in last round's. The call check now compares each file's added lines only with that file, not with the patch's other files. Typed arrays, `SharedArrayBuffer`, `Atomics`, `WebAssembly` and `Intl` now count as globals. Both flaws gave false positives only. The script still reports both of last round's `markHistoryFailureReported` patches as bad.

**Test-name patterns.** 24 test files changed between ccc2bbd1 and f788d95ce0. For each row on one of them, each part of its pattern was searched for in the test file at f788d95ce0. One part no longer matched: LDELIV-collab-host-closed-socket's test was renamed (below). Every new row's pattern parts were checked the same way, and each matches at least one case.

| Row | Old pattern | New pattern | Why |
|---|---|---|---|
| LDELIV-collab-host-closed-socket | `whose error frame the socket did not take to the process sink` | `whose guest left before the abort settled to the process sink` | f788d95ce0 renamed the test ("sends a %s whose guest left before the abort settled to the process sink", `test/collab/host-guest-abort-delivery.test.ts:167`). The regenerated patch breaks its assertion at `:174`. |

## Regenerated rows

Each new patch is at `patches-next4/<ROW>.patch`; the old patch is the row's path in manifest-next3.tsv. The broken assertion for each row was found by reading the test against the new source; no test was run.

What changed:
- **`showError`:** cd39111ab6 made `showError` answer whether a screen showed the error, so most UI and collab writers changed from `showError(…); return true;` to `return showError(…) !== false;`.
- **Collab:** the collab host's abort catch became async, and delivers through `#sendDelivered` (a9442ee9d1).
- **Results and fences:** a result's guard failure now settles through `awaitHistoryFailureDelivery`. Fence answers settle per pass: caller answers versus maintenance answers, and `DeferredFences`.

Where a control already removed the whole block, it removes the same block in its new text.

| Row(s) | At f788d95ce0 | Assertion it breaks |
|---|---|---|
| UI-btw-controller | Restores `if (reclaimed) return;` and the plain `status !== "running"` return; line 905's later delivery stays. | `btw-controller.test.ts:254`, `:1470`: `showError` never called |
| UI-cleanse-command-controller | `printError` always logs to the panel, inside the later delivery, as last round. The stale-run branch to the owner goes, and the catch goes back to `if (this.#active !== run) return;`. | `cleanse.test.ts:486`, `:514` |
| UI-composer-prediction-controller | The catch goes back to cancelled / timeout / error plus the debug log. | `composer-prediction-controller.test.ts:312` |
| UI-event-controller | The guard delivery in `stopAwaitingAsyncWork`'s catch goes; `#handleNotice`'s delivery stays. | `event-controller-async-wait.test.ts:128` |
| UI-omfg-controller | The stale or aborted owner report goes; the later `markError` delivery stays. | `omfg-controller.test.ts:164`, `:184`, `:211` |
| UI-interactive-mode | The plan-exit rollback delivery goes. | `interactive-mode-default-plan-mode.test.ts:472` |
| UI-setup | `selectModel` goes back to a bare `await ctx.session.setModel(…)`. | `setup-wizard.test.ts:257` |
| LLEDGER-extension-command-swallows | **New form.** The guard branch now records the failure (`recordExtensionHistoryFailure`) and then rethrows it. The patch removes only the rethrow and keeps the record, which is a separate protection. | `agent-session-extension-command-admission.test.ts:163`: `prompt` resolves |
| LLEDGER-retry-shows-every-error | `#showHistoryFailure` shows every error and rethrows nothing, as before. | `input-controller-keybindings.test.ts:449` |
| LDELIV-tan-abort-delivered | The clone's abort report callback is `() => {}` again. | `tan-command-controller.test.ts:563` |
| LDELIV-extview-async-release | **New form.** The promise line is now `result.then(own, release)` for non-core members. The patch makes it `result.then(own)`, dropping only the release; the receiver mapping stays for LDELIV-view-receiver. | `extension-view.test.ts:107` |
| LDELIV-extview-builtins-get-manager | **New form.** The built-in check moved into `#readsManagerItself` (`runner.ts:2035`). The patch removes the `builtIn` check and keeps the `bundled` one, so built-ins get the view. | `extension-view.test.ts:333` |
| LDELIV-extview-constructor, -every-member, -one-per-manager | Same changes; only the context moved. | `extension-view.test.ts:247`, `:221`, `:235` |
| LDELIV-extview-plugins-get-view | **New form.** `#sessionManagerFor` now delegates to `#readsManagerItself`. The patch makes it return the manager for every owner. | `extension-view.test.ts:90`, `:334` |
| LDELIV-ledger-pending-answer | **New form.** The pending branch now splits caller answers from maintenance answers. The patch removes only the caller branch's `if (!final) return;`. | `history-fence-answers.test.ts:111` |
| LDELIV-ledger-close-reports-in-flight | **New form.** The final flush drops a running caller answer unreported, as the maintenance branch does. | `history-fence-answers.test.ts:152` |
| LDELIV-ledger-close-drops-held | Same change: on the final flush a held fence falls through and is reported. | `compaction-speculation.test.ts:584`, `:682` |
| LDELIV-ledger-failed-answer | Same change: `answeredFences.add` moves into the `finally`, so a failed load counts as answered. | `history-fence-answers.test.ts:135` |
| LDELIV-maintenance-deferral-held | **New form.** `DeferredFences.defer` now holds one fence and a newer one answers the older. The patch makes `defer` a no-op. | `compaction-speculation.test.ts:552`, `:648` |
| VIS1b | Same change: `#requiresVisibleCompaction` answers `false` for a fence. The call now passes `"maintenance"`; the manual compaction's `"caller"` read is untouched. | `compaction-speculation.test.ts:482`, `:514` |
| LOOP1 | **New form.** `withHistoryAsync` wraps `#withHistoryAsync(read, older)`. The patch adds `older !== undefined \|\|` to the throw, so the second attempt throws without another load. | `resume-record-compaction-reads.test.ts:1672` |
| LLEDGER-ledger-withhistory-unmarked | The rerun is now `#retryGuarded`. The patch drops the `answerHistoryFenceAsync` wrapper and keeps the load and the rerun. | `history-failure-ledger.test.ts:108` |
| TASK-executor (.2 .3 .4), TASK-coordinator | Still `git diff HEAD 136fa8e5e5~1 -- <file>`, so they now also remove cd39111ab6's work in those files: `awaitHistoryFailureDelivery` use, `hasDeliverySink`, the settles, and `#storeFailure`'s output write. The base files import only names the tree exports, and every importer's names exist in them. | `executor-yield-loop.test.ts:307`, `executor-deferred-cleanup.test.ts:161`, `executor-subagent-reminders.test.ts:198`, `executor-soft-budget.test.ts:880`; `coordinator.test.ts:276`, `:336` |
| LEXEC-05 | Same change: `reportGuardFailure`'s sink fallback goes. | `executor-late-guard-failure.test.ts:251`, `:357` |
| LEXEC-06 | **New form.** cd39111ab6 added an `!isHistoryFailureReported` term that alone stops the second route. The patch removes both dedupe lines and that term in `reportGuardFailure` (`failWithGuardFailure` keeps it). | `executor-late-guard-failure.test.ts:357`: the sink gets the failure twice |
| LEXEC-07 | **New form.** The delivery that marked a result's failure moved into `awaitHistoryFailureDelivery` (`session-history-error.ts`), whose only caller is the executor. The patch stops a delivered result from marking its failure; an undelivered one still goes to the sink. | `executor-late-guard-failure.test.ts:439`, `:501`, `:526`, `:558` |
| LDELIV-coordinator-output-dir | **New form.** The output write is now an early return plus a logged try/catch. The patch removes that block. | `coordinator.test.ts:284` |
| TRANS-control-guest-resync, -guest-entry | Remove the same delivery blocks; the writers now answer `showError(…) !== false`. | `guest-lifecycle-mirror.test.ts:240`, `:273` |
| TRANS-control-host-abort | **New form.** The catch is async and delivers through `#sendDelivered`. The patch removes the guard check, the delivery and the orphan report. | `host-no-peer-gate.test.ts:227` |
| TRANS-control-rpc-btw | `#finish` and the notice writer now answer whether `#output` sent. The patch keeps a plain `this.#finish(running, patch)`. | `rpc-btw.test.ts:59` |
| TRANS-control-dump | The output is now an async delivery. The patch removes `dumpFailure`, empties the guard branch and calls `runtime.output` unwrapped. | `acp-builtins.test.ts:775`, `:791` |
| LLEDGER-ledger-rpc-forwarder-unmarked | **New form.** The forwarder delivers in one line. The patch writes the frame without the wrapper. | `history-failure-ledger.test.ts:138` |
| LLEDGER-rpc-sink-absent | Same change: no RPC sink is registered. | `history-failure-ledger.test.ts:183` |
| LDELIV-collab-host-closed-socket | **New form.** "Marked without delivery": while guest traffic is allowed, the failure is delivered by a writer that awaits `#sendDelivered` and then answers true whatever the socket answered. Its pattern changed (above). | `host-guest-abort-delivery.test.ts:174`, `:190` |
| LDELIV-dump-marks-after-output | The failure counts as delivered before `runtime.output` runs. | `acp-builtins.test.ts:801` |
| R25-host-abort | **New form.** A writer that answers true after `#sendDelivered`, and no orphan report. | `host-no-peer-gate.test.ts:303` |
| R25-print-notice | The import is now a multi-line block. The patch drops the guard condition from the text-mode error-notice branch, as before. | `print-history-failure.test.ts:101` |

## Controls that cannot be expressed at f788d95ce0

None among the old rows: all 44 failing rows were regenerated. No control in the new sources had to be left out. LDR26-print-json-chain-rejects is kept although it fails on an unhandled rejection; see below.

## New rows

### LDR26: `/legion/scratch/tmp/late-deliv-r26/controls/` (22) and `tests/controls/` (10)

All 32 patches apply exactly at f788d95ce0 and are used where they are. Each pattern is a substring of the failing case names that the control's log shows, and each was found in the test file at f788d95ce0. The two collab controls edit `src/collab/relay-client.ts`, the relay's `sendDelivered` path, so no separate relay rows were needed.

**LDR26-print-json-chain-rejects fails on an unhandled rejection, not an assertion.** Its log shows bun failing both cases on `error: EPIPE: the reader closed stdout`, while all 8 of their `expect()` calls pass. `tests/README.md` says the same: "the test fails on bun's unhandled `EPIPE` rejection (its 8 assertions pass), not on an assertion". It is kept as Main asked.

| Row | Patch (source dir) | Test | Pattern |
|---|---|---|---|
| LDR26-collab-admission-counts-as-written | `controls/collab-admission-counts-as-written.patch` | `test/collab/host-guest-abort-delivery.test.ts` | `whose admitted error frame was dropped before its write to the process sink` |
| LDR26-collab-refusal-counts-as-written | `controls/collab-refusal-counts-as-written.patch` | same | `whose guest left before the abort settled to the process sink\|whose admitted error frame was dropped before its write to the process sink` |
| LDR26-executor-cancelled-detached | `controls/executor-cancelled-detached.patch` | `test/task/executor-late-guard-failure.test.ts` | `a cancelled detached run's result carries to the sink once` |
| LDR26-fence-answers-caller-close | `controls/fence-answers-caller-close.patch` | `test/session/history-fence-answers.test.ts` | `whose load is still running when the manager closes to the sink` |
| LDR26-fence-answers-switch | `controls/fence-answers-switch.patch` | same | `reports only the newer fence where a withHistory` |
| LDR26-routes-clone-view | `controls/routes-clone-view.patch` | `test/session/history-failure-routes.test.ts` | `hides the ledger's members and answers a clone as the clone's view` |
| LDR26-routes-core-only | `controls/routes-core-only.patch` | same | same |
| LDR26-routes-delivery-pending | `controls/routes-delivery-pending.patch` | same | `is reported by neither the close nor the settle that delivers it` |
| LDR26-routes-handler-record | `controls/routes-handler-record.patch` | same | `is recorded again from an event handler and reported at the turn's end` |
| LDR26-routes-hindsight | `controls/routes-hindsight.patch` | same | `resolves and leaves the fence to the ledger when the count read fails` |
| LDR26-routes-newsession-setup | `controls/routes-newsession-setup.patch` | same | `is what a plugin's newSession setup receives` |
| LDR26-routes-presenter-record | `controls/routes-presenter-record.patch` | same | `is recorded again from an async transcript presenter's rejection\|is recorded again from a transcript presenter's throw` |
| LDR26-routes-rpc-earlier-sink | `controls/routes-rpc-earlier-sink.patch` | same | `hands a failure its failed writer refuses to the earlier sink` |
| LDR26-routes-rpc-write-fails | `controls/routes-rpc-write-fails.patch` | same | `delivers no notice whose write fails, and the sink takes the failure` |
| LDR26-routes-set-trap | `controls/routes-set-trap.patch` | same | `answers itself to a function assigned through it, called on it or by core on the manager` |
| LDR26-routes-timer-record | `controls/routes-timer-record.patch` | same | `is recorded again from a managed timer and reported at the turn's end` |
| LDR26-routes-tool-record | `controls/routes-tool-record.patch` | same | `is recorded again from a tool and reported at the turn's end` |
| LDR26-routes-unreached-result | `controls/routes-unreached-result.patch` | same | `is reported once when the result reaches no one` |
| LDR26-spec-claim-check-throws | `controls/spec-claim-check-throws.patch` | `test/compaction-speculation.test.ts` | `reports the grace-ready check's fence where the claim's read loads and its check then throws` |
| LDR26-spec-close-during-read | `controls/spec-close-during-read.patch` | same | `drops the pass's fence unreported where the session closes during the read` |
| LDR26-spec-failed-load-before-close | `controls/spec-failed-load-before-close.patch` | same | `reports the pass's fence where its load failed before the close` |
| LDR26-spec-visible-check-throws | `controls/spec-visible-check-throws.patch` | same | `reports the fence where the read loads and the check then throws` |
| LDR26-coordinator-write-caught | `tests/controls/coordinator-write-caught.patch` | `test/security/coordinator.test.ts` | `when marking the published output failed cannot be written` |
| LDR26-dump-headless-output | `tests/controls/dump-headless-output.patch` | `test/acp-builtins.test.ts` | `a host with no output receives stays for the session's ledger, which sends it to the sink` |
| LDR26-dump-writer-answer | `tests/controls/dump-writer-answer.patch` | same | same |
| LDR26-fail-skips-reported | `tests/controls/fail-skips-reported.patch` | `test/task/executor-late-guard-failure.test.ts` | `again from a prompt the cancellation abandoned once a route delivered it` |
| LDR26-print-json-chain-rejects | `tests/controls/print-json-chain-rejects.patch` | `test/print-json-history-failure.test.ts` | `whose line failed to write to the sink` (unhandled rejection, see above) |
| LDR26-print-json-write-answer | `tests/controls/print-json-write-answer.patch` | same | same |
| LDR26-report-skips-reported | `tests/controls/report-skips-reported.patch` | `test/task/executor-late-guard-failure.test.ts` | `again from disposing a late session once a route delivered it` |
| LDR26-tui-notice-route | `tests/controls/tui-notice-route.patch` | `test/tui-stopped-history-failure.test.ts` | `notice to the session's ledger, which sends it to the sink` |
| LDR26-tui-showerror-after-stop | `tests/controls/tui-showerror-after-stop.patch` | same | `answers true while the TUI runs and false once it stopped` |
| LDR26-wake-delivery-sink | `tests/controls/wake-delivery-sink.patch` | `test/task/executor-soft-budget.test.ts` | `of a wake turn whose result has no delivery sink to the process sink` |

### LDELIV-view-receiver: rebuilt at f788d95c

a9442ee9d1 added the protection that this 29th late-deliv control removes, so the control can now be expressed. In `SessionManager.extensionView()`, a member's result and a property's value that are the manager itself pass through `own(…)`, which answers the view. The patch (`patches-next4/LDELIV-view-receiver.patch`) removes that mapping in the same two places as the original control:
- the property read's `if (value instanceof SessionManager) return own(value);`;
- the wrapper's `result.then(own…)` and `return own(result)`, which go back to `return !core && result instanceof Promise ? result.then(undefined, release) : result;`.

The set trap's `own` stays, because LDR26-routes-set-trap covers it. The test is `test/session/extension-view.test.ts:255`, "answers the view, never the manager itself, from a member that returns its receiver". Its first assertion is `expect(view.valueOf()).toBe(view)`. Under the control, `valueOf` runs on the manager and answers the manager, so that assertion fails. Pattern: the test name.

### WSTART: worker-start budgets (`/legion/scratch/tmp/flake-worker/`)

**Every WSTART row is test-side by design.** The protection is the budget in the test file itself. Each `WSTART-<file>` patch combines two changes:
- flake-worker's `control.patch`: a 5.5 s `Atomics.wait` off the main thread at the top of `src/thread/rpc.ts`, which every thread worker's module graph loads;
- the reverse of fcfca0bca2's budget change in that one test file (`git diff fcfca0bca2 fcfca0bca2~1 -- <file>`): the `setDefaultTimeout` or the per-test timeout goes, so the file falls back to bun's 5 s default.

Each worker start then takes more than 5 s, and the file's worker-start tests time out. The failure is a test or hook timeout (`this test timed out after 5000ms`), not an `expect()`. The timeout is the protected behaviour. flake-worker's REPORT.md (table "C: control, no fix") shows every one of the 12 files failing under the control without the budget.

Each pattern selects that file's worker-start tests, taken from REPORT.md's class table and the test file. Where a `beforeEach` starts the worker, the pattern is the describe name, which bun's `-t` matches (LLEDGER-rpc-sink-absent's describe-name pattern selected exactly its two cases in Main's c97a run).

| Row | Test file | Pattern | Worker-start cases (REPORT.md) |
|---|---|---|---|
| WSTART-subagent-worker | `test/thread/subagent-worker.test.ts` | the 11 worker-start test names joined with `\|` (see the manifest) | 11 tests (control without fix: 3/11) |
| WSTART-focus-view | `test/thread/focus-view.test.ts` | `worker-homed` (the three describes) | all 9 |
| WSTART-subagent-spawn-signal | `test/thread/subagent-spawn-signal.test.ts` | `starts a worker in the background once the coming spawns reach a worker bracket` | 1 |
| WSTART-integrations | `test/thread/integrations.test.ts` | `integrations thread service` | `beforeEach`, 9 |
| WSTART-mcp-scoped-tools | `test/thread/mcp-scoped-tools.test.ts` | its 2 test names | `beforeEach`, 2 |
| WSTART-mcp-tools-version | `test/thread/mcp-tools-version.test.ts` | `a worker's MCP tool list follows main's tool set` | `beforeEach`, 1 |
| WSTART-auth-service | `test/thread/auth-service.test.ts` | `auth thread service` | `beforeEach`, 10 |
| WSTART-key-retry-sessions-without-permits-identity | `test/key-retry-sessions-without-permits-identity.test.ts` | `a subagent thread's key retry over a host SessionsApi` | 2 |
| WSTART-lsp-mode | `test/thread/lsp-mode.test.ts` | `starts the worker in main's shared-LSP mode\|follows main from off when no session holds the mode` | 2 |
| WSTART-model-registry-mirror | `test/thread/model-registry-mirror.test.ts` | `worker model registry mirror` | `beforeEach`, 10 |
| WSTART-settings-mirror | `test/thread/settings-mirror.test.ts` | `settings worker mirror` | all 4 |
| WSTART-runtime-service | `test/thread/runtime-service.test.ts` | `drops a mirrored source once the worker's job no longer offers it` | 1 (line 444 at a9442ee9) |

### FLAKE-mirror-settle: the executor-routing settle (`/legion/scratch/tmp/flake-mirror/`)

**Test-side by design:** the protection is the test's settle wait. The row's columns are test `test/thread/executor-routing.test.ts`, pattern `lets go of an abandoned mirror`, and `pg`, because the test needs `OMP_TEST_SQL_POSTGRES_URL`.

`flake-mirror/control.patch` is `fix.patch` without the settle wait, written against a9442ee9d1. At 1046b08acc the fix is already in (`git apply -R --check fix.patch` passes, and 1046b08acc's diff equals `fix.patch`), so `control.patch` itself no longer applies. The row's patch (`patches-next4/FLAKE-mirror-settle.patch`) takes the head to the control's state: `fix.patch` reversed, then `control.patch`, then `git diff`. The result removes only the settle wait from the test:
- `laterMirror`;
- the `laterClosed` wait;
- the `closed` field in `parkedBeforeExit` and in its expectation;
- the comment that explains them.

The slow-write fault the fix added stays, so the later agent's close still blocks on its first write. Without the wait, the worker is stopped while that close is still running, and the later agent's park records "Subagent worker w1 exited before the session wrote a change it owed its transcript". So `expect(…).toEqual({ … parkedBeforeExit: { status: "parked", parkError: undefined } })` fails on `parkError`. That is the failure in `control-pod.log` and `control-unfixed-pod-1.log` (0 pass, 1 fail). REPORT.md's run table (§5) records the control at 10 runs, 0 passed and 10 failed.

## Caveats

- No row has run at 1046b08acc. The regenerated rows, the rebuilt view-receiver row and the rebuilt FLAKE-mirror-settle patch rest on reading the code and each test's assertions; FLAKE-mirror-settle's failure mode is also the one in flake-mirror's control logs.
- The LDR26 logs record the test file and the failing cases, but not the `-t` filter used. The patterns are rebuilt from the failing case names.
- CATCHC11's test is still `./../agent/test/agent.test.ts`, outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next4.tsv`
- Patches: `/legion/scratch/tmp/controls/patches-next4/` (55 files: 41 for regenerated rows, LDELIV-view-receiver, the 12 WSTART patches and FLAKE-mirror-settle; the LDR26 rows use the source patches in place)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 1046b08acc> /legion/scratch/tmp/controls/manifest-next4.tsv <out dir> [row ...]` (FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN` set, which the runner passes as `OMP_TEST_SQL_POSTGRES_URL` for a `pg` row)
