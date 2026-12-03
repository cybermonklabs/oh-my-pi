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
