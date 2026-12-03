# LINUX-2309 round 7: triage brief (rows only, no source fixes)

## What this is
GPT-6.2 Astra read the Oh My Pi member at `e23d9142e05363c9b8edf1d611b9b0b828f470bb` (branch `legion/LINUX-2309-v6` of
cybermonklabs/oh-my-pi). Its review is `/legion/scratch/tmp/r6/review7.txt` (read your findings there in full, with
`read` and `:raw`): 20 new blocking findings (1-20) and 2 earlier ones still open (E15 multi-input print mode, E17 side
request content). This round is a TRIAGE: for each finding, decide whether the member caused it.

R3's rule (for reading the findings): a session keeps the model it REQUESTS (`AgentSession.requestedModel`) apart from
the ROUTE that serves it (`agent.state.model`); only the router writes the route, once per run, at the run's start
(`Agent.#chooseRunRoute`), and between runs (`#serveRequestedModel`). A person's or extension's choice during a run
writes only the requested model; the run keeps its route. Requirements: `/legion/scratch/tmp/r6/spec.md`.

## The method, for each finding of your slice
1. Check the finding against the code at e23d9142 first (`/legion/scratch/tmp/r6/m` is a worktree whose tree equals
   e23d9142; read it, do not commit there). The reviewer can be wrong.
2. Write a row that FAILS at e23d9142 for the reason the finding gives, through a production entry point (AgentSession,
   createAgentSession, print mode, RPC, the extension API as an extension calls it, the task tool / runSubprocess). Use the
   harness `packages/coding-agent/test/helpers/model-route-rows.ts` (read it: `useRouteRows`, `rows.session`,
   `rows.start`, `turn`, `terminalTurn`, `rpcPrompt`, `runTaskSubagent`, `clockAt`). Name each row
   `round 7, finding N (<the finding's title, lower case>): <what it shows>` (E15/E17: `round 7, earlier finding 15 (...)`).
   Assert the OBSERVABLE outcome a user or caller sees: which provider/route received which request, what the caller's
   result or exit code is, what the transcript holds. Keep each assertion meaningful at the base too: phrase it as the
   outcome the finding says must hold ("the implementation instructions are answered by the executor model"), not as a
   member-only field, wherever the scenario exists before the member.
3. The row must LOAD at ba438879 (the code before the member): no named import of an export ba438879 lacks; read new
   APIs through optional access (`"requestedModel" in live ? ...`), so ba438879 fails on an assertion, not a load error.
   The existing row files load at ba438879 (their controls ran there), so the shared helper does.
4. Commit your row file alone on top of e23d9142 (your rows commit), push, and run it there in a Job: it must FAIL there
   for the finding's reason (record the failure message). If you cannot make it fail, record what you tried and the
   evidence (file:line at e23d9142) that the case cannot happen: class NOT REPRODUCED.
5. Build the base control: `bash /legion/scratch/tmp/r6/jobrunner/make-ctl.sh ba438879 <your-rows-commit> <your-worktree>`
   prints a commit (ba438879's tree plus every row file and row helper of your commit). Push it to
   `legion/LINUX-2309-v7-ctl-ba438879-<slice>` and run ONLY your round-7 row file there.
6. Classify each row:
   - REGRESSION: fails at e23d9142, passes at ba438879 (the member broke it).
   - PRE-EXISTING: fails at both for the SAME reason (the member did not cause it).
   - NEW-API: fails at ba438879 only because the API or behaviour the row needs does not exist there (a requested model,
     a route stop, `pi.sendMessage` returning a promise, model-candidate records...): name the missing API. Where you can,
     add a second row that checks the same user-visible outcome without the new API, so the base still answers
     REGRESSION or PRE-EXISTING; report both.
   - NOT REPRODUCED: passes at e23d9142 (with what you tried).
   Read the base's failure message to tell PRE-EXISTING from NEW-API; a fail at the base for another reason than the
   finding's is not PRE-EXISTING.
7. Do NOT change any source file. Do NOT push to `legion/LINUX-2309-v6` (another model reads that head now) or to any
   branch you do not own.

## Where and how
- Clone: `/legion/scratch/tmp/r6/omp` (git user set). Your worktree:
  `git -C /legion/scratch/tmp/r6/omp worktree add -b r7-<slice> /legion/scratch/tmp/r6/wt7-<slice> e23d9142e05363c9b8edf1d611b9b0b828f470bb`.
  Push to `legion/LINUX-2309-v7-rows-<slice>` (`git push -u origin r7-<slice>:legion/LINUX-2309-v7-rows-<slice>`). Push
  after every commit. The pod is near its 8 GiB limit: run one git command at a time, never a clone.
- Your rows go ONLY in `packages/coding-agent/test/model-route-rows-round7-<slice>.test.ts`. Keep helpers inside it. Do
  not edit the shared helper or another row file.
- NEVER run bun, bun test, tsc or biome in this pod. Every run is a Job:
  `bash /legion/scratch/tmp/r6/jobrunner/run-omp-tests.sh [--check] <pushed-sha> <label> <test-file>...` (paths from the repo
  root). Labels `r7<slice>-<n>`, unique. Run it with the bash tool, `timeout: 2700`, async if you like; a Job takes 2-15
  minutes. Filter output with `grep -E '^\((pass|fail)\)|error:|Expected|Received|JOB RESULT| pass$| fail$'` and read
  `/legion/scratch/tmp/r6/jobrunner/<label>.log` for detail. Run `--check` once at your final rows commit so the row file
  typechecks at e23d9142.
- A 429 from the model gateway: wait a minute and go on. Keep each model request small.
- Scratch under /legion/scratch/tmp only. Print no credential. Do not touch cybermonklabs/legion.

## Your report (your final message, at most 40 lines)
Your branch and rows commit; the control commit; then one line per finding:
`N | row name (file:line) | at e23d9142: fail (Job label, job name, one-line message) | at ba438879: pass/fail (Job, message) | CLASS | path: which agent (main session, task subagent, advisor, side request/compaction/summary, SDK caller, extension, print/RPC host) and which entry point`.
Then anything a finding got wrong.
