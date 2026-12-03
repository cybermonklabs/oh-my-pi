# SrcV6b notes (LINUX-2309 v6, step 2: compaction, modes/ readers, docs)
Work tree /legion/scratch/tmp/r2309w/v6-src2, branch v6-src2, pushed to legion/LINUX-2309-v6-src2.

## Item 1: compaction the chain reads (6b7363d6; SrcV6 merged at 45735a35)
- SessionMaintenanceHost.routeReaders?() (binding in agent-session.ts by SrcV6, a94bf4b6): routeCandidates(requested).map(model).
- `#compactionSettings`: drops `remote` from methodOrder when a reader cannot replay the active model's remote compaction (canReplayRemoteCompactionFrom); `remote` alone -> ["soft"].
- `#compactionWindow`: smallest window among live model + readers; threshold, recovery band, snapcompact budgets, speculation use it; overflow detection keeps the live window.
- Armed remote speculation invalid once the order dropped remote.
- fitContextToRoute kept for sessions compacted before the rule.
- Job srcv6b-c1 at 6b7363d6 (--check): compaction-chain-reads 3/3 pass; remote-compaction-switch 4/4; model-route-run-boundary 3/3; compaction-speculation 9 pass 22 fail (its host lacks chooseSideRoute since 89d3a4c9; same failures in testsv6-h7-b at 3c2c43ec: TestsV6's file). Types: only test files (TestsV6).

## Item 2: modes/ readers (requested = chooses a model; serving = shows what serves)
Requested:
- interactive-mode #applyPlanModeModel (pre-plan capture + transition), #reapplyPlanModeModelOnRoleChange, #restorePlanPreviousModel compare, #tearDownPlanMode rollback state + compare, #getPlanApprovalContextUsage (execution model), approve-and-compact readerModel, vibe getActiveModelString (worker inheritance; was already requested).
- selector-controller: agents dashboard activeModelPattern (agent inheritance), model picker current/taskSelector (viewed), default-role live compare, model hub currentSelector.
- command-controller fork-in-terminal child --model (formatModelStringWithRouting: keeps @upstream).
- tan-command-controller clone model.
- acp-agent config options current model + thinking reasoning gate.
- setup.ts getModels().current.
- rpc-mode openRpcSession compare (route strings) before setModel; config_update model.
Serving:
- selector-controller settings selector `model` (snapcompact auto shape of the active route), /usage currentProvider (active account).
- command-controller /session Provider section (provider details of the route serving), Append-Only status, /context guard.
- composer-prediction (presence + telemetry label of the side request), omfg presence guard, btw-controller + rpc-btw presence guards (side turns serve on the serving route).
- extension getModel bindings (extension-ui-controller x2, runtime-init, acp): ctx.model / ctx.models.current() = serving (SrcV6's decision).
- rpc-mode get_state.model (state shows what serves).
- RPC set_model handler writes requested via setModel; returns the model set.
Not changed (not my files): status line threshold marker (tui component + session/context-usage-runtime) still shows the serving model's threshold, not the chain's.

## Stopped at budget (head ce2950f2 = 567a3e50 merged with v6 2a8d97d2; SrcV6 told)
- 567a3e50: modes/ readers + docs (settings.md, non-compaction-retry-policy.md, advisor-watchdog.md, extensions.md).
- No Job at 567a3e50/ce2950f2 yet: run `run-omp-tests.sh --check ce2950f2 srcv6b-m1 test/compaction-chain-reads.test.ts test/interactive-mode-plan-review.test.ts test/rpc-open-session.test.ts ...`.
Left: sdk.md (resume()/sendCustomMessage throw ModelCooldownError, stop fields; line 278 origin text says outside input ends the hold: wrong now), rpc.md 367 (model_cooldown/context_overflow codes; cyber_policy text), compaction.md (chain-read paragraph after line 66), CHANGELOG entry (Breaking Changes: fallbackRevertPolicy removed, per-run route, cooldowns, recordFailure/cooldownUntil, model_cooldown/context_overflow, maxDelayMs bound).

## Continued (Router2309's order)
- 224b935a: sdk.md (route stops, ModelCooldownError, origin text), rpc.md (model_cooldown/context_overflow, cyber_policy text), compaction.md (chain-read rule), CHANGELOG entry (Breaking Changes).
- Head fa935021 (merged v6 6e200b45), pushed, SrcV6 told. Job srcv6b-m1 at fa935021 (--check; compaction-chain-reads, interactive-mode-plan-review, rpc-open-session).
- Status-line threshold marker left as it is (Router2309's ruling).
