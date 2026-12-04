# LINUX-2309 round 8: rows and fixes for one slice

## What this is
The Oh My Pi member (cybermonklabs/oh-my-pi, branch `legion/LINUX-2309-v6`, head `87d725fdb956cd15b3ba9aa5a0e20d7c8d391089`,
12 commits on the sami base `ba4388795919dfbe815082c012484df7b64584c5`) makes a failed turn go on in the same session on the
next model of its fallback chain that is not cooling. Two readers reviewed `87d725fd`:
- GPT-6.1 Sol: `S/sol8.md` (2 blocking findings, "Blocking findings" 1 and 2 near the end; read them whole with `:raw`).
- Kimi K3.1 Pro: `S/kimi8.md` (6 blocking findings, "Blocking findings" 1 to 6; its 3 "Notes" need nothing).
`S` is `/legion/scratch/tmp/tmp.2Ek8acaNT9`. The spec is `S/spec.md` (read R2, R3, R5 and "Cases left outside R3" whole; some
lines are long, read them with `:raw`). Your slice's findings are named at the end of this brief.

Claude Opus 5.5 builds this work; the owner decided so (LINUX's OpenAI implementer declines to build the fallback). Every part
is ordinary availability and session-integrity code: a cooldown, a route choice, a stop, a retry.

## R3's rule, which every fix keeps
A session keeps the model it REQUESTS (`AgentSession.#requestedModel`) apart from the ROUTE that serves it (`agent.state.model`).
A person, an extension, prewalk, a plan handoff, startup and resume write only the requested model. Only the router writes the
route: the run's route hook once per run before its first request (`Agent.#chooseRunRoute`, `packages/agent/src/agent.ts`), and
`#serveRequestedModel` between runs. The route stays fixed for the run. A blocked choice ends the turn with a retryable
`model_cooldown` stop that names the route and its deadline, and keeps the turn's prompt and messages. The error handler is the
one place that records a failure (sami's same-model retry rule first, then the cooldown). The thread that owns a record keeps
the later of two deadlines of one route. Each failure that starts a walk cools the failed route for a fixed time; no input ends a
cooldown. The first run after the requested model's cooldown ends goes back to it. A candidate above the run's effort cap is
dropped before a wait is computed. A choice that must take effect inside a run ends the run at its turn boundary and goes on in a
new run (`Agent.endRunAfterTurn`, `AgentSession.#continueInNewRun`), never a mid-run route write.

## Classes (R5), decided by your rows
- REGRESSION: the row fails at `87d725fd` and passes at `ba438879` (the control below). Blocks: fix it.
- NEW-API: the row fails at the base only because the behaviour it checks does not exist there (a requested model apart from the
  serving route, route stops, router cooldowns, the cyber_policy closure as a cooldown, advisor route hooks, worker cooldown
  mirrors). Blocks: fix it. Where the scenario exists at the base, add a second, outcome-only row that checks what a user sees
  (a request that goes or does not go to a route, a result an RPC caller gets); that row's class counts for the finding.
- PRE-EXISTING: the row fails at both commits for the same reason. It blocks only on a path inside R3, that is a path that a
  LINUX Legion agent's model choice or fallback reaches: the main session's runs, task subagents and their startup and revival,
  resume, the walk after a failure, advisors, and the side requests those sessions send. Then fix it. Else do not fix it: mark the
  row `it.failing` with a one-line comment giving its class and reason, and report it as a note.
- NOT REPRODUCED: the row passes at `87d725fd`. Keep it as an ordinary row and report it so; no fix.

## The method
Your worktree is `S/wt-<slice>` on local branch `r10-<slice>`, at `87d725fd`. Your branch on GitHub is
`legion/LINUX-2309-v8-<slice>`.
1. Write one row (or more, where the finding names several cases) per finding in
   `packages/coding-agent/test/model-route-rows-round8-<slice>.test.ts`. Name each test after its finding:
   `round 8, <reader> finding <n> (<short title>): <what it checks>` with reader `Sol` or `Kimi`, inside a describe
   `c-member-tests rows: review round 8 of the member (87d725fd), <slice>`. Each row must fail at `87d725fd` for the finding's own
   reason, by asserting what a user or caller sees (requests sent to a route, a deadline, a result, a stop), not internals where
   avoidable. Read the existing row files and `test/helpers/model-route-rows.ts` first and reuse their harness
   (`rows.session`, `rows.registry`, request capture, `terminalTurn`, fake clocks); do not edit the shared helper or another
   row file. Helpers of your own go in your row file, or in `test/helpers/model-route-rows-round8-<slice>.ts`.
   Commit ("test(router): round 8 rows of <slice>"), push: `git push -u origin r10-<slice>:legion/LINUX-2309-v8-<slice>`.
2. Run the row file at that commit (`r10<slice>-1`). Each row must fail for its finding's reason; one that passes is NOT
   REPRODUCED. Then build the base control and run the same file there:
   `git -C S/wt-<slice> push origin "$(bash S/jobrunner/make-ctl.sh ba4388795919dfbe815082c012484df7b64584c5 HEAD S/wt-<slice>):refs/heads/legion/LINUX-2309-v8-ctl-ba438879-<slice>"`
   (the control is ba438879's tree plus every row file and row helper of your HEAD), then run your row file at that control
   commit (`r10<slice>-ctl-1`). Class each finding from the two results and the failure messages.
3. Fix each finding that blocks, in the source, within R3's rule: a clean fix at the cause (remove code it makes dead, no
   shims, no flags). Never weaken a row; a row may change only where it is wrong about what the finding requires, and then
   say why in your report. Update the docs file (`docs/*.md`) that describes a behaviour you change. Do not edit CHANGELOG.md
   (give a CHANGELOG line in your report). Commit, push.
4. Run at your head with `--check`: your row file, every other row file (`packages/coding-agent/test/model-route-rows*.test.ts`,
   24 with the four round-8 files; the other slices' files are not in your tree, so 21), and the existing test files of the code
   you changed (find them with `git grep -l` on the symbols you changed, under `packages/*/test`). Iterate until your rows pass
   (except rows you marked `it.failing` as notes) and nothing else fails. An existing test that fails: run that file at
   `87d725fd` in a Job; one that fails there too is not yours. One that only your head fails is yours: fix the source, or,
   where the test pins the very behaviour the finding calls wrong, the test, with a one-line reason in your report.

## Where and how
- NEVER run bun, bun test, tsc, biome or node in this pod. Every run is a Job in `builds-linux`:
  `bash S/jobrunner/run-omp-tests.sh [--check] <pushed-sha> <label> <test-file>...` (paths from the repository root; the
  commit must be pushed). Labels `r10<slice>-<n>`, each unique. Run it with the bash tool, `timeout: 2700`, `async: true`
  if you like; a row-file Job takes about 3 minutes, a larger one up to 15. Filter its output with
  `grep -E '^\((pass|fail)\)|error:|Expected|Received|JOB RESULT| pass$| fail$|error TS'`; the whole log is
  `S/jobrunner/<label>.log`. A Job that is suspended waits for room: that is no failure.
- The pod has 8 GiB shared by several agents: one git command at a time, never a clone, never `git gc`. Push after every
  commit, to your own branches only. A push takes about 90 s (a leak check runs first). Never push to `legion/LINUX-2309-v6`,
  `legion/LINUX-2309-v6-wip` or another slice's branch, and never force-push.
- A 429 from the model gateway: wait a minute and go on. Read files by line ranges (agent-session.ts has 20,000 lines).
- Scratch only under `/legion/scratch/tmp`. Print no credential; put none on a command line.

## Your report (your final message, at most 40 lines)
Branch and head SHA; your rows commit SHA; for each finding: its rows (file:line at your head), the result at `87d725fd`
(Job label and Job name, the failure in a few words) and at `ba438879` (same), its class, and its fix with file:line at your
head (or "note"/"not reproduced"); each writer of the requested model or of a live agent's model you added, changed or removed,
with file:line; the final Job at your head with counts and check:types; existing-test failures and whether `87d725fd` shows
them; docs changed; one CHANGELOG line; and the model you ran as, if you know it.
