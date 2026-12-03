# MemberV6 notes (step 2 of LINUX-2309 v6)

Work tree /legion/scratch/tmp/r2309w/v6 (branch v6). WIP pushed to legion/LINUX-2309-v6-wip.
Jobs: memberv6-base1 (killed), memberv6-base2 (baseline at spike, 87 files: files-spike.txt -> base2.out; was running >13 min),
memberv6-tc1 at 19cd2534: check:types 13 errors (listed below), spike test 1 pass / 2 fail (no Claude request after refusal).

## Done (in WIP commits c71ad92c, 19cd2534, + last WIP)
- agent: AgentRouteStop (types.ts), blocked -> agent_end.stop (agent-loop.ts), Agent.lastRunStop,
  resumed tail kept across rebuild, #modelRunOptions re-read structurally after route change (agent.ts).
- model-router.ts rewritten: recordFailure (later deadline, cause, onRecord->transcript), ceiling before cooldown (f9),
  recheck cooldown after key read (f3), excludes/admits/keySessionId, chooseNow, stopFor (model_cooldown retryable / model_unavailable).
- registry: 756d44ac cooldown sharing ported; suppressSelector keeps later deadline at every thread incl. owner (f1);
  clearSuppressedSelector removed (f5) + thread protocol/mirror; model-controls setters clear nothing.
- model-cooldown-guard.ts: pi-ai guard refusing registry-cooling routes for every caller; installed per session.
- agent-session: #chooseRoute none/blocked -> stop; #serveRequestedModel (router.chooseNow) is the only serving write besides hook;
  #installRoute (edit mode, surfaceKept, onRouteInstalled, fitContextToRoute); cooldown entries persisted ("model-cooldown" custom
  entries) + #restoreRecordedCooldowns on construction; CyberPolicyClosure.restore; lastRouteStop; routes compare as strings.
- turn-recovery: routeCandidates (Fast/Standard pair, transitive chains), routeRequest (turn excludes, usage admits),
  #routeAfterFailure (one record site: switch/await/same/end; f18), continueOnNextRoute (cyber + cooldown hold),
  onRouteInstalled, endRetryOnRouteStop, usage preflight records instead of switching, hasRouteWithoutRequestedKey;
  deleted applyRetryFallbackCandidate, #tryRetryModelFallback, spent-fallback, restore primary, Fast switch, revert policy use,
  clearActiveRetryFallback, isRetryFallbackEntrySuppressed, noteRetryFallbackCooldown, initialRetryFallback option.
- advisor: route hook (#chooseAdvisorRoute/#installAdvisorRoute), record site in #recoverAdvisorTurn, deleted own
  fallback/restore/ensureOpenRoute; runtime.ts hold plumbing deleted, route stop fails the batch.

## Next (in order)
1. Fix tc1 type errors: AdvisorAgent facade lacks lastRunStop (advisor/runtime.ts interface); agent-session.ts ~7076
   leftover `isAutomaticRetry`; delete test/advisor/closed-route-hold.test.ts (tests deleted hold); rpc-wire types: add
   `stop` to agent_end wire type (modes/rpc/wire, regenerate or hand-edit rpc-wire.generated.ts); turn-recovery-replay-unsafe
   test uses applyRetryFallbackCandidate/noteRetryFallbackCooldown -> rewrite those cases against the router.
2. Debug spike test: after cyber refusal no Claude request (check continueOnNextRoute path / onChange persist / hook).
3. sdk.ts startup chain walk (3560-3900): first resolvable pattern = requested; drop auth/usage/chain replacement,
   heldToNamedModels refusal, initialRetryFallback, startupModelFallback (+ task/subagent-run-state, spawn-spec, executor);
   append modelPatternAuthFallback (parent's requested model) to the installed subagent chain; subagents inherit parent's
   requested model (executor parentActiveModelPattern).
4. RPC: rpc-prompt-results reads agent_end.stop -> {code, retryable, route, retryAtMs}; resume() and triggerTurn report
   lastRouteStop (ModelCooldownError) ; types in rpc-types.
5. #sideStreamFn: router.choose for side requests.
6. Compaction chain-wide method/threshold (session-maintenance).
7. Extension API: ctx.models.recordFailure(model,{reason,untilMs}) + cooldownUntil(model) (extensions/model-api.ts, types.ts, runner.ts).
8. settings: drop fallbackRevertPolicy "never" (settings.ts, retry-fallback-chains.ts getRetryFallbackRevertPolicy), docs.
9. requested-model readers in modes/ (plan mode, child --model, task inheritance, RPC set_model).
10. Rows (a)-(j), round 3 (11), round 4 (13), round 5 (22); controls; docs; changelog; squash; push legion/LINUX-2309-v6.

## Hung baseline (Router2309, 11:21)
memberv6-base2 at 1c5d4f73 hung inside test/agent-session-cyber-policy-refusal.test.ts after the failure at line 761 ("a loop iteration keeps the closure; a typed submission ends it"); a later test there waits forever (likely for the hold to end on outside input, which the spike removed). Job linux-2309-omp-test-f2s47 deleted. Next: run that file alone with a per-file timeout (run-omp-tests.sh takes test files only; add --timeout to the pod script or run that file with a Job of its own), find the hanging test, update it as the design requires (a cooldown ends by its time alone), list the change.

## Extension API (settled; cybermonklabs/legion#6849 moves to it)
ctx.models.recordFailure(model: Model, options: { reason: string; untilMs?: number }): number
  - records a failure Oh My Pi did not classify; cools model's route (provider/id@upstream) until untilMs, else the
    backoff `reason` reads as (5 min when it names no known limit); a longer existing cooldown stands; makes no switch;
    written to the session transcript and shared with subagents; returns the cooldown end (epoch ms).
ctx.models.cooldownUntil(model: Model): number | undefined
  - end of the route's cooldown and, for OpenAI/unknown-family models, the cyber_policy hold, whichever later.
ctx.models.current() = the serving route.
pi-legion change: drop pi.setModel and ctx.models.recordFallback; on a failure it classifies itself call
ctx.models.recordFailure(ctx.models.current()!, { reason, untilMs? }) and nothing else; read cooldownUntil instead of
keeping a clock. Files: src/extensibility/extensions/{types.ts,model-api.ts,runner.ts}, agent-session.ts binds the router.
Router2309 rulings: (1) cyber_policy cools every OpenAI route even in a single-model session (closure, already so);
(2),(3) fine.

## State at db78ab48 (WIP branch)
- tc2 (a29a53a0): check:types clean; replay test 104/104 after rewrite; spike test failed only on branch containing
  "cyber_policy" (my hold entry) -> entry renamed openAiHold (3f539ad5).
- 3f539ad5: startup chain walk removed (sdk.ts), initialRetryFallback gone, children inherit requested model
  (sdk getActiveModelString, interactive vibe parent). Default-role path still skips models without configured auth
  (selection of a default, not a failure walk) - mention in report.
- db78ab48: RPC prompt_result: agent_end.stop -> {code, retryable, route, retryAtMs}; wire DSL/generated/schema updated.
- tc3 (3f539ad5) running: spike, replay, sdk-model-selection, issue-985, retry-fallback tests.
- Deleted tests: test/advisor/closed-route-hold.test.ts (whole file: the advisor's pre-batch hold is gone);
  turn-recovery-replay-unsafe.test.ts 3 tests of applyRetryFallbackCandidate cancellation (method gone);
  4 spies moved from noteRetryFallbackCooldown to router.recordFailure (same assertion: not called).
- Still left: resume()/triggerTurn report lastRouteStop; #sideStreamFn choose; chain compaction; revert-policy
  removal; startupModelFallback plumbing (always undefined now) removal in task/; hung test in
  agent-session-cyber-policy-refusal.test.ts; all rows; controls; docs; changelog; squash.

## tc3 at 3f539ad5: 348 pass, 67 fail (tc3-fails.txt): sdk-model-selection startup-walk tests (~36) and agent-session-retry-fallback tests (~31) pin the deleted switch paths; check:types: 3 tests pass initialRetryFallback (alias-restore.test.ts:97, retry-fallback.test.ts:2893,8662). Each needs rewriting to the new design or removal, listed.
