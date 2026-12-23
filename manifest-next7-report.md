# manifest-next7.tsv: negative-control rows at 32f95578

`/legion/scratch/tmp/controls/manifest-next7.tsv` has 574 rows: manifest-next6's 569 and five r45 controls. Every row applies at 32f9557888, comes back off cleanly and passes the symbol check. No test ran: only `git apply` and the symbol check.

- **Head:** fix2 branch `legion/INFRA-7923-r28-wip` at **32f955788aacc70ced6ba0ca9ba13eeeafabd7f9** (r45; one commit on dcc2cc4cd1 that squashes r28 to r45). Over 5a6d5a8a95 it changes four source files: `extensibility/extensions/boundary.ts` (one presence-watcher binder per bus and recorder), `task/executor.ts` (the wake job's delivery receipt is observed where it is made, `markHandled`), `task/index.ts` (the task tool's taken answer is made and observed before `attach`) and `task/spawn-run.ts` (the run's taken answer is observed at once).
- **Where:** one detached worktree made from fix2 at 32f95578, removed at the end. fix2's working tree was not touched.
- **Checker:** `check-manifest.py` as manifest-next6 left it (its exports cache is cleared for each row; see `manifest-next6-report.md`).
- manifest-next6 and its report describe every earlier row; this report gives only what changed.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next6 (569 rows) | 559 |
| Regenerated, new patch in `patches-next7/` | 10 rows, from 7 patches. r44-note4-watch-wrapper keeps its patch and has a new pattern. |
| New (r45) | 5 |
| Dropped | 0 |
| Total | 574 |

Test-side rows are as in manifest-next6: the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait and r30-40-cold-record-same-inputs-plugins.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next7.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins'`

Result at 32f9557888: `rows=574 dups=[] ok=574 bad=0`.

**First pass at 32f95578:** 564 passed and 10 no longer applied: TASK-executor ×4, LDR26-wake-delivery-sink, LDR27-wake-job-enqueue, LDR27-publish-delivered, r28-c02a-event-listener-detached-catch, r28-c08-await-agent-id, r29-c4-no-taken-answer. All 10 were regenerated.

**Test-name patterns.** Each part of each row's pattern was searched for in the row's test file at 32f95578. One carried row stopped matching:

| Row | Old pattern | New pattern | Why |
|---|---|---|---|
| r44-note4-watch-wrapper | `once per function an extension hands the bus` | `watches a channel's listeners once per function through` | r45 replaced the test "watches a channel's listeners once per function an extension hands the bus" with a `test.each`, "watches a channel's listeners once per function through %s, unsubscribing %s first" (one extension's bus, and two extensions' buses on one runtime). Under the control (`bindExtensionFunction` per watch) each watch gets its own wrapper, so the single-bus case fails as the old test did. |

Every other miss is on a name a `test.each` or template fills in, as in manifest-next6.

## Regenerated rows

| Row(s) | At 32f95578 | Test it breaks |
|---|---|---|
| TASK-executor (.2 .3 .4) | Still `git diff 32f95578 136fa8e5e5~1 -- …/executor.ts`. The base file imports only names the tree exports, and exports every name `src/` and the four tests import from it (checked at 32f95578). | as before |
| LDR26-wake-delivery-sink | The focused-user result's answer is `markHandled(manager.awaitDelivery(…))`; the patch forces the inner answer: `awaitDelivery(…).then(() => true)`. | as before |
| LDR27-wake-job-enqueue | Both wake-job sites (`if (!jobCancel.signal.aborted) jobDelivery = markHandled(…)`, now two lines each) become `outcomeDelivered = !jobCancel.signal.aborted;`. | as before |
| LDR27-publish-delivered | The focused-user path publishes and sets `outcomeDelivered = true`, with no `markHandled(awaitDelivery(…))`. | as before |
| r28-c02a-event-listener-detached-catch | Context only: `extensionEventBus` now looks up its watcher binder per bus and recorder. | as before |
| r28-c08-await-agent-id | Both sites await `awaitDelivery(id)` (was `wakeJob.jobId`) inside the new `markHandled`. | as before |
| r29-c4-no-taken-answer | The taken answer is now a `const resultTaken = markHandled(…)` made before `attach`; the patch removes it, its comment and `resultTaken` from the attach options. `markHandled` stays imported, unused. | as before |

## New rows: r45 (`/legion/scratch/tmp/r28-tests/controls/`)

Each patch applies as saved. Test files and patterns come from each log's first line; the failing case and line from its `(fail)` and stack lines.

| Row | Test | Pattern | Fails (log) |
|---|---|---|---|
| r45-shared-bus-watcher | `test/session/history-failure-routes.test.ts` | `watches a channel\|different runtimes apart` | the two-extensions-on-one-runtime cases of "watches a channel's listeners once per function through %s, unsubscribing %s first", at `:2376` |
| r45-task-taken-chain | `test/task/speculative-launch.test.ts` | `adopting a speculative run throws\|subagent setup throws before the executor` | "leaves no rejection unhandled when adopting a speculative run throws and the worker's link then closes", at `:683` |
| r45-task-setup-throws | same | `subagent setup throws before the executor` | "leaves no rejection unhandled when the subagent setup throws before the executor and the worker's link then closes", at `:695` |
| r45-spawn-run-taken | `test/task/spawn-run.test.ts` | `ends before it reads its owner's answer` | "leaves no rejection unhandled when it ends before it reads its owner's answer, which then rejects", at `:57` |
| r45-wake-receipt-relay | `test/task/executor-soft-budget.test.ts` | `delivery receipt rejects while it relays` | both kinds of "leaves no rejection unhandled when a %s wake turn's delivery receipt rejects while it relays its output", at `:1158` |

r45-task-setup-throws and r45-spawn-run-taken make the same change (`spawn-run.ts`, the constructor's `markHandled`) and break different tests.

## Caveats

- No row has run at 32f95578. The regenerated rows rest on reading the code and the test.
- manifest-next6's caveats hold: r30-40-cold-record-same-inputs-plugins needs the Legion plugin tree named (`OMP_TEST_RESUME_EXTENSIONS`), which `run-controls.sh` does not set; CATCHC11's test is outside `packages/coding-agent`.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next7.tsv`
- Patches: `/legion/scratch/tmp/controls/patches-next7/` (7 files); every other row keeps its manifest-next6 path (`patches-next6/`, `patches-next5/` and older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 32f95578> /legion/scratch/tmp/controls/manifest-next7.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
