LINUX-2309 v6 build notes and Job runners (scratch branch, not for review).
Rebuild a work dir: clone cybermonklabs/oh-my-pi (full, no blob filter) to $TMPDIR/r6/omp;
copy jobrunner/ to $TMPDIR/r6/jobrunner; there run `gcloud container clusters get-credentials`
for theorem-multikueue and theorem-us-central1 into multikueue-kubeconfig and central-kubeconfig
(agent-infra legion/references/reads.md, "The MultiKueue manager"), and save the bash block of the
running-heavy-jobs skill's references/job-where.md as job_where.sh. Branches: legion/LINUX-2309-v6
(member), -v6-wip, -v6-tests, -v6-rows, -v6-ctl-<base>.
## Round 6 (review 95153588 of 9aa51ddd) — state at 2026-12-03 17:20Z
Builder: Member2309r6 (Claude Opus 5.5). Work dir: $TMPDIR/r6 (clone omp/, worktree m/ = 9aa51ddd, jobrunner/ with
make-ctl.sh <base> <head> [repo-dir] generalized). Brief for the slice builders: $TMPDIR/r6/BRIEF.md (not in git).
Method: each finding gets a row that fails at 9aa51ddd (rows-only commit = control), then the fix; rows the review
says pass on broken code are rewritten to fail at the code before their fix.

### Slices (each a subagent, branch legion/LINUX-2309-v6-wip-<slice> from 9aa51ddd, rows in
packages/coding-agent/test/model-route-rows-round6-<slice>.test.ts)
- boundary: findings 1, 2 (=earlier 4), 3, 16; writers agent-session.ts:5132, 9312, 16233/16244, 19464; R5 rows 4, 21.
- candidates: findings 4, 7 (=earlier 11 switch, earlier 16 live open), 9; writers :17386, :17566; worker handles.
- startup: findings 5 (=earlier 11 default role, earlier 15 no-source task), 8 (=earlier 16 late discovery); R5 row 15.
- cooldowns: findings 6, 10; R5 rows 1, 7, 13.
- advisor: finding 11 (=earlier 14); writers session-advisors.ts:2018, 2473-2475.
- stops: findings 12 (=earlier 8), 13 (=earlier 19), 14, 15; earlier 10 (helper recorder, R5 row 10, row (i)); R5 row 22.
- side: findings 17, 18.

### Running Jobs (18:05Z)
- each slice runs its own Jobs (labels r6<slice>-<n>, logs in $TMPDIR/r6/jobrunner/<label>.log); slice branches pushed:
  v6-wip-{boundary,candidates,startup,cooldowns,advisor,stops,side,capture}, controls v6-ctl-756d44ac-{boundary,
  cooldowns,startup}, v6-ctl-ba438879-stops.
- capture (integrator's own slice: the review's note on the auto-learn capture agent, routed by the session's router):
  rows f97059dd fail 0/2 at 9aa51ddd (r6capture-ctl-1, linux-2309-omp-test-96dqd); head 5cb0c95d 26/0 + check:types 0
  (r6capture-head-1, linux-2309-omp-test-dk4gc).
- r6-smoke (linux-2309-omp-test-2xtbl): round-5 rows at 9aa51ddd: 24 pass, 0 fail (pipeline check).

## Round 5 state at 2026-12-03 16:30Z (before round 6)

### Branch heads
cybermonklabs/oh-my-pi:
- legion/LINUX-2309-v6 = 9aa51ddd1280b2e4a270ebd46e3cd962c1328b29 (squashed: 12 commits on ba438879 = spike 1c5d4f73aa + 11 part commits; exact tree equality with pre-squash e1ed99a732).
- legion/LINUX-2309-v6-tests = 09a3c7c9 (TestsV6 green). Changed/removed table: notes/TestsV6-changed-tests.md (62 rows).
- legion/LINUX-2309-v6-rows = 52833570ce (73 rows across 4 files, incl. open item 3b for automatic compaction route choice).
- Controls (final 73 rows): -v6-ctl-ba438879 24b92c1aec (1/17, g6v6z), -v6-ctl-7f9a840a 3921fbb52b (7/25, 5mhr4), -v6-ctl-d7d62f1e a2f3ffa4a8 (7/28, wt9s5), -v6-ctl-756d44ac f93e59e653 (9/33, tzj28).
- legion/LINUX-2309 = 756d44ac (old member, unchanged); legion/LINUX-2309-bench-timeout = ba438879.
cybermonklabs/legion:
- #6849 linux-2309/fallback = 109ca79282a5f21352b33fdd1e1df27412fdb822 (control e961c454). PR body updated; c-legion-tests recorded: 79481567 (verdict fail, failed=256, skipped=17; 0 head-only failures).
- #6878 linux-2309/hold-cleanup = d6fea3042daaef1bbbaffb76256fbf4926f4579a (control 81575f1d). PR body updated; c-legion-tests recorded: 9d985cc6 (verdict fail, failed=260, skipped=17; 0 head-only failures).

### Done
- Decision 1 (Bug 41): session-tools.ts syncAfterModelChange runs inside runToolRegistryMutation and rebuilds across an append-only layout boundary (isAppendOnlyModel); #prepareBaseSystemPrompt re-renders if serving route changed during async build. infra-6974 snapshots unchanged (gpt-6.1-sol) and pass.
- Decision 2 (auto compaction route choice): session-maintenance.ts automatic compaction loop asks chooseSideRoute, compares triedRoutes with formatModelStringWithRouting, and passes completeImpl through sideStreamFn; row open item 3b added and fails at all four controls.
- Controls rebuilt and verified with final 73 rows.
- Member squashed onto spike 1c5d4f73aa (tree 07ccbf0c34131a80ea95d572f229d43be1e576c8 == e1ed99a732) and force-pushed with lease to legion/LINUX-2309-v6 = 9aa51ddd12.
- Item 2 (#6849 and #6878): all Go Jobs collected/run, head vs control diffs verified (0 head-only failures), both PR bodies updated, c-legion-tests recorded at both heads.

- Full run at squashed head `9aa51ddd12` (228 files + check:types + 73 rows):
  - `r2309v6-sq-rows` (`8btx4`): 73 pass, 0 fail (4 row files)
  - `r2309v6-sq-p00` (`hjcmx`): 1095 pass, 6 skip, 0 fail (79 files)
  - `r2309v6-sq-p01a2` (`ckxk4`): 662 pass, 1 fail (35 files; 1 unchanged `snapcompact-trigger-room` 5s timeout at 5308ms); `r2309v6-sq-snap` (`k56ph`): 20 pass, 0 fail (1 file)
  - `r2309v6-sq-p01b` (`fjl2c`): 305 pass, 7 skip, 0 fail (38 files)
  - `r2309v6-sq-p02` (`647wk`, `--check`): 1045 pass, 83 skip, 0 fail, 102 snapshots, `check:types` exit 0 (5,572 files)
- Item 3: one reply posted on LINUX-2309 to 5efa4128: `dispatch://LINUX-2309/comment/ab01a2d0-3cb7-4f07-8300-8d8726d4f61c`.

### Running Jobs
- none.

### Left
- none (ready for next-family review of `9aa51ddd12` and merge of #6849 / #6878).
