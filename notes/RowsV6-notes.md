# RowsV6 notes (LINUX-2309 v6 rows)

Work tree /legion/scratch/tmp/r2309w/v6-rows, branch v6-rows (from db78ab48). Push legion/LINUX-2309-v6-rows after each commit.
Old rows saved under /legion/scratch/tmp/r2309w/RowsV6/old/ (756d44ac files).

## Plan
Files (packages/coding-agent/test/):
- helpers/model-route-rows.ts: shared harness (registry with Sol declared for old catalogs, sessions whose requests go through
  streamSimple(mock) so the pi-ai guard sees each; records attempted calls and sent requests with options and time).
- model-route-rows.test.ts: rows (a)-(g), (i), (j) + spike open items O1-O5. Control ba438879 (default natives).
- model-route-rows-round3.test.ts: 11 rows (round 3 findings 1-11; the safety bullet #12 was overruled by Sami). Control 7f9a840a.
- model-route-rows-round4.test.ts: 13 rows. Control d7d62f1e.
- model-route-rows-round5.test.ts: 22 rows. Control 756d44ac.
- Row files must load at every base: no named import of an export a base lacks (model-router.ts absent before 756d44ac);
  new APIs read through optional access so a base fails on the assertion.
- Spike file model-route-run-boundary.test.ts is TestsV6's (existing file); rows (a)/(j) ported into my main file.

## Open questions to SrcV6
- shape of triggerTurn/resume route-stop report (R5.8, R5.22).

## Status
(started 2026-12-03)

## Progress log
- e99c8434: helper + main file (rows a-j, open items). Job rowsv6-head-1: 11 pass 6 fail; ctl ba438879 (1e6bf8ad, branch
  legion/LINUX-2309-v6-ctl-ba438879) rowsv6-ctl-ba43-1: 0 pass 17 fail (row (i) failed on lastAssistant: no assistant msg in
  live.messages for an overflow -> now reads message_end replies).
- SrcV6 contract: lastRouteStop = AgentRouteStop; resume()/sendCustomMessage(triggerTurn) reject ModelCooldownError(.stop);
  prompt resolves; model_unavailable gone (keyless none serves requested). Row (g) budget gap fixed in 19711097.
- 3fa28fab: + round3 file; ctl 7f9a840a = c952d9ca (legion/LINUX-2309-v6-ctl-7f9a840a). Jobs rowsv6-head-2, rowsv6-ctl-7f9a-1.
- make-ctl.sh <base> <head> builds a control (base tree + row files + helper).
- head-2 (3fa28fab): 19 pass 12 fail; ctl-7f9a-1 (c952d9ca): every round-3 row fails, row (i) passes (5 pass 26 fail).
- Sent SrcV6 (round 3 gaps): R3.3 list keyless first model must stay requested; R3.4 comma-list candidates; R3.5 advisor batch
  bounded at 3 failed requests (13 now); R3.8 fail-closed loses custom message; R3.9 unfit context sent to Opus after fit
  compaction throws (must end the turn).
- Fixed after head-2 (not yet run): clockAt also setSystemTime (closure keeps its own Date.now ref -> (f), open item 2 failed);
  open item 5 tail appended to live agent (stored branch drops unpaired calls); open item 3 compacts first while serving Sol;
  R3.1/R3.2 await the extension's handling (agent_end handlers ran after next prompt's choice); asserts reordered.
- Added runTaskSubagent (runSubprocess over mock models, sessionFile -> savedDefault) for R4.1 / R5.15.

## Stopped here (request budget) at the commit below. Remaining:
1. Run head + ctl ba438879 + ctl 7f9a840a again with the fixes (rebuild controls with make-ctl.sh).
2. Round 4 file (13 findings; designs in this file's plan + below), control d7d62f1e (old natives).
3. Round 5 file (22 findings), control 756d44ac (default natives); R5.10 = row (i) (does not apply at 756d44ac: a test finding).
4. Merge SrcV6's fixes, all rows green at head, controls hold, tell SrcV6 the SHA; final report.
Round 4 designs: R4.1 runTaskSubagent list [mock/a(unusable key), mock/b] -> requests [b], savedDefault mock/a; R4.2 list
"opus,gpt-4o-mini" no anthropic key -> mini then opus after key; modelPattern opus + modelPatternAuthFallback mini same; R4.3
modelPatternChainFallback + chain opus->mini, no key -> saved default opus; R4.4 glm-4.7@cerebras saved with route and resumed
to @cerebras; list [@cerebras, X] saves @cerebras; R4.5 advisor A->B->C port (A,C cooling 1h -> B; B +300ms -> waits);
R4.6 google key read throws -> advisor [a, c]; R4.7 getApiKey pending ignoring signal -> abort settles, no request;
R4.8 list [opus(no key), gemini(cooling 10m), mini] -> mini, after gemini's cooldown -> gemini; R4.9 list [sonnet(1h),
deepseek-v4-pro(10m), mini] ceiling low -> mini, after 11m still mini, never deepseek; R4.10 advisor A->B->C->D all fail ->
[a,b,c] status error; R4.11 two notes alike (role/ms/customType) + failing fit compaction -> both once, no Opus request;
R4.12 Fast fails, Standard +200 extended to +400 by timer -> Standard at >= +400; person setModel(mini) during wait -> no
Standard request, model mini; R4.13 list [opus(no key, cooling 1h by another session), mini] -> opus cooldown unchanged.
- Branch head at stop: 56128b9631831da179cd620df1398dbedbc89e61 (pushed).
- Turn 2: head 6de32dbb (v6 84691513 merged): rowsv6-head-3 21 pass 10 fail (R3.1/3.2 extension record ineffective -> now
  reports what it recorded; R3.3/3.4/3.5/3.8/3.9 + open item 3 side stream = source gaps); ctl ba438879 23776dc2
  rowsv6-ctl-ba43-2: 1 pass (row i) 16 fail; ctl 7f9a840a 34c2e435 rowsv6-ctl-7f9a-2: all 14 round-3 tests fail, row (i) passes.
- 73e1b97b: + round4 + round5 files. Controls d7d62f1e = 3b610a6f, 756d44ac = 95bb82e1 (pushed). Jobs rowsv6-head-4 (--check),
  rowsv6-ctl-d7d6-1 (old natives), rowsv6-ctl-756d-1.
- b37a31dc (v6 ce791f67 merged): head-4 findings fixed in rows (typed stops/efforts; R4.8/4.9/4.13 use configured-but-unusable
  keys so d7d62f1e gives the 5-min startup timer; R4.1 asserts servedOnAnother; R5.15 chain fallback on; R5.17 B's chain names
  A bare). Controls rebuilt: ba438879 33620d22, 7f9a840a 971b46d9, d7d62f1e a44f0d25, 756d44ac 5ccd228c.
  Jobs: rowsv6-head-5 (--check), rowsv6-ctl-d7d6-2, rowsv6-ctl-756d-2. Sent SrcV6: ctx.models.current() undefined in agent_end;
  R4.2b keyless modelPattern+authFallback throws; R4.4 @cerebras route lost at startup; open item 3 side stream choice.
- head-5 (b37a31dc): 56 pass 16 fail, row files type-clean. ctl-d7d6-2: R4.8/R4.9 passed at control -> 04c3baac switches them to
  usage-spent entries (retry.usageAwareFallback, health spy) like the old round-3 rows; advisor rows R3.5/R4.10 timed out at 5 s
  -> 30 s. ctl-756d-2: R5.15 and R5.17 pass at 756d44ac (do not reproduce in this harness; listed in report).
  New ctl d7d62f1e 6ba7ea48; Jobs rowsv6-ctl-d7d6-3, rowsv6-head-6 (--check).
- head-6 (04c3baac): 61 pass 11 fail, row files type-clean (check:types fails only on TestsV6's files). ctl-d7d6-3 (6ba7ea48):
  every round-4 row fails, row (i) passes. Head fails (all source gaps, sent to SrcV6): open item 3 side stream; R3.1/R3.2
  ctx.models.current() undefined in agent_end; R3.8 message not in agent messages; R4.1 resolvedModelIsFallback; R4.4 x2
  @cerebras lost; R4.8 usage record outlives the account reset; R3.5/R4.10 advisor batch unbounded (13 / 25 requests).
- Merged v6 3193f8df; pushed. Next: rerun head when SrcV6 lands the rest; then tell SrcV6 the green SHA.
- Turn 3: 9c0ec5d4: R5.15 now sets task.namedModelFallback on + retry.fallbackChains {"mock/route-a": []} (review's path:
  model-resolver 1949, executor 4725-4732, subagent-session-options 717, sdk 3645-3649); R5.17 advisor chain [B:low, A bare]
  (bare A after B's failure inherits low at 2322-2329; restore excludes current at 2283-2287). Controls 7f9a840a 3bb21299,
  756d44ac 4a54a5f2. Jobs rowsv6-ctl-756d-3, rowsv6-ctl-7f9a-3, rowsv6-head-7 (--check).
- ctl-756d-3 (4a54a5f2): R5.15 now fails at 756d44ac with the review's error ("retry.fallbackChains["mock/route-a"] is empty,
  so the subagent was not started"); R5.17 still passed (B's single failure was retried on B) -> a3a49086 fails B for the whole
  batch. ctl-7f9a-3 (3bb21299): all 14 round-3 tests fail, row (i) passes. head-7 (9c0ec5d4): 61/11, row files type-clean.
- a3a49086 = rows + v6 1279414f. Jobs rowsv6-head-8 (--check), rowsv6-ctl-756d-4 (ctl 9b716187).
- Diagnostic rowsv6-diag-756d-r517 (03b2f6af, not a control): at 756d44ac R5.17's advisor went B:low, B:low(fail), A:high, A:high,
  because a thrown stream error has no assistant failure and recovery returns false (session-advisors.ts:2202), so the batch
  retried and the pre-batch restore took A at high. 1b71b596 fails B with an error reply (OVERLOADED) so the walk runs.
  ctl 756d44ac 431820be (rowsv6-ctl-756d-5); head rowsv6-head-9 (--check). head-8 (a3a49086): 63/9.
- Turn 3 end: head e84cfc5d (rows + v6 89d3a4c9). head-10 (4614193c): 62 pass 10 fail, row files type-clean; open item 3 passes.
  Fails: R3.1/R3.2 (now route mismatch: next run Opus vs Sol expected? see head-10), R3.5/R4.10 (SrcV6 reverted batch count),
  R3.8, R4.1, R4.4 x2, R4.8. ctl 756d44ac 37bde4a1 (rowsv6-ctl-756d-6): all round-5 rows fail except 10 (by design) and 17.
  R5.15 reproduces exactly (empty-chain refusal). R5.17 does not: in 3 setups (diag Jobs rowsv6-diag-756d-r517, -r517b, and
  ctl-756d-6) 756d44ac ran the batch after B's failure on A at high effort (B:low, B:low, A:high, A:high).
- 67e3b4c0 (rows + v6 a94bf4b6): rowsv6-head-11 66 pass 6 fail, row files type-clean. Left (sent to SrcV6): R3.8 x2 sender
  not told (line 387), R3.1 resume goes to Opus after cooldowns ended (line 145), R3.2 current() without @upstream, R4.1, R4.8.
- Diagnostics (rowsv6-diag-head-r31-r41, commit 3fe3a572 on legion/LINUX-2309-v6-rows-diag): R3.1/R3.2 failures were my test
  extension matching the marker in the whole context (fixed 881d726a); R4.1: runSubprocess result has no resolvedModelIsFallback.
- head-12 (f7f6c9f3 = rows + v6 377a2290): 68/4 (R3.1, R3.2 [fixed after], R4.1, R4.8 regressed: first prompt admitted spent gemini).
- head-13 (881d726a = rows fix + v6 45735a35 chain-wide compaction): 64/8: R3.1/R3.2 pass; regressions (a)x2, (j), open item 5,
  R4.11, R5.21: Claude (64k) passed over instead of compacted for -> no request. Sent to SrcV6 with R4.1, R4.8.
- head-14 (d6e57542 = rows + v6 deb7799d): 70 pass 2 fail (R4.8 source; R5.21 5 s timeout -> 30 s in 814e9648).
- 814e9648 = rows + v6 9b67c953; Job rowsv6-head-15 (--check).
- head-15 (814e9648 = rows + v6 9b67c953): 71 pass 1 fail; R4.8 passes. R5.21 (8e65d4c8 reports the state): after Sol's 503
  (maxRetries 0) the turn ends with requests [sol], no Opus request, no compaction, no stop: record site passes over Opus
  (needs compaction to fit 64k). Sent to SrcV6. Head branch at 8e65d4c8.
- GREEN: fdfa82f3 (rows + v6 9f8ff29d): rowsv6-head-17 72 pass 0 fail; check:types fails only in source
  (src/thread/peer-agent-session.ts requestedModel) and TestsV6 files. Green SHA sent to SrcV6.
- Final controls at the final row files (8e65d4c8): ba438879 080749c1 rowsv6-ctl-ba43-final 1/16 (row i passes);
  7f9a840a eab14c27 rowsv6-ctl-7f9a-final 7/24 (14 round-3 fail, row i passes); d7d62f1e 28576585 rowsv6-ctl-d7d6-final 7/27
  (17 round-4 fail, row i passes); 756d44ac f01a47d6 rowsv6-ctl-756d-final 9/32 (22 round-5 fail; 10 and 17 pass; row i passes).
- SrcV6 merged fdfa82f3 into v6 at 2a8d97d2; PeerAgentSession.requestedModel fixed in 1ccf291d; SrcV6 runs the rows at its merged head.
- head-18 at 6e200b45 (v6 = rows merged + v6-src2): rowsv6-head-18 72 pass 0 fail; check:types: 23 errors, all in TestsV6's existing test files (none in source, none in row files).
- head-19 at 6b614b21 (v6 head): rowsv6-head-19 72 pass 0 fail; check:types 23 errors, all in TestsV6's existing test files.
- head-20 at a2045e0f (v6 head): rowsv6-head-20 72 pass 0 fail; check:types the same 23 errors, all in TestsV6's existing test files.
- Ownership change: Router2309.IntegratorV6 owns source and legion/LINUX-2309-v6; send source asks and green SHAs there (not SrcV6).
- head-21 at fa33e5bd (IntegratorV6 head): rowsv6-head-21 72 pass 0 fail; check:types 24 (23 TestsV6 as before + turn-recovery-replay-unsafe.test.ts:116 setModelWithProviderSessionReset). Row files unchanged since a2045e0f; final controls stand. Sent to IntegratorV6.
