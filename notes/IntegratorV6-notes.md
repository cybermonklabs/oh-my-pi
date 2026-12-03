# IntegratorV6 notes (LINUX-2309 v6 integration)

Work tree /legion/scratch/tmp/r2309w/v6 (branch v6) -> pushed legion/LINUX-2309-v6. Diag tree IntegratorV6/diag -> legion/LINUX-2309-v6-integ-diag (not for merge).
Squash script: IntegratorV6/squash.sh <green-sha> (worktree squash-wt; parts by file group; checks tree equality).

## Source commits since a2045e0f (all pushed; head fa33e5bd)
- 7bfb93ae: prompt setup reads a rejected key lookup (MissingApiKeyError family) as no key -> route hook serves the chain (14 x2 pass);
  record-site walk past a spent model clears #usageReserveApproval (45 offered part); requestRemoteCompaction requires opts.model
  (every remote compaction POST passes guardModelRequest + assertModelCallAllowed; openai.ts V1 path was already guarded).
- a26bd3e7 (reverted in ebb59273: loop reads reasoning live via getReasoning).
- 2b6aec7c: TurnRecoveryHost.setModelWithProviderSessionReset removed (dead); docs/tools/task.md drops resolvedModelFallbackReason.
- ebb59273: advisor on a route its chain named :auto follows primary effort at turn boundary (routeAutoThinking), as ba438879 did.
- fa33e5bd: agent_end handler asks continueOnNextRoute only for stopReason error (Esc isTerminal: run 1's agent_end settled after
  prompt unwound -> emitted terminal; diag-3 showed promptInFlight 0 at settle).

## Diagnoses
- 18: test-side (shared fixtureModelRegistry kept an earlier test's usage cooldown on runtime-model). TestsV6 fixed 8787be75.
- 45 turn 3: PRIMARY cools from turn-2 denial (setModel clears nothing). TestsV6 moved clock.
- 47 (advisor :auto, primary level reverts high): theory: advisor's quota failure on `model` cooled the shared route; main
  session's next run moves to meta/fallback:auto at provisional level (high). diag-4 (122623f5) checks.
- 41 infra-6974 gpt-6.2-sol: held settings rebuild absorbed by a refresh between the failed run and the fallback run, while the
  agent still holds 6.2 (base switched before that refresh). gateway variant timing-dependent. diag-4 prints refresh callers.

## Jobs
- integratorv6-open-1 (1d0518e8): 407/9. diag-1 killed. diag-2 (37e8a571): 437/7. diag-3 (65b27651). diag-4 (122623f5).
- full1-00/01/02 at cc1029e5 (= v6 fa33e5bd + v6-tests d4857aa4), list list-cc10.txt (228 files), part 02 --check.

## Round 2 (after Router2309 restart)
- f26dd79d: 41 fix (session-tools #lastSentPromptDigest; a hop re-renders a prompt no request carried, for the route).
- 03a0536d = merge v6-tests 4bb45d15 + v6-rows fa33e5bd into v6 (pushed legion/LINUX-2309-v6).
- full1 at cc1029e5: 00 1094/1/6skip (47, test fixed 4bb45d15); 01 965/3/7 (over-window [TestsV6], snapcompact-budget
  [test: agent.setModel bypasses requested], snapcompact-trigger-room timeout 5 s [load?]); 02 1041/3/83 check:types 0
  (result-summary regex [test], 41 x2 [fixed f26dd79d]). Sent to TestsV6.
- full2 at 03a0536d running (list-03a0.txt 228 files).
- RowsV6: rows 72/0 at fa33e5bd (rowsv6-head-21); controls final stand (row files unchanged since 8e65d4c8).
- squash.sh dry run at fa33e5bd: tree equal, 11 part commits on spike.

## Deleted lines vs ba438879 at 09a3c7c9 (non-test 68 files +2931 -1970; tests 34 files +4189 -1445; deleted files: task/subagent-run-state.ts, test/advisor/closed-route-hold.test.ts)
- docs/advisor-watchdog.md -2 +2
- docs/extensions.md -7 +12
- docs/non-compaction-retry-policy.md -5 +23
- docs/rpc.md -1 +1
- docs/sdk.md -1 +3
- docs/settings.md -6 +7
- docs/tools/task.md -1 +1
- packages/agent/src/agent-loop.ts -4 +38
- packages/agent/src/agent.ts -19 +127
- packages/agent/src/compaction/openai.ts -21 +17
- packages/coding-agent/src/advisor/runtime.ts -53 +41
- packages/coding-agent/src/config/model-registry.ts -26 +75
- packages/coding-agent/src/config/model-resolver.ts -3 +24
- packages/coding-agent/src/extensibility/extensions/model-api.ts -6 +20
- packages/coding-agent/src/extensibility/extensions/runner.ts -4 +36
- packages/coding-agent/src/extensibility/extensions/types.ts -1 +26
- packages/coding-agent/src/modes/acp/acp-agent.ts -2 +3
- packages/coding-agent/src/modes/controllers/command-controller.ts -2 +4
- packages/coding-agent/src/modes/controllers/selector-controller.ts -7 +9
- packages/coding-agent/src/modes/controllers/tan-command-controller.ts -1 +2
- packages/coding-agent/src/modes/interactive-mode.ts -9 +19
- packages/coding-agent/src/modes/rpc/rpc-mode.ts -5 +18
- packages/coding-agent/src/modes/rpc/rpc-prompt-results.ts -1 +14
- packages/coding-agent/src/modes/rpc/rpc-types.ts -1 +9
- packages/coding-agent/src/modes/rpc/wire/frames.ts -2 +4
- packages/coding-agent/src/modes/rpc/wire/rpc-wire.generated.ts -2 +5
- packages/coding-agent/src/modes/rpc/wire/rpc-wire.schema.json -2 +15
- packages/coding-agent/src/modes/runtime-init.ts -3 +11
- packages/coding-agent/src/modes/setup.ts -1 +2
- packages/coding-agent/src/prompts/tools/task-summary.md -1 +1
- packages/coding-agent/src/sdk.ts -352 +186
- packages/coding-agent/src/session/agent-session-types.ts -4 +7
- packages/coding-agent/src/session/agent-session.ts -96 +420
- packages/coding-agent/src/session/cyber-policy-closure.ts -18 +67
- packages/coding-agent/src/session/model-controls.ts -9 +1
- packages/coding-agent/src/session/retry-fallback-chains.ts -9 +1
- packages/coding-agent/src/session/session-advisors.ts -183 +227
- packages/coding-agent/src/session/session-handoff.ts -2 +9
- packages/coding-agent/src/session/session-maintenance.ts -25 +135
- packages/coding-agent/src/session/session-tools.ts -2 +15
- packages/coding-agent/src/session/settings.ts -15 +7
- packages/coding-agent/src/session/turn-recovery.ts -933 +632
- packages/coding-agent/src/task/executor.ts -28 +37
- packages/coding-agent/src/task/index.ts -5 +0
- packages/coding-agent/src/task/persisted-revive.ts -2 +0
- packages/coding-agent/src/task/result-summary.ts -10 +5
- packages/coding-agent/src/task/spawn-spec.ts -25 +1
- packages/coding-agent/src/task/subagent-run-state.ts -13 +0
- packages/coding-agent/src/task/subagent-session-options.ts -8 +1
- packages/coding-agent/src/thread/services/runtime-remote.ts -15 +24
- packages/coding-agent/src/thread/services/runtime.ts -2 +7
- packages/coding-agent/test/advisor-auto-thinking.test.ts -14 +21
- packages/coding-agent/test/advisor/closed-route-hold.test.ts -71 +0
- packages/coding-agent/test/agent-session-cyber-policy-refusal.test.ts -262 +126
- packages/coding-agent/test/agent-session-prewalk.test.ts -3 +2
- packages/coding-agent/test/agent-session-retry-cap.test.ts -19 +16
- packages/coding-agent/test/agent-session-retry-fallback-alias-restore.test.ts -18 +12
- packages/coding-agent/test/agent-session-retry-fallback-usage-walk.test.ts -246 +73
- packages/coding-agent/test/agent-session-retry-fallback.test.ts -219 +109
- packages/coding-agent/test/cyber-policy-closure.test.ts -2 +4
- packages/coding-agent/test/extensibility/ext-model-query.test.ts -4 +10
- packages/coding-agent/test/sdk-late-usage-minimal.test.ts -1 +3
- packages/coding-agent/test/sdk-model-selection.test.ts -291 +269
- packages/coding-agent/test/session/infra-6974-append-only.test.ts -1 +0
- packages/coding-agent/test/task/persisted-revive.test.ts -4 +16
- packages/coding-agent/test/task/result-summary.test.ts -23 +3
- packages/coding-agent/test/task/subagent-revive-behaviour.test.ts -1 +7
- packages/coding-agent/test/task/subagent-revive-startup-fallback.test.ts -26 +17
- packages/coding-agent/test/task/subagent-spawn-spec.test.ts -3 +3
- packages/coding-agent/test/task/subagent-unavailable-model-session.test.ts -32 +27
- packages/coding-agent/test/task/subagent-unavailable-model.test.ts -54 +2
- packages/coding-agent/test/turn-recovery-replay-unsafe.test.ts -151 +9
- packages/tui/src/tools/task.ts -5 +1
- sdk/go/omp-rpc/wire.go -6 +14
- sdk/python/omp-rpc/src/omp_rpc/_wire.py -3 +9
- sdk/rust/omp-rpc/src/wire.rs -1 +13
- full2 at 03a0536d: 00 1095/0/6; 01 965/3/7 (over-window, snapcompact-budget: test fixes in 09a3c7c9; trigger-room 5094ms timeout; alone at head 4652ms pass, at ba438879 4457ms pass: load-sensitive near its 5 s limit).
- v6 ff to 09a3c7c9 (TestsV6 a60250c6 + 09a3c7c9). full3 at 09a3c7c9 running.
- TestsV6 green 09a3c7c9 (h20-a 801/0 types clean; h19-b at 03a0536d 1013/1 = 41 gateway; h19-c 3610/0/14).
- b48031d2: hop decides prompt inside runToolRegistryMutation (after in-flight absorb commits). Job integratorv6-infra-1.
- 2067fc24: automatic compaction loop asks #chooseSideRoute per candidate (TestsV6 note: context-full loop took no route choice).
- full2-02 Job deleted (superseded). sdk "keeps a requested auto level ... absent from the catalog" timed out at 5004 ms in full2-02 under load (3.6 s alone earlier).
- full3 at 09a3c7c9: 00 1095/0/6; 01 968/0/7; 02 1042/2/83 (41 x2) check:types 0.
- infra-1 at b48031d2: 41 still fails (both). basediag (fd909183 on ba438879) and headdiag (532cb9bc buffered) Jobs running.

## STATE at 15:06Z (pod replaced 15:34Z) — resume here
legion/LINUX-2309-v6 = 2067fc24 (pushed; = 09a3c7c9 [TestsV6 green 09a3c7c9 incl. rows fa33e5bd] + b48031d2 + 2067fc24).
DONE: source items 14 x2, 45, 46 (advisor :auto), Esc isTerminal, remote compaction guard (model required), dead host method,
docs/tools/task.md, auto compaction route choice (2067fc24). 18/47/45-turn3/over-window/result-summary/snapcompact-budget = test-side, fixed by TestsV6.
Full list at 09a3c7c9 (full3-00/01/02): 1095/0/6, 968/0/7, 1042/2/83 + check:types 0; only failure 41 (infra-6974 gpt-6.2-sol x2).
LEFT:
1. 41: headdiag-1 (532cb9bc) shows: a prompt refresh R fires after the failed request; at base R lands after the hop (record
   site hops synchronously) and renders the route (Model: gpt-6.1-sol); at head R lands before or after the run-boundary hop
   (timing): before -> renders 6.2 (no-op), hop keeps the Model line (retryFallback) -> fallback names 6.2 -> snapshot diff.
   Job integratorv6-headdiag-2 (diag 8807c3bb on legion/LINUX-2309-v6-integ-diag) prints R's caller ("refresh"/"session.refresh"
   lines, buffered, printed at drive end). Then: make R's effect land after the hop (or re-run R at #installRoute), keep
   "keeps the rendered system prompt across a retry-fallback hop" (agent-session-retry-fallback.test.ts:986) green.
   f26dd79d/b48031d2 (unsent-prompt rule + serialization) did NOT fix it: in the failing flow the prompt at the hop was sent.
   Consider reverting b48031d2/f26dd79d if the real fix makes them unnecessary.
2. Full list (list via SrcV6/make-list.sh, split -n l/3, part 02 --check) at the final head until green; then squash.sh <green>,
   force-push with lease on 2067fc24 (or later pushed head), final report.
3. Controls: row files unchanged since 8e65d4c8 -> RowsV6 final controls stand (ctl-*-final: ba43 080749c1 1/16, 7f9a eab14c27 7/24,
   d7d6 28576585 7/27, 756d f01a47d6 9/32). Rows at head 72/0 (rowsv6-head-21 at fa33e5bd).
Running Jobs at 15:06Z: integratorv6-headdiag-2 (diag only), integratorv6-basediag-1/-2 (diag only, base fd909183). Nothing else.
- 41 ROOT CAUSE (integratorv6-headdiag-2, diag 8807c3bb): R is the SECOND settings-change refresh of changePersonality
  (the settings listener at sdk.ts:5775 queues refreshBaseSystemPrompt({settingsChange}) behind the registry-mutation tail; OpenAI
  is not prefix-bound so it renders directly). It renders whatever model the agent holds when it gets the lock: at base the
  record site hopped synchronously first, so R rendered gpt-6.1-sol (the snapshot); at head the hop is at the next run's
  boundary and R usually renders first (gpt-6.2-sol, same bytes as the sent prompt), then the hop keeps the prompt (retryFallback
  rule, unit test agent-session-retry-fallback.test.ts:986 requires keep). Racy at head (gateway passed in headdiag-1).
  Plan: make it deterministic: in AgentSession #chooseRoute, before answering a route other than the serving one, await the
  registry-mutation tail (queued prompt refreshes finish on the old route), then the hop keeps the prompt; revert f26dd79d and
  b48031d2 (unneeded); ask TestsV6 to update the two infra-6974 snapshot entries (gpt-6.2-sol gateway / api.openai.com fallback
  request: Model line names gpt-6.2-sol, the kept prompt) with that reason. Alternative if Router2309 prefers base bytes: none
  deterministic without breaking :986.
Running at 15:07Z: integratorv6-headdiag-2  (diag only; safe to ignore)
- 15:09Z: integratorv6-headdiag-2 finished (both gpt-6.2-sol variants fail; confirms the 41 root cause above). No Jobs running.
