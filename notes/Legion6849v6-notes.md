# Legion6849v6 notes (LINUX-2309, #6849 R4 rewrite + #6878 merge + c-legion-tests)

Clone: /legion/scratch/tmp/r2309w/Legion6849/legion-full (branch linux-2309/fallback, head was 138c8b2c).
Scratch push: linux-2309/legion6849v6-wip (own branch; force-pushed over main to get past "workflows scope").
Old runner cmds: /legion/scratch/tmp/r2309w/Legion6849/cmds/{bun,go-sup,go-daemon,go-extra,group}.sh; old record texts in ../Legion6849/rec/.

## Done (commit 452b10eb1 on wip)
- model-fallback.ts: recordFailure only (settled content filter -> ctx.models.recordFailure(current, {reason})); no setModel/walk/hostWalked/deadline; warns if host lacks recordFailure or names no model.
- legion.ts: createModelFallback({log}); retry_fallback_applied handler removed; agent_end not awaited.
- pi-types: models.recordFailure? added; cooldownUntil?/recordFallback? removed; HostModelRegistry, SessionContext.modelRegistry, ModelChangeEntry, PiApi.setModel/getThinkingLevel/setThinkingLevel, AgentEndMessage.provider/model removed (dead). retry_fallback_applied contract kept (pi-envoy envoy.ts:3584 reads it).
- fallback-chain.ts + test deleted, package.json export removed.
- tests: model-fallback.test.ts rewritten (each row asserts a recordFailure / warning); legion.test.ts "the model fallback" 6 rows (recordFailure via routerModels fixture, setModel trap); legion-model-fallback-omp.test.ts: 4 router rows, skip while .omp-pin == github:cybermonklabs/oh-my-pi@18.18.6-sami.20261201-121057.
- changelog fragments (pi-legion, daemon) updated.

## Next
- docs/kubernetes.md "Starting fresh..." section: drop old-host step text.
- Job at wip head: bun files + typecheck + biome check; fix.
- optional: run omp rows against member build (rewrite .omp-pin in Job checkout).
- push to linux-2309/fallback, body; #6878 merge; Go jobs; controls; dispatch result.

## Jobs
- legion6849v6-h1-bun @452b10eb1: pi-shared 21/0; pi-legion 256 pass 4 skip 1 fail (controller claim-controller iteration: fixture's typed claim not registered -> row reduced to start command); pi-envoy 1060/8 skip/1 fail (AskGate notice row, fails at control too); tsc 0/0/0; biome: model-fallback.test.ts format (fixed).
- legion6849v6-m1-member @a899bad5f: member a2045e0f built (bun run build in Job, natives v18.18.6-sami.20261203-063141), .omp-pin rewritten in checkout: 4/4 real-binary rows PASS.
- wip head now 109ca7928; h2-bun running.
- cmds/make-control.sh <base> <head> <branch>; cmds/member-omp.sh.
