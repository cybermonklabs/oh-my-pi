# LINUX-2309 round 7: fix brief

## What this is
The Oh My Pi member (cybermonklabs/oh-my-pi) was read at `e23d9142` by GPT-6.2 Astra (`/legion/scratch/tmp/r6/review7.txt`,
findings 1-20, E15, E17) and GPT-6.1 Sol (`/legion/scratch/tmp/r6/verdict7.txt`, findings S1-S6). A triage wrote one row
file per slice on `legion/LINUX-2309-v7-rows` (`31bb6260be`) and classed each finding; its table is
`/legion/scratch/tmp/r6/reply7.md` (read your findings' lines). Now you FIX your slice's findings in the source.

R3's rule, which every fix keeps (`/legion/scratch/tmp/r6/spec.md`): a session keeps the model it REQUESTS
(`AgentSession.#requestedModel`) apart from the ROUTE that serves it (`agent.state.model`). A person, an extension,
prewalk, a plan handoff, startup and resume write only the requested model. Only the router writes the route: the run's
route hook once per run before its first request (`Agent.#chooseRunRoute`), and `#serveRequestedModel` between runs. The
route stays fixed for the run. A choice that must take effect inside a run (a handoff the run itself performs) ends the
run at its turn boundary and goes on in a new run whose hook chooses: reuse the mechanism prewalk's first-write handoff
uses (`Agent.endRunAfterTurn` / `AgentLoopConfig.endsRunAfterTurn`, `continueInNewRun`; read `src/session/prewalk.ts`
around its first-write handoff), never a mid-run route write.

## The method
1. Worktree from the integration head (tree equal to e23d9142):
   `git -C /legion/scratch/tmp/r6/omp worktree add -b r8-<slice> /legion/scratch/tmp/r6/wt8-<slice> cdb37cc39ff550d53547edb0b1b6f9a7eac924ac`,
   then bring your row file in: `git -C /legion/scratch/tmp/r6/wt8-<slice> checkout origin/legion/LINUX-2309-v7-rows -- packages/coding-agent/test/model-route-rows-round7-<slice>.test.ts`
   (run `git -C /legion/scratch/tmp/r6/omp fetch -q origin legion/LINUX-2309-v7-rows` first if the ref is missing). Commit it
   ("test(router): round 7 rows of <slice>"), then push: `git push -u origin r8-<slice>:legion/LINUX-2309-v7-fix-<slice>`.
2. Read each finding and its row. Fix the cause in the source, within R3's rule; a clean fix (remove code it makes dead,
   no shims, no flags). Do not weaken a row: a row may change only if it is wrong about what the finding requires, and
   then say why in your report. Do not edit another slice's row file or the shared helper
   `test/helpers/model-route-rows.ts`. Update the docs file that describes a behaviour you change (docs/*.md). Do not edit
   CHANGELOG.md (the integrator writes it from your report).
3. Commit, push, and run in a Job at your head, with `--check`: your round-7 row file, EVERY other row file
   (`packages/coding-agent/test/model-route-rows*.test.ts`), and the existing test files of the code you changed. Iterate
   until your rows pass (except those named below as left open) and nothing else regresses. An existing test that fails:
   run the same file at `cdb37cc39f` (the integration head) in a Job; a failure that shows there too is not yours. One
   that only your head shows is yours: fix the source or, if the test pins the very behaviour the finding calls wrong,
   the test, with a one-line reason in your report.
4. Rows LEFT OPEN on purpose (PRE-EXISTING; the architect has not asked for them): findings 3, 12 (both rows) and 14 (both
   rows), and E17's same-model dialect row (`R7-side:809`). Do not fix them; they may stay failing.

## Where and how
- NEVER run bun, bun test, tsc or biome in this pod. Every run is a Job:
  `bash /legion/scratch/tmp/r6/jobrunner/run-omp-tests.sh [--check] <pushed-sha> <label> <test-file>...` (paths from the repo
  root). Labels `r8<slice>-<n>`, unique. Run with the bash tool, `timeout: 2700` (async if you like). Filter with
  `grep -E '^\((pass|fail)\)|error:|Expected|Received|JOB RESULT| pass$| fail$|error TS'`; the log is
  `/legion/scratch/tmp/r6/jobrunner/<label>.log`.
- The pod is near its 8 GiB limit: one git command at a time, never a clone. Push after every commit.
- Never push to `legion/LINUX-2309-v6` or `legion/LINUX-2309-v6-wip`, or to a branch you do not own. Do not touch
  cybermonklabs/legion.
- A 429 from the model gateway: wait a minute and go on. Keep each model request small (read ranges, not whole files).
- Scratch under /legion/scratch/tmp only. Print no credential.

## Your report (your final message, at most 40 lines)
Branch and head SHA; for each finding: its fix with file:line at your head, and its rows' result at your head (Job label
and job name); each writer of the requested model or of a live agent's model you added, changed or removed, with
file:line; the final Job at your head with counts and check:types; existing-test failures and whether `cdb37cc39f` shows
them; docs changed; a CHANGELOG line.
