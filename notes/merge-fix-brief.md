# LINUX-2309 merge of sami: fix the merge-only test failures

Read `S/MERGE-BRIEF.md` first (S = `/legion/scratch/tmp/tmp.2Ek8acaNT9`): it is binding (R3, Jobs, push rules, report).

## State
`S/wt-merge`, local branch `r13-merge`, pushed as `legion/LINUX-2309-v11-merge` = `3e43e338ed`:
- `078ddc6984` merge commit (parents `ba27aa1d`, `0a63f7b903`): 31 conflicts resolved. Among the R3 changes the first worker made:
  sami's `releaseClosureOnAdmission` (an input ending the cyber_policy hold) removed everywhere; sami's `#applyQueuedUsageFallback`
  (a provisional usage-fallback model switch at queue time) removed with its state (`#explicitThinkingSelectionRevision`,
  `preservesInputSelection`, `QueuedUsageFallbackSelection`); sami's `#setModelWithProviderSessionReset` /
  `#selectModelWithProviderSessionReset` write only the requested model (the route follows between runs via `#serveRequestedRoute`);
  the tagged prewalk switch writes and restores the requested model; `setPreparedTemporaryModel` no longer clears cooldowns; the usage
  preflight in turn-recovery cools the route and makes no switch.
- `3e43e338ed`: W10d of `extension-send-user-input.test.ts` no longer expects an input to end the cyber_policy hold (not yet rerun).
- Job logs in `S/jobrunner/r16merge-*.log`, outputs `S/r16/*.out`, list parts `S/r16/part-0*`.

## Failures at the merge only (they pass at sami's tip `0a63f7b903`, Job `r16merge-sami-2`)
- `packages/coding-agent/test/agent-session-retry-fallback.test.ts`: 20 tests, the queued and queue-only usage-fallback tests, "cancels
  a usage fallback owned only by ...", the SDK-fitted queue-only fallback, "tagged opening credential preflight uses the configured
  fallback". They test sami's provisional usage-fallback switch.
- `packages/coding-agent/test/agent-session-prewalk-auto.test.ts`: 7 tests (the "P2" cache-key tests x3, the withdrawal tests x3,
  "restores the planning model ...").
- `packages/coding-agent/test/agent-session-withdraw-queued.test.ts`: H1 (an advisor's held batch).

## What to do
For each failing test, read what sami's commit meant it to protect (`git log -p 3c770bea..0a63f7b903 -S'<test name words>'`), then:
- If the behaviour it protects still holds under R3 and the merge broke it, fix the source (keep sami's intent: input ownership,
  withdrawal, tagged effort and context staying with their owner).
- If it pins a mechanism R3 forbids (a model switch outside the router, an input ending a cooldown, a route written mid-run), change
  the test to assert the R3 outcome of the same scenario (e.g. the spent route cools and the next run serves the fallback; withdrawal
  of the owning input leaves nothing to roll back; a prewalk switch during a run takes effect in the next run), keeping every other
  assertion; never just delete coverage. One-line reason per test in the commit message and the report.
- Read `session.model` vs `requestedModel` carefully: under the member, `session.model` is the serving route; the requested model is
  `requestedModel`.
Commit (after the merge; never amend or rewrite it), push fast-forward to `legion/LINUX-2309-v11-merge`, and rerun in Jobs: the three
files, `extension-send-user-input.test.ts`, all 30 row files, then the whole list (`S/r16/part-0*`, the last with `--check`). Labels
`r17fix-<n>`. A 5 s timeout: run the file alone 4 times at your head and 4 times at `0a63f7b903`, report each.

## Report (final message, at most 40 lines)
Head SHA and each commit after the merge; each changed test with its reason; each source change with file:line and its R3 note;
final Jobs (label, name, pass/fail/skip, check:types); remaining failures with their comparison; the model you ran as.
