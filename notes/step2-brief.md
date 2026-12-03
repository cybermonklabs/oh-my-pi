# Step 2 of the v6 member (LINUX-2309)

Read first: `decision-5efa4128.txt` (this dir), `read agent://RouterDesign2309` (design read, file:line evidence), `review-f540e584.txt` (22 findings), and the spike's report (Router2309 pastes it into your task). The spike commit on `legion/LINUX-2309-v6` holds the route-choice hook at the run boundary; extend it, do not rebuild it.

## The design (decision items)
1. Two fields. A person, an extension, prewalk, startup and resume write only the requested model. Only the router writes the serving route. `recordFallback` and the startup chain walk (`sdk.ts:3629` at 756d44ac) go. A list `[A, B]` makes A the requested model and `[A, B]` its candidates. `session.model` stays the serving route; add `requestedModel`. Readers that choose a model move to the requested one (plan mode, the child's `--model`, task inheritance, RPC `set_model`; audit the ~40 readers under `modes/`). Subagents inherit the parent's requested model. `model_change` entries record only the requested model; each reply already records the model that answered it.
2. One choice, once per run. The hook before `prepareProviderCall` for every `Agent` (session, advisor, subagent), and the same `choose` in `#sideStreamFn`. The route stays fixed for the run. A wait observes the run's abort signal. A blocked choice ends the turn through the gate stop with a code that RPC, resume and `triggerTurn` report as retryable (with route and deadline). When the chosen route reads another compaction, the context is rebuilt or compacted before the run's first request.
3. One record site. The error handler applies sami's same-model retry rule first, then records the cooldown (the owning thread keeps the later deadline), drops the failed reply and its synthetic tool results, and the turn goes on in a new run.
4. One guard. The pi-ai call guard (`packages/ai/src/stream.ts` `guardModelCall`, `model-call-guard.ts`) refuses a cooling route for every caller, including the direct `completeSimple` callers.
5. Compaction the chain reads: a method every model of the chain reads and a threshold every model of the chain fits.
Also: `fallbackRevertPolicy: "never"` goes; `retry.maxDelayMs: 0` keeps its documented meaning (`docs/settings.md:602`, no bound); effort candidates over the cap are dropped before a wait is computed; routes compare as strings, `@upstream` included; Fast and Standard are one candidate pair.

Delete what the design replaces: `recordFallback` (extension API, docs, tests), the startup chain walk, the advisor's own fallback, return and pre-batch check, `fallbackRevertPolicy: "never"`, sami's per-path switching in `turn-recovery.ts` that the one choice replaces. Count deleted lines per file.

Keep from 756d44ac where it fits: `model-router.ts` `choose`, the cooldown record with the later deadline, the `retry.maxDelayMs` bound, the cyber_policy closure cooling every OpenAI route and every route whose family the catalog cannot tell. Which errors start a walk keeps sami's tip rule. No input ends a cooldown. A person's explicit choice is never overridden; it changes the requested model and clears nothing shared (finding 5).

## Tests
- Every row of `c-member-tests` (verification v7; read `dispatch doc-read --issue LINUX-2309 --artifact verification-md`, cut lines via `read artifact://<id>:raw:<line>`): (a)-(g), (i), chain openai/gpt-6.2-sol -> anthropic/claude-opus-5-5 unless named. Row (b) has the second case (cooldown past `retry.maxDelayMs` ends the turn). Row (i) asserts the request happened and the turn ended on the overflow (finding 10).
- One row per finding of review rounds 3 and 4 (24: `read agent://ReviewOmp2309d`, `read agent://ReviewOmp2309e`; 756d44ac's `test/model-router-rows.test.ts` and `model-router-advisor-rows.test.ts` name them). Under the new design a row tests the behaviour the finding asked for, through the new entry points.
- One row per finding of f540e584 (22), named `f540 finding N (...)`.
- Each row fails at 756d44ac where it applies; list each that does not apply and why (round 3/4 rows were fixed at 756d44ac: they must fail at 7f9a840a / d7d62f1e respectively). Rows (a)-(g) fail at 7d9fff6d; row (i) passes at every base. Rows must test production callers, not helpers (review note: the task and routed-resume rows of 756d44ac tested helpers).
- A row file that must run at the old bases may use only APIs present there, or declare what an old catalog lacks (756d44ac's rows file declares gpt-6.2-sol in its models.yml for old catalogs); a file that fails to load at a base fails every row in it, which breaks row (i).
- Existing tests stay green; change an existing expectation only where the design requires it, and list each such change with its reason. Never relax an assertion.
- The 93-file list of 756d44ac is `/legion/scratch/tmp/r2309w/MemberRouter2/files-head2.txt`; rebuild it at your head by the same rule (test files the member adds or changes, plus the walk, retry, fallback, compaction, advisor, startup and cyber_policy areas). Controls: `/legion/scratch/tmp/r2309w/MemberRouter2/make-control.sh` shows how 756d44ac's controls were built (base tree plus the head's test files and test/helpers).

## Jobs (builds-linux only)
At the head with `--check`: the full list. Controls with the head's test files at 7d9fff6d, 7f9a840a, d7d62f1e (old NATIVES_TAG) and 756d44ac (default natives). Push control commits to `legion/LINUX-2309-v6-ctl-<base>`.

## Done
Head pushed to `legion/LINUX-2309-v6`, history readable (spike commit, then a few commits by part), green at the head with check:types. Report: head SHA; Job labels with pass/fail/skip at the head and each control; the row table (row, finding, test name, base where it must fail, result there, result at head); rows that do not apply at 756d44ac and why; the list of places that set a session's serving route (should be the hook and `#sideStreamFn` only) and of places that write the requested model; deleted lines per file; any plugin change cybermonklabs/legion needs (pi-legion calls `ctx.models.recordFallback` and `ctx.models.cooldownUntil` in `packages/pi-legion/src/model-fallback.ts` at #6849 head `138c8b2c`; with `recordFallback` gone, say exactly what pi-legion must change).

## Binding update (spec v6, verification v8; files `spec-v6.md`, `verification-v8.md` in this dir, full lines)
- c-member-tests v8 adds row (j): a session that OpenAI compacted remotely, resumed with Claude as its serving route: the first request of the run carries a context Claude reads and that fits it (the spike's scenario through resume).
- Controls: rows (a)-(g) and (j) take the member's own sami base as control (`ba438879`, i.e. sami 3c770bea plus the timeout fix; run that control with the default natives). Round 3 rows: 7f9a840a. Round 4 rows: d7d62f1e. Round 5 rows (the 22 of f540e584): 756d44ac, failing where the finding applies there. Row (i) passes at each base and at the head. (7d9fff6d is no longer a control.)
- Row (b)'s second case ends the turn with a retryable code that names the route and its deadline.
- The list now has three parts: each place in packages/coding-agent/src and packages/agent/src that writes a session's requested model; each that writes its serving route (only the router); each caller of a provider request that reaches pi-ai's call guard (every one must).
- R4 of spec v6: pi-legion makes no switch. Where pi-legion classifies a failure Oh My Pi does not (a content filter that ends a reply after text), it records that failure with Oh My Pi and the router chooses the next run's route. So the member's extension API must give a way to record a failure (with model/route, reason, optional deadline) and to read a route's cooldown, with no switch. Settle that API early and write it down exactly in your report: cybermonklabs/legion#6849 changes to it after the member is done.
- `ba438879` stays a separate commit under the member's commits.

## The spike's six open items (all in scope, Main's ruling)
1. Blocked run: a retryable stop code that names the route and the soonest deadline; RPC (`rpc-prompt-results.ts`), resume and `triggerTurn` report it as retryable (finding 22).
2. After a route switch, reread every model-dependent run setting: sampling (temperature, topP, topK, minP, penalties), service tier, dialect, preferWebsockets, effort, tokenizer, context window. Build the run config so this is structural, not a hand list.
3. The same hook for the advisor's Agent and for `#sideStreamFn`.
4. No route can serve: the run ends with that stop code; no request goes out on a cooling route (findings 2, 12).
5. A resumed tail after a rebuild: one row for it.
6. Cooldowns survive a restart: record each cooldown's deadline in the session's own record (the transcript) and read it on resume, so no request goes to an OpenAI route while the refusal's cooldown runs after a pod release. One row: refuse, restart the process (new session object from the stored transcript), resume within the cooldown, assert no OpenAI request.
Also name in your report the hook's exact place (before steering in `runLoopBody`) and why not `agent-loop.ts:1507`.
# Spike2309 report (step 1), commit 1c5d4f73aaeb0ee407a6803e307efeebc53ba2de on legion/LINUX-2309-v6 (on ba438879)

Pass. Job spike2309-v6-1: 3 pass, 0 fail; check:types clean. Control 49264097 (ba438879 + test file), branch legion/LINUX-2309-v6-spike-ctl, Job spike2309-ctl-5: 0 pass, 3 fail (all on route assertions). Full transcript: history://Router2309.Spike2309.

The hook
- Answer `{ model; thinkingLevel? }`, `{ wait: number }` or `{ blocked: true; reason }`; asked with `{ model, signal }` (types.ts).
- Host installs it with `Agent.setRouteHook(hook, onRouteChange)`; the agent passes it to the loop as `AgentLoopConfig.chooseRoute`. The loop calls it in `runLoopBody` right after the deadline check, before the first `getSteeringMessages` (earlier than agent-loop.ts:1507: there the run already emitted messages, so a rebuilt history would duplicate them).
- `wait` sleeps under the run's signal and asks again; abort ends the run as aborted. `blocked` ends the run like the gate stop with no turn open: input recorded, no turn, nothing sent.

Rebuild
- Same route string (incl. @upstream) -> same model object -> nothing changes. Otherwise `Agent.#chooseRunRoute` calls setModel + setThinkingLevel, awaits `onRouteChange({from,to,signal})`. Session `#installRoute`: closes provider sessions, clears prompt cache key, rebuilds messages when `readsOtherCompaction(from,to)`, re-syncs append-only/think tool/system prompt, calls `SessionMaintenance.fitContextToRoute(to)` (configured compaction methods with a new `routeFit` option, works with auto-compaction off). Loop then gets `history: this.#state.messages.slice()` and sets `currentContext.messages = [...history, ...newMessages]`. Agent refreshes run config fields model, reasoning, disableReasoning, promptCacheKey, appendOnlyContext.
- Session keeps `#requestedModel`; only `#setModelWithProviderSessionReset` (and same-model session switch) writes it. `#chooseRoute` answers from `routeCandidates(requested)` and `ModelRouter.choose` (session/model-router.ts), which reads registry cooldowns and the cyber_policy hold.

cyber_policy path
- Timed `CyberPolicyClosure` ported from 756d44ac (`endsAt`, setting `retry.cyberPolicyCooldownMs` 1 h, in docs/settings.md); `end()` and the ten outside-input ends removed; `#leaveClosedRoute` and `applyCyberPolicyFallback` deleted.
- In the agent_end handler, `continueAfterCyberPolicyRefusal` runs right after the refusal is recorded: checks the chain has an open route, removes the refused reply and its synthetic tool results from agent messages and the stored branch (new `SessionManager.appendEntryCopies`), and the turn goes on through sami's retry path (`#beginRetryAttempt`, `#scheduleRetryContinue` shared).

Left for step 2 (spike's list)
- Blocked run: a stop code RPC, resume and triggerTurn report as retryable (today only logged + notice).
- Re-read every model-dependent run config field after a route change (only five refreshed by hand; sampling, service tier, dialect, preferWebsockets unchecked).
- Same hook for the advisor's Agent and for #sideStreamFn.
- Handle `none`: today the session answers with the agent's current model (findings 2 and 12).
- A resumed tail whose rebuilt history no longer ends in the tail: the loop recomputes resumeTail and would skip the tool calls.
- sami's other switching paths still write the requested model; cooldown lost on process restart.
- Some old cyber_policy tests at the base expect the hold to end on outside input or the old hold text; they will fail now (update them as the design requires, listing each).
