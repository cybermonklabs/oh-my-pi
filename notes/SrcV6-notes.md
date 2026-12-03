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
