Successor of #6849, opened again as the implement App so the review App can approve it (same branch).

Dispatch: LINUX-2309 (dispatch://LINUX-2309)

Decisions this follows:
- The one rule for every model fallback, from Sami's answer: dispatch://LINUX-2296/comment/7ff463a6-225f-4e14-9e4b-3f213e7eff98 and dispatch://LINUX-1863/comment/52e41250-07ea-467b-84e0-73756d2e370f
- One router in Oh My Pi chooses the serving route of every run, and the Legion plugin makes no switch: dispatch://LINUX-2309/comment/5efa4128-2ed8-463e-b73a-ed1879ac6f80 and R4 of dispatch://LINUX-2309/spec#b-r-ladder
- The plugin's own path for a host without the router is deleted: dispatch://LINUX-2309/comment/1c83628b-2580-4c12-be8a-b0eec4d644d3

## The pin

`.omp-pin` names `github:cybermonklabs/oh-my-pi@18.18.6-sami.20261204-164134`, the release that carries LINUX-2309's member of Oh My Pi. The member is branch `legion/LINUX-2309-v6` at `e015127a78092747ffe2c6ad520d856ead2f224e`. Every file it changes was approved at that SHA by GPT-6.1 Sol and Kimi K3.1 Pro (dispatch://LINUX-2309/comment/7a30e55b-2a81-4062-859a-e195ba4d2b3f).

The release commit is `344abdffaab9a3b0785701af38be6b0bc9f4fb6b` ("release: sami"). Its parents are `sami`'s earlier tip `0a63f7b903`, which carries every member of `v18.18.6-sami.20261204-094212`, and the member `e015127a`. Its tree is the member's.

`ARG OMP_SHA256` of `packages/daemon/docker/worker.Dockerfile` and the Oh My Pi row of `.github/ci-tools.yaml` both give `ccba0b8cd590158e1a2dd44de7450e19ff3e740384b0a44215d6250ac5a28bfa`. That is the digest GitHub gives the linux-x64 asset, and also the sha256 of the downloaded archive. The archive's attestation names sami-build run 47378461605 on `release-candidate`.

The router's build has no `retry.fallbackRevertPolicy`, so deployments set none. `docs/kubernetes.md` says so, and its `fallback.yml` example has no such line.

A daemon `.changes` fragment lists the releases since the previous pin `18.18.6-sami.20261203-095017`. The SQL session store's files are unchanged since that pin, so a deployment needs no owner run.

## What the plugin does on the router's host

The router chooses the route each run of a session serves on, and keeps every cooldown:
- When a model fails a turn, the turn goes on in the same session on the next model of the chain that is not cooling.
- The failed model cools for a fixed time.
- The first run after that cooldown ends serves on the session's own model again.
- No prompt, message or input ends a cooldown.

The router gives extensions `ctx.models.recordFailure(model, { reason, untilMs? })`. That call cools the model's route (`provider/id@upstream`) and makes no switch.

On that host, pi-legion (`packages/pi-legion/src/model-fallback.ts`) does one thing. At a settled turn that a content filter ended, it calls `ctx.models.recordFailure(route, { reason })` once:
- **A settled turn** is an `agent_end` that Oh My Pi does not go on from.
- **The reason** is the provider's error text, or `content filter (<category>)` when the reply carries no text.
- **The route** is the one that produced the refused reply, whole, with its `@upstream`. The host's `assistant_message` event finalizes each reply while the run that produced it still runs, and the agent loop awaits its handlers; a run keeps one route from its start to its end. In that handler the plugin keeps `ctx.models.current()`, the host's model of that run's route, for a reply a content filter ended. At the run's `agent_end` it records the failure against the route it kept for that reply (keyed by the reply's provider, model and timestamp).

At `agent_end` the plugin does not read `ctx.models.current()`, and it does not rebuild the route from the reply's provider and id. The host emits `agent_end` to extensions without awaiting them, so by then the next run may serve on another route; an `@upstream` selection is a model whose id names no upstream, so a lookup by provider and id finds the route without its pin. A refused reply whose route the host never showed records nothing and logs one warning.

The refusal this covers is the one Oh My Pi leaves where it is: a content filter that ends a reply after the model sent text, which Oh My Pi cannot send again. A refusal Oh My Pi reads itself goes on in a new run, so its end is not settled, and the plugin records nothing for it.

The plugin does nothing else:
- no `pi.setModel`, no walk of the chain, no reading of `retry_fallback_applied`;
- no deadline, clock, timer or `untilMs`;
- no record in the transcript, and nothing read back at a relaunch;
- no return to a model.

Deleted with the switch:
- the chain walk and `hostWalked` in `model-fallback.ts`;
- `pi-shared/src/fallback-chain.ts` and its test, which only the walk used;
- the types only the walk read: `HostModelRegistry`, `SessionContext.modelRegistry`, `ModelChangeEntry`, `PiApi.setModel`, `getThinkingLevel` and `setThinkingLevel`;
- `ctx.models.recordFallback` and `ctx.models.cooldownUntil` from `pi-types.ts`.

Other parts:
- **`pi-shared/src/provider-refusal.ts`:** OpenAI's `cyber_policy` refusal reads as a content filter with the category `cyber_policy`. That covers the refusal's own text, the error of a call Oh My Pi's hold held, and the host's two reasons for walking its chain for it.
- **The cyber-policy ladder** (`pi-legion/src/cyber-policy-ladder.ts`) is deleted, with its tests, its wiring in `extensions/legion.ts` and its `LEGION_CYBER_POLICY_*` settings.
- **The plugin's own cooldown** is deleted: its module and test in pi-shared, its transcript record, its timer, its test clock, its return, its two `LEGION_REFUSAL_COOLDOWN_*` settings, `scripts/e2e/refusal-fallback-omp.sh` and `pi-legion/scripts/refusal-fallback-pane.ts`.
- **Daemon:** `supervise/providererror.go` `classifyProviderError` fails no claim for `cyber_policy`, whatever the status.
  - The task goes again to the same session on the provider-error ladder (30 s, doubling to 10 minutes), behind a sentence that names the refusal.
  - An unprompted turn's report with that code fails nothing.
  - The daemon no longer passes `LEGION_REFUSAL_COOLDOWN_MS` or `LEGION_REFUSAL_COOLDOWN_MAX_MS` to the roles it launches.
  - A claim an earlier daemon failed under `cyber_policy` keeps its hold here; cybermonklabs/legion#6964 releases it.
- **pi-envoy:** a person's Dispatch Send or Aside no longer carries `origin: "outside"`.
- **The stall watch** (`pi-shared/src/stall-watchdog.ts`): Oh My Pi's `tool_execution_start` carries a call's arguments under `args`, not `input`. A start whose `tool_call` the watch never saw threw an `extension_error` and left the call unwatched. `ToolExecutionStartEvent` now describes `args`, and a call opened from a start takes its arguments from there; `tool_call` still gives them under `input`. This code is unchanged from `main`: c-replay's run 4 at `caa2282a` showed the error, and GPT-6.1 Sol traced it.
- **The phase reminder's sender** (`pi-shared/src/phase-reminder.ts` `ompReminderSender`, used by `extensions/legion.ts`): at the pin, `pi.sendMessage` resolves only once the turn it starts ends (`extensibility/extensions/types.ts:2270-2289`, `extensions/loader.ts:408-415`). The plugin's sender handed that promise to the runner, which awaits the sender before it tells the architect, so a stalled worker's architect was told only after the reminder's own turn had reset the count, that is never. The sender now sends and returns nothing; the runner's `await` stays for a host whose promise means delivery (the Claude bridge). `PiApi.sendMessage` is typed `void | Promise<void>`, as the host returns it.
- **Comments that cite Oh My Pi at the pin:**
  - In pi-legion, pi-shared, pi-envoy (`card-wake.ts`, its test, `card-delivery-omp.test.ts`) and the daemon (`ompsessions/scan.go`, `testbin/natives.go`), each cites Oh My Pi again at `164134`, or names the symbol where the code moved.
  - LINUX-2425's comment lines in pi-legion and pi-shared are kept wherever this branch still has the code they describe.
- **Docs:** `docs/kubernetes.md` ("Starting fresh when a session is lost or wedged", and the `role_config_files` example) and the troubleshooting page.
- **Changelog fragments:** for pi-legion (the fallback, and the stall watch's fix), the daemon and pi-envoy.

### Lines this pull request changes in two shared files

At this head, against `main` at `f2ece8b7`, which this head merges:
- `packages/pi-envoy/extensions/envoy.ts`: lines 2232-2235 (`runTypedInput`'s `sendUserInput` options) and line 3132 (the aside's `sendUserMessage` options), where `main` sends `origin: "outside"` and this head sends no `origin`; lines 1713, 1728, 1774, 2162, 5161 and 6619, each a `void` before a `pi.sendMessage` the code never awaited, since `sendMessage` is now typed as returning a promise.
- `docs/kubernetes.md`: lines 1750-1774, the section "Starting fresh when a session is lost or wedged"; line 13128 and the example line removed at line 13134 (`role_config_files`); line 14168, the pinned build's lease wait.

## A host without the router

The plugin keeps no path of its own for a build without the router, such as an older release that an operator's `omp_invocation` names for a tmux daemon or for `legion controller start`. On such a build, a refusal after text is recorded nowhere. The plugin logs `legion: a content filter refused this turn and this host records no failure` and does nothing else, and that build's own fallback is all the session has. `docs/kubernetes.md` says this.

### The real-binary rows

The five rows of `packages/pi-legion/extensions/legion-model-fallback-omp.test.ts` run the plugin in a real Oh My Pi of the pin. Their skip for the release before the router (`PRE_ROUTER_PIN`) is deleted, since the pin has moved. The rows:
1. "a refusal before any output is Oh My Pi's own: it serves the turn again on the chain's next model, and the plugin records nothing"
2. "a refusal of the fallback route after Oh My Pi's own walk is recorded with Oh My Pi, and the next assignment goes to the one route that is not cooling". The router cools the strong model's classifier refusal for a fixed 5 minutes, and the middle model from the plugin's record, so the second assignment requests only `weak-model`.
3. "a refusal after streamed text, which the host leaves where it is, is recorded with Oh My Pi, and the next turn goes to the chain's next model"
4. "a refusal after streamed text that ends a turn waiting on a background job is recorded before the job's result starts its run, which goes to the chain's next model"
5. "a refusal after streamed text on an @upstream route is recorded against that whole route, and the next assignment goes to the chain's next model". The session runs on `openrouter/strong-model@cerebras`, an OpenRouter model of the OpenAI API that `--model` selects with its pin; the stand-in ends its first reply with `finish_reason: content_filter` after text. The cooldown entry names `openrouter/strong-model@cerebras`, and the second assignment goes to `weak-model`.

Each row reads which requests went to which model, the router's `model-cooldown` transcript entries whose cause is an extension's, and the `model_change` entries (the session's requested model, which never moves).
- At this head's tree, with the pinned `bin/omp` (Job `linux-2309-legion-test-kghsq`): 5 pass, 0 fail.
- At `caa2282a` with this head's row 5 and test helpers (Job `linux-2309-legion-test-7h5kk`): rows 1 to 4 pass and row 5 fails. Its second assignment requests `strong-model` again, since the plugin there cooled `openrouter/strong-model` and the refusing `@cerebras` route stayed open.

Two shared test helpers change for row 5 (`packages/pi-shared/test/omp-harness.ts`): a `StandinProvider` can speak the OpenAI Chat Completions API (`api: "openai-completions"`, served under `/openai`), and `LegionPaneOptions.args` puts words on omp's command line in a pane's first life. A configured model role cannot select the pin: within `enabledModels` Oh My Pi resolves it to the model of its provider and id (`main.ts:1812-1830` at the pin), and on the Anthropic API a model carries no `@upstream` routing.

## Test files

The test files of packages/pi-shared, packages/pi-legion and packages/pi-envoy that this pull request adds or changes:
- `packages/pi-shared/src/provider-refusal.test.ts`
- `packages/pi-shared/src/stall-watchdog.test.ts` (the `args` of an execution start)
- `packages/pi-shared/src/phase-reminder.test.ts` (a sender whose promise lasts the whole turn)
- `packages/pi-shared/test/omp-harness.ts` (test helper: an OpenAI-API stand-in provider and a pane's command-line words)
- `packages/pi-legion/src/model-fallback.test.ts`
- `packages/pi-legion/extensions/legion.test.ts`
- `packages/pi-legion/src/stall-abort.test.ts`, `stall-evidence.test.ts`, `stall-exits.test.ts` (execution starts carry `args`)
- `packages/pi-legion/src/turn-outcome.test.ts` (comments only)
- `packages/pi-legion/extensions/legion-model-fallback-omp.test.ts` (needs a real Oh My Pi binary: `pi-legion / pi-legion` runs it, see "CI checks")
- `packages/pi-envoy/extensions/envoy.test.ts`: the tests of its describe "a person's direct message" (114 tests; the pull request changes no other test of the file)
- `packages/pi-envoy/src/card-wake.test.ts` (comments only)
- `packages/pi-envoy/extensions/card-delivery-omp.test.ts` (one comment; a real-binary file)

Deleted test files: `packages/pi-shared/src/fallback-chain.test.ts`, `packages/pi-shared/src/fallback-cooldown.test.ts`, `packages/pi-legion/src/cyber-policy-ladder.test.ts`, `packages/pi-legion/extensions/legion-cyber-policy-ladder-omp.test.ts`.

The Go test functions this pull request adds or changes in `packages/daemon/internal/supervise`, `internal/api` and `internal/store/...` were found by comparing each changed test file's functions (body and doc comment) at `main` `29e7d6fb` and at the head. It changes none in `internal/store`.
- `supervise`: `TestAPluginTurnRefusedForCyberPolicyFailsNothingAndTheQueuedTaskGoes`, `TestALateCyberPolicyReportLeavesTheLadderOfTheRacingPromptAsItIs`, `TestOnlyADecidedRetryLaunchesTheAgentOfAHeldClaimAgain`, `TestTheOperatorsRetryStartsAHeldControllerInANewSession`, `TestARefusedAdmissionLeavesTheSessionARetryInANewSessionWouldLeaveBehind`, `TestOneClassificationNamesAProviderErrorAndDecidesItsFailure`, `TestACyberPolicyRefusalIsSentAgainOnTheLadderWhateverItsStatus`
- `api`: `TestAnUnpromptedTurnsCyberPolicyCodeFailsNothingWhateverItsStatus`

It also changes tests in `packages/daemon/internal/daemon` (`left_session_claims_test.go`, `specs_test.go`, `identity_test.go`), which need Docker and tmux and run in `daemon-go / daemon-go (leg 1)` to `(leg 3)`. It also changes `scripts/e2e/lib/run-verdict.test.ts` (a comment).

Rows changed, and why:
- **`model-fallback.test.ts`:** every row asserts what the plugin records with `ctx.models.recordFailure` (or the one warning), and that it calls nothing else on `ctx.models`. Each refused reply is finalized while the route of its run serves (`replyFinalized`), and names the route that produced it.
  - The rows of the walk are deleted with the walk.
  - The rows of how an end is read are kept, each asserting a record instead of a switch.
  - From GPT-6.1 Sol's review at `3482048d` (dispatch://LINUX-2309/comment/ed6e9bbe-c658-44f8-81b9-ac2552bb1dc4): an earlier `agent_end` handler holds this one, MIDDLE's run ends refused after STRONG's cooldown, and the next run installs STRONG before the handler runs. The row asserts one failure for MIDDLE and none for STRONG. It failed at `3482048d` (Job `linux-2309-legion-test-rp2km`).
  - From Sol's review at `caa2282a` (dispatch://LINUX-2309/comment/3905b34d-00b5-4fe0-80fe-7972e8144ff5): a refusal of an `@upstream` route is recorded against the host's own model of that route, and refused replies are told apart by provider, model and time; a refused reply whose route the host never showed records nothing, with one warning. These rows fail at `caa2282a` (Job `linux-2309-legion-test-j26jd`, 0 pass, 24 fail, since every row now finalizes its reply first).
- **`legion.test.ts` "the model fallback":** each row fires the host's `assistant_message` of a refused reply, then its `agent_end`, and asserts one `recordFailure` of that route and no `pi.setModel`.
- **`legion-model-fallback-omp.test.ts`:** the five rows assert the router's behaviour, as above.
- **`stall-watchdog.test.ts`:** new row "a bash start whose tool_call the watch never saw opens a watched call from its args, with its deadline". It fails at `main` `29e7d6fb` (Job `linux-2309-legion-test-xxxkg`).
- **`phase-reminder.test.ts`:** new row "Oh My Pi's sender returns nothing, so the notice at the threshold does not wait for the turn its reminder starts", whose `sendMessage` returns a promise pending for the whole turn. At `c77f4e04` it fails, since that tree has no `ompReminderSender` and its sender handed the promise on (Job `linux-2309-legion-test-22x2s`).
- **`legion-phase-stall-omp.test.ts`** (unchanged): its two rows "a run of unanswered reminders tells the issue's architect over Envoy …" and "the control of a fresh session …" failed on `164134`'s binary at `c77f4e04` (Job `linux-2309-legion-test-8h9dg`, 20 pass, 2 fail; `main` with its own pin `jdp4b`, 22 pass). At this head's tree all 22 pass (Job `linux-2309-legion-test-kghsq`).

## CI checks

Two lane labels are on this pull request (CONTRIBUTING.md: a label runs one slow suite, for a need the body names):
- **`lane:daemon_go_tests`** runs `daemon-go / daemon-go (leg 1)`, `(leg 2)` and `(leg 3)`.
  - They run the daemon tests that need Docker and tmux, among them `packages/daemon/internal/daemon`. This pull request changes that package's tests `left_session_claims_test.go`, `specs_test.go` and `identity_test.go`, and no other check runs them.
  - Verification checks: `c-daemon-go-1` to `c-daemon-go-3`.
- **`lane:pi_legion`** runs `pi-legion / pi-legion`, which runs the `*-omp.test.ts` rows on the pinned Oh My Pi binary, so `legion-model-fallback-omp.test.ts` is its proof (Verification check `c-legion-omp-ci`).

## How it was tested

The control is `main` `f2ece8b7`, which this head merges, with this head's test files. They are checked out from the head inside the Job, and no control branch is pushed. Each run is a Kubernetes Job of `builds-linux` (`run-legion-tests.sh <sha> <label> <command>`); none ran in a pod of an agent.

`c-legion-tests` runs the files and Go functions listed above and the typecheck, at the head and at the control:

| Job | Commit | pi-shared bun | pi-legion bun | pi-envoy bun ("a person's direct message"; card-wake) | tsc (pi-shared, pi-legion, pi-envoy) | Go `-run` (named functions) |
| --- | --- | --- | --- | --- | --- | --- |
| `9b8zg` | head `245769fce5` | 96 pass | 336 pass | 116 pass¹; 79 pass | 0, 0, 0 | supervise 7 of 7 pass; api 1 of 1 pass |
| `pqjbx` | control, `main` `f2ece8b7` | 48 pass, 6 fail | 306 pass, 30 fail | 102 pass, 14 fail; 79 pass | 2, 2, 0 | supervise 4 of 7 fail; api 1 of 1 fails |

¹ Bun's summary also prints 2 skips, for two tests of other describes that the name filter does not select (both skipped by `describe.skipIf`). None of the 116 named tests skips.

At the head, `go build ./...` and `go test -run '^$' ./...` in `packages/daemon` exit 0. These compile every test package. biome checks the whole of `packages/pi-legion`, `packages/pi-shared` and `packages/pi-envoy` with no error (7 warnings, none in a file this pull request changes) (Job `kghsq`).

At this head, `packages/pi-legion/src` keeps no cooldown deadline and sets no session's model: no file of it calls `setModel` or `setThinkingLevel`, and none holds a cooldown's end. Its one call into Oh My Pi on a failure is `models.recordFailure(route, { reason })` in `model-fallback.ts`, which `extensions/legion.ts` reaches at `agent_end`, with the route its `assistant_message` handler kept for the refused reply.

## Merge with `main`

`main` is merged into this branch twice, with no rebase. Merge commit `5caab86207` (`main` `29e7d6fb`) had one conflict, in `packages/pi-shared/src/pi-types.ts`: main changed the comments of `HostModelRegistry` and of the extension API's `setModel`, `getThinkingLevel` and `setThinkingLevel`. This branch removes those members, which no code reads, and the removal stands.

Merge commit `245769fce5` (`main` `f2ece8b7`, after GitHub's merge queue removed this pull request with `merge_conflict`) had conflicts in `packages/pi-envoy/extensions/envoy.ts` and `envoy.test.ts`, against #6929 and #6988. The copy of a shell command report keeps `main`'s `try`/`catch` and its `messageId`, with this branch's `void` before `pi.sendMessage`. `runTypedInput` keeps `main`'s `send` wrapper without its `origin: "outside"`: a person's Send ends no cooldown, which ends at its deadline alone. The test keeps `main`'s structure with this branch's expectation, and `main`'s new row "sends a shell Send as ordinary text on a host without sendUserInput" expects the options the merged code sends (`{}`, no `origin`). No `origin: "outside"` is left in either file. The remerge diff is dispatch://LINUX-2309/artifact/remerge-diff-245769fc-diff.

## Shared files

Open pull requests #6662 (INFRA-7028) and #6455 (INFRA-6536) also change `model-fallback.ts`, `provider-refusal.ts`, `extensions/legion.ts` and the cyber-policy ladder files deleted here. Whichever merges second merges `main` forward and keeps both sides.

## Check results

- Check c-legion-tests (before_merge): pass at 245769fce5cb63891715d752810fd142a3205a6d, recorded with no role of the issue. Head 245769fce5 (job 9b8zg, every step exit 0): - pi-shared 96 pass, 0 fail…
- Check c-member-tests (before_merge): pass at 245769fce5cb63891715d752810fd142a3205a6d, recorded with no role of the issue. Member head e015127a, release commit 344abdff: - Rows (job 6dqkc): 191 pass, 0…
- Check c-gate (before_merge): pass at 245769fce5cb63891715d752810fd142a3205a6d, recorded with no role of the issue. Part 3: every one of the 14 sessions has a cause, each fact marked read (entry…
- Check c-replay (before_merge): pass at 245769fce5cb63891715d752810fd142a3205a6d, recorded with no role of the issue. Each archive passed sha256sum -c against ccba0b8c...28bfa in its Job (Run 1's…
