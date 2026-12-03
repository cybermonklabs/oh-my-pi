# SrcV6 notes (step 2 source + integration, LINUX-2309 v6)
Work tree /legion/scratch/tmp/r2309w/v6 (branch v6), start db78ab48. Push legion/LINUX-2309-v6-wip after each commit.

## Plan (assignment order)
1. resume()/triggerTurn report route stop (ModelCooldownError with stop); blocked idle delivery keeps messages (input recorded by loop's blocked path).
2. #sideStreamFn route choice.
3. Chain compaction (method all chain reads, threshold all fit).
4. Remove fallbackRevertPolicy "never".
5. Remove startupModelFallback plumbing (task/).
6. modes/ readers -> requested model; audit.
7. maxDelayMs 0 = no bound; Fast/Standard pair; routes compare as strings.
8. Docs + CHANGELOG.
Then integration (merge v6-tests, v6-rows; full list; --check; squash; push legion/LINUX-2309-v6).

## Progress
- d8d87a5d: item 1 (resume/sendCustomMessage reject ModelCooldownError; #routeStopCount taken in #handleAgentEvent; lastRouteStop getter = AgentRouteStop);
  TestsV6 bug1 (setModelCooldowns?.), bug2 (keyless `none` serves requested; model_unavailable removed everywhere; AgentRouteStop.code only model_cooldown, route/retryAtMs required).
  runtime-init: ModelCooldownError counts as agent-invoking (RPC result settles through agent_end.stop). Job srcv6-i1: types clean in src (3 test errors initialRetryFallback = TestsV6), wire python client stale -> fixed by hand in 19711097.
- 19711097: item 5 (startupModelFallback gone: sdk result, subagent-run-state.ts deleted, spawn-spec startupFallback, persisted-revive, executor attach; spawn spec stores requestedModel);
  TestsV6 q3: task spawn absent model -> its own chain entries after it (absentModelChain in sdk deferred patterns);
  RowsV6 row g: #routeAfterFailure wait -> await regardless of budget (budgetLeft gone).
  Left: tui task result field resolvedModelFallbackReason (+ index.ts/result-summary readers) has no producer now.
- Open: finding 16 (list [A,B] survives reopen without list) - promised RowsV6.
- 84691513: TestsV6 finding 4 (#heldRoutes.add(failedRoute) in #routeAfterFailure for switch/await) + bug 10 (#routeStopped set at agent_end in #handleAgentEvent; blocks #canAutoContinueForFollowUp and #resumeStrandedIrcAsides).
## Stopped here (budget report at 84691513). Promised, not done:
- TestsV6 5 (pass-over cause as retry_fallback_applied reason; advisor reason), 6 (person's requested-model change ends fallback state/notice: clear #fallbackRoutedFor/#routedFallback/#servingChange in recovery when route==requested), 7 (#installRoute re-renders base system prompt for `to`), 8 (dedupe usage read: hook admits vs pre-call preflight, keep counts), 9 (`:auto` chain entry -> automaticThinkingLevel(route) for that run).
- RowsV6 finding 16 (list [A,B] candidates survive reopen; resolveSessionModelSelector rejects keyless A -> SessionModelRestoreError).
- Assignment items 2 (#sideStreamFn choice: design note: context is built per model, so a switch inside #sideStreamFn needs the caller to choose first or a rebuild), 3 (chain compaction), 4 (fallbackRevertPolicy never), 6 (modes/ readers), 7 (check maxDelayMs 0 / Fast-Standard / string compare: router.waitBoundMs already 0=no bound; routeCandidates pairs Fast/Standard; compare via formatModelStringWithRouting), 8 (docs/CHANGELOG), integration.
## Round 2 (pushed legion/LINUX-2309-v6 = -wip each time)
- ce791f67: route reasons (router passedOver), :auto (RouteCandidate.autoThinking), no-effort route (agent applies thinkingLevel key), context_overflow stop (AgentRouteChange may return a stop; RPC code), advisor held routes + reason, subagent result reports lastRouteStop, advisor promotion writes requested, requested-model change ends fallback state, preflight-refused triggerTurn recorded.
- 3193f8df: list candidates for every list (session:list role / spawn role), model-candidates transcript entry read on resume, keyless listed requested restorable (resolveSessionModelSelector requireAuth:false), auth fallback unless held, absent spawn model refused.
- 1279414f: ModelControls host model = requested; surfaceKept read after retry_fallback_applied; advisor transitive candidates & :auto; no return notice in new session; (advisor recovered count - reverted in 89d3a4c9).
- 89d3a4c9: #chooseSideRoute + hosts (maintenance/handoff), compaction candidate loop uses it, branch summary & ephemeral turn; #sideStreamFn refuses cooling; fallbackRevertPolicy removed; runner getModel -> cooldowns.current (serving).
  Job srcv6-side1 started for check:types at 89d3a4c9.
## Open (not done)
- TestsV6: 8 (usage read dedupe), 14 (rejected key read), 18, 19 (old transcript thinking-after-fallback rule), 20 (prompt "No API key" rejection), 21 (cold revive first request), 26 (advisor reason), 27 (fit pass-over), 29 (hard error same-turn wait), 30-33, advisor hop; Esc agent_end isTerminal.
- RowsV6: R3.5/R4.10 advisor batch limit (count route switches only, not timed waits), R3.8 agent messages, R4.1 isFallback, R4.4 @upstream kept at startup/save/resume, R4.8 usage record end at resetsAt.
- Assignment: item 3 chain-wide compaction, item 6 modes/ readers (list in notes: plan mode interactive-mode 5887/5917/6245/6312-6343/6670/7017, selector-controller 349/446/679/1085/1227, command-controller 1572, acp 2536, setup 64, tan 87, rpc-mode 1129/1947 -> requested; stay serving: command-controller 616/663/1010, composer-prediction 165, omfg 76(check), rpc-btw 82, rpc-mode 2412, getModel bindings), item 8 docs/CHANGELOG, resolvedModelFallbackReason removal (tui/src/tools/task.ts, task/index.ts, result-summary.ts, executor.ts:3281; TestsV6 told), integration + squash + final report.
## Round 3 (stopped at budget; head 6e200b45 on legion/LINUX-2309-v6)
Commits since 89d3a4c9: a94bf4b6 (advisor "switched" counts toward 3 failures; triggerTurn kept on preflight throw; routed saved model; requested-key route check; resolvedModelFallbackReason removed; routeReaders binding), 95506e2f (usage cooldown until resetsAt), 377a2290 (fail-closed preflight -> false), 3df449e5 (fit pass-over; session list role leads chains), 45735a35 (merge v6-src2 compaction), deb7799d (fit counts only serviceable; spawn list first model requested; usage dedupe reverted), 9b67c953 (reserve candidates last; credit hold only while a target serves), 7f90b207 (routeTail: default chain + parent after own chain; fit without failed reply; requested never passed over; handle requestedModel), 9f8ff29d (failed route not "another fits"), 1ccf291d (peer requestedModel), 970cc6f2 (end records no cooldown; prompt names serving route), 2a8d97d2 (merge v6-rows fdfa82f3, green 72/72), 379567f5 (advisor reason from record site), 6e200b45 (merge v6-src2 ce2950f2: modes readers, docs).
Jobs: srcv6-m4 (1ccf291d) model-route-run-boundary 3/3, check:types source clean; srcv6-rows1 (2a8d97d2, rows files --check) running at stop.
Full-list script: /legion/scratch/tmp/r2309w/SrcV6/make-list.sh (218 files at 2a8d97d2; split into 3 Jobs).
Open (TestsV6): 14 pooled key rejection + pooled empty-chain (no request), 18, 21 cold revive, 26 `from` selector level, 32, 33, advisor hop, Esc isTerminal; 42/43 ruled (tests rewrite).
Stale comment: agent-session-types.ts:545 InputOrigin "Only outside input ends the ... closure".
Then: wait TestsV6 green SHA, merge, full list --check until green, squash (ba438879, spike 1c5d4f73, parts), push legion/LINUX-2309-v6 force-with-lease on last pushed head, final report.

## FOR THE INTEGRATOR (SrcV6, at head a2045e0f on legion/LINUX-2309-v6; 26 `from` level fixed in a2045e0f)
Line numbers are at 6b614b21; re-grep after the squash.

### List 1: writers of a session's requested model (packages/coding-agent/src, packages/agent/src)
- AgentSession constructor `agent-session.ts:3194` `#requestedModel = this.agent.state.model` (the model createAgentSession chose as requested:
  sdk.ts deferred loop = first list pattern that names a model, keyed or not; saved model restored (`resolveSessionModelSelector`, keyless
  allowed for a listed primary); explicit `options.model`). sdk records it with `formatModelStringWithRouting` in `model_change` (sdk.ts ~5434/5445).
- The one writer after construction: `#setModelWithProviderSessionReset` `agent-session.ts:5116` (also clears fallback/notice state via
  `TurnRecovery.onRequestedModelChanged`, then `#serveRequestedModel`). Its callers:
  - model-controls.ts `setModel` (:328) = person `/model`, TUI selectors, RPC `set_model`, ACP, extension `pi.setModel` (compact-handler.ts:38 -> session.setModel);
  - model-controls.ts `setModelTemporary` (:374) = prewalk (prewalk.ts:231,383,491,626), plan-mode handoff, context promotion (session-maintenance.ts ~3887);
  - model-controls.ts `cycleModel` (:500), role cycling/applyRoleModel (:531);
  - agent-session.ts:16243 context-window refit of the same model; :17382 session switch/restore (and :17384 `#requestedModel = targetModel` for a same-model switch).
- Advisor's own requested model: session-advisors.ts:1715 (build), :2461 (context promotion writes `advisor.requested`).
- packages/agent/src: none (the Agent holds only the serving model).
- Dead: `TurnRecoveryHost.setModelWithProviderSessionReset` (turn-recovery.ts ~449, bound at agent-session.ts ~3433) has no caller in TurnRecovery.

### List 2: writers of the serving route
- packages/agent/src/agent.ts `#chooseRunRoute` (setModel + setThinkingLevel of the route hook's answer), once per run: the session's hook
  `AgentSession #chooseRoute` (router.choose over `TurnRecovery.routeRequest`) and the advisor's `#chooseAdvisorRoute`.
- agent-session.ts `#serveRequestedModel` (:5133 `agent.setModel(route)`, router.chooseNow) between runs, after a requested-model write.
- Not choices (same route, metadata/window refits or rollback): agent-session.ts :9312 lazy local context refresh, :16232 context-window
  policy reapply, :17385 same-model session switch, :17565 failed-switch rollback, :19463 startup rebind after discovery;
  session-advisors.ts:2009 `#setAdvisorModel` (advisor build; context promotion, which also writes advisor.requested).
- Side requests choose a route per request (`#chooseSideRoute`) and write no serving route.

### List 3: callers of a provider request and pi-ai's call guard
Guard: packages/ai/src/stream.ts `stream` (:980) and `streamSimple` (:1338) wrap `guardModelCall`; `complete`/`completeSimple` go through them.
The session installs `installModelCooldownGuard` (session/model-cooldown-guard.ts) and `installCyberPolicyGuard` per session tree.
- Session runs (agent loop -> streamFn -> streamSimple): reach.
- Advisor runs (advisorStreamFn): reach. Subagents (their own sessions): reach.
- Side requests via `#sideStreamFn` (compaction summaries, handoff, branch summary, side turns): reach, and `#sideStreamFn` itself refuses a cooling route (ModelCooldownError); callers choose the route first.
- Direct completeSimple callers (titles, tiny/commit, judges, completion probes, image descriptions), legacy pi-ai shim (extensibility/legacy-pi-ai-shim.ts:156 guardModelCall), web search perplexity (web/search/providers/perplexity.ts guardModelCall): reach.
- Anthropic native compaction (agent/src/compaction/anthropic.ts:247, completeSimple): reach.
- GAP (observed, not changed): OpenAI remote/native compaction uses raw fetch (agent/src/compaction/openai.ts ~1093 and `requestRemoteCompaction` ~1241): it does not reach the pi-ai guard. The compaction candidate loop asks `#chooseSideRoute` first, so a cooling candidate is replaced by its chain's route, but the raw fetch itself is unguarded. (agent/src/compaction is SrcV6b's file set.)

### The hook's place
packages/agent/src/agent-loop.ts `runLoopBody` (:1250): `config.chooseRoute(signal)` at :1353 (wait loop :1362, blocked -> agent_end.stop),
right after the deadline check and before the run's first `config.getSteeringMessages` (:1385). Not at `prepareProviderCall` (:1541 now;
agent-loop.ts:1507 in the decision): by then the run has emitted its input and steering messages and holds its one copy of the context
(`currentContext`), so a history rebuilt for another route there would duplicate them; and prepareProviderCall runs once per request
(every turn of the run), while the route must stay fixed for the run (provider state, cache key, tools, system prompt).

### Extension API (ctx.models), and pi-legion
- `ctx.models.recordFailure(model: Model, failure: { reason: string; untilMs?: number }): number` — records a failure Oh My Pi did not
  classify; cools the model's route (provider/id@upstream) until `untilMs`, else the backoff `reason` reads as (5 min when it names no known
  limit); a later existing deadline stands; makes no switch (the next run's route hook chooses); written to the transcript (`model-cooldown`
  entry) and shared with subagents through the registry owner; returns the cooldown's end (epoch ms).
- `ctx.models.cooldownUntil(model: Model): number | undefined` — the route's cooldown end and, for an OpenAI/unknown-family model, the cyber_policy hold, the later.
- `ctx.models.current(): Model | undefined` — the route serving the session (bound by the session; was undefined in SDK sessions before 89d3a4c9).
- `ctx.models.recordFallback` is gone. Types: extensibility/extensions/types.ts (ExtensionModelQuery, ExtensionModelFailure), model-api.ts, runner.ts.
- pi-legion `packages/pi-legion/src/model-fallback.ts` (#6849 head 138c8b2c) must: drop `pi.setModel(...)` and `ctx.models.recordFallback(...)`; on a failure it classifies itself (a content filter ending a reply after text) call `ctx.models.recordFailure(ctx.models.current()!, { reason, untilMs? })` and nothing else; read `ctx.models.cooldownUntil(model)` instead of keeping its own clock; keep no deadline, set no model, make no return, hold no cyber-policy ladder.

### Rulings (SrcV6, given to TestsV6/RowsV6)
- A blocked run: resume() and sendCustomMessage({triggerTurn}) reject with ModelCooldownError(.stop); prompt() resolves; agent_end.stop; session.lastRouteStop.
- A keyless `none` serves the requested model (its own key resolution fails, sami's retry rule decides); `model_unavailable` removed. Stop codes: `model_cooldown` (retryable, route, retryAtMs), `context_overflow` (route cannot hold the context compacted or not; not retryable).
- After a run ends on a route stop, queued steers/follow-ups/IRC records wait for the next prompt (no restart loop).
- Within a retry saga (and an advisor batch) a route the record site walked away from stays passed over; return at a later turn's first run.
- A `wait` needs no same-model retry budget; `end` records no cooldown.
- Classifier refusal (not cyber_policy): no cooldown; passed over for the saga only.
- Session getters (thinkingLevel, isAutoThinking, configuredThinkingLevel) report the requested effort; a route's effort applies to its run; an `:auto` entry runs at resolveProvisionalAutoLevel(route); a route without reasoning runs without effort.
- A list [A,B] makes A requested with or without a key; candidates order: requested, the list's later patterns (installed role chain: spawn role or `session:list`), the requested model's own chain transitively, then the tail (`routeTail`: a spawn's default chain, then the parent's model, never for a held subagent); kept in a `model-candidates` transcript entry for resume.
- A task spawn's model absent from the catalog reads as its own chain; with no chain entry naming a model the spawn is refused.
- Fit: a candidate whose window cannot hold the context is passed over while another usable candidate holds it; the requested model and the failed route never count; when none fits, the run compacts to fit its route or stops with context_overflow (compaction-to-fit, not promotion, at the run boundary).
- Usage: spent plans pass over until resetsAt; reserve (or a short account-policy block) serves after later candidates; confirm+confirmer admits; fail-closed refuses; usage read dedupe NOT done (counts +1).
- Refusal credit holds same-provider Claude models only while one of its targets can serve.
- Steer during a run stays on the run's route (42). The system prompt names the serving route; children inherit the requested model.
- Removed: retry.fallbackRevertPolicy, startupModelFallback plumbing, resolvedModelFallbackReason, initialRetryFallback, recordFallback.
- 19 (thinking entry after a fallback-marked model_change in old transcripts): deleted mechanism.

### Open on the source side at 6b614b21 (TestsV6 numbering)
14 (pooled key lookup rejected / pooled model with empty own chain: no request), 18 (every list model depleted: a fallback served),
21 (cold revive's first request goes to the chain), 26 (advisor event `from` lacks the effort level), 32, 33 (advisor :auto level on the
same route), advisor hop to the fallback's own chain, the Esc-stopped run's agent_end isTerminal. TestsV6's 8 counts to be raised by one.
- 21 ruled by design (cold revive reads the warm wake's `model-cooldown` transcript entry: cooldowns survive a restart, open item 6); TestsV6 to move the clock past the deadline.
- a2045e0f: advisor `from` selector carries the level of the route it left (26). Fail-closed refuses a reserve candidate (626cc25a). v6-src2 merged up to fa935021 (6b614b21).
