# TestsV6 notes (LINUX-2309 v6, existing tests)

Work tree /legion/scratch/tmp/r2309w/v6-tests (branch v6-tests, from db78ab48). Push: legion/LINUX-2309-v6-tests.

## Lists (this dir)
- spike-rest.txt: MemberV6/files-spike.txt minus agent-session-cyber-policy-refusal (86 files).
- extras.txt: 75 more coding-agent files (advisor/, rpc-prompt-result, registry, task/subagent*, settings, compaction, switch-rollback...).
- agent.txt: all 65 packages/agent/test files (agent-loop/agent/types changed).
- cyber file runs alone.

## Baseline Jobs at db78ab48 (started 12:25Z)
- testsv6-base-cyber (cyber file alone), testsv6-base-s1 (spike-rest 1-43), testsv6-base-s2 (44-86), testsv6-base-x (--check, extras+agent).
- cyber: at db78ab48 the file stalls after "a loop iteration keeps the closure; a typed submission ends it"
  (next test, line 751 "an RPC client's steer or follow-up ends the closure", never prints).

## Plan
- cyber file: remove the "input from outside ends the closure" tests (deleted mechanism), add one test: no input ends the hold, only its time.
- sdk-model-selection startup walk tests: rewrite to requestedModel + first run's route (set session.agent.streamFn to a mock, read the model).
- retry-fallback switch-path tests: rewrite to the router/hook or remove (deleted mechanisms).

## Baseline results at db78ab48 (base-*.out; base-fails.txt has every failure with its error)
- s1 783 tests: 670 pass / 113 fail; s2 809: 735 pass / 67 fail / 7 skip; x 3623: 3556 / 53 / 14 skip, check:types 3 errors
  (initialRetryFallback in alias-restore:97, retry-fallback:2893, :8662). cyber file: stalls after the test at line 751.
- Source bugs sent to SrcV6: (1) setModelCooldowns on runner fakes -> optional call (fixed d8d87a5d);
  (2) keyless `none` ended the run (model_unavailable) -> serves requested model (fixed d8d87a5d);
  (3) absent declared model + own chain: expand chain after it (ruled: yes, in SrcV6's next push).
- SrcV6 d8d87a5d: lastRouteStop is AgentRouteStop; resume()/sendCustomMessage(triggerTurn) reject ModelCooldownError.

## Commits on v6-tests
- 9e917c4e cyber file + alias-restore; 639ace1d merge v6 d8d87a5d; 5db8b6ca sdk-model-selection rewrite.
- Job testsv6-r1 at 5db8b6ca: cyber, alias, sdk, persisted-revive, key-resolution, restore-after-stop, aside, unavailable-session,
  revive-startup-fallback, 413, midrun.

## Changed/removed tests (for the report table)
- cyber-policy-refusal: rewritten "ends the turn with the retryable model_cooldown stop when every fallback is an OpenAI route",
  "keeps every OpenAI route out of the walk while the hold runs, a person's next prompt included",
  "sends nothing for any turn while every route left is closed, a person's prompt included, and keeps its input",
  "keeps the hold through every prompt, a person's included", in-flight + subagent tests read lastRouteStop;
  removed 12 (outside input ends the closure: extension delivery, typed command, custom relay, sendUserInput x3, built-in,
  compact/handoff/navigateTree, loop iteration, RPC steer/follow-up); added "no input ends the hold...",
  "a queued follow-up and a client's steer leave the hold...", "ends the hold by its time alone...".
- alias-restore: rewritten without initialRetryFallback (requested PRIMARY, serves FALLBACK while cooling, returns).
- sdk-model-selection: ~35 startup-walk tests rewritten to requestedModel + first run's route (promptOutcome helper);
  refresh-adds-absent-model x4 -> one "keeps a subagent on the chain entry it requested..."; revive x2 -> one (credentials row).
