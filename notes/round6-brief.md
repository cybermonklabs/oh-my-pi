# LINUX-2309 round 6: shared brief for every slice

## What this is
Oh My Pi (cybermonklabs/oh-my-pi) member for LINUX-2309, branch `legion/LINUX-2309-v6` at
`9aa51ddd1280b2e4a270ebd46e3cd962c1328b29`. A reviewer (GPT-6.2 Astra) requested changes: the full review text is
`/legion/scratch/tmp/r6/review.txt` (finding lines are cut at 768 chars by some readers; read them with
`python3 -c "import sys;print(open(sys.argv[1]).read())" /legion/scratch/tmp/r6/review.txt` or the `read` tool with `:raw`).
The requirements: `/legion/scratch/tmp/r6/spec.md` (R2, R3, R5). The checks: `/legion/scratch/tmp/r6/ver.md`
(`c-member-tests`). Paths `src/` and `test/` below are under `packages/coding-agent/`.

R3's rule, which every fix keeps: a session keeps two values: the model it REQUESTS (field
`AgentSession.#requestedModel`, getter `requestedModel`) and the ROUTE that serves it (`agent.state.model`, getter
`model`). A person, an extension, prewalk, a plan handoff, startup and resume write only the requested model. Only
the router writes the serving route: the run's route hook (`AgentSession.#chooseRoute` -> `Agent.#chooseRunRoute`,
packages/agent/src/agent.ts) once per run before its first request, and `#serveRequestedModel`
(`ModelRouter.chooseNow`) between runs. The route stays fixed for the run. A blocked choice ends the turn with a
retryable code that RPC, resume and an extension's `triggerTurn` report, with the route and its deadline, and keeps
the turn's prompt and messages.

## The method, for each finding of your slice
1. Check the finding against the code at 9aa51ddd first: the reviewer can be wrong.
2. Write a row that FAILS at 9aa51ddd for the reason the finding gives. A row drives a production entry point
   (AgentSession, createAgentSession, RPC prompt results, print mode, runSubprocess, the extension API as an
   extension calls it) through the harness `test/helpers/model-route-rows.ts` (read it: `useRouteRows`,
   `rows.session`, `rows.start`, `rows.record`, `turn`, `rpcPrompt`, `runTaskSubagent`, `clockAt`...). Name each row
   `round 6, finding N (<the finding's title, lower case>): <what it shows>`; an earlier finding's rewritten row
   keeps its `round 5, finding N (...)` name. Rows go in YOUR row file (below), never in another slice's.
   Assert the outcome a caller sees (requests the mock provider received, in order, with their options; the
   caller's terminal result; the saved transcript), and assert it BEFORE clearing any request list.
   A row must load at 9aa51ddd: no named import of an export 9aa51ddd lacks (read new APIs through optional
   access, so 9aa51ddd fails on an assertion, not on a load error).
3. Commit the rows alone on top of 9aa51ddd (that commit is your control at 9aa51ddd), push, run them in a Job
   there, and record each row's failure message. A row that passes there: find out why. If the case cannot happen
   at 9aa51ddd, record what you tried and the evidence (file:line at 9aa51ddd, the Job and its output); that
   finding then needs no fix, and its row stays as a guard only if it is a real behaviour worth keeping.
4. Fix each finding that reproduces, in the source, within R3's rule. Clean cutover: remove code the fix makes
   dead; no shims, no flags. Update the docs file of a behaviour you change (docs/*.md) if one describes it. Do
   not edit packages/coding-agent/CHANGELOG.md (the integrator writes it from your report).
5. Commit, push, run your rows + every row file (`packages/coding-agent/test/model-route-rows*.test.ts`) + the
   existing test files of the code you changed, with `--check` (check:types), in a Job at your head. Iterate to
   green. An existing test that fails: compare with the same file at 9aa51ddd (a failure 9aa51ddd shows too is not
   yours; a failure only your head shows is yours to fix, in the source or, if the test pins the very behaviour the
   finding names as wrong, in the test with a one-line reason in your report).

## Where and how
- Clone with full history: `/legion/scratch/tmp/r6/omp` (git user is set there). Make YOUR worktree:
  `git -C /legion/scratch/tmp/r6/omp worktree add -b r6-<slice> /legion/scratch/tmp/r6/wt-<slice> 9aa51ddd1280b2e4a270ebd46e3cd962c1328b29`
  and push to `legion/LINUX-2309-v6-wip-<slice>` on origin (`git push -u origin r6-<slice>:legion/LINUX-2309-v6-wip-<slice>`,
  later `--force-with-lease` if you rewrite). Push after EVERY commit: the pod can be replaced at any time.
- NEVER run bun, bun test, bun install, tsc or biome in this pod (8 GiB, shared by many agents). Every test run and
  typecheck is a Job: `bash /legion/scratch/tmp/r6/jobrunner/run-omp-tests.sh [--check] <pushed-sha> <label> <test-file>...`
  (paths from the repo root, e.g. `packages/coding-agent/test/model-route-rows-round6-x.test.ts`). It prints the pod's
  log and exit codes and keeps `<label>.log` in /legion/scratch/tmp/r6/jobrunner/. Labels: `r6<slice>-<n>` (unique).
  Run it with the bash tool, `timeout: 2700`; a Job takes 5 to 20 minutes (clone, bun install, natives, tests).
  Filter its output (`| grep -E '^\((pass|fail)\)|error:|Expected|Received|JOB RESULT| pass$| fail$'`) and read the
  log file for detail. Several Jobs may run at once (async), each with its own label.
- A control at another base (only if you rewrite a round-5 row, which must still fail at 756d44ac):
  `bash /legion/scratch/tmp/r6/jobrunner/make-ctl.sh 756d44ac <your-rows-commit> <your-worktree>` prints a commit
  (756d44ac's tree + every row file and row helper of your commit); push it to
  `legion/LINUX-2309-v6-ctl-756d44ac-<slice>` and run the rows there (default natives are right for 756d44ac and
  9aa51ddd).
- Do not edit the shared helper `test/helpers/model-route-rows.ts` unless your slice owns it (slice `stops` owns it);
  keep helpers your rows need inside your own row file. Do not edit another slice's files or rows.
- Put clones, caches and scratch under /legion/scratch/tmp (never /tmp or $HOME). Print no credential.
- A 429 from the model gateway: wait a minute and go on.
- Do not touch cybermonklabs/legion or its pull requests #6849 and #6878.

## Your report (your final message)
At most 60 lines: your branch and head SHA; the rows commit (control) SHA; for each finding of your slice: its
row's name and file:line at your head, the Job (label and job name) and the failure message at 9aa51ddd (or the
evidence it does not reproduce), the fix with file:line at your head; each writer of the live agent's model or of
the requested model you changed or removed, with file:line; the final Job at your head with its counts; existing
test failures and whether 9aa51ddd shows them; docs you changed; what a CHANGELOG line should say.
