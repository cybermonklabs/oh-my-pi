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

## State at c0130650 (pushed legion/LINUX-2309-v6-tests; merged v6 84691513)
- Jobs: testsv6-base-{s1,s2,x} (db78ab48 baseline), testsv6-base-cyber/cyber-2/r1 (hung in cyber file, deleted),
  testsv6-r2 at 5d52b623 (--check): 510 pass / 107 fail, check:types 2 errors in subagent-revive-startup-fallback (fixed since),
  testsv6-cyber-3 at 0728ef32: 36 pass / 3 fail (key error text, fixed in c0130650). Cyber file + infinite-retry pass there.
- SrcV6 fixed: 1 (runner fake), 2 (keyless none), 3 (absent model = chain), 4 (saga holds walked routes), 10 (route stop
  no queue drain: the hang). Pending at SrcV6: 5 (pass-over reason), 6 (notice after setModel), 7 (prompt re-render on return),
  8 (usage read dedupe, counts kept), 9 (:auto entry), 11 (subagent error = route stop reason), 12 (advisor context promotion
  writes requested).
- Left: rerun full list at head; remaining failures in agent-session-retry-fallback (~25 unread: credit redemption,
  refusal walks 6183/6322/6425, context-fit 7699/7962/8146, suppression 9053, saga write 9590, advisor hop 3700),
  usage-walk (26; rewrite pins/model_change/levels), sdk-model-selection (13 at r2), persisted-revive (22 at r2, not the
  runner fake; unread), aside-trigger-turn (3), advisor-auto-thinking (2, after 9), advisor-fallback-alias-cooldown (1),
  retry-cap OpenCode Go (1), prewalk /new (1), wire-retry-requests (2), subagent-revive-behaviour (1), sdk-late-usage (1),
  packages/agent tests (all passed at baseline).

## Continuation (Router2309: go on)
- c0130650 full list: h1-a 742/63 fail, h1-b 759/39 fail/7 skip, h1-c running. sdk-1 at a6041bc3: 164/29.
- a6041bc3: sdk helper mocks the retry clock once per test; key text "No API key found for runtime-provider";
  persisted-revive asserts carry result.error (found: fake registry lacks selectorSuppression).
- fece1512: persisted-revive fakes add selectorSuppression; wire-retry + revive-behaviour reset cooldowns between cases;
  closure script ends mine's hold by its clock; usage-walk first three tests rewritten (model_change records only
  requested; returns to primary after cooldown; next fallback at requested effort); prewalk on-fallback effort = requested;
  sdk-late-usage switches via session.setModel. Job testsv6-h2-fix running.
- Findings 13-20 sent to SrcV6 (no-reasoning route keeps effort; pooled reject; auth fallback w/o role; held subagent served
  on parent; absent+empty chain not refused; depleted fallback served; revived old-transcript level (question);
  prompt no longer rejects No API key (aside)).
- Remaining usage-walk failures (22) mostly old walk specifics (check before a model call, credit targets, long usage
  limit provider exclusion); need SrcV6's 5/8 first, then per-test reading.
- c0130650 part C (extras + agent, --check): 3607 pass / 3 fail / 14 skip, check:types clean.
- 9ed62dfa: spawn spec test expects no startupFallback part. 6ec0a34e: recording-session registry fake gets
  selectorSuppression (the 22 persisted-revive failures were this). testsv6-h2-fix at fece1512: 266/24 (22 of them the fake).
- Finding 21 sent (cold revive requests the chain model). Head 6ec0a34e not green; nothing run at 6ec0a34e yet.
- 3b7e8f30 = 6ec0a34e + v6 ce791f67 (5,6,7,9,11,12,13 fixed; 8,14-21 pending). Detached Jobs testsv6-h3-{a,b,c} running -> h3-*.out (a=l1.txt, b=l2.txt, c=extras+agent --check).

## Round 3 (after 3b7e8f30)
- h3 at 3b7e8f30: a 753/52, b 790/8, c 3610/0/14 (check:types: source error turn-recovery.ts:2567, sent to SrcV6).
- Commits: 7b8c2f34 (refusal walks restart on requested model [SrcV6 q22]; refresh keeps cooldown; OpenCode Go from role
  primary [q23]; model_change only requested; attribution test maxDelayMs 1000), 931d7c95 (usage-walk: removed
  "keeps the walk's chain after a switch…" and "makes no switch, and pins the fallback in use…" — pin/recorded chain
  deleted), 8589fd2f (advisor-auto-thinking: revert-policy rows -> 2 rows with return; afterEach clears cooldowns;
  advisor-fallback-alias-cooldown maxRetries 0), 38fce31b merge v6 3193f8df.
- Findings 24-33 sent (new-session notice; return effort after no-reasoning route; advisor reason; context fit q27;
  credit/listener order q28; hard error wait q29; reserve policy in admits 30; spent credit target hold 31;
  long usage limit provider 32; advisor :auto follows primary 33).
- Jobs h5-{a,b,c} at 38fce31b running.
- h5 at 38fce31b: a 759/43, b 793/5/7 skip, c 3610/0/14 + check:types clean.
- e5f3a67c merge v6 1279414f; 87b0238a: result-summary drops resolvedModelFallbackReason (SrcV6 request), unavailable-model
  drops the field assert, usage-walk wrap-around test removed (SrcV6 32).
- h6 at 87b0238a: a 762/39, b 793/5/7 skip, c running. 24/25/28/34 pass. New regression 36 (advisor Codex 429 strikes) sent.
- Pending at SrcV6: 8, 14, 15?, 18, 19, 20, 21, 26, 27, 29 (same-turn wait), 30-33, 36, aside Esc isTerminal, advisor hop.
- h6-c at 87b0238a: 3610/0/14, check:types clean.
- c013f09b merge v6 89d3a4c9 (36 reverted, side requests routed, fallbackRevertPolicy removed, 15 ruling: empty own chain
  keeps the parent last). 3c2c43ec: revert-policy setting lines removed from tests (also session/infra-6974-append-only);
  empty-own-chain sdk + spawn tests now expect the parent's model. Jobs h7-{a,b(+infra-6974),c} at 3c2c43ec.
- 3f82fbab: compaction-speculation fake host gets chooseSideRoute (22 failures were that). cac72c1d: ruling 19 test removed.
- 5113af6b = merge v6 45735a35 (27 fit pass-over, 15 in source, routeReaders). Jobs h10-{a,b,c} running.
- infra-6974-append-only "model-switch retry.fallbackChains / gpt-6.2-sol (gateway|api.openai.com)" fail at db78ab48 too
  (diag branches legion/LINUX-2309-v6-tests-diag-{head,base}; printed control bodies identical base vs head) -> checking ba438879
  (Job testsv6-infra-sami).
- h10 at 5113af6b (45735a35): a 771/30, b 788/16 (regressions 37 order, 38 model-route-run-boundary), c 3609/1 (40), types clean.
- infra-6974 diff found (finding 41): fallback request's system prompt "- Model:" names the requested model, not the route.
- 441c7724 merge v6 9f8ff29d (37-40, 30, 31; 8 reverted). e18c8692: usage counts +1 (hook read). Jobs h11-{a,b(+infra,cold),c}.
- h11 at e18c8692: a 781/20, b 1007/7/7 (incl. infra + cold-entries), c 3610/0/14 types clean.
- 3cc4b283 merge v6 2a8d97d2 (rows merged, 29, 41). 4fd54748 usage lists; 18138fe6 rulings 26/30/31/42/43 rewrites.
- Regression 44 sent (installed role chain lost default chain). Jobs h12-{a,b,c} at 18138fe6.
- h12 at 18138fe6: a 791/10, c 3610/0/14 types clean; b not read (Job testsv6-h12-b).
- efc058f1 ruling 44 rewrite; ff5ca003 merge v6 a2045e0f; then long-limit rows (ruling 30) + hop `from` level back.
- STOPPED (budget). Remaining: subagent-revive-behaviour retry test (21): SrcV6 ruled by design (warm wake's model-cooldown entry is read back by the cold revive); move the clock past the deadline (vi.spyOn(Date,"now") offset during the cold wake) or assert the chain route. Over-window test (43) timed out at 5 s in h12-a: needs reading (likely the run waits on the compaction). Usage-walk 492 (fail-closed reserve, fixed by SrcV6 626cc25a?), 1066 (re-ask offered list), 1852 (Fable unpinned: prompt did not settle). aside Esc isTerminal, advisor-auto-thinking 292 (33, maybe fixed), sdk 14/18 + pooled empty-chain.
- h12-b at 18138fe6: 1007/7 fail/7 skip (see h12-b.out)
- 23f3b7ee revive clock +1h (21). 69b1bdcb Fable row: maxDelayMs 1 s (hang was the router's cooling wait on a frozen clock).
- Bug 45 sent to IntegratorV6 (reserve approval not cleared when the post-failure route passes over a depleted candidate).
- diag-ow (branch legion/LINUX-2309-v6-tests-diag-ow, 9efd5f53): over-window test events, Job testsv6-diag-ow2.
- Jobs h13-{a,b,c} at 69b1bdcb.
- h13-a at 69b1bdcb: 796/5 (auto-thinking 292 = bug 46 sent; aside Esc = IntegratorV6; usage-walk 493 fail-closed, 1066 = bug 45; over-window).
- diag-ow: over-window hang = compaction summary via real streamSimple (no sideStreamFn in test). Fixed at 30d7b933 (+ fail-closed row rewrite).
- IntegratorV6 owns source now; it will push requestRemoteCompaction opts.model: then add model to packages/agent/test compaction-pause-hold.test.ts :108 :182 :210, dispatch-site-probe.test.ts :351.
- Job testsv6-h14-fix (3 files) at 30d7b933; h13-b, h13-c running at 69b1bdcb.
- diag-rv (bffb7505): finding 21 was a test race — the warm wake records its 503 after its first request; the clear ran before it. No model-cooldown entry in RetryCold's transcript. afd200bb: wait warm idle, then clear (clock move removed).
- h14-fix at 30d7b933: fail-closed row has no retry saga (retryEnds []); over-window: follow-up gets no primary request (context_overflow or compacted) -> assert ruling outcomes only. b2c06216: agent tests pass model to requestRemoteCompaction.
- Bug 46 sent (advisor :auto level change without a move not applied to the run: agent.ts #chooseRunRoute :1588).
- Jobs h15-{a,b,c} at afd200bb (v6 a2045e0f).
- h15-a at afd200bb (v6 a2045e0f): 797/4 (1066 bug45, auto-thinking bug46, aside Esc: fixed in 2b6aec7c?; over-window lastRouteStop undefined -> dropped the conditional at 9ebbf5dc).
- 47fdb320 merge v6 2b6aec7c (14x2, 45, 46, remote compaction model). 723df86e replay-unsafe fixture drops setModelWithProviderSessionReset. 9ebbf5dc over-window.
- Jobs: h15-b/c at afd200bb, h16-c at 723df86e, h16-a at 9ebbf5dc. Still need h16-b.
- h15-b at afd200bb: 1010/4/7 (revive passes now; 18, 14x2, 41 = source/IntegratorV6). h16-c at 723df86e: 3610/0/14, types fail only on the line removed at 9ebbf5dc.
- h16-a at 9ebbf5dc (v6 2b6aec7c): 797/4 — 1063 primary cooling (fixed 23179052: clock +1h), auto-thinking (IntegratorV6 next push), aside Esc (IntegratorV6), over-window TIMEOUT again at 2b6aec7c (diag testsv6-diag-ow3).
- 8787be75: sdk afterEach clears fixtureModelRegistry cooldowns (18 is test-side per IntegratorV6 diag).
- diag-adv: main session's level returns to high after a prompt following setThinkingLevel(medium) -> bug 47 sent to IntegratorV6 (advisor :auto follows it correctly).
- diag-ow3: at 2b6aec7c the threshold compaction's side route waits on the primary's 200 ms cooldown under a frozen Date.now -> d4857aa4 clock with offset.
- Jobs h17-{a,b,c} at d4857aa4 (v6 2b6aec7c + all my fixes).
- STATE 14:50Z: branch head d4857aa4 pushed (clean tree). Running Jobs testsv6-h17-{a,b,c} at d4857aa4 (logs h17-*.out here). Pending source (IntegratorV6): 46/47 (advisor/main level), 41 (infra-6974 snapshot), aside Esc isTerminal. Test-side all addressed; verify with h17. When h17 shows only source-owned failures: send IntegratorV6 the SHA.
- h17-a at d4857aa4: 798/3 (over-window still times out -> diag testsv6-diag-ow4 at diag branch; aside Esc + auto-thinking = IntegratorV6).
- merged v6 fa33e5bd (Esc fixed); advisor test on haiku (47 test-side). Head 4bb45d1569.
- h17-b at d4857aa4: 1012/2/7 (only 41 infra-6974, IntegratorV6). h17-c: 3610/0/14, check:types clean.
- 4bb45d15 = merge fa33e5bd + advisor on haiku. Jobs: h18-a at 4bb45d15; diag-ow5 (source logs in chooseSideRoute + compaction loop) on diag branch.
- h18-a at 4bb45d15: 800/1 (only over-window).
- merged v6 03a0536d00 -> head 03a0536d00; diag-ow6 (rescue tier logs) running.
- a60250c640: result-summary self-closed regex, snapcompact-budget requested model (IntegratorV6 full-list items 1,2).
- diag-ow6: threshold compaction (chain's smallest window) calls compact() directly with real streaming -> hang. 09a3c7c939: compact spy.
- h19-c at 03a0536d: 3610/0/14, types clean. h19-x (result-summary, snapcompact-budget, trigger-room) at a60250c6: 48/0.
- h19-b at 03a0536d: 1013/1/7 (only 41 gateway variant, IntegratorV6).
- h20-a at 09a3c7c9 (--check): 801/0, types clean. GREEN except 41 (IntegratorV6). Sent SHA 09a3c7c9 to IntegratorV6.
- DONE 15:2xZ: green SHA 09a3c7c9 sent to IntegratorV6 (only 41 remains, theirs). changed-tests.md final.
