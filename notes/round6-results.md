# Round 6 results (integrator's record)

## capture (writers note: auto-learn capture agent routed)
- branch legion/LINUX-2309-v6-wip-capture; rows commit f97059dd (control at 9aa51ddd), head 5cb0c95d.
- rows: test/model-route-rows-round6-capture.test.ts (2 rows).
- r6capture-ctl-1 (linux-2309-omp-test-96dqd) at f97059dd: 0 pass 2 fail. Row 1: no request at all (the guard
  refused the capture's call to cooling Sol; it did not wait). Row 2: calls [openai/gpt-6.2-sol] (the capture asked
  for its cooling route; the guard refused it).
- r6capture-head-1 (linux-2309-omp-test-dk4gc) at 5cb0c95d --check: 26 pass 0 fail (rows + autolearn-controller),
  check:types 0 (5,573 files).
- fix: AgentSession.chooseReplayRoute (router over the one source route), AutoLearnCaptureRunnerOptions.routeHook,
  sdk.ts passes it.

## side (findings 17, 18) — R6Side report
- branch legion/LINUX-2309-v6-wip-side head daa12bfd; control (rows only) 6e855600.
- r6side-5 (linux-2309-omp-test-pl57j) at control: 0 pass 8 fail. head r6side-6 (linux-2309-omp-test-wnnxd) --check 77 files:
  880 pass 11 skip 80 fail, check:types 0; all 81 row tests pass. 80 existing failures also at 9aa51ddd (r6side-3,
  linux-2309-omp-test-f8469: 871/81): 68 agent-session-message-pipeline.test.ts + 12 agent-session-side-state.test.ts
  (their registry stub lacks selectorSuppression -> ModelRouter.cooldown TypeError). => member regression vs ba438879,
  outside the 228 list: integrator to fix the stubs and check ba438879.
- 17 start: rows file :149 (handoff, branch summary, side turn) expected [sol], got [opus]. Fix #chooseConversationSideRoute
  (agent-session.ts:5056) from #requestedModel; side turn 16827, branch summary 18218, handoff host 4326; session-handoff.ts:51,131.
- 17 build: row :162 (GLM owned dialect -> Sol native tools: expected ["note"] got []; reverse expected [] got ["note"]).
  Fix Agent.buildSideRequestContext(llm, {model?, systemPrompt?}) agent.ts:1259; callers 16887/16889, session-handoff.ts:165,
  compaction live provider context agent-session.ts:4190.
- 18: rows :186 (manual, automatic: expected sonnet at once, got mini after 2 s wait), :231 (earliest deadline: expected sonnet 1h, got mini 2h).
  Fix #chooseSideRoute(models, signal, tried) agent-session.ts:4997 + #sideRouteRequest 5024; session-maintenance.ts 509, 4022, 6242.
- changed existing test: compaction-speculation.test.ts host stub signature. Docs: non-compaction-retry-policy.md,
  handoff-generation-pipeline.md, compaction.md.

## advisor (finding 11 = earlier 14; writers session-advisors 2018, 2473-2475) — R6Advisor report
- NOTE: the subagent's result says served by model-gateway/gemini-4-neon:high (fallback from claude-opus-5-5). Record in reply.
- branch legion/LINUX-2309-v6-wip-advisor head e5ffb397; control 822f0c46.
- control r6advisor-4 (linux-2309-omp-test-dfjqf):
  - row :57 (blocked batch, 600 ms outage, 100 ms bound): fails at :81, advisor requests [anthropic/claude-sonnet-4-5] (the 1 s generic retry sent it).
  - row :88 (B's insufficient_quota stop text): fails at :110, markReached called once (A's provider marked).
  - row :124 (promotion writes live model): fails at :155, moves [{from opus-5-5:medium, to opus-4-5}].
- fix: advisor/runtime.ts:1407-1408,1450-1462 throws ModelCooldownError(routeStop), batch ends, no retry, no onTurnError;
  session-advisors.ts:2204-2210 recovery only for provider failures of sent requests; #setAdvisorModel removed;
  promotion :2448-2463 writes advisor.requested only; #maintainAdvisorContext :2542-2554 reads the target without mutating.
- writers left: session-advisors.ts:1485 (new Agent initial model), agent.ts:1590 via hook 1734-1737 (#installAdvisorRoute mirrors advisor.model = change.to :2188); requested: :1722 setup, :2459 promotion.
- head r6advisor-5 (linux-2309-omp-test-kmmsc) --check: 535 pass 0 fail 2 skip (pg/mysql, same at 9aa51ddd r6advisor-2); types 0.
- docs: advisor-watchdog.md:65,405.

## startup (findings 5, 8; earlier 11 default role, earlier 15 no-source task, earlier 16 late discovery; child @upstream note) — R6Startup
- NOTE: served by model-gateway/gemini-4-neon:high (fallback).
- branch legion/LINUX-2309-v6-wip-startup head 47a36d1e; control 5cdfe2f7; 756d control 7f2481a7.
- r6startup-3 (linux-2309-omp-test-hpw5m) at control:
  - 5 default role row :97: expected [sol, opus] got [sol, sol] (B substituted, saved, A's later key ignored).
  - 5 task row :118: expected savedDefault/spawn mock-a/route-a, got mock/route-b.
  - 8 row :136: SessionModelRestoreError "Could not restore model route-rows-late/late-model" at sdk.ts:3474.
  - child @upstream row :163: expected glm-4.7@cerebras, got glm-4.7.
- R5 row 15 rewritten (:420, helper test/helpers/model-route-rows-startup.ts): r6startup-4 (linux-2309-omp-test-sh2zp) at 756d44ac ctl fails (exitCode 1, empty chain refusal); passes at 9aa51ddd and head.
- fixes: sdk.ts:3814-3867 tryResolveDefaultRoleFallback keeps A; executor.ts:4732-4745 firstListed over enabled catalog;
  sdk.ts:2473-2483 restoreSessionSelector re-resolves primary; sdk.ts:2796-2799 getActiveModelString with routing.
- head r6startup-7 (linux-2309-omp-test-r782t) --check 20 files: 430 pass 10 skip 0 fail; types 0. baseline r6startup-6 (wjpkm) 426/4 (new rows only).
- docs: non-compaction-retry-policy.md:43, settings.md:621.

## cooldowns (findings 6, 10; R5 rows 1, 7, 13) — R6Cooldowns
- NOTE: served by model-gateway/gemini-4-neon:high (fallback).
- branch legion/LINUX-2309-v6-wip-cooldowns head 4757530c; control 3e721232; 756d ctl 052e639f. Helper added test/helpers/model-route-rows-thread.ts (joinWorker).
- r6cooldowns-4 (linux-2309-omp-test-tz6w6) at control 9aa51ddd:
  - 6 row :42: error "No API key found for anthropic...", routes [] (expected [sol]).
  - 10 threads row :64: first [sol], sibling [sol], worker undefined (expected [opus],[opus], recorded).
  - 10 transcripts row :102: resumed requests [sol] (expected [opus]).
  - R5 row 1 (:88, two joined registries): routes [SOL, OPUS, SOL, OPUS] at 9aa51ddd; at 756d (r6cooldowns-ctl3, linux-2309-omp-test-7bncv) [SOL, OPUS, SOL, SOL].
  - R5 row 7 (:247): fails at 756d (4th request to sol, not sonnet); passes at 9aa51ddd.
  - R5 row 13 (:419): fails at 756d ("still waiting"); passes at 9aa51ddd.
- fixes: turn-recovery.ts:3080-3090 hasRouteWithoutKeyOf(keyless) (caller agent-session.ts:12133); model-registry.ts:4820-4825
  #keepLaterCooldown in suppressSelector :4812-4817 and #applyMirrorChange cooldowns :896-900, clearCooldowns change :901-903,4874-4878,4955;
  model-router.ts:192-205 recordFailure calls onRecord with the holding cooldown.
- head r6cooldowns-5 (linux-2309-omp-test-rnftg) --check 24 files: 896 pass 2 fail (model-registry-refresh-slices 5 s timeouts, also at 9aa51ddd; alone 15/15 r6cooldowns-7 lschw); types 0.
- agent-session-prompt-abort-race.test.ts fails 3/12 at head (r6cooldowns-6 b8mq2) and at 9aa51ddd: CHECK at ba438879.
- docs: non-compaction-retry-policy.md:54,321.

## boundary (findings 1, 2 = earlier 4, 3, 16; R5 rows 4, 21; writers 5132, 9312, 16233, 19464) — R6Boundary
- NOTE: served by model-gateway/gemini-4-neon:high (fallback).
- branch legion/LINUX-2309-v6-wip-boundary head 032fca8f; control 232febc3 (r6boundary-4, linux-2309-omp-test-fwcnz: 22 pass 9 fail);
  756d ctl 52a9b183 (r6boundary-2, linux-2309-omp-test-qd88w: 2/22; R5 rows 4, 21 fail).
- 1: row :71 got [opus, mini, mini] (want [opus, opus, mini]); R5 row 21 (:575) compacting run sent [sol, mini] (want [sol, opus]).
  Fix: #serveRequestedModel skips while streaming (agent-session.ts:5156-5165); Agent fixes run.model (agent.ts 465-468, 641,
  1613-1630, 2407-2409, 2529, 2551-2565, 2598, 2865); prewalk hands off at a run boundary (types.ts:521-527 endsRunAfterTurn,
  agent-loop.ts:1447,1943, agent.ts:1767 endRunAfterTurn, prewalk.ts:111,413, agent-session.ts:1403,3292-3295,6702-6703,6812-6817).
- 2: R5 row 4 (:131) pendingRun [mini] (want glm@together); row :109 routes [opus] (want [mini]). Fix #chooseRoute loops when requested changed (5029-5052).
- 3: rows :138 (extendedContext: requested became gpt-5.6-terra), :167 (prewalk restored opus). Fix #reapplyContextWindowPolicy
  refits separately (16302-16343); prewalk host model() reads #requestedModel (3258).
- 16: rows :202 (reasoning high, want low), :224 (disableReasoning true, want false), :242 (receipt high, want low). Fix
  #candidateLevel 5059-5066, #routeChoice 5072-5082, #serveRequestedModel 5163, #applyThinkingLevel 5179-5192 (model-controls.ts
  170,217,286,294,582,607,765); agent.ts 1618-1621,2558-2562; turn-recovery.ts servingThinkingLevel 401,823-825,846,942,965.
- writers: refitModel (agent.ts:471-483,1752-1759) used at agent-session.ts:9389, 16317, 16339, 19571, agent.ts:1778; setModel left:
  agent.ts:1624, agent-session.ts:5162, refit internal agent.ts:1755; outside slice: 17482, 17662 (candidates slice), guest.ts:862.
- head r6boundary-5 (linux-2309-omp-test-dp2lr) --check: 924 pass 0 fail, types 0. Tests adjusted: slash-commands/effort.test.ts:45, plan-autosave.test.ts:186. Docs: prewalk.md 58, 62.

## stops (findings 12 = earlier 8, 13 = earlier 19, 14, 15; earlier 10; R5 row 22) — R6Stops
- NOTE: served by model-gateway/gemini-4-neon:high (fallback).
- branch legion/LINUX-2309-v6-wip-stops head a765021a; control d52e8b4c (first rows commit 34b35f27 for older-base controls).
- earlier 10: helper observe drops replies (:396-412), terminalTurn (:545-554); row (i) model-route-rows.test.ts:363-382 and R5 row 10
  (:299-314) pass at ba438879 (srbhm), 7f9a840a (7ctpw), d7d62f1e (45hn2), 756d44ac (ztwqs), 9aa51ddd (bljjq); fail at mutant-1
  a6a058be (hw7qc: +3 Sol requests) and mutant-2 eb74ac29 (9kncf: Expected "error", Received undefined); old rows pass both mutants (m8nvq, wv7ps).
- R5 row 22 (:634-647) field asserts: fails at 756d (ztwqs), passes at 9aa51ddd and head.
- r6stops-2 (linux-2309-omp-test-hmc9k) at control: 12 row :62-99 fails :96 (delivered true); 13 row :102-122 fails :118 (file not on disk);
  14 steer :125-143 fails :139 (started false), aside :145-195 fails :186 (agent_end not terminal, no session_settled);
  15 row :199-229 fails :226 (stdout printed the earlier reply).
- fixes: types.ts:2258-2271,2515-2526 sendMessage Promise; loader.ts:408-416; runtime-init.ts:415-416; extension-ui-controller.ts:1766-1781;
  acp-agent.ts:3380-3387; agent-session.ts:6647-6654 ensureOnDisk on route-stopped agent_end; :12931-12933 explicit steer clears
  #routeStopped; :3039-3041 #ircContinuationWillFollow false when route-stopped; print-mode.ts 8,292,360-362,512,606-626,699-710.
- head r6stops-head3 (linux-2309-omp-test-c9wt5) --check 29 files: 484 pass 0 fail, types 0. agent-session-queued-policy.test.ts
  5 fails + hang at head and 9aa51ddd (584t6): CHECK at ba438879.
- docs: extensions.md:345-352, cli-reference.md:244-249.

## candidates (findings 4, 7, 9; writers 17386, 17566; worker handles) — R6Candidates
- branch legion/LINUX-2309-v6-wip-candidates head f0e96fd1; control 59895549 (r6candidates-1, linux-2309-omp-test-fc2xs: 0 pass 6 fail).
- Its full report did not reach the integrator (only a final note): read history://Member2309r6.R6Candidates for rows, failures, fixes.
- Open: run jobrunner/r6candidates-filesB4.txt (53 switchSession test files) at f0e96fd1 (label r6candidates-7) and at 59895549
  (r6candidates-8) and compare; agent-session-acp-permission.test.ts hangs at 9aa51ddd too (excluded); 6 ACP-permission fails at both.
- (from history) model: no fallback tag (Claude Opus 5.5). Rows in test/model-route-rows-round6-candidates.test.ts, r6candidates-1 at 9aa51ddd:
  - 4 two sessions one Settings :79: first session went to C (got openai/gpt-4o-mini, want openai/gpt-6.2-sol).
  - 7 switch into Y keyless A :97: "Could not restore model anthropic/claude-opus-5-5. Use --model to choose a model."
  - 7 switch into Y with recorded cooldown :116: routes [sol] (want [opus]).
  - 7 rolled-back switch :144: requested gpt-4o-mini (want opus), routes [gpt-4o-mini] (want [sol]).
  - writers note, worker handles :171: both handles report opus (serving) as requested.
  - 9 warm revive :218: "No API key found for keyless-a", exit 1, no request.
- fixes: TurnRecovery.modelCandidates turn-recovery.ts:806-817, laid over chains 2472-2486, tail 2622/2640; retry-fallback-chains.ts:285-320;
  session:list no longer written to caller Settings (spawn's subagent:<id> role stays, sdk.ts:3684-3686); routeTail removed (sdk.ts:5560,
  agent-session-types.ts:279-284); switchSession reads Y's candidates + cooldowns (agent-session.ts:17307-17312 at slice head), keyless listed
  primary (17657-17665), candidates for the requested model (17344-17349); rollback restores requested + candidates + exact previous route;
  revive keeps transcript candidates (sdk.ts:2432-2440); worker handles publish requestedModel (session-mirror.ts:75-79,400;
  session-publisher.ts:92; peer-agent-session.ts:137; remote-agent-session.ts:547).
- head r6candidates-2 (linux-2309-omp-test-xg9xq) --check 28 files: 1928 pass 0 fail, types 0.
- docs: non-compaction-retry-policy.md, session-switching-and-recent-listing.md, session-operations-export-share-fork-resume.md.

## integration (Member2309r6)
- ab52f251 + 23fdc3c8 + 32acad34: registry stubs gain selectorSuppression in side-state, message-pipeline, tool-rebuild-skip,
  triggered-custom-message, acp-permission, queued-policy (all pass at ba438879: r6int-ba43-pipeline, r6int-ba43-cand1, r6ba43-acp
  linux-2309-omp-test-tzp58 51/0, r6ba43-qp linux-2309-omp-test-5gbq6 57/0); side turn checks readiness before/after its route choice;
  print mode computes the stderr line only for a terminal failure (auto-compaction-progress-guard "durably caps..." failed in r6full-list-00).
- r6full-list-00/01/02 at 23fdc3c8: 965/6s/1f (vnj7d), 962/0 (fddr2), 496/7s/0 (bkcnd).
