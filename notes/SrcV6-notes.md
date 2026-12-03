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
