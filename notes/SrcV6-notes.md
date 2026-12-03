# SrcV6 notes (step 2 source + integration, LINUX-2309 v6)
Work tree /legion/scratch/tmp/r2309w/v6 (branch v6), start db78ab48. Push legion/LINUX-2309-v6-wip after each commit.

## Plan (assignment order)
1. resume()/triggerTurn report route stop (ModelCooldownError with stop); blocked idle delivery keeps messages (input recorded by loop's blocked path).
2. #sideStreamFn route choice.
3. Chain compaction (method all chain reads, threshold all fit).
4. Remove fallbackRevertPolicy "never".
5. Remove startupModelFallback plumbing (task/).
6. modes/ readers -> requested model; audit.
7. maxDelayMs 0 = no bound; Fast/Standard pair; routes compare as strings.
8. Docs + CHANGELOG.
Then integration (merge v6-tests, v6-rows; full list; --check; squash; push legion/LINUX-2309-v6).

## Progress
