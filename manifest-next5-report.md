# manifest-next5.tsv: negative-control rows at dcc2cc4c

`/legion/scratch/tmp/controls/manifest-next5.tsv` has 416 rows. Every row applies at dcc2cc4cd1, comes back off cleanly and passes the symbol check. No test ran: this round allowed only `git apply` and the symbol check.

- **Head:** fix2 at **dcc2cc4cd16ae087dd6998c5ccb61fa9794c056f**: 1046b08acc, then 2d62bfe2eb (the r27 structural round) and dcc2cc4cd1 (merge of sami ecd0e6103b, MCP only).
- **Where:** each check ran in detached worktrees made from fix2 and removed at the end. Four helpers regenerated the old rows, each in its own worktree, also removed.
- **fix2:** this work changed nothing there; it only read it and added and removed its own worktrees. At the end, fix2's HEAD was still dcc2cc4cd1, but `git status` showed 7 modified files this work never touched: `src/async/job-manager.ts`, `src/extensibility/extensions/boundary.ts`, `src/extensibility/extensions/runner.ts`, `src/sdk.ts`, `src/session/session-manager.ts`, `src/task/executor.ts` and `test/print-json-history-failure.test.ts`. `[INFERENCE]` Another agent is working in fix2. Every check here ran against the committed tree at dcc2cc4cd1, not against those changes.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next4 (392 rows) | 346 |
| Regenerated, new patch in `patches-next5/` | 46 rows, from 43 patches. One of them, LDR26-wake-delivery-sink, also has a new pattern. |
| New | 24: LDR27, 23 controls (rpc-enqueue has two rows) |
| Dropped | 0 |
| Total | 416 |

**Test-side rows:** the 12 WSTART rows and FLAKE-mirror-settle are test-side by design, as in manifest-next4. Every other patch changes only `src/` files.

## Checks

Every row went through `python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next5.tsv 'WSTART-.*|FLAKE-mirror-settle'`. That runs, in order:
- `git apply --check`, `git apply`, `git apply -R --check` and `git apply -R`, then checks for a clean status;
- that the test file exists;
- that the patch changes only `src/` files, outside the test-side rows;
- the symbol check: imports of names the module does not export, removed imports still used, and calls to names defined nowhere.

Result at dcc2cc4cd1: `rows=416 dups=[] ok=416 bad=0`.

**First pass over manifest-next4's 392 rows at dcc2cc4cd1:** 346 passed and 46 failed. Of the 46:
- 45 no longer applied;
- 1, R25-print-notice, still applied but failed the symbol check: it drops the `isHistoryGuardFailure` import, which `print-mode.ts` now uses elsewhere.

**Test-name patterns.** 33 test files changed between 1046b08acc and dcc2cc4cd1. For each row on one of them, each part of its pattern was searched for in the test file at dcc2cc4cd1. One part no longer matched: LDR26-wake-delivery-sink's test was renamed (below). Every new row's pattern parts were checked the same way, and each matches at least one case.

| Row | Old pattern | New pattern | Why |
|---|---|---|---|
| LDR26-wake-delivery-sink | `of a wake turn whose result has no delivery sink to the process sink` | `whose published result is dead-lettered` | 2d62bfe2eb renamed the test (same case, id `WakeDeadLetter`) to "sends %s of a wake turn whose published result is dead-lettered to the process sink". The regenerated patch breaks its assertion at `executor-soft-budget.test.ts:1063`. LDR27-publish-delivered selects the same case, but breaks it earlier, at `:1062`. |

## Regenerated rows

Each new patch is at `patches-next5/<ROW>.patch`; the old patch is the row's path in manifest-next4.tsv. Each broken assertion comes from reading the test against the new source; no test was run.

**Boundary rows.** The per-site re-records are gone: 2d62bfe2eb wraps each extension callback once, at registration or receipt (`boundary.ts`). The rows that removed a re-record now remove that callback type's wrapping at its boundary site, as Main said. The census table in `late-deliv-r27/REPORT.md` gives each site. None of them repeats an r27 control. Each fails its own case: r27's handler-store-raw also puts the runner's re-record back, so routes-handler-record's case still passes under it.

| Row(s) | At dcc2cc4cd1 | Assertion it breaks |
|---|---|---|
| LDR26-routes-handler-record | **New form.** The re-record became the loader's `#bind` of `pi.on` handlers. The patch stores the raw handler (`loader.ts:299`). | `history-failure-routes.test.ts:104`, both kinds |
| LDR26-routes-presenter-record | **New form.** The two runner re-records became the loader's binding of the transcript presenter. The patch stores the raw presenter (`loader.ts:402`); the runner's `answer.catch(() => {})` stays. | `history-failure-routes.test.ts:212` (async), `:229` (throw) |
| LDR26-routes-timer-record | **New form.** The `ManagedTimers` re-record became the runner's binding in `ctx.setTimeout`/`setInterval`. The patch takes both back to their 1046b08acc form; the runner-less timers stay untouched, as before. | `history-failure-routes.test.ts:162` |
| LDR26-routes-tool-record | **New form.** The `RegisteredToolAdapter.execute` re-record became `bindExtensionMembers(tool, …)` at `registerTool`. The patch stores the raw definition (`loader.ts:305`), which also leaves the tool's other methods unwrapped, since one call wraps them all. | `history-failure-routes.test.ts:136` |
| LLEDGER-extension-command-swallows | **New form.** The record call left this catch for the loader's command-handler binding, which stays. The patch removes only `if (isHistoryGuardFailure(err)) throw err;` in `#tryExecuteExtensionCommand`. | `agent-session-extension-command-admission.test.ts:163`: `prompt` resolves |
| LDR26-routes-hindsight | Same change: the turn-count read's try/catch goes; r27's `"maintenance"` owner argument stays. | `history-failure-routes.test.ts:570` |

**The other regenerated rows:**

| Row(s) | At dcc2cc4cd1 | Assertion it breaks |
|---|---|---|
| WSTART-* (11; WSTART-focus-view carried) | fcfca0bc's budgets became 120 000 ms in 2d62bfe2eb. Each patch is still `control.patch` plus removing that file's budget: `git diff HEAD fcfca0bca2~1 -- <file>`. Only fcfca0bc and 2d62bfe2eb touched these files after fcfca0bc's parent, and 2d62bfe2eb's change there is budget-only. Test-side by design. | each file's worker-start tests time out at 5 s |
| LDELIV-extview-one-per-manager, LDELIV-extview-plugins-get-view, LDR26-routes-clone-view | Same changes; only the context moved. | `extension-view.test.ts:296`; `extension-view.test.ts:90`, `:395`; `history-failure-routes.test.ts:279` |
| LDR26-routes-core-only | The `get` trap's core-only check and the `has` trap go; the new `set` trap's core-only check stays (it changes nothing for this case). | `history-failure-routes.test.ts:274` |
| LDR26-routes-newsession-setup | **New form.** `#ownedSetup` now also binds `setup` at the boundary. The patch keeps the binding and hands every owner the manager. | `history-failure-routes.test.ts:361`, both kinds |
| LDR26-routes-set-trap | **New form.** The `set` trap now checks assignability and binds the callback. The patch keeps both and removes only the view mapping (`Reflect.apply(assigned, this, args)`). | `history-failure-routes.test.ts:255` |
| TRANS-control-host-abort | The orphan report's condition gained `!isHistoryFailureReported(err)`. The patch still removes the guard check, the delivery and the orphan report. | `host-no-peer-gate.test.ts:227` |
| TRANS-control-rpc-btw | **New form.** The record and notice deliveries are one async delivery through `#deliver`. The patch removes it and keeps `void this.#finish(running, patch)`. | `rpc-btw.test.ts:63` |
| LACP-9 | Context only (`#clientReachable`). The patch removes the delivery wrapper; the frame is still sent. | `acp-agent.test.ts:3698`, `:3069` |
| LLEDGER-ledger-rpc-forwarder-unmarked | **New form.** A guard notice goes through `#deliver` inside `deliverHistoryFailureAsync`. The patch writes every frame with a plain `#output`. | `history-failure-ledger.test.ts:144` |
| LLEDGER-rpc-sink-absent | The sink now takes `deliver`. The patch registers no sink. | `history-failure-ledger.test.ts:192` |
| LDELIV-acp-closed-session | **New form.** The condition moved into `#clientReachable`, which the command host also uses. The patch inlines it at `#deliverErrorReport` without `!record.closedByClient`, so the command host keeps its check. | `acp-agent.test.ts:3385`, `:3388` |
| LDELIV-collab-host-closed-socket, R25-host-abort | **New form.** A writer that awaits `#sendDelivered` and answers true whatever the socket answered. The orphan report goes too in R25-host-abort, and stays as the else branch in LDELIV. | `host-guest-abort-delivery.test.ts:180`; `host-no-peer-gate.test.ts:303` |
| R25-print-notice | The same condition drop; the `isHistoryGuardFailure` import now stays, because the JSON branch uses it. | `print-history-failure.test.ts:101` |
| LDR26-routes-rpc-earlier-sink | **New form.** The sink chain handles an immediate `false` and a promise that settles `false`. The patch replaces both with `sink(work, error);`. | `history-failure-routes.test.ts:455` |
| LDR26-print-json-chain-rejects | **New form.** `SerialStdout` gained a try/catch around `process.stdout.write`. The patch restores the rejecting chain, the catch included. **Still fails on Bun's unhandled `EPIPE` rejection, not on an assertion**, as at r26. | not an assertion: its `expect()` calls at `:98`, `:100` pass |
| LDR26-print-json-write-answer | Context only. The write callback answers `true` whatever the error. | `print-json-history-failure.test.ts:98` |
| TASK-executor (.2 .3 .4) | Still `git diff HEAD 136fa8e5e5~1 -- …/executor.ts`, so it now also removes 2d62bfe2eb's executor work (`awaitDelivery`, the wake callback's outer settle, `resultDropped`). The base file imports only names the tree exports, and exports every name `src/` imports from it. `structured-subagent.ts` passes `resultDropped`, which the base `ExecutorOptions` lacks: a type error only. | `executor-yield-loop.test.ts:307`; `executor-deferred-cleanup.test.ts:161`; `executor-subagent-reminders.test.ts:198`; `executor-soft-budget.test.ts:881` |
| LEXEC-11 | Context only (inside a new try). | `executor-soft-budget.test.ts:882` |
| LDELIV-wake-turn-no-route | **New form.** The one settle is now three: immediate, deferred job delivery, and an outer `finally` that settles false. The patch makes only the immediate, no-route settle `true`. | `executor-soft-budget.test.ts:935` |
| LDR26-executor-cancelled-detached | **New form.** The first run's settle gained a `resultDropped` term, which stays; the patch removes only the cancelled-detached term. | `executor-late-guard-failure.test.ts:468` |
| LDR26-wake-delivery-sink | **New form.** The answer is now `manager.awaitDelivery(…)`. The patch forces it to `true`. Its pattern changed (above). | `executor-soft-budget.test.ts:1063` |
| VIS1b | `#requiresVisibleCompaction` now takes `owner`. The patch answers `false` for a fence, as before; the manual compaction's `"caller"` call is untouched. | `compaction-speculation.test.ts:482`, `:514` |
| LLEDGER-ledger-withhistory-unmarked | **New form.** The answer moved into the shared `#withHistoryFor(read, owner)`, which serves `withHistory` and `withMaintenanceHistory`, as `withHistory` alone did at 1046b08acc. The patch drops it there and keeps the load and `#retryGuarded`. | `history-failure-ledger.test.ts:108` |
| LDR26-spec-claim-check-throws | **New form.** The claim is a loop with the check inside the try. The patch limits the `pass.fail` catch to `loadHistory`, so a throw from the check leaves the pass unfailed. | `compaction-speculation.test.ts:716` |

Some patches leave names unused, as before: the history imports in `host.ts`, `rpc-btw.ts` and `rpc-session-events.ts`, and `setOrphanedHistoryFailureSink` in `rpc-mode.ts`. Bun runs anyway; a type check that flags unused names would complain.

## Controls that cannot be expressed at dcc2cc4cd1

None. All 46 failing rows were regenerated, and every new control has a row. LDR26-print-json-chain-rejects and LDR27-serialstdout-nocatch are kept although they fail on an error Bun reports, not on an assertion.

## New rows: LDR27 (`/legion/scratch/tmp/late-deliv-r27/controls/`)

23 controls, 24 rows: rpc-enqueue has one row per test file, as its manifest ran it. 21 come from LateDelivery and 2 from Main (registered-raw, registered-raw-unserved).

**Sources:**
- **Test files and patterns:** LateDelivery's `controls/manifest.tsv`, taking the latest entry of each control after its re-runs in manifest2–4.
- **Failing assertions:** REPORT.md's Controls table, `assertions.txt` and the logs.
- **Main's two controls:** the tests Main named.

**Patches:** 22 patches apply exactly at dcc2cc4cd1 and are used where they are. handler-store-raw applied only at a 1-line offset, so it was written again unchanged as `patches-next5/LDR27-handler-store-raw.patch`.

**LDR27-serialstdout-nocatch fails on the thrown `EBADF` that Bun reports, not on an assertion.** REPORT.md says so ("fails, but on the thrown `EBADF` Bun reports from the rejected chain, not on an assertion"), as for LDR26-print-json-chain-rejects. It is kept and marked.

| Row | Test | Pattern | Failing assertion (REPORT.md) |
|---|---|---|---|
| LDR27-rpc-enqueue | `test/rpc-output.test.ts` | `delivered only once its write callback\|spooled frame the spool loses` | `toBe("pending")` received `true`; spooled frame `toBe(false)` received `true` |
| LDR27-rpc-enqueue.2 | `test/session/history-failure-routes.test.ts` | `write callback fails later\|spooled frame is lost` | `isHistoryFailureReported(error)` `toBe(false)` received `true` |
| LDR27-serialstdout-nocatch | `test/print-json-history-failure.test.ts` | `write threw` | Bun's thrown `EBADF`, not an assertion |
| LDR27-tui-host-nothing | `test/acp-builtins.test.ts` | `stopped TUI's host` | `isHistoryFailureReported(failure)` `toBe(false)` received `true` |
| LDR27-acp-output-reachable | `test/acp-agent.test.ts` | `sent after session/close` | `toEqual([])` on frames sent after close |
| LDR27-view-inherited-target | `test/session/extension-view.test.ts` | `Object.prototype defines\|inherited member` | `expect(leaked).toEqual([])`; `__defineGetter__` did not throw |
| LDR27-handler-store-raw | `test/session/history-failure-routes.test.ts` | `after its timeout ended\|only wrapped functions` | sink `toEqual([…])` received `[]`; store check received `["handler agent_start"]` |
| LDR27-factory-raw-component | same | `escape from render` | sink received `[]` |
| LDR27-custom-factory-raw | same | `after its dialog closed` | sink received `[]` |
| LDR27-assigned-callback-unbound | same | `callback assigned through the view lets escape` | sink received `[]` |
| LDR27-guard-raw | same | `ended guard's failure a plugin catches` | `sink.reports` `toEqual([])` received the revoked failure |
| LDR27-hook-runner-nobind | same | `hook's handler lets escape` | `isExtensionBound(…)` `toBe(true)` received `false` |
| LDR27-wake-job-enqueue | `test/task/executor-soft-budget.test.ts` | `owner has no delivery sink\|sink is gone at delivery` | `reports` `toEqual([…])` received `[]` |
| LDR27-publish-delivered | same | `published result is dead-lettered` | `awaitDelivery` not called |
| LDR27-wake-no-finally | same | `finish throws before it settles` | `reports` received `[]` |
| LDR27-result-dropped-ignored | `test/task/executor-late-guard-failure.test.ts` | `discarded speculative run` | `sunk` `toEqual([failure])` received `[]` |
| LDR27-compact-recheck-maintenance | `test/compaction-speculation.test.ts` | `manual compaction's check after its abort` | `reportedAtClose` `toBe(1)` received `0` |
| LDR27-maintenance-history-caller | `test/session/history-fence-answers.test.ts` | `automatic maintenance read` | `sink.reports` `toEqual([])` received the fence |
| LDR27-armed-base | `test/compaction-speculation.test.ts` | `reads again where the claim\|history loaded` | another fallback reason; `reported: 0` |
| LDR27-collab-no-reported-check | `test/collab/host-guest-abort-delivery.test.ts` | `turn end reported it before` | `reports` received two |
| LDR27-dialog-snapshot | `test/rpc-extension-ui.test.ts` | `dialog session_start awaits` | received `"askDialog:undefined"` |
| LDR27-overlay-assign | `test/session/history-failure-routes.test.ts` | `host UI whose members are read-only` | `runner.extensionUI(host)` threw |
| LDR27-registered-raw | `test/session/extension-registered-reducer.test.ts` | `record a guard failure they let escape` | `toEqual` received `[]` (REPORT.md census row) |
| LDR27-registered-raw-unserved | `test/session/reducer-review-regressions.test.ts` | `a reducer collision` | `readSessionReducer` throws `no usable resume record` (REPORT.md census row) |

## Caveats

- No row has run at dcc2cc4cd1. The regenerated rows rest on reading the code and each test's assertions.
- The LDR26 and LDR27 logs record the test file and failing cases. LDR27's manifest also records the `-t` pattern it used, which the rows take as given.
- CATCHC11's test is still `./../agent/test/agent.test.ts`, outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next5.tsv`
- Patches: `/legion/scratch/tmp/controls/patches-next5/` (44 files: 43 for regenerated rows, 11 of them WSTART, and LDR27-handler-store-raw; the other LDR27 rows use the source patches in place)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at dcc2cc4cd1> /legion/scratch/tmp/controls/manifest-next5.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
