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
