Dispatch: LINUX-2309 (dispatch://LINUX-2309)

Decisions this follows:
- The one rule for every model fallback, from Sami's answer: dispatch://LINUX-2296/comment/7ff463a6-225f-4e14-9e4b-3f213e7eff98 and dispatch://LINUX-1863/comment/52e41250-07ea-467b-84e0-73756d2e370f
- One router in Oh My Pi chooses the serving route of every run, and the Legion plugin makes no switch: dispatch://LINUX-2309/comment/5efa4128-2ed8-463e-b73a-ed1879ac6f80 and R4 of dispatch://LINUX-2309/spec#b-r-ladder
- The plugin's own path for a host without the router is deleted: dispatch://LINUX-2309/comment/1c83628b-2580-4c12-be8a-b0eec4d644d3

## What the plugin does on the router's host

The router is LINUX-2309's member of Oh My Pi (cybermonklabs/oh-my-pi, branch `legion/LINUX-2309-v6`, head `a2045e0f`). It chooses the route each run of a session serves on and keeps every cooldown. When a model fails a turn, the turn goes on in the same session on the next model of the chain that is not cooling, the failed model cools for a fixed time, and the first run after that cooldown ends serves on the session's own model again. No prompt, message or input ends a cooldown. It gives extensions `ctx.models.recordFailure(model, { reason, untilMs? })`: that call cools the model's route (`provider/id@upstream`) until `untilMs`, else for the backoff the reason reads as (five minutes for a text that names no rate limit), keeps a longer cooldown the route already has, writes the cooldown into the transcript, shares it with subagents, and makes no switch.

On that host, pi-legion (`packages/pi-legion/src/model-fallback.ts`) does one thing. At a settled turn (an `agent_end` Oh My Pi does not go on from) that a content filter ended, it calls `ctx.models.recordFailure(ctx.models.current(), { reason })` once, with the provider's error text as the reason (or `content filter (<category>)` when the reply carries no text). That is the refusal Oh My Pi leaves where it is: a content filter that ends a reply after the model sent text, which Oh My Pi cannot send again. A refusal Oh My Pi reads itself goes on in a new run, so its end is not settled and the plugin records nothing for it. The router then chooses the route of the session's next run.

The plugin does nothing else:
- no `pi.setModel`, no walk of the chain, no reading of `retry_fallback_applied`;
- no deadline, clock, timer or `untilMs`;
- no record in the transcript, and nothing read back at a relaunch;
- no return to a model.

Deleted with the switch: the chain walk and `hostWalked` in `model-fallback.ts`; `pi-shared/src/fallback-chain.ts` and its test, which only the walk used; the types only the walk read (`HostModelRegistry`, `SessionContext.modelRegistry`, `ModelChangeEntry`, `PiApi.setModel`, `getThinkingLevel`, `setThinkingLevel`, `AgentEndMessage.provider` and `.model`); `ctx.models.recordFallback` and `ctx.models.cooldownUntil` from `pi-types.ts`.

Other parts, unchanged since the last head:
- `pi-shared/src/provider-refusal.ts`: OpenAI's `cyber_policy` refusal reads as a content filter with the category `cyber_policy`: the refusal's own text, the error of a call Oh My Pi's hold held, and the host's two reasons for walking its chain for it. Before, it read as a plain provider error.
- The cyber-policy ladder (`pi-legion/src/cyber-policy-ladder.ts`) is deleted with its tests, its wiring in `extensions/legion.ts` and its `LEGION_CYBER_POLICY_*` settings. The plugin's own cooldown is deleted: its module and test in pi-shared, its transcript record, its timer, its test clock, its return, its two `LEGION_REFUSAL_COOLDOWN_*` settings, `scripts/e2e/refusal-fallback-omp.sh` and `pi-legion/scripts/refusal-fallback-pane.ts`.
- **Daemon:** `supervise/providererror.go` `classifyProviderError` fails no claim for `cyber_policy`, whatever the status. The task goes again to the same session on the provider-error ladder (30 s, doubling to 10 minutes), behind a sentence that names the refusal. An unprompted turn's report with that code fails nothing. The daemon no longer passes `LEGION_REFUSAL_COOLDOWN_MS` or `LEGION_REFUSAL_COOLDOWN_MAX_MS` to the roles it launches. A claim an earlier daemon failed under `cyber_policy` keeps its hold here; cybermonklabs/legion#6878 releases it.
- **pi-envoy:** a person's Dispatch Send or Aside no longer carries `origin: "outside"`, so it ends no cooldown.
- Docs: `docs/kubernetes.md` ("Starting fresh when a session is lost or wedged") and the troubleshooting page. Changelog fragments for pi-legion, the daemon and pi-envoy.

### Lines this pull request changes in two shared files

At this head, against `main` at the merge base `ab9c434a`:
- `packages/pi-envoy/extensions/envoy.ts`: lines 2060-2062 (`runTypedInput`'s `sendUserInput` options) and line 2542 (the aside's `sendUserMessage` options); `main`'s lines 2060-2062 and 2542-2543.
- `docs/kubernetes.md`: lines 1743-1761, the section "Starting fresh when a session is lost or wedged"; `main`'s lines 1743-1767.

## A host without the router

`.omp-pin` does not name a release of the router yet. It moves in this pull request, with `ARG OMP_SHA256` of `packages/daemon/docker/worker.Dockerfile` and the Oh My Pi row of `.github/ci-tools.yaml`, once another model family approves the member and a `sami` release carries it. At that move the deployments' `retry.fallbackRevertPolicy: never` must go: the router's build has no such setting.

The plugin keeps no path of its own for a build without the router. On such a build (the pin as it stands, or an older release that an operator's `omp_invocation` names for a tmux daemon or for `legion controller start`), a refusal after text is recorded nowhere: the plugin logs `legion: a content filter refused this turn and this host records no failure` and does nothing else, and that build's own fallback is all the session has. `docs/kubernetes.md` says this.

### The real-binary rows and the pin

The four rows of `packages/pi-legion/extensions/legion-model-fallback-omp.test.ts` run the plugin in a real Oh My Pi and need the router's build. They skip while `.omp-pin` names `github:cybermonklabs/oh-my-pi@18.18.6-sami.20261201-121057`, the release before the router (`PRE_ROUTER_PIN` in the file), and run on every other pin, so they cannot skip once the pin has moved. The commit that moves the pin deletes that constant and its skip. The rows:
1. "a refusal before any output is Oh My Pi's own: it serves the turn again on the chain's next model, and the plugin records nothing"
2. "a refusal of the fallback route after Oh My Pi's own walk is recorded with Oh My Pi, and the router passes over that route at its next walk"
3. "a refusal after streamed text, which the host leaves where it is, is recorded with Oh My Pi, and the next turn goes to the chain's next model"
4. "a refusal after streamed text that ends a turn waiting on a background job is recorded before the job's result starts its run, which goes to the chain's next model"

Each row reads which requests went to which model, the router's `model-cooldown` transcript entries whose cause is an extension's, and the `model_change` entries (the session's requested model, which never moves). They ran against the member before the pin moves: Job `legion6849v6-m1-member` built Oh My Pi from the member's `a2045e0f` in the Job (`bun run build`, natives of release `v18.18.6-sami.20261203-063141`), rewrote `.omp-pin` in the Job's checkout only, and ran the file: {{MEMBER_HEAD}}. The same run at `main`'s plugin with these rows (Job `legion6849v6-c1-member`): {{MEMBER_CTL}}.

## Test files

The test files of packages/pi-shared, packages/pi-legion and packages/pi-envoy that this pull request adds or changes:
- `packages/pi-shared/src/provider-refusal.test.ts`
- `packages/pi-legion/src/model-fallback.test.ts`
- `packages/pi-legion/extensions/legion.test.ts`
- `packages/pi-legion/extensions/legion-model-fallback-omp.test.ts`
- `packages/pi-envoy/extensions/envoy.test.ts`

Deleted test files: `packages/pi-shared/src/fallback-chain.test.ts`, `packages/pi-shared/src/fallback-cooldown.test.ts`, `packages/pi-legion/src/cyber-policy-ladder.test.ts`, `packages/pi-legion/extensions/legion-cyber-policy-ladder-omp.test.ts`.

Go test files it changes: `packages/daemon/internal/supervise/cyberpolicy_test.go`, `supervise/providererror_test.go`, `api/turn_outcome_test.go`, `daemon/left_session_claims_test.go`, `daemon/specs_test.go`, `daemon/identity_test.go`.

Rows changed at this head, and why:
- `model-fallback.test.ts` is rewritten: every row asserts what the plugin records with `ctx.models.recordFailure` (or the one warning), and that it calls nothing else on `ctx.models`. The rows of the walk (passing over a cooling model, the refusing model's own list, a refused switch, a chain with no next model, a build without the router's methods) are deleted with the walk. The rows of how an end is read (a retry the host goes on from, a background-job wait, a republished end, a dropped retry, a run with no reply, a stop pass with no reply) are kept, each asserting a record instead of a switch.
- `legion.test.ts` "the model fallback": each row now drives a refused `agent_end` and asserts one `recordFailure` of the serving route and no `pi.setModel` (the fixture's `setModel` records any call). The controller's row runs its start command only. Its `legion-claim-controller` iteration asserted only that nothing moved; in this fixture a refusal after that command records nothing (Job `legion6849v6-h1-bun`), so the iteration was dropped rather than kept passing on absences alone.
- `legion-model-fallback-omp.test.ts`: the four rows assert the router's behaviour, as above.
- `pi-shared/src/fallback-chain.test.ts`: deleted with the module.

## How it was tested

No test, compile or typecheck ran in the pod. Every run is a Kubernetes Job of `builds-linux` (`run-legion-tests.sh <sha> <label> <command>`): it clones the commit, installs Go, bun, Node, jj, the pinned Oh My Pi, nats-server and a Postgres sidecar of CI's image, and runs the files from each package's directory with the package's own flags. The control is `main` `ab9c434a`, this branch's merge base, with this head's test files (`e961c454`, scratch branch `linux-2309/legion6849-control-6849`).

{{TABLE}}

{{ROWS_AT_MAIN}}

At this head, `packages/pi-legion/src` keeps no cooldown deadline and sets no session's model: no file of it calls `setModel` or `setThinkingLevel`, and none holds a cooldown's end. Its one call into Oh My Pi on a failure is `model-fallback.ts:94`, `models.recordFailure(current, { reason })`, which `extensions/legion.ts:923-926` (`agent_end`) reaches. The only deadline in `src` is `tools.ts:296-307`, the earliest due time of the daemon's wakes, which is no model's.

## Shared files

Open pull requests #6662 (INFRA-7028) and #6455 (INFRA-6536) also change `model-fallback.ts`, `provider-refusal.ts`, `extensions/legion.ts` and the cyber-policy ladder files deleted here. Whichever merges second merges `main` forward and keeps both sides.

## Check results

{{CHECK}}
