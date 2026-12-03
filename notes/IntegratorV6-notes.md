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
