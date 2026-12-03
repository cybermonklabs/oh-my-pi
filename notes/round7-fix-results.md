# Round 7 fixes (integrator's record)

## runs (R8Runs, Claude Opus 5.5): legion/LINUX-2309-v7-fix-runs head 0047710b (rows ff6c9eee)
- 7: plan-yolo approval ends the planner run at its turn (prewalk.ts:648-650); implementation goes to the executor in a new run.
- 8: a mid-turn promotion ends the run (session-maintenance.ts:3252-3253); next run's hook serves the larger model.
- shared: agent.ts:1766-1777 endRunAfterTurn returns whether a run was in flight; AS:1408-1412 #runContinueSource; AS:7385-7392
  #continueInNewRun(source); hosts AS:3304, :4264; interfaces prewalk.ts:107-112, session-maintenance.ts:646-650; AS:6780-6781,
  6895-6897 agent_end schedules the continuation (sources prewalk-handoff, plan-yolo-handoff, context-promotion).
- writers: none changed. Job r8runs-1 (ds8tn) --check: 617 pass, 2 fail (14 rows, open); types 0.
- docs: resolve-tool-runtime.md:37, compaction.md:158, models.md:920-921.
- CHANGELOG: plan-yolo and mid-run context promotion end the run at that turn and go on in a new run on the chosen model.

## outside R3 (R8Outside, Claude Opus 5.5): legion/LINUX-2309-v7-outside head b0846f45 (on 31bb6260)
- moved R7-boundary:160 (3), R7-side:331, :362 (12), R7-runs:176, :212 (14) into model-route-rows-round7-outside-r3.test.ts,
  three describes (boundary/side/runs catalogs), each test it.failing with its reason; header cites the spec and LINUX-2296 R10.
- r8outside-1 (dbpvc) at b0846f45 --check: 5 pass (expected failures), 15 fail (the rows left in the 3 files, same as r7all-head); types 0.
- r8outside-ctl-1 (vsvzl) at ctl b324509b (legion/LINUX-2309-v7-ctl-ba438879-outside): 5 pass as expected failures.

## boundary (R8Boundary, Claude Opus 5.5): legion/LINUX-2309-v7-fix-boundary head af5030ca (rows 9d08f294); finding 3 not fixed
- 9: agent.ts:1757-1767 refitModel resolves first, refuses another route; run.model moves only on the run's route (:1765).
- 15: AS:5221-5230 emits model_changed when the requested route changes and the serving route did not switch;
  #serveRequestedModel (:5251) and #followModelSwitch (:16465) return whether the route switched.
- 17: #likelyRoute() AS:5237 (router's immediate answer for the requested model); prompt setup AS:11628 and @image path :12400
  prepare images for it; #normalizeImagesForModel :11194, buildImageDescriptionNotice take an optional model
  (session-provider-boundary.ts:319-323).
- writers: refitModel changed (refuses other route); AS:5256 #serveRequestedModel setModel(candidate from #likelyRoute).
- r8boundary-3 (58hfq) --check: 593 pass 1 fail (finding 3 row, open), types 0. base r8boundary-base1 (6dhhn) 589/0.
  row (b) case 2 flaked once in r8boundary-1 (5lqt8), passed alone r8boundary-2 (pj6pk) and in -3.
- docs: settings.md:617. CHANGELOG: resolver change mid-run keeps the run's upstream; mid-run choice emits model_changed;
  images prepared for the route the run will most likely use.

## stops (R8Stops, Claude Opus 5.5): legion/LINUX-2309-v7-fix-stops head c7ca0e15 (rows 342bee48, fix 48afad71)
- 18: ExtensionSendQueue.holding (send-queue.ts:59): a send during startup/reload holds resolves on acceptance; runtime-init.ts:378,417,
  acp-agent.ts:3381,3388, extension-ui-controller.ts:1766,1781.
- 19: runs numbered (#runCount AS:5776), #lastRouteStopRun :5782 (replaces #routeStopCount/#throwRouteStopSince), #routeStopOfRunsFrom
  :11421; #promptAgentInitiatedMessage takes its run number :13613, outcome.routeStop :13622; sendCustomMessage throws only it :13797.
- 20: #ircContinuationWillFollow :3058 keeps an admitted aside open under a route stop; #routeStopped clears at run start :5777.
- E15: print-mode.ts:291 only agent_start clears the stop.
- writers: none. r8stops-2 (rgzh8) --check: 896 pass 0 fail, types 0.
- docs: extensions.md, sdk.md, cli-reference.md. CHANGELOG line in report.

## sola (R8SolA, Claude Opus 5.5): legion/LINUX-2309-v7-fix-sola head db0dba0a
- S1: AS:4995-5007 requestedModelPatterns (requested with @upstream + the list's later models and tail); sdk.ts:2784-2788,2910,6143
  getRequestedModelPatterns; structured-subagent.ts:644-655 inheriting child gets the list; model-resolver.ts:1367-1368,1406-1411
  activeModelPattern accepts a list; vibe runtime.ts:111,378,1343, interactive-mode.ts:5806, cleanse/agent.ts:112.
- S3: sdk.ts:2775-2780 getActiveModelString returns the serving model again (edit variant, hashline display, blackbox,
  report-tool-issue); tools/index.ts:474-480 comments. Side effect: eval bridge default tier and image-question model follow serving.
- S5: model-router.ts:252-260 no cap exemption for the requested model (clamped when the cap fits; skipped when its floor is above).
- writers: none. r8sola-1 (z9xxp) --check 1004 pass 10 skip 0 fail, types 0; r8sola-2 (ghg7m) 1440/0.
- tests changed (fakes gain the accessor): eval/agent-bridge-policy.test.ts:110, issue-2750-subagent-runtime-fallback.test.ts:1010,
  task/structured-subagent.test.ts:1777, interactive-mode-vibe-toggle.test.ts:663-675.
- docs: non-compaction-retry-policy.md:45,47,56; task-agent-discovery.md:246.

## solb (R8SolB, Claude Opus 5.5): legion/LINUX-2309-v7-fix-solb head 4769f5ee
- S2: agent-loop.ts:1364-1395 a run that its route hook stops takes every queued steer/follow-up into its recorded input, so each
  RPC ticket gets the stop and the session settles (not when a resumed unpaired tool tail is present).
- S4: session-advisors.ts:2609-2618 after a promotion, fit is checked against the route chooseNow gives; batchTokens :367 (set :2604);
  per-route fit helpers :2131-2225; hook :2238 passes over a route the history does not fit when a fitting one is open.
- S6: #routeChoice AS:5152-5165 calls TurnRecovery.onRouteKept (turn-recovery.ts:2878-2885): a kept route other than the requested
  model is marked a fallback and announced; the requested model clears the mark.
- writers: none. Row changed: R6-advisor:124-168 (S4 names it): expects the batch on Gemini (the route it fits), still no request to
  cooling Opus 5.5. r8solb-2 (v9rp2) --check: 1288 pass 0 fail, types 0. base r8solb-base1 (rdhq5) 1283 pass.
- docs: non-compaction-retry-policy.md, rpc.md, advisor-watchdog.md; agent types.ts:515-518 comment.

## startup (R8Startup, Claude Opus 5.5): legion/LINUX-2309-v7-fix-startup head 516d8c83
- 1: a consult's copy keeps the source's candidates as inert source_model-candidates (session-manager.ts:5330-5334, doc :8511-8516);
  a session held to its named models takes no tail (turn-recovery.ts:2650-2653); MODEL_CANDIDATES_ENTRY_TYPE in session-entries.ts:44.
- 2: a keyless default's chain entries inside enabledModels are saved as the session's candidates (sdk.ts:3804-3834, 3853-3863).
- 4: candidates read from the restored branch (sdk.ts:2446, AS:17502; retry-fallback-chains.ts:295).
- 5: areCandidatesOf accepts an effort suffix incl :max/:auto (retry-fallback-chains.ts:321-333); sdk.ts:2456-2461, AS:17843-17855, 17538.
- 6: the record from 2 (sdk.ts:5458) lets a headless resume restore keyless A.
- writers: none. r8startup-2 (4wqdz) --check 62 files: 2583 pass 0 fail, types 0.
- docs: non-compaction-retry-policy.md:43,54; session-switching-and-recent-listing.md:195; session-operations-export-share-fork-resume.md:421.

## side (R8Side, Claude Opus 5.5): legion/LINUX-2309-v7-fix-side head 4e791b63 (rows 19844ac0, fix 99ac6680)
- 10: #chooseConversationSideRoute AS:5101-5116 chooses again when requested changed during the key read (:5106); side-turn guard
  rejects "Requested model changed; retry" before dispatch (AS:16994-16996).
- 11: router `none` lists candidates passed over only for lacking a key (model-router.ts:34-36,96,264-265); #chooseSideRoute on none
  returns a model only from that list (AS:5045-5048), else nothing is sent.
- 13: hasMoreCandidates removed; sideRouteServes host method (session-maintenance.ts:519, used :6394; AS:4120) counts usable routes.
- 16: EphemeralTurnOptions.servingRouteOnly (agent-session-types.ts:859); side turn off the serving route rejects (AS:17011);
  completion-probe.ts:270 sets it.
- E17: image converter takes the side route (sdk.ts:5038,5046; session-provider-boundary.ts:53,229; AS:3908, 10578-10580; AS:17039,
  17044,17046; boundary helpers :314,326,364); AgentOptions.pruneToolDescriptionsFor (agent.ts:346, :1145-1151; sdk.ts:4487,5399);
  Agent.encodeDialectHistory (agent.ts:1331) in buildSideRequestContext (:1322); compaction cut counts it (AS:4204).
- row changed: R7-side:591 fixture was undecodable "aW1hZ2U=" -> real 1x1 PNG; assertions unchanged.
- r8side-1 (99ac6680) --check 714 pass 3 fail (12 x2, old image fixture), types 0; r8side-2 (4e791b63) row file 9/2 (12 x2).
- docs: non-compaction-retry-policy.md:45, compaction.md:536, extensions.md:451, handoff-generation-pipeline.md:58-59.
